// Workout & Historical Archive Inspector: KPIs, Running Form strip, Pace/HR/Map chart, 1-min Cadence chart, Edit/Delete.

import { $, $$, api, css, efVal, esc, fmtPace, fmtTime, state, toast, typeInfo } from './state.js';
import { drawCrosshair, getLttbCached, nearestByKey, setupCanvas, smoothPairs } from './charts.js';
import { openShareStudio } from './share.js';

let onSwitchView = () => {};
let onReloadAll = async () => {};
let currentInspectedWorkout = null;

function hasGpsTelemetry(tel) {
  if (!tel) return false;
  if (tel.mode === 'gps_run') return Array.isArray(tel.route) && tel.route.length >= 2;
  if (tel.mode === 'bike_map') return Array.isArray(tel.legs) && tel.legs.some(l => Array.isArray(l.pts) && l.pts.length >= 2);
  return false;
}

function setFlyoverButtonVisible(visible) {
  const btn = $('#btn-send-flyover');
  if (btn) btn.classList.toggle('hidden', !visible);
}

function resolveFlyoverBaseUrl() {
  const configured = (state.plan?.flyover_url || '').trim().replace(/\/+$/, '');
  if (configured) {
    try {
      const u = new URL(configured);
      if (u.protocol === 'http:' || u.protocol === 'https:') return u.origin + u.pathname.replace(/\/+$/, '');
    } catch {
      // Fall back to automatic resolution
    }
  }
  const proto = window.location.protocol === 'https:' ? 'https:' : 'http:';
  const host = window.location.hostname;
  // Reverse-proxy / Tailscale Services subdomain convention: runlab.<domain> -> flyover.<domain>
  if (/^runlab\./i.test(host)) {
    const portPart = window.location.port ? `:${window.location.port}` : '';
    return `${proto}//${host.replace(/^runlab\./i, 'flyover.')}${portPart}`;
  }
  return `${proto}//${host}:3456`;
}

