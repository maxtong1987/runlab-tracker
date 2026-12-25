// Dashboard coordinator: top KPIs, searchable Workouts table, and sub-modules (recovery & training).

import { $, $$, efVal, esc, fmtPace, fmtTime, state, typeInfo } from './state.js';
import { bindRecoveryEvents, redrawRecoveryCharts, renderRecoveryPanels } from './dashboard/recovery.js';
import { bindTrainingEvents, redrawTrainingCharts, renderTrainingPanels } from './dashboard/training.js';
import { bindTreadmillEvents, drawTreadmillChart, renderTreadmillCard } from './dashboard/treadmill.js';

let onInspectWorkout = () => {};

export function renderDashboard() {
  renderKPIs();
  renderRecoveryPanels();
  renderTrainingPanels();
  renderTreadmillCard();
  renderWorkoutTable();
}

export function redrawDashboardCharts() {
  redrawRecoveryCharts();
  redrawTrainingCharts();
  drawTreadmillChart();
}

function renderKPIs() {
  const cutoff7 = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
  const recent7 = state.workouts.filter(w => w.date >= cutoff7);
  const run7Km = recent7.filter(w => !w.type?.startsWith('cross_')).reduce((a, w) => a + (w.distance_km || 0), 0);
  const all7Min = recent7.reduce((a, w) => a + (w.active_time_s || 0) / 60, 0);

  const tempos = state.workouts.filter(w => ['tempo_threshold', 'tempo', 'intervals'].includes(w.type) && !w.is_treadmill && w.route_bearing !== 'Indoor/Treadmill');
  const latestTempo = tempos[0];
  const easys = state.workouts.filter(w => w.type === 'easy_aerobic' && !w.is_treadmill && w.route_bearing !== 'Indoor/Treadmill');
  const latestEasy = easys[0];
  const best21 = state.workouts.filter(w => (w.distance_km || 0) >= 20.5).sort((a, b) => a.active_time_s - b.active_time_s)[0];
  const careerHm = state.career?.prs?.hm;
  const prSec = best21?.active_time_s || careerHm?.active_time_s || state.plan?.pr_time_sec || null;
  const prDate = best21?.date || careerHm?.date || '—';
  const prPaceStr = prSec ? `${fmtPace(prSec / 21.0975)}/km avg pace` : 'Sync a 21.1 km run or set PR';

  const cards = [
    { label: 'Last 7 Days Volume', tag: `${recent7.length} sessions`, val: `${run7Km.toFixed(1)} km`, sub: `${(all7Min / 60).toFixed(1)} hrs total aerobic time`, color: 'var(--accent)' },
    { label: 'Latest Tempo EF_HRR', tag: latestTempo ? latestTempo.date.slice(5) : '—', val: latestTempo ? (efVal(latestTempo)?.toFixed(3) || '—') : '—', sub: latestTempo ? `HR ${latestTempo.avg_hr} · ${latestTempo.weather || 'Outdoor'}` : 'No tempo yet', color: 'var(--amber)' },
    { label: 'Latest Easy EF_HRR', tag: latestEasy ? latestEasy.date.slice(5) : '—', val: latestEasy ? (latestEasy.ef_hrr_overall?.toFixed(3) || '—') : '—', sub: latestEasy ? `${fmtPace(latestEasy.avg_pace_s)}/km @ ${latestEasy.avg_hr} bpm` : '—', color: 'var(--emerald)' },
    { label: 'Half Marathon PR', tag: prDate, val: prSec ? fmtTime(prSec) : '—', sub: prPaceStr, color: 'var(--rose)' },
  ];

  $('#kpi-grid').innerHTML = cards.map(c => `
    <div class="card">
      <div class="kpi-label"><span>${esc(c.label)}</span><span class="mono">${esc(c.tag)}</span></div>
      <div class="kpi-val mono" style="color:${c.color}">${esc(c.val)}</div>
      <div class="kpi-sub">${esc(c.sub)}</div>
    </div>
  `).join('');
}

export function renderWorkoutTable() {
  const q = ($('#search-input').value || '').toLowerCase();
  const tf = $('#type-filter').value;
  const rows = state.workouts.filter(w => {
    if (tf === 'cross' && !w.type?.startsWith('cross_')) return false;
    else if (tf === 'long_run' && !['long_run', 'progression_long'].includes(w.type)) return false;
    else if (tf !== 'all' && tf !== 'cross' && tf !== 'long_run' && w.type !== tf) return false;
    if (q) {
      const hay = `${w.date} ${w.type} ${w.weather || ''} ${w.notes || ''} ${w.route_bearing || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  $('#workout-count').textContent = `(${rows.length})`;
  $('#workout-tbody').innerHTML = rows.map(w => {
    const ti = typeInfo(w.type);
    const ef = efVal(w);
    const drift = w.decoupling_hrr_pct;
    const driftStr = drift != null ? `${drift >= 0 ? '+' : ''}${drift.toFixed(1)}%` : '—';
    const driftCol = drift == null ? 'var(--muted)' : (drift > 6 ? 'var(--rose)' : 'var(--emerald)');
    const sel = w.start_time === state.selectedStartTime ? 'selected-row' : '';
    return `
      <tr class="clickable ${sel}" data-st="${esc(w.start_time)}">
        <td class="mono" style="white-space:nowrap;font-weight:600">${esc(w.date)}</td>
        <td><span class="badge ${esc(ti.cls)}">${esc(ti.label)}</span></td>
        <td class="mono">${w.distance_km ? w.distance_km.toFixed(2) + 'k' : '—'}</td>
        <td class="mono">${fmtTime(w.active_time_s)}</td>
        <td class="mono">${fmtPace(w.avg_pace_s)}</td>
        <td class="mono">${w.avg_hr ? w.avg_hr.toFixed(1) : '—'}</td>
        <td class="mono" style="color:var(--violet)">${w.mobility?.cadence_spm ? w.mobility.cadence_spm + ' spm' : '—'}</td>
        <td class="mono" style="font-weight:600;color:var(--emerald)">${ef ? ef.toFixed(3) : '—'}</td>
        <td class="mono" style="color:${driftCol}">${driftStr}</td>
        <td style="white-space:nowrap;font-size:12px" class="muted">${esc((w.weather || '—').slice(0, 22))}</td>
        <td class="notes-cell" title="${esc(w.notes || '')}">${esc(w.notes || '—')}</td>
      </tr>
    `;
  }).join('');

  $$('#workout-tbody tr').forEach(tr => tr.addEventListener('click', () => onInspectWorkout(tr.dataset.st)));
}

export function bindDashboardEvents(inspectFn) {
  onInspectWorkout = inspectFn;
  $('#search-input').addEventListener('input', renderWorkoutTable);
  $('#type-filter').addEventListener('change', renderWorkoutTable);
  bindRecoveryEvents();
  bindTrainingEvents(onInspectWorkout, renderWorkoutTable);
  bindTreadmillEvents();
}
