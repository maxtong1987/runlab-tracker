// Workout & Historical Archive Inspector: KPIs, Running Form strip, splits/zones/legs, Edit/Delete.

import { $, api, css, efVal, esc, fmtPace, fmtTime, state, toast, typeInfo } from './state.js';
import { setupCanvas } from './charts.js';
import { openShareStudio } from './share.js';
import { hasGpsTelemetry, sendWorkoutToFlyover, setFlyoverButtonVisible } from './inspector/flyover.js';
import { bindInspectorChartEvents, drawCadenceChart, drawInspectorChart, syncChartControlBar } from './inspector/charts.js';

export { drawCadenceChart, drawInspectorChart };

let onSwitchView = () => {};
let onReloadAll = async () => {};
let currentInspectedWorkout = null;

export function populatePicker() {
  const sel = $('#insp-picker');
  sel.innerHTML = state.workouts.map(w => {
    const ti = typeInfo(w.type);
    return `<option value="${esc(w.start_time)}">${esc(w.date)} · ${esc(ti.label)} · ${w.distance_km ? w.distance_km.toFixed(1) + 'k' : fmtTime(w.active_time_s)}</option>`;
  }).join('');
  if (state.selectedStartTime) sel.value = state.selectedStartTime;
}

function renderMobilityStrip(mob, subLabel = 'Watch wrist') {
  const mobEl = $('#insp-mobility-strip');
  if (mob && (mob.cadence_spm || mob.vo_mm || mob.gct_ms)) {
    const mCards = [];
    if (mob.cadence_spm != null) mCards.push(['Cadence', `${mob.cadence_spm} spm`, 'steps / min']);
    if (mob.stride_m != null) mCards.push(['Stride Length', `${mob.stride_m.toFixed(2)} m`, `${Math.round(mob.stride_m * 100)} cm`]);
    if (mob.vo_mm != null) mCards.push(['Vert. Oscillation', `${(mob.vo_mm / 10).toFixed(1)} cm`, `${mob.vo_mm} mm`]);
    if (mob.vert_ratio_pct != null) mCards.push(['Vert. Ratio', `${mob.vert_ratio_pct.toFixed(2)}%`, 'VO / stride']);
    if (mob.gct_ms != null) mCards.push(['Ground Contact', `${mob.gct_ms} ms`, subLabel]);
    if (mob.steps != null) mCards.push(['Total Steps', mob.steps.toLocaleString(), 'workout']);
    mobEl.innerHTML = mCards.map(([l, v, sub]) => `
      <div class="mob-kpi"><div class="lbl">${l}</div><div class="val mono">${v}</div><div class="sub">${sub}</div></div>
    `).join('');
    mobEl.classList.remove('hidden');
  } else {
    mobEl.innerHTML = '';
    mobEl.classList.add('hidden');
  }
}

function renderEmptyInspector(canvasMsg, tableTitle, bodyMsg) {
  setFlyoverButtonVisible(false);
  syncChartControlBar(null);
  const canvas = $('#chart-insp');
  const { ctx, w: cw, h } = setupCanvas(canvas, 140);
  ctx.fillStyle = css('--muted', '#94a3b8');
  ctx.font = '13px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(canvasMsg, cw / 2, h / 2);
  $('#insp-legend').textContent = '';
  $('#insp-table-title').textContent = tableTitle;
  $('#insp-hygiene').textContent = '';
  $('#insp-detail-body').innerHTML = `<div class="muted" style="padding:12px">${esc(bodyMsg)}</div>`;
  $('#insp-alerts').textContent = '';
}

