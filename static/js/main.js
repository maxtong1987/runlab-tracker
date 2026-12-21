// RunLab Tracker entry point: bootstrap, navigation, Google Health sync & settings modal, theme, resize.

import { $, $$, api, css, fmtTime, state, toast } from './state.js';
import { bindDashboardEvents, redrawDashboardCharts, renderDashboard } from './dashboard.js';
import { bindInspectorEvents, drawCadenceChart, drawInspectorChart, openArchiveInspector, openInspector, populatePicker } from './inspector.js';
import { bindCareerEvents, populateArchiveFilters, redrawCareerCharts, renderCareer } from './career.js';
import { bindRaceEvents, renderPlan, renderRaceCalc } from './race.js';
import { bindShareEvents } from './share.js';

function parseTimeToSec(str, fallback = 6000) {
  const parts = String(str || '').trim().split(':').map(Number);
  if (parts.some(Number.isNaN)) return fallback;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return fallback;
}

function renderBrandSub() {
  const el = $('#brand-sub');
  if (!el) return;
  const latestDev = state.workouts?.[0]?.device;
  const latestRhr = state.ghStatus?.latest_rhr || state.plan?.rhr;
  const age = state.plan?.age;
  const sexTag = state.plan?.sex ? (String(state.plan.sex).toLowerCase().startsWith('f') ? 'F' : 'M') : '';
  const parts = [];
  if (latestDev) parts.push(latestDev.replace('Google Pixel Watch ', 'Pixel Watch '));
  if (latestRhr) parts.push(`RHR ${latestRhr}`);
  if (sexTag && age) parts.push(`${sexTag}${age}`);
  el.textContent = parts.length ? parts.join(' · ') : 'Google Health · Fitbit Analytics';
}

function renderCountdown() {
  const pill = $('#countdown-pill');
  const target = state.plan?.race_date || '';
  if (!target) {
    pill.textContent = 'Set Race Goal';
    return;
  }
  const race = new Date(target + 'T06:00:00');
  const days = Math.max(0, Math.ceil((race - new Date()) / 86400000));
  const tStr = fmtTime(state.plan?.target_time_sec || 6000);
  const label = state.plan?.race_name
    ? state.plan.race_name.replace(/Half Marathon/i, 'HM')
    : target;
  pill.textContent = `${days}d to ${label} · Goal ${tStr}`;
}

function populateProfileForm() {
  const p = state.plan || {};
  const setVal = (sel, val) => { const el = $(sel); if (el) el.value = val ?? ''; };
  setVal('#prof-race-name', p.race_name || '');
  setVal('#prof-race-date', p.race_date || '');
  setVal('#prof-target-time', p.target_time_sec ? fmtTime(p.target_time_sec) : '1:40:00');
  setVal('#prof-annual-km', p.annual_km_goal ?? 1000);
  setVal('#prof-rhr', p.rhr ?? 60);
  setVal('#prof-age', p.age ?? 35);
  setVal('#prof-sex', p.sex || 'male');
  setVal('#prof-flyover-url', p.flyover_url || '');
}

const ic = (name, extra = '') => `<svg class="ic${extra ? ' ' + extra : ''}"><use href="#ic-${name}" /></svg>`;

function renderGoogleHealthUI() {
  const st = state.ghStatus || {};
  const topBtn = $('#btn-gh-action');
  const mStatus = $('#gh-modal-status');
  const mSub = $('#gh-modal-sub');
  const syncBtn = $('#btn-gh-sync-modal');
  const discBtn = $('#btn-gh-disconnect');
  const uploadBtn = $('#btn-gh-upload-cred');
  const careerBtn = $('#btn-career-backfill');

  if (!st.configured) {
    topBtn.textContent = 'Google Health (Setup)';
    mStatus.textContent = 'OAuth client JSON not configured';
    mSub.textContent = 'Click "Upload OAuth JSON" above (or save google_oauth_client.json to data/) to enable.';
    syncBtn.disabled = true;
    if (careerBtn) careerBtn.disabled = true;
    if (uploadBtn) uploadBtn.textContent = 'Upload OAuth JSON';
    discBtn.style.display = 'none';
    return;
  }

  if (uploadBtn) uploadBtn.textContent = 'Replace OAuth JSON';

  if (st.connected) {
    topBtn.innerHTML = `${ic('sync')}Sync Health`;
    mStatus.innerHTML = '<span style="color:var(--emerald)">● Connected</span> to Google Health API';
    const parts = [];
    if (st.last_sync) parts.push(`Last sync: ${st.last_sync.slice(0, 16).replace('T', ' ')}`);
    if (st.latest_rhr) parts.push(`Latest RHR: ${st.latest_rhr} bpm`);
    if (st.has_sleep_scope === false) parts.push('Sleep scope pending — click Connect / Reconnect');
    mSub.textContent = parts.join(' · ') || 'Ready to pull workouts & raw TCX files.';
    syncBtn.disabled = false;
    if (careerBtn) careerBtn.disabled = false;
    discBtn.style.display = 'inline-flex';
  } else {
    topBtn.innerHTML = `${ic('sync')}Connect Google Health`;
    mStatus.textContent = 'Ready to connect (OAuth client loaded)';
    mSub.textContent = `Click Connect from ${window.location.origin} to authorize read-only workout sync.`;
    syncBtn.disabled = true;
    if (careerBtn) careerBtn.disabled = true;
    discBtn.style.display = 'none';
  }
}

