// Dashboard training charts: Weekly Load, EF_HRR Aerobic Efficiency trend, and Running Form & Biomechanics.

import { $, $$, addDaysISO, css, efVal, fmtPace, localISODate, state, typeInfo, weekStartISO } from '../state.js';
import { placeTooltip, setupCanvas } from '../charts.js';

const FORM_META = {
  cadence_spm: { label: 'Cadence', unit: 'spm', color: '--violet' },
  stride_m: { label: 'Stride Length', unit: 'm', color: '--emerald' },
  vo_mm: { label: 'Vert. Oscillation', unit: 'cm', scale: v => v / 10, color: '--accent' },
  vert_ratio_pct: { label: 'Vert. Ratio', unit: '%', color: '--amber' },
  gct_ms: { label: 'Ground Contact', unit: 'ms', color: '--rose' },
  run_vo2max: { label: 'Run VO2max', unit: '', color: '--emerald' },
};

export function renderTrainingPanels() {
  drawWeeklyChart();
  drawEfChart();
  renderFormPanel();
}

export function redrawTrainingCharts() {
  drawWeeklyChart();
  drawEfChart();
  drawFormChart();
}

const WEEKLY_WINDOW_WEEKS = 12;

function getWeeklyBuckets() {
  // Rolling window: the current Monday-week plus the previous 11 (no hardcoded start date).
  const cutoff = addDaysISO(weekStartISO(localISODate()), -7 * (WEEKLY_WINDOW_WEEKS - 1));
  const map = new Map();
  state.workouts.filter(w => w.date >= cutoff).forEach(w => {
    const wk = weekStartISO(w.date);
    if (!map.has(wk)) map.set(wk, { wk, easyH: 0, qualH: 0, crossH: 0, easyKm: 0, qualKm: 0, runs: 0, all: 0 });
    const b = map.get(wk);
    const hrs = (w.active_time_s || 0) / 3600;
    const km = w.distance_km || 0;
    b.all += 1;
    if (w.type?.startsWith('cross_')) {
      b.crossH += hrs;
    } else if (['tempo_threshold', 'intervals', 'hm_race'].includes(w.type) || (w.type === 'long_run' && (w.avg_pace_s || 999) < 268)) {
      b.qualH += hrs; b.qualKm += km; b.runs += 1;
    } else {
      b.easyH += hrs; b.easyKm += km; b.runs += 1;
    }
  });
  return Array.from(map.values()).sort((a, b) => a.wk.localeCompare(b.wk));
}