export async function openInspector(startTime) {
  state.selectedStartTime = startTime;
  onSwitchView('inspector', true);
  populatePicker();
  const w = state.workouts.find(x => x.start_time === startTime);
  if (!w) return;
  currentInspectedWorkout = w;

  const ti = typeInfo(w.type);
  const sel = $('#insp-picker');
  if (sel) sel.value = w.start_time;
  $('#btn-save-edit').disabled = false;
  $('#btn-delete-workout').disabled = false;
  $('#insp-title').textContent = `${w.date} · ${w.route_bearing || ti.label}`;
  $('#insp-badge').textContent = ti.label;
  $('#insp-badge').className = `badge ${ti.cls}`;
  $('#insp-meta').textContent = `${w.device || 'Watch'} · Start ${w.start_time.slice(11, 16)} · ${w.weather || 'No weather logged'}`;

  $('#edit-type').value = w.type || 'easy_aerobic';
  $('#edit-weather').value = w.weather || '';
  $('#edit-notes').value = w.notes || '';

  const kpis = [
    ['Distance', w.distance_km ? `${w.distance_km.toFixed(2)} km` : '—'],
    ['Active Time', fmtTime(w.active_time_s)],
    ['Avg Pace', w.avg_pace_s ? `${fmtPace(w.avg_pace_s)}/km` : '—'],
    ['Avg / Max HR', w.avg_hr ? `${w.avg_hr.toFixed(1)} / ${w.max_hr || '—'}` : '—'],
    ['EF_HRR (RHR 59)', efVal(w) ? efVal(w).toFixed(3) : '—'],
    ['HRR Drift', w.decoupling_hrr_pct != null ? `${w.decoupling_hrr_pct >= 0 ? '+' : ''}${w.decoupling_hrr_pct}%` : '—'],
  ];
  if (w.run_vo2max != null) kpis.push(['Run VO2max', w.run_vo2max.toFixed(1)]);
  $('#insp-metrics').innerHTML = kpis.map(([l, v]) => `
    <div class="mini-kpi"><div class="lbl">${l}</div><div class="val mono">${v}</div></div>
  `).join('');

  renderMobilityStrip(w.mobility, 'Watch wrist');
  loadInspectorCadence(w);

  $('#insp-detail-body').innerHTML = '<div class="muted" style="padding:16px">Loading telemetry...</div>';
  setFlyoverButtonVisible(false);
  state.telemetry = null;
  try {
    const url = `/api/telemetry?start_time=${encodeURIComponent(w.start_time)}&date=${encodeURIComponent(w.date)}&type=${encodeURIComponent(w.type || '')}`;
    state.telemetry = await api(url);
    renderInspectorTelemetry(w, state.telemetry);
  } catch {
    renderNoTelemetry();
  }
}

export async function openArchiveInspector(item) {
  const existing = state.workouts.find(w => w.start_time.slice(0, 16) === item.start_time.slice(0, 16));
  if (existing) {
    openInspector(existing.start_time);
    return;
  }

  state.selectedStartTime = item.start_time;
  currentInspectedWorkout = {
    ...item,
    type: item.sport === 'bike' ? 'cross_train_bike' : (item.sport === 'row' ? 'cross_train_row' : (item.sport === 'treadmill' ? 'easy_aerobic' : 'long_run')),
    is_treadmill: item.sport === 'treadmill',
    route_bearing: item.display_name || item.sport,
  };
  onSwitchView('inspector', true);
  populatePicker();

  const sportLbl = {
    run_out: { label: 'Outdoor Run', cls: 'b-long' },
    treadmill: { label: 'Treadmill', cls: 'b-easy' },
    bike: { label: 'Biking', cls: 'b-cross' },
    row: { label: 'Rowing', cls: 'b-cross' },
    other_cardio: { label: item.exercise_type || 'Cardio', cls: 'b-warmup' },
  }[item.sport] || { label: item.exercise_type || 'Archive', cls: 'b-easy' };

  $('#insp-title').textContent = `${item.date} · ${item.display_name || sportLbl.label} (Archive)`;
  $('#insp-badge').textContent = sportLbl.label;
  $('#insp-badge').className = `badge ${sportLbl.cls}`;
  $('#insp-meta').textContent = `${item.device || 'Watch'} · Start ${item.start_time.slice(11, 16)} · ${item.has_gps ? 'GPS recorded' : 'Indoor / HR'} · Historical archive`;

  $('#edit-type').value = item.sport === 'bike' ? 'cross_train_bike' : (item.sport === 'row' ? 'cross_train_row' : 'easy_aerobic');
  $('#edit-weather').value = '';
  $('#edit-notes').value = `Archived from Google Health (${item.device}, ${item.display_name})`;
  $('#btn-save-edit').disabled = true;
  $('#btn-delete-workout').disabled = true;

  const kpis = [
    ['Distance', item.distance_km ? `${item.distance_km.toFixed(2)} km` : '—'],
    ['Active Time', fmtTime(item.active_time_s)],
    ['Avg Pace', item.avg_pace_s ? `${fmtPace(item.avg_pace_s)}/km` : '—'],
    ['Avg HR', item.avg_hr ? `${item.avg_hr.toFixed(1)} bpm` : '—'],
    ['EF_HRR (RHR 59)', item.ef_hrr ? item.ef_hrr.toFixed(3) : '—'],
    ['Device', item.device || '—'],
  ];
  $('#insp-metrics').innerHTML = kpis.map(([l, v]) => `
    <div class="mini-kpi"><div class="lbl">${l}</div><div class="val mono">${v}</div></div>
  `).join('');

  renderMobilityStrip(item.mobility, 'wrist');
  loadInspectorCadence({
    start_time: item.start_time,
    active_time_s: item.active_time_s,
    elapsed_time_s: item.active_time_s,
    type: item.sport === 'run_out' || item.sport === 'treadmill' ? 'easy_aerobic' : 'cross_other',
  });

  $('#insp-detail-body').innerHTML = '<div class="muted" style="padding:16px">Fetching raw TCX telemetry from Google Health archive...</div>';
  setFlyoverButtonVisible(false);
  state.telemetry = null;
  try {
    const url = `/api/archive/telemetry?gh_name=${encodeURIComponent(item.gh_name || '')}&start_time=${encodeURIComponent(item.start_time)}&sport=${encodeURIComponent(item.sport || '')}`;
    const tel = await api(url);
    if (state.selectedStartTime !== item.start_time) return;
    state.telemetry = tel;
    renderInspectorTelemetry(item, tel);
  } catch (err) {
    if (state.selectedStartTime !== item.start_time) return;
    renderEmptyInspector(
      `Summary-only archive record (${err.message || 'no raw TCX'}).`,
      'Archive Summary',
      'No downloadable TCX trackpoints for this historical entry. Summary KPIs and 1-min cadence (if available) are shown above.'
    );
  }
}