async function runCareerBackfill() {
  const btn = $('#btn-career-backfill');
  const emptyBtn = $('#btn-career-empty-backfill');
  const resEl = $('#gh-sync-result');
  if (btn) { btn.disabled = true; btn.innerHTML = `${ic('sync', 'ic-spin')}Backfilling...`; }
  if (emptyBtn) { emptyBtn.disabled = true; emptyBtn.textContent = 'Importing full history (may take 20–60s)...'; }
  if (resEl) resEl.textContent = 'Importing entire Google Health workout & multi-year biometric archive (this may take 20–60s)...';
  try {
    const res = await api('/api/google-health/backfill-career', { method: 'POST', body: '{}' });
    const msg = `Career archive ready: ${res.exercises.toLocaleString()} exercises · ${res.bio_quarters} biometric quarters`;
    if (resEl) resEl.textContent = msg + (res.bio_error ? ` (biometrics note: ${res.bio_error})` : '');
    toast(msg);
    state.career = null;
    await loadAll();
    const c = await api('/api/career');
    state.career = c;
    if (c?.available) populateArchiveFilters();
    if ($('#view-career')?.classList.contains('active')) renderCareer();
  } catch (err) {
    if (resEl) resEl.textContent = `Career backfill error: ${err.message}`;
    toast(`Career backfill failed: ${err.message}`);
  } finally {
    if (btn) { btn.disabled = false; btn.innerHTML = `${ic('sync')}Backfill Career`; }
    renderGoogleHealthUI();
  }
}

async function runGoogleHealthSync(days = 30, silent = false) {
  const topBtn = $('#btn-gh-action');
  const syncBtn = $('#btn-gh-sync-modal');
  const resEl = $('#gh-sync-result');
  topBtn.disabled = true;
  syncBtn.disabled = true;
  topBtn.innerHTML = `${ic('sync', 'ic-spin')}Syncing...`;
  resEl.textContent = `Fetching last ${days} days + biometrics from Google Health...`;
  try {
    const res = await api('/api/google-health/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ days }),
    });
    const rhrTxt = res.latest_rhr ? ` · RHR ${res.latest_rhr}` : '';
    const msg = `Synced Google Health: +${res.added} new (${res.skipped_existing} existing${rhrTxt})`;
    resEl.textContent = msg + (res.errors?.length ? ` · Warnings: ${res.errors.join('; ')}` : '');
    if (!silent || res.added > 0) toast(msg);
    await loadAll();
  } catch (err) {
    resEl.textContent = `Sync error: ${err.message}`;
    if (!silent) toast(`Sync failed: ${err.message}`);
  } finally {
    topBtn.disabled = false;
    renderGoogleHealthUI();
  }
}

async function loadAll() {
  const [wRes, pRes, ghRes, anRes] = await Promise.all([
    api('/api/workouts'),
    api('/api/plan'),
    api('/api/google-health/status').catch(() => ({ configured: false, connected: false })),
    api('/api/analytics').catch(() => null),
  ]);
  state.workouts = wRes.workouts || [];
  state.plan = pRes;
  state.ghStatus = ghRes;
  state.analytics = anRes;
  if (!state.selectedStartTime && state.workouts.length) {
    state.selectedStartTime = state.workouts[0].start_time;
  }
  renderBrandSub();
  renderCountdown();
  populateProfileForm();
  renderGoogleHealthUI();
  renderDashboard();
  renderPlan();
  renderRaceCalc(true);

  api('/api/career').then(c => {
    state.career = c;
    if (c?.available) populateArchiveFilters();
    if ($('#view-career')?.classList.contains('active')) renderCareer();
  }).catch(() => {});

  if (!state.autoSyncedOnce && ghRes?.connected) {
    state.autoSyncedOnce = true;
    const lastMs = ghRes.last_sync ? new Date(ghRes.last_sync).getTime() : 0;
    if (!lastMs || (Date.now() - lastMs) > 3600000) {
      runGoogleHealthSync(14, true);
    }
  }
}

