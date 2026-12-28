// RunLab Tracker entry point: bootstrap, view navigation, theme, resize, and PWA init.

import { $, $$, api, fmtTime, state, toast } from './state.js';
import { bindDashboardEvents, redrawDashboardCharts, renderDashboard } from './dashboard.js';
import { bindInspectorEvents, drawCadenceChart, drawInspectorChart, openArchiveInspector, openInspector, populatePicker } from './inspector.js';
import { bindCareerEvents, populateArchiveFilters, redrawCareerCharts, renderCareer } from './career.js';
import { bindRaceEvents, renderPlan, renderRaceCalc } from './race.js';
import { bindShareEvents } from './share.js';
import { bindSettingsEvents, openSettingsModal, populateProfileForm, renderGoogleHealthUI, runGoogleHealthSync } from './settings.js';
import { initTheme } from './theme.js';
import { initPwa, resolveInitialView } from './pwa.js';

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

async function loadAll() {
  const [wRes, pRes, ghRes, anRes, tmRes] = await Promise.all([
    api('/api/workouts'),
    api('/api/plan'),
    api('/api/google-health/status').catch(() => ({ configured: false, connected: false })),
    api('/api/analytics').catch(() => null),
    api('/api/treadmills').catch(() => ({ treadmills: [] })),
  ]);
  state.workouts = wRes.workouts || [];
  state.plan = pRes;
  state.ghStatus = ghRes;
  state.analytics = anRes;
  state.treadmills = tmRes?.treadmills || [];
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
      runGoogleHealthSync(loadAll, 14, true);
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
const { runCareerBackfill } = bindSettingsEvents({
  loadAll, renderBrandSub, renderCountdown, renderPlan, renderRaceCalc, renderCareer, populateArchiveFilters,
});
bindDashboardEvents(openInspector);
bindInspectorEvents(switchView, loadAll);
bindCareerEvents(openArchiveInspector, { onBackfill: runCareerBackfill, onOpenSettings: openSettingsModal });
bindRaceEvents();
bindShareEvents();

$$('.nav-tab[data-view]').forEach(b => b.addEventListener('click', () => switchView(b.dataset.view)));

initTheme(redrawAll);
window.addEventListener('resize', redrawAll);
initPwa();

// Handle OAuth callback query params, PWA view shortcuts & initial load
const urlParams = new URLSearchParams(window.location.search);
const initialView = resolveInitialView(urlParams);

if (urlParams.get('gh_connected') === '1') {
  window.history.replaceState({}, '', '/');
  // Suppress loadAll()'s silent auto-sync: we run exactly one explicit initial sync below.
  state.autoSyncedOnce = true;
  loadAll().then(() => { toast('Google Health connected! Running initial sync...'); runGoogleHealthSync(loadAll, 30); });
} else if (urlParams.get('gh_error')) {
  const err = urlParams.get('gh_error');
  window.history.replaceState({}, '', '/');
  loadAll().then(() => toast(`Google Health auth error: ${err}`));
} else {
  if (urlParams.has('source') || urlParams.has('view')) {
    window.history.replaceState({}, '', '/');
  }
  loadAll().then(() => { if (initialView) switchView(initialView); }).catch(err => toast(`Load error: ${err.message}`));
}