function renderNoTelemetry() {
  renderEmptyInspector(
    'Summary-only workout (no raw TCX trackpoints attached).',
    'Workout Summary',
    'Summary-only workout (no raw TCX trackpoints synced for this entry).'
  );
}

function renderInspectorTelemetry(w, tel) {
  setFlyoverButtonVisible(hasGpsTelemetry(tel));
  syncChartControlBar(tel);
  drawInspectorChart();

  if (tel.mode === 'gps_run') {
    $('#insp-table-title').textContent = '1 km Splits';
    $('#insp-hygiene').textContent = `${tel.ohr_glitches.length} OHR flag(s) · ${tel.dips.length} turn/dip(s)`;
    $('#insp-detail-body').innerHTML = `
      <table>
        <thead><tr><th>KM</th><th>Pace</th><th>GAP</th><th>Avg HR</th><th>Max</th><th>El+/−</th><th>EF_HRR</th></tr></thead>
        <tbody>
          ${tel.splits.map(sp => `
            <tr>
              <td class="mono" style="font-weight:600">${sp.dist_m < 990 ? sp.km + '*' : sp.km}</td>
              <td class="mono">${fmtPace(sp.pace)}</td>
              <td class="mono muted">${fmtPace(sp.gap)}</td>
              <td class="mono">${sp.avg_hr != null ? sp.avg_hr.toFixed(1) : '—'}</td>
              <td class="mono muted">${sp.max_hr ?? '—'}</td>
              <td class="mono muted">+${sp.elev_gain.toFixed(0)}/−${sp.elev_loss.toFixed(0)}m</td>
              <td class="mono" style="color:var(--emerald);font-weight:600">${sp.ef_hrr != null ? sp.ef_hrr.toFixed(3) : '—'}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
    const alerts = [];
    if (tel.warmup_note) alerts.push(`Warmup: ${tel.warmup_note}`);
    if (tel.ohr_glitches.length) alerts.push(`OHR spikes detected near KM ${tel.ohr_glitches.map(g => g.km.toFixed(1)).join(', ')}`);
    if (w.lap_distance_km && Math.abs(w.lap_distance_km - w.distance_km) >= 0.15) {
      alerts.push(`GPS vs Lap distance: ${w.distance_km.toFixed(2)} km GPS vs ${w.lap_distance_km.toFixed(2)} km watch lap.`);
    }
    $('#insp-alerts').innerHTML = alerts.map(a => `<div>• ${esc(a)}</div>`).join('');
  } else if (tel.mode === 'indoor_hr') {
    $('#insp-table-title').textContent = 'Heart Rate Zone Distribution';
    $('#insp-hygiene').textContent = tel.drift_bpm != null ? `2nd vs 1st half drift: ${tel.drift_bpm >= 0 ? '+' : ''}${tel.drift_bpm} bpm` : '';
    const colors = ['var(--accent)', 'var(--emerald)', '#22c55e', 'var(--amber)', 'var(--rose)'];
    $('#insp-detail-body').innerHTML = tel.zones.map((z, i) => `
      <div class="zone-bar-row">
        <div>${z.name}</div>
        <div class="zone-track"><div class="zone-fill" style="width:${z.pct}%;background:${colors[i]}"></div></div>
        <div class="mono" style="text-align:right">${z.min_time}m (${z.pct}%)</div>
      </div>
    `).join('');
    $('#insp-alerts').textContent = 'Indoor HR-only TCX (no GPS trackpoints). Belt speed/incline notes are stored on the right.';
  } else if (tel.mode === 'bike_map') {
    $('#insp-table-title').textContent = 'Biking Legs';
    $('#insp-hygiene').textContent = `${tel.legs.length} recorded legs`;
    $('#insp-detail-body').innerHTML = `
      <table>
        <thead><tr><th>Leg</th><th>Window</th><th>Dist</th><th>Active/Mov</th><th>Mov Spd</th><th>Avg HR</th><th>Max</th></tr></thead>
        <tbody>
          ${tel.legs.map(l => `
            <tr>
              <td style="font-weight:600">${esc(l.name)}</td>
              <td class="mono muted">${esc(l.start)}–${esc(l.end)}</td>
              <td class="mono">${l.dist_km.toFixed(2)}k</td>
              <td class="mono muted">${l.active_min}m / ${l.moving_min}m</td>
              <td class="mono">${l.mov_spd} km/h</td>
              <td class="mono">${l.avg_hr ?? '—'}</td>
              <td class="mono muted">${l.max_hr ?? '—'}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
    $('#insp-alerts').textContent = 'GPS route map colored by HR (<105 blue, 105–124 green, 125–139 amber, 140+ red).';
  }
}