export function drawWeeklyChart() {
  const canvas = $('#chart-weekly');
  if (!canvas) return;
  const { ctx, w, h } = setupCanvas(canvas, 230);
  const weeks = getWeeklyBuckets();
  if (!weeks.length) return;

  const pad = { l: 42, r: 16, t: 22, b: 36 };
  const cw = w - pad.l - pad.r, ch = h - pad.t - pad.b;
  const isH = state.loadMode === 'hours';
  const maxV = isH
    ? Math.max(4, Math.ceil(Math.max(...weeks.map(b => b.easyH + b.qualH + b.crossH)) + 0.6))
    : Math.max(30, Math.ceil(Math.max(...weeks.map(b => b.easyKm + b.qualKm)) / 10) * 10 + 5);

  const yV = v => pad.t + (1 - v / maxV) * ch;
  const gridCol = css('--border', 'rgba(148,163,184,0.16)');
  const muted = css('--muted', '#94a3b8');
  const fg = css('--fg', '#f1f5f9');
  const cEasy = css('--accent', '#38bdf8');
  const cQual = css('--amber', '#f59e0b');
  const cCross = css('--violet', '#a78bfa');

  ctx.font = '11px ui-monospace, monospace'; ctx.textBaseline = 'middle';
  for (let i = 0; i <= 4; i++) {
    const val = (maxV / 4) * i, y = yV(val);
    ctx.strokeStyle = gridCol; ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(w - pad.r, y); ctx.stroke();
    ctx.fillStyle = muted; ctx.textAlign = 'right';
    ctx.fillText(isH ? `${val.toFixed(1)}h` : `${Math.round(val)}k`, pad.l - 6, y);
  }

  const slot = cw / weeks.length;
  const bw = Math.min(48, slot * 0.52);
  weeks.forEach((b, i) => {
    const cx = pad.l + slot * (i + 0.5), base = pad.t + ch;
    let curY = base;
    const stacks = isH ? [[b.easyH, cEasy], [b.crossH, cCross], [b.qualH, cQual]] : [[b.easyKm, cEasy], [b.qualKm, cQual]];
    ctx.globalAlpha = state.hoverWeekly === i ? 1 : 0.85;
    stacks.forEach(([val, col]) => {
      if (val <= 0) return;
      const sh = (val / maxV) * ch;
      ctx.fillStyle = col; ctx.fillRect(cx - bw / 2, curY - sh, bw, sh);
      curY -= sh;
    });
    ctx.globalAlpha = 1;

    const tot = isH ? (b.easyH + b.crossH + b.qualH) : (b.easyKm + b.qualKm);
    ctx.fillStyle = fg; ctx.font = '600 11px ui-monospace, monospace'; ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
    ctx.fillText(isH ? `${tot.toFixed(1)}h` : `${tot.toFixed(1)}k`, cx, curY - 4);
    ctx.fillStyle = muted; ctx.font = '10.5px system-ui, sans-serif'; ctx.textBaseline = 'top';
    ctx.fillText(b.wk.slice(5), cx, base + 7);
    ctx.font = '10px ui-monospace, monospace'; ctx.fillText(`${b.all}x`, cx, base + 20);
  });
}

function getEfPoints() {
  return state.workouts
    .filter(w => {
      const v = efVal(w);
      if (!v || w.is_treadmill || w.type?.startsWith('cross_') || w.type === 'warmup' || w.type === 'walk') return false;
      if (state.efFilter === 'tempo') return ['tempo_threshold', 'intervals'].includes(w.type);
      if (state.efFilter === 'easy') return w.type === 'easy_aerobic';
      if (state.efFilter === 'long') return ['long_run', 'progression_long', 'hm_race'].includes(w.type);
      return true;
    })
    .slice()
    .sort((a, b) => a.start_time.localeCompare(b.start_time));
}

