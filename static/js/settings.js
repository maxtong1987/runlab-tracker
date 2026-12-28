// Settings modal, Google Health sync/backfill actions, and Athlete Profile form.

import { $, api, fmtTime, state, toast } from './state.js';

const ic = (name, extra = '') => `<svg class="ic${extra ? ' ' + extra : ''}"><use href="#ic-${name}" /></svg>`;

function parseTimeToSec(str, fallback = 6000) {
  const parts = String(str || '').trim().split(':').map(Number);
  if (parts.some(Number.isNaN)) return fallback;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return fallback;
}

export function populateProfileForm() {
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

export function renderGoogleHealthUI() {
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

export function openSettingsModal() {
  populateProfileForm();
  $('#modal-backdrop').classList.remove('hidden');
}

function closeSettingsModal() {
  $('#modal-backdrop').classList.add('hidden');
}

let syncInFlight = false;

export async function runGoogleHealthSync(loadAll, days = 30, silent = false) {
  if (syncInFlight) {
    if (!silent) toast('A sync is already running');
    return;
  }
  syncInFlight = true;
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
    syncInFlight = false;
    topBtn.disabled = false;
    renderGoogleHealthUI();
  }
}

export async function runCareerBackfill({ loadAll, populateArchiveFilters, renderCareer }) {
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

async function runSimpleBackfill(btnSel, url, body, iconName, idleLabel, onDone, loadAll) {
  const btn = $(btnSel);
  if (!btn) return;
  btn.disabled = true;
  btn.textContent = 'Fetching...';
  try {
    const res = await api(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    toast(onDone(res));
    await loadAll();
  } catch (err) {
    toast(`${idleLabel} error: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.innerHTML = `${ic(iconName)}${idleLabel}`;
  }
}

export function bindSettingsEvents(deps) {
  const { loadAll, renderBrandSub, renderCountdown, renderPlan, renderRaceCalc, renderCareer, populateArchiveFilters } = deps;
  const triggerBackfill = () => runCareerBackfill({ loadAll, populateArchiveFilters, renderCareer });

  $('#btn-gh-settings').addEventListener('click', openSettingsModal);
  $('#countdown-pill').addEventListener('click', openSettingsModal);
  $('#btn-close-modal').addEventListener('click', closeSettingsModal);
  $('#modal-backdrop').addEventListener('click', e => { if (e.target === $('#modal-backdrop')) closeSettingsModal(); });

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

  $('#btn-career-backfill')?.addEventListener('click', triggerBackfill);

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
    if (state.ghStatus?.connected) runGoogleHealthSync(loadAll, 30);
    else if (state.ghStatus?.configured) window.location.href = '/api/google-health/connect';
    else openSettingsModal();
  });
  $('#btn-gh-connect-modal').addEventListener('click', () => { window.location.href = '/api/google-health/connect'; });
  $('#btn-gh-sync-modal').addEventListener('click', () => runGoogleHealthSync(loadAll, Number($('#gh-days').value || 30)));
  $('#btn-gh-disconnect').addEventListener('click', async () => {
    await api('/api/google-health/disconnect', { method: 'POST', body: '{}' });
    toast('Disconnected Google Health');
    await loadAll();
  });

  $('#btn-wx-backfill').addEventListener('click', () =>
    runSimpleBackfill(
      '#btn-wx-backfill', '/api/weather/backfill', {}, 'cloud', 'Backfill Weather',
      res => `Weather enriched for ${res.updated} outdoor runs (${res.total_cached} cached)`,
      loadAll,
    ),
  );

  $('#btn-mob-backfill').addEventListener('click', () =>
    runSimpleBackfill(
      '#btn-mob-backfill', '/api/mobility/backfill', { days: 120 }, 'bolt', 'Backfill Form',
      res => `Form metrics loaded for ${res.total_cached} runs (+${res.updated} new)`,
      loadAll,
    ),
  );

  return { runCareerBackfill: triggerBackfill };
}