function switchView(view, skipAutoOpen = false) {
  $$('.nav-tab[data-view]').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  $$('.view').forEach(v => v.classList.toggle('active', v.id === `view-${view}`));
  if (view === 'dashboard') redrawDashboardCharts();
  if (view === 'career') {
    if (state.career) renderCareer();
    else api('/api/career').then(c => { state.career = c; if (c?.available) populateArchiveFilters(); renderCareer(); }).catch(() => {});
  }
  if (view === 'inspector') {
    populatePicker();
    if (!skipAutoOpen && !state.telemetry && state.selectedStartTime) openInspector(state.selectedStartTime);
    else { drawInspectorChart(); drawCadenceChart(); }
  }
}

function redrawAll() {
  redrawDashboardCharts();
  redrawCareerCharts();
  drawInspectorChart();
  drawCadenceChart();
}

// Wire feature modules
bindDashboardEvents(openInspector);
bindInspectorEvents(switchView, loadAll);
bindCareerEvents(openArchiveInspector, { onBackfill: runCareerBackfill, onOpenSettings: () => $('#modal-backdrop').classList.remove('hidden') });
bindRaceEvents();
bindShareEvents();

// Navigation
$$('.nav-tab[data-view]').forEach(b => b.addEventListener('click', () => switchView(b.dataset.view)));

// Google Health & Profile Settings modal
const openModal = () => { populateProfileForm(); $('#modal-backdrop').classList.remove('hidden'); };
const closeModal = () => $('#modal-backdrop').classList.add('hidden');
$('#btn-gh-settings').addEventListener('click', openModal);
$('#countdown-pill').addEventListener('click', openModal);
$('#btn-close-modal').addEventListener('click', closeModal);
$('#modal-backdrop').addEventListener('click', e => { if (e.target === $('#modal-backdrop')) closeModal(); });

$('#btn-gh-upload-cred')?.addEventListener('click', () => $('#gh-cred-file')?.click());
$('#gh-cred-file')?.addEventListener('change', async e => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  try {
    const text = await file.text();
    const res = await api('/api/google-health/credentials', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credentials: text }),
    });
    toast('OAuth client JSON saved! Click Connect Google Health next.');
    $('#gh-sync-result').textContent = res.redirect_uri
      ? `Credentials loaded (redirect URI: ${res.redirect_uri}).`
      : 'Credentials loaded. Click Connect / Reconnect to authorize.';
    await loadAll();
  } catch (err) {
    toast(`Invalid OAuth JSON: ${err.message}`);
  }
});

$('#btn-career-backfill')?.addEventListener('click', runCareerBackfill);

$('#btn-save-profile')?.addEventListener('click', async () => {
  const nextPlan = {
    ...(state.plan || { items: [] }),
    race_name: ($('#prof-race-name')?.value || '').trim(),
    race_date: ($('#prof-race-date')?.value || '').trim(),
    target_time_sec: parseTimeToSec($('#prof-target-time')?.value, state.plan?.target_time_sec || 6000),
    annual_km_goal: Math.max(100, Number($('#prof-annual-km')?.value || 1000)),
    rhr: Math.max(35, Math.min(100, Number($('#prof-rhr')?.value || 60))),
    age: Math.max(14, Math.min(99, Number($('#prof-age')?.value || 35))),
    sex: $('#prof-sex')?.value || 'male',
    flyover_url: ($('#prof-flyover-url')?.value || '').trim().replace(/\/+$/, ''),
  };
  try {
    await api('/api/plan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(nextPlan),
    });
    state.plan = nextPlan;
    renderBrandSub();
    renderCountdown();
    renderPlan();
    renderRaceCalc(true);
    toast('Profile & goals saved');
    api('/api/career').then(c => {
      state.career = c;
      if (c?.available && $('#view-career')?.classList.contains('active')) renderCareer();
    }).catch(() => {});
  } catch (err) {
    toast(`Save failed: ${err.message}`);
  }
});

$('#btn-gh-action').addEventListener('click', () => {
  if (state.ghStatus?.connected) runGoogleHealthSync(30);
  else if (state.ghStatus?.configured) window.location.href = '/api/google-health/connect';
  else openModal();
});
$('#btn-gh-connect-modal').addEventListener('click', () => { window.location.href = '/api/google-health/connect'; });
$('#btn-gh-sync-modal').addEventListener('click', () => runGoogleHealthSync(Number($('#gh-days').value || 30)));
$('#btn-gh-disconnect').addEventListener('click', async () => {
  await api('/api/google-health/disconnect', { method: 'POST', body: '{}' });
  toast('Disconnected Google Health');
  await loadAll();
});

