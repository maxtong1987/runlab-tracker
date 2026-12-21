// PWA Service Worker registration, install prompt, offline/online status, and shortcut view resolution.

import { $, toast } from './state.js';

const VALID_VIEWS = new Set(['dashboard', 'inspector', 'career', 'race']);

export function resolveInitialView(urlParams) {
  const view = urlParams?.get('view');
  return view && VALID_VIEWS.has(view) ? view : null;
}

export function initPwa() {
  let deferredInstallPrompt = null;
  const installBtn = $('#btn-pwa-install');
  const isStandalone = window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true;

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
    });
  }

  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault();
    deferredInstallPrompt = e;
    if (installBtn && !isStandalone) installBtn.classList.remove('hidden');
  });

  installBtn?.addEventListener('click', async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    try {
      const choice = await deferredInstallPrompt.userChoice;
      if (choice?.outcome === 'accepted') {
        installBtn.classList.add('hidden');
        toast('Installing RunLab Tracker...');
      }
    } catch {
      // Ignore dismissed prompt errors
    } finally {
      deferredInstallPrompt = null;
    }
  });

  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    installBtn?.classList.add('hidden');
    toast('RunLab Tracker installed');
  });

  window.addEventListener('offline', () => toast('Offline mode — showing cached RunLab data'));
  window.addEventListener('online', () => toast('Back online'));
}
