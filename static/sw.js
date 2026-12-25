// RunLab Tracker Service Worker
// - Static app shell & fonts: Stale-While-Revalidate (instant startup over cellular/Tailscale)
// - Read-only /api/* GETs: Network-First with offline cache fallback (fresh data when online)
const SHELL_CACHE = 'runlab-shell-v8';
const API_CACHE = 'runlab-api-v1';
const FONT_CACHE = 'runlab-fonts-v1';

const SHELL_ASSETS = [
  '/',
  '/styles.css',
  '/themes.css',
  '/manifest.webmanifest',
  '/favicon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-192-maskable.png',
  '/icons/icon-512-maskable.png',
  '/icons/apple-touch-icon.png',
  '/js/main.js',
  '/js/settings.js',
  '/js/state.js',
  '/js/theme.js',
  '/js/pwa.js',
  '/js/charts.js',
  '/js/dashboard.js',
  '/js/dashboard/recovery.js',
  '/js/dashboard/training.js',
  '/js/dashboard/treadmill.js',
  '/js/inspector.js',
  '/js/inspector/charts.js',
  '/js/inspector/flyover.js',
  '/js/career.js',
  '/js/career/charts.js',
  '/js/race.js',
  '/js/share.js',
  '/js/share/renderer.js',
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(SHELL_CACHE)
      .then(cache => cache.addAll(SHELL_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  const keep = new Set([SHELL_CACHE, API_CACHE, FONT_CACHE]);
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => !keep.has(k)).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function staleWhileRevalidate(event, cacheName, cacheKey, fetchReq) {
  return caches.open(cacheName).then(cache =>
    cache.match(cacheKey).then(cached => {
      const networkPromise = fetch(fetchReq)
        .then(res => {
          if (res && (res.ok || res.type === 'opaque')) {
            cache.put(cacheKey, res.clone()).catch(() => {});
          }
          return res;
        })
        .catch(() => cached);

      if (cached) {
        event.waitUntil(networkPromise);
        return cached;
      }
      return networkPromise;
    })
  );
}

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Cache Google Fonts with Stale-While-Revalidate so mobile cold starts never block on external CSS/woff2
  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    event.respondWith(staleWhileRevalidate(event, FONT_CACHE, req, req));
    return;
  }

  if (url.origin !== self.location.origin) return;

  // Never intercept OAuth redirects, one-time TCX handoffs, or live health checks
  if (
    url.pathname === '/api/health' ||
    url.pathname.startsWith('/api/telemetry/handoff/') ||
    url.pathname.startsWith('/api/google-health/connect') ||
    url.pathname.startsWith('/api/google-health/callback')
  ) {
    return;
  }

  // Read-only API GETs: Network-First so workout/readiness data stays fresh, with offline fallback
  if (url.pathname.startsWith('/api/')) {
    event.respondWith(
      fetch(req)
        .then(res => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(API_CACHE).then(cache => cache.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() =>
          caches.match(req).then(
            cached =>
              cached ||
              new Response(JSON.stringify({ error: 'Offline — no cached data available.' }), {
                status: 503,
                headers: { 'Content-Type': 'application/json; charset=utf-8' },
              })
          )
        )
    );
    return;
  }

  // HTML navigations: Stale-While-Revalidate on '/' for instant launch (Network-First on OAuth return params)
  if (req.mode === 'navigate') {
    if (url.searchParams.has('gh_connected') || url.searchParams.has('gh_error')) {
      event.respondWith(fetch(req).catch(() => caches.match('/')));
      return;
    }
    event.respondWith(staleWhileRevalidate(event, SHELL_CACHE, '/', '/'));
    return;
  }

  // Static app shell assets (.js, .css, icons, manifest): Stale-While-Revalidate
  event.respondWith(staleWhileRevalidate(event, SHELL_CACHE, req, req));
});