async function loadInspectorCadence(w) {
  const card = $('#insp-cadence-card');
  state.cadenceData = null;
  state.hoverCadence = -1;
  const isRun = w && !w.type?.startsWith('cross_') && w.type !== 'walk' && (w.active_time_s || 0) >= 180;
  if (!isRun) { card.classList.add('hidden'); return; }
  card.classList.remove('hidden');
  $('#insp-cadence-summary').textContent = 'Loading 1-min cadence from Google Health...';
  setupCanvas($('#chart-cadence'), 185);
  try {
    const dur = Math.round(w.elapsed_time_s || w.active_time_s || 0);
    const data = await api(`/api/cadence?start_time=${encodeURIComponent(w.start_time)}&duration_s=${dur}`);
    if (state.selectedStartTime !== w.start_time) return;
    if (!data.series || data.series.length < 3) { card.classList.add('hidden'); return; }
    state.cadenceData = data;
    const sm = data.summary || {};
    const parts = [];
    if (sm.avg_spm) parts.push(`Steady Avg ${sm.avg_spm} spm (Peak ${sm.max_spm})`);
    if (sm.fade_spm != null) parts.push(`2nd vs 1st half: ${sm.fade_spm >= 0 ? '+' : ''}${sm.fade_spm} spm`);
    if (sm.avg_stride_m) parts.push(`Stride ${sm.avg_stride_m.toFixed(2)} m`);
    $('#insp-cadence-summary').textContent = parts.join(' · ');
    drawCadenceChart();
  } catch {
    card.classList.add('hidden');
  }
}

export function bindInspectorEvents(switchViewFn, reloadAllFn) {
  onSwitchView = switchViewFn;
  onReloadAll = reloadAllFn;

  $('#insp-picker').addEventListener('change', e => openInspector(e.target.value));
  $('#btn-share-ig')?.addEventListener('click', () => openShareStudio(currentInspectedWorkout, state.telemetry));
  $('#btn-send-flyover')?.addEventListener('click', () => sendWorkoutToFlyover(currentInspectedWorkout, state.telemetry));

  bindInspectorChartEvents();

  $('#btn-save-edit').addEventListener('click', async () => {
    // Always save against the workout actually shown in the Inspector, never a stale selection.
    const target = currentInspectedWorkout?.start_time;
    if (!target || target !== state.selectedStartTime) {
      toast('Open a workout before saving');
      return;
    }
    try {
      await api('/api/workout', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          start_time: target,
          type: $('#edit-type').value,
          weather: $('#edit-weather').value.trim(),
          notes: $('#edit-notes').value.trim(),
        }),
      });
    } catch (err) {
      toast(`Save failed: ${err.message}`);
      return;
    }
    toast('Saved workout notes & weather');
    await onReloadAll();
    openInspector(target);
  });

  $('#btn-delete-workout').addEventListener('click', async () => {
    const target = currentInspectedWorkout?.start_time;
    if (!target || target !== state.selectedStartTime) return;
    if (!confirm('Remove this workout from the tracker view?')) return;
    try {
      await api(`/api/workout?start_time=${encodeURIComponent(target)}`, { method: 'DELETE' });
    } catch (err) {
      toast(`Delete failed: ${err.message}`);
      return;
    }
    // Fully reset Inspector state so a later Save can never target a different workout.
    state.selectedStartTime = null;
    state.telemetry = null;
    currentInspectedWorkout = null;
    ['#edit-weather', '#edit-notes'].forEach(sel => { const el = $(sel); if (el) el.value = ''; });
    toast('Workout removed');
    await onReloadAll();
    onSwitchView('dashboard');
  });
}