async function sendCurrentWorkoutToFlyover() {
  const w = currentInspectedWorkout;
  const tel = state.telemetry;
  if (!w || !hasGpsTelemetry(tel)) {
    toast('No GPS trackpoints available for 3D Flyover');
    return;
  }

  const flyoverBase = resolveFlyoverBaseUrl();
  let flyoverOrigin;
  try {
    flyoverOrigin = new URL(flyoverBase).origin;
  } catch {
    toast('Invalid Flyover Studio URL in Settings');
    return;
  }

  const btn = $('#btn-send-flyover');
  const origHtml = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `<svg class="ic ic-sm ic-spin"><use href="#ic-sync" /></svg>Opening...`;
  }

  // Open Flyover Studio synchronously inside click handler so popup blockers allow it
  const targetUrl = `${flyoverBase}/?source=runlab`;
  const popup = window.open(targetUrl, '_blank');

  try {
    const tcxUrl = `/api/telemetry/tcx?start_time=${encodeURIComponent(w.start_time)}&date=${encodeURIComponent(w.date || '')}&type=${encodeURIComponent(w.type || '')}`;
    const res = await fetch(tcxUrl, { cache: 'no-store' });
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      throw new Error(errJson.error || `TCX fetch failed (${res.status})`);
    }
    const xml = await res.text();
    const disp = res.headers.get('Content-Disposition') || '';
    const fnMatch = disp.match(/filename="([^"]+)"/i);
    const filename = fnMatch ? fnMatch[1] : `${w.date || 'runlab'}_${w.type || 'activity'}.tcx`;
    const ti = typeInfo(w.type);
    const distPart = w.distance_km ? ` (${w.distance_km.toFixed(1)} km)` : '';
    const title = `${w.date || ''} · ${ti.label}${distPart}`.replace(/^\s*·\s*/, '');
    const sport = w.type === 'cross_train_bike' ? 'Biking' : 'Running';

    if (!popup) {
      // Popup was blocked: download TCX so the user can drop it into Flyover Studio
      const blob = new Blob([xml], { type: 'application/xml;charset=utf-8' });
      const dl = document.createElement('a');
      dl.href = URL.createObjectURL(blob);
      dl.download = filename;
      dl.click();
      setTimeout(() => URL.revokeObjectURL(dl.href), 5000);
      toast('Popup blocked — downloaded TCX file. Drop it into Flyover Studio or allow popups.');
      return;
    }

    const payload = { type: 'FLYOVER_LOAD_TCX', xml, filename, title, sport };
    let settled = false;
    let timer = null;
    let deadline = null;

    const cleanup = () => {
      if (settled) return;
      settled = true;
      window.removeEventListener('message', onMsg);
      if (timer) clearInterval(timer);
      if (deadline) clearTimeout(deadline);
    };

    const sendPayload = () => {
      if (settled) return;
      if (popup.closed) {
        cleanup();
        return;
      }
      try {
        popup.postMessage(payload, flyoverOrigin);
      } catch {
        // Ignore transient cross-origin window boot errors
      }
    };

    const onMsg = (event) => {
      if (event.source !== popup || event.origin !== flyoverOrigin) return;
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'FLYOVER_READY') {
        sendPayload();
      } else if (msg.type === 'FLYOVER_LOADED') {
        cleanup();
        if (msg.ok) toast('Sent GPS route to Flyover Studio!');
        else toast(`Flyover Studio error: ${msg.error || 'Unable to load TCX'}`);
      }
    };

    window.addEventListener('message', onMsg);
    sendPayload();
    timer = setInterval(sendPayload, 400);
    deadline = setTimeout(() => {
      if (!settled) {
        cleanup();
        toast(`Opened Flyover Studio (${flyoverBase}) — if route did not load, check that Flyover Studio is running.`);
      }
    }, 15000);
  } catch (err) {
    if (popup && !popup.closed) {
      try { popup.close(); } catch {}
    }
    toast(`Flyover handoff failed: ${err.message}`);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = origHtml;
    }
  }
}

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
    setFlyoverButtonVisible(false);
    const canvas = $('#chart-insp');
    const { ctx, w: cw, h } = setupCanvas(canvas, 140);
    ctx.fillStyle = css('--muted', '#94a3b8');
    ctx.font = '13px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(`Summary-only archive record (${err.message || 'no raw TCX'}).`, cw / 2, h / 2);
    $('#insp-legend').textContent = '';
    $('#insp-table-title').textContent = 'Archive Summary';
    $('#insp-hygiene').textContent = '';
    $('#insp-detail-body').innerHTML = `<div class="muted" style="padding:12px">No downloadable TCX trackpoints for this historical entry. Summary KPIs and 1-min cadence (if available) are shown above.</div>`;
    $('#insp-alerts').textContent = '';
  }
}

function renderNoTelemetry() {
  setFlyoverButtonVisible(false);
  const canvas = $('#chart-insp');
  const { ctx, w: cw, h } = setupCanvas(canvas, 140);
  ctx.fillStyle = css('--muted', '#94a3b8');
  ctx.font = '13px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('Summary-only workout (no raw TCX trackpoints attached).', cw / 2, h / 2);
  $('#insp-legend').textContent = '';
  $('#insp-table-title').textContent = 'Workout Summary';
  $('#insp-hygiene').textContent = '';
  $('#insp-detail-body').innerHTML = `<div class="muted" style="padding:10px">Summary-only workout (no raw TCX trackpoints synced for this entry).</div>`;
  $('#insp-alerts').textContent = '';
}