export function drawEfChart() {
  const canvas = $('#chart-ef');
  if (!canvas) return;
  const { ctx, w, h } = setupCanvas(canvas, 230);
  const pts = getEfPoints();
  if (!pts.length) return;

  const pad = { l: 44, r: 16, t: 20, b: 36 };
  const cw = w - pad.l - pad.r, ch = h - pad.t - pad.b;
  const vals = pts.map(efVal);
  const minV = Math.floor((Math.min(...vals) - 0.06) * 20) / 20;
  const maxV = Math.ceil((Math.max(...vals) + 0.06) * 20) / 20;

  const xI = i => pad.l + (pts.length === 1 ? cw / 2 : (i / (pts.length - 1)) * cw);
  const yV = v => pad.t + (1 - (v - minV) / (maxV - minV)) * ch;

  const gridCol = css('--border', 'rgba(148,163,184,0.16)');
  const muted = css('--muted', '#94a3b8');

  ctx.font = '11px ui-monospace, monospace'; ctx.textBaseline = 'middle';
  for (let i = 0; i <= 4; i++) {
    const val = minV + ((maxV - minV) / 4) * i, y = yV(val);
    ctx.strokeStyle = gridCol; ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(w - pad.r, y); ctx.stroke();
    ctx.fillStyle = muted; ctx.textAlign = 'right'; ctx.fillText(val.toFixed(2), pad.l - 6, y);
  }

  ctx.strokeStyle = css('--accent', '#38bdf8'); ctx.lineWidth = 2; ctx.beginPath();
  pts.forEach((p, i) => { const x = xI(i), y = yV(efVal(p)); if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
  ctx.stroke();

  pts.forEach((p, i) => {
    const x = xI(i), y = yV(efVal(p));
    ctx.fillStyle = css(typeInfo(p.type).color, '#38bdf8');
    ctx.beginPath(); ctx.arc(x, y, state.hoverEf === i ? 6.5 : 4.5, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = css('--surface', '#121826'); ctx.lineWidth = 1.5; ctx.stroke();
    if (pts.length <= 10 || i === 0 || i === pts.length - 1 || i % Math.ceil(pts.length / 7) === 0) {
      ctx.fillStyle = muted; ctx.font = '10px ui-monospace, monospace'; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
      ctx.fillText(p.date.slice(5), x, pad.t + ch + 8);
    }
  });
}

function getFormPoints() {
  return (state.analytics?.form_series || []).filter(p => p[state.formMetric] != null);
}

function renderFormPanel() {
  const series = state.analytics?.form_series || [];
  const chipsEl = $('#form-chips');
  if (!series.length) {
    chipsEl.innerHTML = `<div class="muted" style="font-size:12px">Click <strong>Sync Health</strong> to load watch cadence, vertical oscillation, GCT &amp; stride trends.</div>`;
    setupCanvas($('#chart-form'), 190);
    return;
  }
  const avg = xs => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
  const easyCad = avg(series.filter(p => p.type === 'easy_aerobic' && p.cadence_spm && p.vo_mm != null).map(p => p.cadence_spm));
  const qualCad = avg(series.filter(p => ['tempo_threshold', 'long_run', 'progression_long', 'hm_race', 'intervals'].includes(p.type) && p.cadence_spm).map(p => p.cadence_spm));
  const latestFull = [...series].reverse().find(p => p.vo_mm != null) || series[series.length - 1];
  const latestVo2 = [...series].reverse().find(p => p.run_vo2max != null);

  const chips = [
    ['Easy Cadence', easyCad != null ? `${Math.round(easyCad)} spm` : '—', 'outdoor'],
    ['Tempo/21K Cadence', qualCad != null ? `${Math.round(qualCad)} spm` : '—', 'fast'],
    ['Latest Stride', latestFull.stride_m != null ? `${latestFull.stride_m.toFixed(2)} m` : '—', latestFull.date.slice(5)],
    ['Vert. Osc.', latestFull.vo_mm != null ? `${(latestFull.vo_mm / 10).toFixed(1)} cm` : '—', latestFull.vert_ratio_pct != null ? `${latestFull.vert_ratio_pct.toFixed(1)}% ratio` : ''],
    ['GCT (Wrist)', latestFull.gct_ms != null ? `${latestFull.gct_ms} ms` : '—', `${series.length} runs`],
  ];
  if (latestVo2) {
    const peakVo2 = Math.max(...series.filter(p => p.run_vo2max != null).map(p => p.run_vo2max));
    chips.push(['Run VO2max', `${latestVo2.run_vo2max.toFixed(1)}`, `peak ${peakVo2.toFixed(1)}`]);
  }
  chipsEl.innerHTML = chips.map(([l, v, sub]) =>
    `<div class="bio-chip"><span class="muted">${l}</span><strong>${v}</strong>${sub ? ` <span class="muted">(${sub})</span>` : ''}</div>`
  ).join('');
  drawFormChart();
}

export function drawFormChart() {
  const canvas = $('#chart-form');
  if (!canvas) return;
  const { ctx, w, h } = setupCanvas(canvas, 190);
  const pts = getFormPoints();
  if (!pts.length) return;

  const meta = FORM_META[state.formMetric] || FORM_META.cadence_spm;
  const valOf = p => meta.scale ? meta.scale(p[state.formMetric]) : p[state.formMetric];
  const vals = pts.map(valOf);
  const span = Math.max(0.1, Math.max(...vals) - Math.min(...vals));
  const minV = Math.min(...vals) - span * 0.22;
  const maxV = Math.max(...vals) + span * 0.22;

  const pad = { l: 46, r: 16, t: 16, b: 30 };
  const cw = w - pad.l - pad.r, ch = h - pad.t - pad.b;
  const xI = i => pad.l + (pts.length === 1 ? cw / 2 : (i / (pts.length - 1)) * cw);
  const yV = v => pad.t + (1 - (v - minV) / Math.max(0.001, maxV - minV)) * ch;

  const gridCol = css('--border', 'rgba(148,163,184,0.16)');
  const muted = css('--muted', '#94a3b8');
  const lineCol = css(meta.color, '#a78bfa');

  ctx.font = '10.5px ui-monospace, monospace'; ctx.textBaseline = 'middle';
  for (let i = 0; i <= 3; i++) {
    const v = minV + ((maxV - minV) / 3) * i, y = yV(v);
    ctx.strokeStyle = gridCol; ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(w - pad.r, y); ctx.stroke();
    ctx.fillStyle = muted; ctx.textAlign = 'right';
    const lbl = state.formMetric === 'stride_m' ? v.toFixed(2) : (['vo_mm', 'vert_ratio_pct', 'run_vo2max'].includes(state.formMetric) ? v.toFixed(1) : String(Math.round(v)));
    ctx.fillText(lbl, pad.l - 6, y);
  }

  const meanV = vals.reduce((a, b) => a + b, 0) / vals.length;
  ctx.strokeStyle = lineCol; ctx.globalAlpha = 0.35; ctx.setLineDash([4, 4]);
  ctx.beginPath(); ctx.moveTo(pad.l, yV(meanV)); ctx.lineTo(w - pad.r, yV(meanV)); ctx.stroke();
  ctx.setLineDash([]); ctx.globalAlpha = 1;

  ctx.strokeStyle = lineCol; ctx.lineWidth = 2; ctx.beginPath();
  pts.forEach((p, i) => { const x = xI(i), y = yV(valOf(p)); if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
  ctx.stroke();

  pts.forEach((p, i) => {
    const x = xI(i), y = yV(valOf(p));
    ctx.fillStyle = css(typeInfo(p.type).color, lineCol);
    ctx.beginPath(); ctx.arc(x, y, state.hoverForm === i ? 6.5 : 4.5, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = css('--surface', '#121826'); ctx.lineWidth = 1.5; ctx.stroke();
    if (pts.length <= 10 || i === 0 || i === pts.length - 1 || i % Math.ceil(pts.length / 7) === 0) {
      ctx.fillStyle = muted; ctx.font = '10px ui-monospace, monospace'; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
      ctx.fillText(p.date.slice(5), x, pad.t + ch + 7);
    }
  });
}

export function bindTrainingEvents(onInspectWorkout, onTableRefresh) {
  $('#load-mode-pills')?.addEventListener('click', e => {
    const p = e.target.closest('.pill');
    if (!p) return;
    state.loadMode = p.dataset.mode;
    $$('#load-mode-pills .pill').forEach(x => x.classList.toggle('active', x === p));
    drawWeeklyChart();
  });

  $('#ef-filter-pills')?.addEventListener('click', e => {
    const p = e.target.closest('.pill');
    if (!p) return;
    if (p.dataset.heat === 'toggle') {
      state.heatAdj = !state.heatAdj;
      p.classList.toggle('active', state.heatAdj);
      drawEfChart();
      onTableRefresh();
      return;
    }
    state.efFilter = p.dataset.filter;
    $$('#ef-filter-pills .pill[data-filter]').forEach(x => x.classList.toggle('active', x === p));
    drawEfChart();
  });

  $('#form-metric-pills')?.addEventListener('click', e => {
    const p = e.target.closest('.pill');
    if (!p) return;
    state.formMetric = p.dataset.metric;
    $$('#form-metric-pills .pill').forEach(x => x.classList.toggle('active', x === p));
    drawFormChart();
  });

  $('#chart-weekly')?.addEventListener('mousemove', e => {
    const weeks = getWeeklyBuckets();
    const rect = e.target.getBoundingClientRect(), mx = e.clientX - rect.left;
    const idx = Math.floor(((mx - 42) / (rect.width - 58)) * weeks.length);
    const tip = $('#tip-weekly');
    if (idx >= 0 && idx < weeks.length) {
      state.hoverWeekly = idx;
      const b = weeks[idx];
      placeTooltip(tip, `<div style="font-weight:700">Week of ${b.wk}</div><div>Run: ${(b.easyKm + b.qualKm).toFixed(1)} km (${b.runs}x)</div><div>Easy ${b.easyH.toFixed(1)}h · Qual ${b.qualH.toFixed(1)}h · Cross ${b.crossH.toFixed(1)}h</div>`, mx, rect.width, 210, 12);
      drawWeeklyChart();
    } else {
      state.hoverWeekly = -1; tip.classList.add('hidden'); drawWeeklyChart();
    }
  });
  $('#chart-weekly')?.addEventListener('mouseleave', () => { state.hoverWeekly = -1; $('#tip-weekly').classList.add('hidden'); drawWeeklyChart(); });

  $('#chart-ef')?.addEventListener('mousemove', e => {
    const pts = getEfPoints();
    if (!pts.length) return;
    const rect = e.target.getBoundingClientRect(), mx = e.clientX - rect.left;
    const idx = pts.length === 1 ? 0 : Math.round(((mx - 44) / (rect.width - 60)) * (pts.length - 1));
    if (idx >= 0 && idx < pts.length) {
      state.hoverEf = idx;
      const p = pts[idx];
      const vo2Tag = p.run_vo2max != null ? ` · Run VO2 ${p.run_vo2max.toFixed(1)}` : '';
      placeTooltip($('#tip-ef'), `<div style="font-weight:700">${p.date} · ${typeInfo(p.type).label}</div><div>EF_HRR ${efVal(p).toFixed(3)} · ${fmtPace(p.avg_pace_s)}/km @ ${p.avg_hr} bpm${vo2Tag}</div><div>${p.weather || '—'}</div>`, mx, rect.width, 235, 12);
      drawEfChart();
    }
  });
  $('#chart-ef')?.addEventListener('click', () => {
    const pts = getEfPoints();
    if (state.hoverEf >= 0 && state.hoverEf < pts.length) onInspectWorkout(pts[state.hoverEf].start_time);
  });
  $('#chart-ef')?.addEventListener('mouseleave', () => { state.hoverEf = -1; $('#tip-ef').classList.add('hidden'); drawEfChart(); });

  $('#chart-form')?.addEventListener('mousemove', e => {
    const pts = getFormPoints();
    if (!pts.length) return;
    const rect = e.target.getBoundingClientRect(), mx = e.clientX - rect.left;
    const idx = pts.length === 1 ? 0 : Math.round(((mx - 46) / (rect.width - 62)) * (pts.length - 1));
    if (idx >= 0 && idx < pts.length) {
      state.hoverForm = idx;
      const p = pts[idx];
      const voStr = p.vo_mm != null ? `${(p.vo_mm / 10).toFixed(1)} cm` : '—';
      const vrStr = p.vert_ratio_pct != null ? `${p.vert_ratio_pct.toFixed(2)}%` : '—';
      const gctStr = p.gct_ms != null ? `${p.gct_ms} ms` : '—';
      const stStr = p.stride_m != null ? `${p.stride_m.toFixed(2)} m` : '—';
      const v2Str = p.run_vo2max != null ? ` · Run VO2: ${p.run_vo2max.toFixed(1)}` : '';
      placeTooltip($('#tip-form'), `<div style="font-weight:700">${p.date} · ${typeInfo(p.type).label} (${fmtPace(p.avg_pace_s)}/km)</div><div>Cadence: ${p.cadence_spm ?? '—'} spm · Stride: ${stStr}${v2Str}</div><div>VO: ${voStr} · Ratio: ${vrStr} · GCT: ${gctStr}</div>`, mx, rect.width, 260, 10);
      drawFormChart();
    }
  });
  $('#chart-form')?.addEventListener('click', () => {
    const pts = getFormPoints();
    if (state.hoverForm >= 0 && state.hoverForm < pts.length) onInspectWorkout(pts[state.hoverForm].start_time);
  });
  $('#chart-form')?.addEventListener('mouseleave', () => { state.hoverForm = -1; $('#tip-form').classList.add('hidden'); drawFormChart(); });
}
