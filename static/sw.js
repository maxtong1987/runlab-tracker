// RunLab Tracker Service Worker — installable PWA shell + offline-capable read cache.
const SHELL_CACHE = 'runlab-shell-v1';
const API_CACHE = 'runlab-api-v1';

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
  '/js/state.js',
  '/js/charts.js',
  '/js/dashboard.js',
  '/js/dashboard/recovery.js',
  '/js/dashboard/training.js',
  '/js/inspector.js',
  '/js/career.js',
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
  const keep = new Set([SHELL_CACHE, API_CACHE]);
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => !keep.has(k)).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never intercept OAuth redirects or live health checks
  if (
    url.pathname === '/api/health' ||
    url.pathname.startsWith('/api/google-health/connect') ||
    url.pathname.startsWith('/api/google-health/callback')
  ) {
    return;
  }

  // Read-only API GETs: network-first, fall back to last cached snapshot offline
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

  // HTML navigations (including /?source=pwa and /?view=...): network-first -> cached /
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then(res => {
          if (res.ok && url.pathname === '/') {
            const copy = res.clone();
            caches.open(SHELL_CACHE).then(cache => cache.put('/', copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match('/'))
    );
    return;
  }

  // Static app shell assets: network-first with cache fallback
  event.respondWith(
    fetch(req)
      .then(res => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(SHELL_CACHE).then(cache => cache.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req))
  );
});