function renderInspectorTelemetry(w, tel) {
  setFlyoverButtonVisible(hasGpsTelemetry(tel));
  drawInspectorChart();
  const ctrlBar = $('#insp-chart-controls');
  const smoothWrap = $('#insp-smooth-wrap');
  if (ctrlBar) ctrlBar.style.display = tel.mode === 'bike_map' ? 'none' : 'flex';
  if (smoothWrap) smoothWrap.style.display = tel.mode === 'gps_run' ? 'flex' : 'none';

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

export function drawInspectorChart() {
  const tel = state.telemetry;
  if (!tel) return;
  const canvas = $('#chart-insp');
  if (!canvas) return;
  const { ctx, w, h } = setupCanvas(canvas, 280);
  const gridCol = css('--border', 'rgba(148,163,184,0.16)');
  const muted = css('--muted', '#94a3b8');
  const cPace = css('--accent', '#38bdf8');
  const cHr = css('--rose', '#f43f5e');
  const cEm = css('--emerald', '#10b981');
  const cAmb = css('--amber', '#f59e0b');

  const ctrlBar = $('#insp-chart-controls');
  const smoothWrap = $('#insp-smooth-wrap');
  if (ctrlBar) ctrlBar.style.display = tel.mode === 'bike_map' ? 'none' : 'flex';
  if (smoothWrap) smoothWrap.style.display = tel.mode === 'gps_run' ? 'flex' : 'none';

  if (tel.mode === 'gps_run') {
    const pad = { l: 46, r: 42, t: 18, b: 30 };
    const cw = w - pad.l - pad.r, ch = h - pad.t - pad.b;
    const useSec = Array.isArray(tel.sec_series) && tel.sec_series.length >= 10;
    const series = useSec ? tel.sec_series : (tel.series || []);
    const getKm = pt => useSec ? pt[1] : pt[0];
    const getPace = pt => useSec ? pt[2] : pt[1];
    const getHr = pt => useSec ? pt[3] : pt[2];

    const maxKm = Math.max(1, tel.summary.distance_km, series.length ? getKm(series[series.length - 1]) : 1);
    const paces = series.map(getPace).filter(x => x != null && x > 150 && x < 550);
    const hrs = series.map(getHr).filter(x => x != null && x > 60);
    const pTop = paces.length ? Math.max(180, Math.floor((Math.min(...paces) - 20) / 15) * 15) : 210;
    const pBot = paces.length ? Math.min(480, Math.ceil((Math.max(...paces) + 20) / 15) * 15) : 390;
    const hrMin = hrs.length ? Math.max(80, Math.floor((Math.min(...hrs) - 10) / 10) * 10) : 100;
    const hrMax = hrs.length ? Math.min(210, Math.ceil((Math.max(...hrs) + 8) / 10) * 10) : 190;

    const xK = k => pad.l + (k / maxKm) * cw;
    const yP = p => pad.t + ((Math.min(Math.max(p, pTop), pBot) - pTop) / Math.max(15, pBot - pTop)) * ch;
    const yH = hr => pad.t + (1 - (Math.min(Math.max(hr, hrMin), hrMax) - hrMin) / Math.max(10, hrMax - hrMin)) * ch;

    ctx.font = '11px ui-monospace, monospace'; ctx.textBaseline = 'middle';
    for (let i = 0; i <= 4; i++) {
      const pv = pTop + ((pBot - pTop) / 4) * i, y = yP(pv);
      ctx.strokeStyle = gridCol; ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(w - pad.r, y); ctx.stroke();
      ctx.fillStyle = cPace; ctx.textAlign = 'right'; ctx.fillText(fmtPace(pv), pad.l - 6, y);
      const hv = hrMax - ((hrMax - hrMin) / 4) * i;
      ctx.fillStyle = cHr; ctx.textAlign = 'left'; ctx.fillText(String(Math.round(hv)), w - pad.r + 6, y);
    }

    tel.splits.filter(s => s.dist_m > 300).forEach(sp => {
      const x1 = xK(sp.km - 1) + 1.5, x2 = xK(Math.min(maxKm, sp.km)) - 1.5, y = yP(sp.pace);
      ctx.fillStyle = cPace; ctx.globalAlpha = 0.14;
      ctx.fillRect(x1, y, Math.max(2, x2 - x1), pad.t + ch - y);
      ctx.globalAlpha = 1;
    });

    // LTTB-simplified per-second pace line (user-tunable point count & optional pre-smoothing)
    const rawMode = Boolean(state.inspLttbRaw);
    const targetPts = rawMode ? 1e9 : Math.max(80, Math.min(2000, Number(state.inspLttbPts) || 450));
    const smoothSec = useSec ? (Number(state.inspPaceSmooth) || 0) : 0;
    const rawPacePairs = [];
    for (let i = 0; i < series.length; i++) {
      const pv = getPace(series[i]);
      if (pv != null && pv > 150 && pv < 550) rawPacePairs.push([getKm(series[i]), pv]);
    }
    const paceInput = smoothSec > 1 ? smoothPairs(rawPacePairs, smoothSec) : rawPacePairs;
    const pacePts = rawMode ? paceInput : getLttbCached(tel, `pace_s${smoothSec}`, paceInput, targetPts);
    ctx.strokeStyle = cPace; ctx.lineWidth = 1.8; ctx.lineJoin = 'round'; ctx.beginPath();
    for (let i = 0; i < pacePts.length; i++) {
      const x = xK(pacePts[i][0]), y = yP(pacePts[i][1]);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // LTTB-simplified per-second HR line
    const rawHrPairs = [];
    for (let i = 0; i < series.length; i++) {
      const hv = getHr(series[i]);
      if (hv && hv >= 50) rawHrPairs.push([getKm(series[i]), hv]);
    }
    const hrPts = rawMode ? rawHrPairs : getLttbCached(tel, 'hr', rawHrPairs, targetPts);
    ctx.strokeStyle = cHr; ctx.lineWidth = 2; ctx.lineJoin = 'round'; ctx.beginPath();
    for (let i = 0; i < hrPts.length; i++) {
      const x = xK(hrPts[i][0]), y = yH(hrPts[i][1]);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();

    if (state.hoverInsp >= 0 && state.hoverInsp < series.length) {
      const pt = series[state.hoverInsp], x = xK(getKm(pt));
      drawCrosshair(ctx, x, pad.t, ch, muted);
      const pv = getPace(pt), hv = getHr(pt);
      if (pv != null) { ctx.fillStyle = cPace; ctx.beginPath(); ctx.arc(x, yP(pv), 4, 0, Math.PI * 2); ctx.fill(); }
      if (hv) { ctx.fillStyle = cHr; ctx.beginPath(); ctx.arc(x, yH(hv), 4, 0, Math.PI * 2); ctx.fill(); }
    }

    ctx.fillStyle = muted; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    const stepK = maxKm > 15 ? 3 : (maxKm > 8 ? 2 : 1);
    for (let k = 0; k <= Math.floor(maxKm); k += stepK) ctx.fillText(`${k}k`, xK(k), pad.t + ch + 8);
    const modeTag = rawMode ? `Raw ${pacePts.length}/${hrPts.length}` : `LTTB ${pacePts.length}/${hrPts.length}`;
    const smTag = smoothSec > 1 ? ` · ${smoothSec}s smooth` : '';
    $('#insp-legend').innerHTML = `<span><span style="color:var(--accent)">■</span> Pace (faster ↑${smTag}) · <span style="color:var(--rose)">■</span> HR (bpm) · Bars = 1 km splits</span><span>${series.length.toLocaleString()} pts → ${modeTag} · Hover for exact 1s readout</span>`;
  } else if (tel.mode === 'indoor_hr') {
    const pad = { l: 44, r: 16, t: 18, b: 30 };
    const cw = w - pad.l - pad.r, ch = h - pad.t - pad.b;
    const useSec = Array.isArray(tel.hr_sec_series) && tel.hr_sec_series.length >= 10;
    const pts = useSec ? tel.hr_sec_series : (tel.hr_series || []).map(p => [p[0] * 60, p[1]]);
    if (!pts.length) return;

    const maxSec = Math.max(60, pts[pts.length - 1][0]);
    const hrs = pts.map(p => p[1]);
    const hrMin = Math.max(60, Math.floor((Math.min(...hrs) - 6) / 10) * 10);
    const hrMax = Math.min(210, Math.ceil((Math.max(...hrs) + 8) / 10) * 10);
    const xS = s => pad.l + (s / maxSec) * cw;
    const yH = hr => pad.t + (1 - (hr - hrMin) / Math.max(10, hrMax - hrMin)) * ch;

    ctx.font = '11px ui-monospace, monospace'; ctx.textBaseline = 'middle';
    const stepH = (hrMax - hrMin) > 70 ? 20 : 15;
    for (let v = Math.ceil(hrMin / stepH) * stepH; v <= hrMax; v += stepH) {
      const y = yH(v);
      ctx.strokeStyle = gridCol; ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(w - pad.r, y); ctx.stroke();
      ctx.fillStyle = muted; ctx.textAlign = 'right'; ctx.fillText(String(v), pad.l - 6, y);
    }

    // Z1/Z2 band (125-135 bpm)
    if (135 <= hrMax && 125 >= hrMin) {
      ctx.fillStyle = cEm; ctx.globalAlpha = 0.10;
      ctx.fillRect(pad.l, yH(135), cw, yH(125) - yH(135));
      ctx.globalAlpha = 1;
    }

    const rawMode = Boolean(state.inspLttbRaw);
    const hrTarget = rawMode ? 1e9 : Math.max(80, Math.min(2000, Number(state.inspLttbPts) || 450));
    const drawPts = rawMode ? pts : getLttbCached(tel, 'indoor_hr', pts, hrTarget);

    // Subtle area fill under LTTB HR curve
    ctx.beginPath();
    drawPts.forEach((pt, i) => { const x = xS(pt[0]), y = yH(pt[1]); if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
    ctx.lineTo(xS(drawPts[drawPts.length - 1][0]), pad.t + ch);
    ctx.lineTo(xS(drawPts[0][0]), pad.t + ch);
    ctx.closePath();
    ctx.fillStyle = cHr; ctx.globalAlpha = 0.08; ctx.fill(); ctx.globalAlpha = 1;

    // LTTB HR stroke
    ctx.strokeStyle = cHr; ctx.lineWidth = 2; ctx.lineJoin = 'round'; ctx.beginPath();
    drawPts.forEach((pt, i) => { const x = xS(pt[0]), y = yH(pt[1]); if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
    ctx.stroke();

    if (state.hoverInsp >= 0 && state.hoverInsp < pts.length) {
      const pt = pts[state.hoverInsp], x = xS(pt[0]);
      drawCrosshair(ctx, x, pad.t, ch, muted);
      ctx.fillStyle = cHr; ctx.beginPath(); ctx.arc(x, yH(pt[1]), 4.5, 0, Math.PI * 2); ctx.fill();
    }

    ctx.fillStyle = muted; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    const maxM = maxSec / 60;
    const stepM = Math.max(5, Math.round(maxM / 7 / 5) * 5);
    for (let m = 0; m <= maxM; m += stepM) ctx.fillText(`${m}:00`, xS(m * 60), pad.t + ch + 8);
    const modeTag = rawMode ? `Raw ${drawPts.length}` : `LTTB ${drawPts.length}`;
    $('#insp-legend').innerHTML = `<span><span style="color:var(--rose)">■</span> HR (bpm) · <span style="color:var(--emerald)">■</span> 125–135 bpm Z1/Z2 zone</span><span>${pts.length.toLocaleString()} samples → ${modeTag} · Hover for exact MM:SS</span>`;
  } else if (tel.mode === 'bike_map') {
    const allPts = tel.legs.flatMap(l => l.pts);
    if (!allPts.length) return;
    const minLat = Math.min(...allPts.map(p => p[0])), maxLat = Math.max(...allPts.map(p => p[0]));
    const minLon = Math.min(...allPts.map(p => p[1])), maxLon = Math.max(...allPts.map(p => p[1]));
    const cosLat = Math.cos(((minLat + maxLat) / 2) * Math.PI / 180);
    const pad = 20, spanX = (maxLon - minLon) * cosLat || 0.01, spanY = (maxLat - minLat) || 0.01;
    const scale = Math.min((w - pad * 2) / spanX, (h - pad * 2) / spanY);
    const ox = pad + ((w - pad * 2) - spanX * scale) / 2;
    const oy = pad + ((h - pad * 2) - spanY * scale) / 2;
    const proj = (lat, lon) => [ox + (lon - minLon) * cosLat * scale, oy + (maxLat - lat) * scale];

    tel.legs.forEach(leg => {
      ctx.lineCap = 'round'; ctx.lineWidth = 3;
      for (let i = 1; i < leg.pts.length; i++) {
        const a = leg.pts[i - 1], b = leg.pts[i], hr = (a[2] + b[2]) / 2;
        ctx.strokeStyle = hr < 105 ? cPace : (hr < 125 ? cEm : (hr < 140 ? cAmb : cHr));
        const [x1, y1] = proj(a[0], a[1]), [x2, y2] = proj(b[0], b[1]);
        ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
      }
    });
    $('#insp-legend').innerHTML = `<span>HR Map: Blue &lt;105 · Green 105–124 · Amber 125–139 · Red 140+ bpm</span><span>${tel.legs.length} legs plotted</span>`;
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

export function drawCadenceChart() {
  const data = state.cadenceData;
  const canvas = $('#chart-cadence');
  if (!data || !data.series?.length || !canvas || $('#insp-cadence-card').classList.contains('hidden')) return;
  const { ctx, w, h } = setupCanvas(canvas, 185);
  const pts = data.series;
  const pad = { l: 44, r: 44, t: 16, b: 26 };
  const cw = w - pad.l - pad.r, ch = h - pad.t - pad.b;

  const spms = pts.map(p => p.spm).filter(v => v >= 110);
  const strides = pts.map(p => p.stride_m).filter(v => v != null);
  const sMin = spms.length ? Math.max(100, Math.floor((Math.min(...spms) - 10) / 5) * 5) : 140;
  const sMax = spms.length ? Math.min(220, Math.ceil((Math.max(...spms) + 8) / 5) * 5) : 200;
  const lMin = strides.length ? Math.max(0.6, Math.floor((Math.min(...strides) - 0.1) * 10) / 10) : 0.8;
  const lMax = strides.length ? Math.min(1.8, Math.ceil((Math.max(...strides) + 0.1) * 10) / 10) : 1.4;
  const maxM = Math.max(1, pts[pts.length - 1].min);

  const xM = m => pad.l + (m / maxM) * cw;
  const yS = v => pad.t + (1 - (Math.min(Math.max(v, sMin), sMax) - sMin) / Math.max(1, sMax - sMin)) * ch;
  const yL = v => pad.t + (1 - (Math.min(Math.max(v, lMin), lMax) - lMin) / Math.max(0.1, lMax - lMin)) * ch;

  const gridCol = css('--border', 'rgba(148,163,184,0.16)');
  const muted = css('--muted', '#94a3b8');
  const cCad = css('--violet', '#a78bfa');
  const cStr = css('--emerald', '#10b981');

  ctx.font = '10.5px ui-monospace, monospace'; ctx.textBaseline = 'middle';
  for (let i = 0; i <= 3; i++) {
    const f = i / 3, y = pad.t + (1 - f) * ch;
    ctx.strokeStyle = gridCol; ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(w - pad.r, y); ctx.stroke();
    ctx.fillStyle = cCad; ctx.textAlign = 'right'; ctx.fillText(String(Math.round(sMin + f * (sMax - sMin))), pad.l - 6, y);
    if (strides.length) {
      ctx.fillStyle = cStr; ctx.textAlign = 'left'; ctx.fillText((lMin + f * (lMax - lMin)).toFixed(2), w - pad.r + 6, y);
    }
  }

  ctx.strokeStyle = cCad; ctx.lineWidth = 2.1; ctx.beginPath();
  let started = false;
  pts.forEach(p => {
    if (p.spm < 100) { started = false; return; }
    const x = xM(p.min), y = yS(p.spm);
    if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
  });
  ctx.stroke();

  if (strides.length) {
    ctx.strokeStyle = cStr; ctx.lineWidth = 1.7; ctx.setLineDash([4, 3]); ctx.beginPath();
    started = false;
    pts.forEach(p => {
      if (p.stride_m == null) { started = false; return; }
      const x = xM(p.min), y = yL(p.stride_m);
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    });
    ctx.stroke(); ctx.setLineDash([]);
  }

  if (state.hoverCadence >= 0 && state.hoverCadence < pts.length) {
    const p = pts[state.hoverCadence], x = xM(p.min);
    ctx.strokeStyle = muted; ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(x, pad.t); ctx.lineTo(x, pad.t + ch); ctx.stroke();
    ctx.setLineDash([]);
    if (p.spm >= 100) { ctx.fillStyle = cCad; ctx.beginPath(); ctx.arc(x, yS(p.spm), 4, 0, Math.PI * 2); ctx.fill(); }
    if (p.stride_m != null) { ctx.fillStyle = cStr; ctx.beginPath(); ctx.arc(x, yL(p.stride_m), 4, 0, Math.PI * 2); ctx.fill(); }
  }

  ctx.fillStyle = muted; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  const stepM = Math.max(5, Math.round(maxM / 7 / 5) * 5);
  for (let m = 0; m <= maxM; m += stepM) ctx.fillText(`${m}m`, xM(m), pad.t + ch + 7);
}

export function bindInspectorEvents(switchViewFn, reloadAllFn) {
  onSwitchView = switchViewFn;
  onReloadAll = reloadAllFn;

  $('#insp-picker').addEventListener('change', e => openInspector(e.target.value));
  $('#btn-share-ig')?.addEventListener('click', () => openShareStudio(currentInspectedWorkout, state.telemetry));

  $('#chart-insp').addEventListener('mousemove', e => {
    const tel = state.telemetry, tip = $('#tip-insp');
    if (!tel) return;
    const rect = e.target.getBoundingClientRect(), mx = e.clientX - rect.left;
    const ctrlBar = $('#insp-chart-controls');
  const smoothWrap = $('#insp-smooth-wrap');
  if (ctrlBar) ctrlBar.style.display = tel.mode === 'bike_map' ? 'none' : 'flex';
  if (smoothWrap) smoothWrap.style.display = tel.mode === 'gps_run' ? 'flex' : 'none';

  if (tel.mode === 'gps_run') {
      const useSec = Array.isArray(tel.sec_series) && tel.sec_series.length >= 10;
      const series = useSec ? tel.sec_series : (tel.series || []);
      if (!series.length) return;
      const getKm = pt => useSec ? pt[1] : pt[0];
      const maxKm = Math.max(1, tel.summary.distance_km, getKm(series[series.length - 1]));
      const targetKm = ((mx - 46) / (rect.width - 88)) * maxKm;
      const best = nearestByKey(series, getKm, targetKm);
      if (best >= 0) {
        state.hoverInsp = best;
        const pt = series[best];
        const timeHdr = useSec ? `${fmtTime(pt[0])} · KM ${pt[1].toFixed(2)}` : `KM ${pt[0].toFixed(2)}`;
        const pv = useSec ? pt[2] : pt[1];
        const hv = useSec ? pt[3] : pt[2];
        tip.innerHTML = `<div style="font-weight:700">${timeHdr}</div><div>Pace: ${pv != null ? fmtPace(pv) + '/km' : '—'}</div><div>HR: ${hv ? Math.round(hv) + ' bpm' : '—'}</div>`;
        tip.classList.remove('hidden');
        tip.style.left = Math.min(rect.width - 175, Math.max(8, mx + 12)) + 'px';
        tip.style.top = '14px';
        drawInspectorChart();
      }
    } else if (tel.mode === 'indoor_hr') {
      const useSec = Array.isArray(tel.hr_sec_series) && tel.hr_sec_series.length >= 10;
      const pts = useSec ? tel.hr_sec_series : (tel.hr_series || []).map(p => [p[0] * 60, p[1]]);
      if (!pts.length) return;
      const maxSec = Math.max(60, pts[pts.length - 1][0]);
      const targetS = ((mx - 44) / (rect.width - 60)) * maxSec;
      const best = nearestByKey(pts, p => p[0], targetS);
      if (best >= 0) {
        state.hoverInsp = best;
        const pt = pts[best];
        tip.innerHTML = `<div style="font-weight:700">${fmtTime(pt[0])}</div><div>HR: ${Math.round(pt[1])} bpm</div>`;
        tip.classList.remove('hidden');
        tip.style.left = Math.min(rect.width - 135, Math.max(8, mx + 12)) + 'px';
        tip.style.top = '14px';
        drawInspectorChart();
      }
    }
  });
  $('#chart-insp').addEventListener('mouseleave', () => { state.hoverInsp = -1; $('#tip-insp').classList.add('hidden'); drawInspectorChart(); });

  $('#chart-cadence').addEventListener('mousemove', e => {
    const pts = state.cadenceData?.series || [];
    if (!pts.length) return;
    const rect = e.target.getBoundingClientRect(), mx = e.clientX - rect.left;
    const maxM = Math.max(1, pts[pts.length - 1].min);
    const targetM = ((mx - 44) / (rect.width - 88)) * maxM;
    let best = -1, bd = 999;
    pts.forEach((p, i) => { const d = Math.abs(p.min - targetM); if (d < bd) { bd = d; best = i; } });
    const tip = $('#tip-cadence');
    if (best >= 0) {
      state.hoverCadence = best;
      const p = pts[best];
      tip.innerHTML = `<div style="font-weight:700">Min ${p.min}</div><div>Cadence: ${p.spm} spm</div><div>Stride: ${p.stride_m != null ? p.stride_m.toFixed(2) + ' m' : '—'} · ${p.dist_m} m</div>`;
      tip.classList.remove('hidden');
      tip.style.left = Math.min(rect.width - 175, Math.max(8, mx + 12)) + 'px';
      tip.style.top = '10px';
      drawCadenceChart();
    }
  });
  $('#chart-cadence').addEventListener('mouseleave', () => { state.hoverCadence = -1; $('#tip-cadence').classList.add('hidden'); drawCadenceChart(); });

  $('#btn-send-flyover')?.addEventListener('click', sendCurrentWorkoutToFlyover);

  $('#btn-save-edit').addEventListener('click', async () => {
    if (!state.selectedStartTime) return;
    await api('/api/workout', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        start_time: state.selectedStartTime,
        type: $('#edit-type').value,
        weather: $('#edit-weather').value.trim(),
        notes: $('#edit-notes').value.trim(),
      }),
    });
    toast('Saved workout notes & weather');
    await onReloadAll();
    openInspector(state.selectedStartTime);
  });

  $('#btn-delete-workout').addEventListener('click', async () => {
    if (!state.selectedStartTime) return;
    if (!confirm('Remove this workout from the tracker view?')) return;
    await api(`/api/workout?start_time=${encodeURIComponent(state.selectedStartTime)}`, { method: 'DELETE' });
    state.selectedStartTime = null;
    toast('Workout removed');
    await onReloadAll();
    onSwitchView('dashboard');
  });

  // LTTB point budget, Raw toggle & Pace pre-smoothing controls
  const lttbSlider = $('#insp-lttb-slider');
  const lttbVal = $('#insp-lttb-val');
  const lttbRaw = $('#insp-lttb-raw');
  const syncLttbUI = () => {
    if (lttbSlider) {
      lttbSlider.value = String(state.inspLttbPts || 450);
      lttbSlider.disabled = Boolean(state.inspLttbRaw);
    }
    if (lttbVal) lttbVal.textContent = state.inspLttbRaw ? 'ALL' : String(state.inspLttbPts || 450);
    if (lttbRaw) lttbRaw.checked = Boolean(state.inspLttbRaw);
    $$('#insp-smooth-pills .pill').forEach(p => p.classList.toggle('active', Number(p.dataset.val) === Number(state.inspPaceSmooth || 0)));
  };
  syncLttbUI();

  lttbSlider?.addEventListener('input', () => {
    state.inspLttbPts = Number(lttbSlider.value);
    localStorage.setItem('runlab-lttb-pts', String(state.inspLttbPts));
    syncLttbUI();
    drawInspectorChart();
  });
  lttbRaw?.addEventListener('change', () => {
    state.inspLttbRaw = lttbRaw.checked;
    localStorage.setItem('runlab-lttb-raw', state.inspLttbRaw ? '1' : '0');
    syncLttbUI();
    drawInspectorChart();
  });
  $('#insp-smooth-pills')?.addEventListener('click', e => {
    const p = e.target.closest('.pill');
    if (!p) return;
    state.inspPaceSmooth = Number(p.dataset.val || 0);
    localStorage.setItem('runlab-pace-smooth', String(state.inspPaceSmooth));
    syncLttbUI();
    drawInspectorChart();
  });
}