$('#btn-wx-backfill').addEventListener('click', async () => {
  const btn = $('#btn-wx-backfill');
  btn.disabled = true; btn.textContent = 'Fetching...';
  try {
    const res = await api('/api/weather/backfill', { method: 'POST', body: '{}' });
    toast(`Weather enriched for ${res.updated} outdoor runs (${res.total_cached} cached)`);
    await loadAll();
  } catch (err) {
    toast(`Weather error: ${err.message}`);
  } finally {
    btn.disabled = false; btn.innerHTML = `${ic('cloud')}Backfill Weather`;
  }
});

$('#btn-mob-backfill').addEventListener('click', async () => {
  const btn = $('#btn-mob-backfill');
  btn.disabled = true; btn.textContent = 'Fetching...';
  try {
    const res = await api('/api/mobility/backfill', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ days: 120 }),
    });
    toast(`Form metrics loaded for ${res.total_cached} runs (+${res.updated} new)`);
    await loadAll();
  } catch (err) {
    toast(`Form backfill error: ${err.message}`);
  } finally {
    btn.disabled = false; btn.innerHTML = `${ic('bolt')}Backfill Form`;
  }
});

// Theme toggle, realtime sporty style switcher & resize
const themeBtn = $('#btn-theme');
const styleSelect = $('#style-select');
const VALID_STYLES = new Set(['ember', 'volt', 'apex', 'editorial', 'classic']);

function updateFavicon() {
  const link = $('#app-favicon');
  const st = document.documentElement.dataset.style || 'ember';
  const isLight = document.documentElement.classList.contains('light');
  const isVoltLight = st === 'volt' && isLight;
  const bg = isVoltLight ? '#111619' : css('--surface-2', '#111619');
  const acc = isVoltLight ? '#d4ff00' : css('--accent', '#fc4c02');
  if (link) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none"><rect x="2" y="2" width="60" height="60" rx="14" fill="${bg}" stroke="${acc}" stroke-opacity="0.5" stroke-width="2.5"/><path d="M18 48L24.5 16H41.5C47.8 16 51.2 19.6 49.8 25.8C48.7 30.6 45.2 33.7 39.6 34.7L46.5 48H36.6L30.8 35.6H29.4L26.8 48H18ZM31.2 28.4H37.8C40.4 28.4 41.8 27.1 42.3 25.1C42.8 23.1 41.6 22 39 22H32.5L31.2 28.4Z" fill="${acc}"/><path d="M13 36.5L51 22.5L51 26.2L13 40.2Z" fill="${bg}"/></svg>`;
    link.href = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  }
  const themeMeta = $('#meta-theme-color');
  if (themeMeta) themeMeta.setAttribute('content', css('--bg', '#090a0e'));
}

function applyTheme(light) {
  document.documentElement.classList.toggle('light', light);
  themeBtn.innerHTML = ic(light ? 'moon' : 'sun');
  localStorage.setItem('runlab-theme', light ? 'light' : 'dark');
  requestAnimationFrame(() => { updateFavicon(); redrawAll(); });
}

function applyStyle(styleName, announce = false) {
  const st = VALID_STYLES.has(styleName) ? styleName : 'ember';
  document.documentElement.dataset.style = st;
  localStorage.setItem('runlab-style', st);
  if (styleSelect && styleSelect.value !== st) styleSelect.value = st;
  requestAnimationFrame(() => { updateFavicon(); redrawAll(); });
  if (announce) {
    const label = styleSelect?.selectedOptions?.[0]?.textContent || st;
    toast(`Style: ${label}`);
  }
}

themeBtn.addEventListener('click', () => applyTheme(!document.documentElement.classList.contains('light')));
styleSelect?.addEventListener('change', e => applyStyle(e.target.value, true));

applyStyle(localStorage.getItem('runlab-style') || 'ember', false);
if (localStorage.getItem('runlab-theme') === 'light') applyTheme(true);

window.addEventListener('resize', redrawAll);

// PWA Service Worker registration, install prompt, and offline awareness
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

// Handle OAuth callback query params, PWA view shortcuts & initial load
const urlParams = new URLSearchParams(window.location.search);
const VALID_VIEWS = new Set(['dashboard', 'inspector', 'career', 'race']);
const initialView = urlParams.get('view');

function applyInitialView() {
  if (initialView && VALID_VIEWS.has(initialView)) {
    switchView(initialView);
  }
}

if (urlParams.get('gh_connected') === '1') {
  window.history.replaceState({}, '', '/');
  loadAll().then(() => { toast('Google Health connected! Running initial sync...'); runGoogleHealthSync(30); });
} else if (urlParams.get('gh_error')) {
  const err = urlParams.get('gh_error');
  window.history.replaceState({}, '', '/');
  loadAll().then(() => toast(`Google Health auth error: ${err}`));
} else {
  if (urlParams.has('source') || urlParams.has('view')) {
    window.history.replaceState({}, '', '/');
  }
  loadAll().then(applyInitialView).catch(err => toast(`Load error: ${err.message}`));
}
