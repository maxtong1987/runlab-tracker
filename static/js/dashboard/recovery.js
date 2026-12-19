// Dashboard recovery & load panels: Daily Readiness + Bio chart, PMC (CTL/ATL/TSB), and Sleep Stages.

import { $, $$, css, fmtHM, state } from '../state.js';
import { drawCrosshair, placeTooltip, setupCanvas } from '../charts.js';

export function renderRecoveryPanels() {
  renderReadinessPanel();
  renderLoadPanel();
  renderSleepPanel();
}

export function redrawRecoveryCharts() {
  drawBioChart();
  drawPmcChart();
  drawSleepChart();
}

function renderReadinessPanel() {
  const rd = state.analytics?.readiness;
  if (!rd || !rd.available) {
    $('#readiness-date').textContent = '';
    $('#readiness-header').innerHTML = `<div class="muted" style="font-size:12.5px">Click <strong>Sync Health</strong> to load your daily RHR, overnight HRV, and VO2max trends.</div>`;
    $('#bio-chips').innerHTML = '';
    setupCanvas($('#chart-bio'), 155);
    return;
  }
  $('#readiness-date').textContent = `Updated ${rd.date}`;
  const zCls = rd.zone === 'amber' ? 'amber' : (rd.zone === 'red' ? 'red' : '');
  $('#readiness-header').innerHTML = `
    <div class="score-ring ${zCls} mono">${rd.score}</div>
    <div style="flex:1;min-width:180px">
      <div style="font-weight:700;font-size:13.5px">${rd.cue}</div>
      <div class="muted" style="font-size:12px;margin-top:2px">${rd.summary}</div>
    </div>
  `;
  const lt = rd.latest || {}, b28 = rd.baseline_28d || {};
  const chips = [
    ['RHR', lt.rhr != null ? `${lt.rhr} bpm` : '—', b28.rhr_mean != null ? `avg ${b28.rhr_mean}` : ''],
    ['HRV', lt.hrv_ms != null ? `${lt.hrv_ms} ms` : '—', b28.hrv_mean != null ? `avg ${b28.hrv_mean}` : ''],
    ['VO2max', lt.vo2max != null ? `${lt.vo2max}` : '—', 'Watch'],
    ['Sleep HR', lt.sleep_hr != null ? `${lt.sleep_hr} bpm` : '—', 'Non-REM'],
  ];
  if (lt.sleep_min != null) chips.push(['Sleep', fmtHM(lt.sleep_min), b28.sleep_mean_min != null ? `avg ${fmtHM(b28.sleep_mean_min)}` : '']);
  if (lt.resp_rate != null) chips.push(['Resp', `${lt.resp_rate} br/m`, 'Night']);
  if (lt.spo2 != null) chips.push(['SpO₂', `${lt.spo2}%`, 'Night']);
  if (lt.skin_temp_delta_c != null) chips.push(['Skin Δ', `${lt.skin_temp_delta_c >= 0 ? '+' : ''}${lt.skin_temp_delta_c.toFixed(1)}°C`, 'Night']);
  $('#bio-chips').innerHTML = chips.map(([l, v, sub]) =>
    `<div class="bio-chip"><span class="muted">${l}</span><strong>${v}</strong>${sub ? ` <span class="muted">(${sub})</span>` : ''}</div>`
  ).join('');
  drawBioChart();
}

export function drawBioChart() {
  const bio = (state.analytics?.biometrics || []).slice(-30);
  const canvas = $('#chart-bio');
  if (!canvas) return;
  const { ctx, w, h } = setupCanvas(canvas, 155);
  if (!bio.length) return;

  const pad = { l: 38, r: 38, t: 14, b: 24 };
  const cw = w - pad.l - pad.r, ch = h - pad.t - pad.b;
  const rhrs = bio.map(b => b.rhr).filter(x => x != null);
  const hrvs = bio.map(b => b.hrv_ms).filter(x => x != null);
  const rMin = rhrs.length ? Math.min(...rhrs) - 2 : 50, rMax = rhrs.length ? Math.max(...rhrs) + 2 : 66;
  const hMin = hrvs.length ? Math.max(15, Math.min(...hrvs) - 6) : 25, hMax = hrvs.length ? Math.max(...hrvs) + 6 : 65;

  const xI = i => pad.l + (bio.length === 1 ? cw / 2 : (i / (bio.length - 1)) * cw);
  const yR = v => pad.t + (1 - (v - rMin) / Math.max(1, rMax - rMin)) * ch;
  const yH = v => pad.t + (1 - (v - hMin) / Math.max(1, hMax - hMin)) * ch;

  const grid = css('--border', 'rgba(148,163,184,0.16)');
  const muted = css('--muted', '#94a3b8');
  const cHrv = css('--emerald', '#10b981');
  const cRhr = css('--rose', '#f43f5e');

  ctx.font = '10px ui-monospace, monospace'; ctx.textBaseline = 'middle';
  [0, 0.5, 1].forEach(f => {
    const y = pad.t + (1 - f) * ch;
    ctx.strokeStyle = grid; ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(w - pad.r, y); ctx.stroke();
    ctx.fillStyle = cHrv; ctx.textAlign = 'right';
    ctx.fillText(`${Math.round(hMin + f * (hMax - hMin))}`, pad.l - 5, y);
    ctx.fillStyle = cRhr; ctx.textAlign = 'left';
    ctx.fillText(`${Math.round(rMin + f * (rMax - rMin))}`, w - pad.r + 5, y);
  });

  const drawSeries = (key, yFn, color) => {
    ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.beginPath();
    let started = false;
    bio.forEach((b, i) => {
      if (b[key] == null) return;
      const x = xI(i), y = yFn(b[key]);
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    });
    ctx.stroke();
  };
  drawSeries('hrv_ms', yH, cHrv);
  drawSeries('rhr', yR, cRhr);

  if (state.hoverBio >= 0 && state.hoverBio < bio.length) {
    const b = bio[state.hoverBio], x = xI(state.hoverBio);
    drawCrosshair(ctx, x, pad.t, ch, muted);
    if (b.hrv_ms != null) { ctx.fillStyle = cHrv; ctx.beginPath(); ctx.arc(x, yH(b.hrv_ms), 4, 0, Math.PI * 2); ctx.fill(); }
    if (b.rhr != null) { ctx.fillStyle = cRhr; ctx.beginPath(); ctx.arc(x, yR(b.rhr), 4, 0, Math.PI * 2); ctx.fill(); }
  }

  ctx.fillStyle = muted; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  [0, Math.floor(bio.length / 2), bio.length - 1].forEach(i => {
    if (bio[i]) ctx.fillText(bio[i].date.slice(5), xI(i), pad.t + ch + 6);
  });
}

function renderLoadPanel() {
  const tl = state.analytics?.today_load;
  if (!tl) return;
  const badge = $('#form-badge');
  badge.textContent = tl.form_label;
  badge.className = `badge ${tl.form_zone === 'green' ? 'b-long' : (tl.form_zone === 'amber' ? 'b-tempo' : 'b-race')}`;

  const tsbStr = `${tl.tsb >= 0 ? '+' : ''}${tl.tsb}`;
  const rampStr = `${tl.ramp_7d >= 0 ? '+' : ''}${tl.ramp_7d}`;
  $('#load-chips').innerHTML = `
    <div class="bio-chip"><span class="muted">Fitness (CTL)</span><strong style="color:var(--accent)">${tl.ctl}</strong> <span class="muted">(${rampStr}/wk)</span></div>
    <div class="bio-chip"><span class="muted">Fatigue (ATL)</span><strong style="color:var(--amber)">${tl.atl}</strong></div>
    <div class="bio-chip"><span class="muted">Form (TSB)</span><strong style="color:${tl.tsb >= -8 ? 'var(--emerald)' : 'var(--rose)'}">${tsbStr}</strong></div>
  `;
  drawPmcChart();
}

export function drawPmcChart() {
  const series = state.analytics?.load_series || [];
  const canvas = $('#chart-pmc');
  if (!canvas) return;
  const { ctx, w, h } = setupCanvas(canvas, 208);
  if (!series.length) return;

  const pad = { l: 38, r: 36, t: 14, b: 26 };
  const cw = w - pad.l - pad.r, ch = h - pad.t - pad.b;
  const maxL = Math.max(55, Math.ceil((Math.max(...series.flatMap(d => [d.ctl, d.atl])) + 6) / 10) * 10);

  const xI = i => pad.l + (series.length === 1 ? cw / 2 : (i / (series.length - 1)) * cw);
  const yL = v => pad.t + (1 - v / maxL) * ch;
  const yTsb = v => pad.t + ch - ((Math.max(-30, Math.min(25, v)) + 30) / 55) * (ch * 0.42);
  const yZero = yTsb(0);

  const grid = css('--border', 'rgba(148,163,184,0.16)');
  const muted = css('--muted', '#94a3b8');
  const cCtl = css('--accent', '#38bdf8');
  const cAtl = css('--amber', '#f59e0b');
  const cPos = css('--emerald', '#10b981');
  const cNeg = css('--rose', '#f43f5e');

  ctx.font = '10px ui-monospace, monospace'; ctx.textBaseline = 'middle';
  for (let i = 0; i <= 3; i++) {
    const v = (maxL / 3) * i, y = yL(v);
    ctx.strokeStyle = grid; ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(w - pad.r, y); ctx.stroke();
    ctx.fillStyle = muted; ctx.textAlign = 'right'; ctx.fillText(String(Math.round(v)), pad.l - 5, y);
  }

  const bw = Math.max(3, cw / series.length - 2);
  series.forEach((d, i) => {
    const x = xI(i), y = yTsb(d.tsb);
    ctx.fillStyle = d.tsb >= 0 ? cPos : cNeg;
    ctx.globalAlpha = state.hoverPmc === i ? 0.65 : 0.25;
    ctx.fillRect(x - bw / 2, Math.min(y, yZero), bw, Math.abs(y - yZero));
    ctx.globalAlpha = 1;
  });

  ctx.strokeStyle = cAtl; ctx.lineWidth = 1.8; ctx.setLineDash([4, 3]);
  ctx.beginPath();
  series.forEach((d, i) => { const x = xI(i), y = yL(d.atl); if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
  ctx.stroke(); ctx.setLineDash([]);

  ctx.strokeStyle = cCtl; ctx.lineWidth = 2.4;
  ctx.beginPath();
  series.forEach((d, i) => { const x = xI(i), y = yL(d.ctl); if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
  ctx.stroke();

  if (state.hoverPmc >= 0 && state.hoverPmc < series.length) {
    const d = series[state.hoverPmc], x = xI(state.hoverPmc);
    drawCrosshair(ctx, x, pad.t, ch, muted);
    ctx.fillStyle = cCtl; ctx.beginPath(); ctx.arc(x, yL(d.ctl), 4, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = cAtl; ctx.beginPath(); ctx.arc(x, yL(d.atl), 4, 0, Math.PI * 2); ctx.fill();
  }

  ctx.fillStyle = muted; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  [0, Math.floor(series.length / 2), series.length - 1].forEach(i => {
    if (series[i]) ctx.fillText(series[i].date.slice(5), xI(i), pad.t + ch + 7);
  });
}

function getSleepSeries() {
  return (state.analytics?.biometrics || []).filter(b => b.sleep_min != null).slice(-30);
}

function renderSleepPanel() {
  const banner = $('#sleep-banner');
  const chartWrap = $('#sleep-chart-wrap');
  const legend = $('#sleep-legend');
  const chipsEl = $('#sleep-chips');
  const spanEl = $('#sleep-span');
  if (!banner) return;

  const series = getSleepSeries();
  const needsAuth = state.ghStatus?.connected && !state.ghStatus?.has_sleep_scope;
  banner.classList.toggle('hidden', !needsAuth);
  banner.style.display = needsAuth ? 'flex' : 'none';

  if (!series.length) {
    spanEl.textContent = needsAuth ? '(Authorization required)' : '';
    chipsEl.innerHTML = needsAuth ? '' : `<div class="muted" style="font-size:12.5px">Click <strong>Sync Health</strong> to load nightly sleep duration and Deep / REM / Light stages.</div>`;
    chartWrap.classList.add('hidden');
    legend.classList.add('hidden');
    return;
  }

  chartWrap.classList.remove('hidden');
  legend.classList.remove('hidden');
  spanEl.textContent = `(Last ${series.length} nights)`;

  const rd = state.analytics?.readiness || {};
  const lt = rd.latest || {};
  const b28 = rd.baseline_28d || {};
  const last = series[series.length - 1];
  const windowTxt = last.sleep_bedtime && last.sleep_waketime ? `${last.sleep_bedtime}→${last.sleep_waketime}` : last.date.slice(5);
  const chips = [
    ['Last Night', fmtHM(last.sleep_min), windowTxt],
    ['7d Avg', fmtHM(b28.sleep_7d_mean_min), ''],
    ['28d Avg', fmtHM(b28.sleep_mean_min), ''],
  ];
  if (last.sleep_deep_min != null || last.sleep_rem_min != null) {
    const dM = last.sleep_deep_min || 0, rM = last.sleep_rem_min || 0;
    const pct = last.sleep_restorative_pct != null ? `${last.sleep_restorative_pct.toFixed(0)}%` : '';
    chips.push(['Deep + REM', `${fmtHM(dM + rM)}`, pct ? `${pct} · D ${dM}m / R ${rM}m` : '']);
  }
  if (last.sleep_eff_pct != null) {
    chips.push(['Efficiency', `${last.sleep_eff_pct.toFixed(0)}%`, b28.sleep_eff_mean_pct != null ? `avg ${b28.sleep_eff_mean_pct.toFixed(0)}%` : '']);
  }
  if (lt.skin_temp_delta_c != null) {
    chips.push(['Skin Temp Δ', `${lt.skin_temp_delta_c >= 0 ? '+' : ''}${lt.skin_temp_delta_c.toFixed(2)}°C`, 'Night']);
  }
  chipsEl.innerHTML = chips.map(([l, v, sub]) =>
    `<div class="bio-chip"><span class="muted">${l}</span><strong>${v}</strong>${sub ? ` <span class="muted">(${sub})</span>` : ''}</div>`
  ).join('');
  drawSleepChart();
}

export function drawSleepChart() {
  const canvas = $('#chart-sleep');
  if (!canvas) return;
  const series = getSleepSeries();
  if (!series.length) return;
  const { ctx, w, h } = setupCanvas(canvas, 195);

  const pad = { l: 42, r: 16, t: 14, b: 26 };
  const cw = w - pad.l - pad.r, ch = h - pad.t - pad.b;

  const isStages = state.sleepMode === 'stages';
  const maxMin = Math.max(
    540,
    Math.ceil((Math.max(...series.map(s => isStages ? (s.sleep_in_bed_min || (s.sleep_min + (s.sleep_awake_min || 0))) : s.sleep_min)) + 30) / 60) * 60
  );
  const yM = m => pad.t + (1 - m / maxMin) * ch;

  const grid = css('--border', 'rgba(148,163,184,0.16)');
  const muted = css('--muted', '#94a3b8');
  const cDeep = '#6366f1';
  const cRem = css('--accent', '#38bdf8');
  const cLight = 'rgba(148,163,184,0.52)';
  const cAwake = css('--rose', '#f43f5e');
  const cEmerald = css('--emerald', '#10b981');
  const cAmber = css('--amber', '#f59e0b');

  ctx.font = '10px ui-monospace, monospace';
  ctx.textBaseline = 'middle';
  const maxH = Math.ceil(maxMin / 60);
  for (let hr = 0; hr <= maxH; hr += 2) {
    const y = yM(hr * 60);
    ctx.strokeStyle = grid;
    ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(w - pad.r, y); ctx.stroke();
    ctx.fillStyle = muted;
    ctx.textAlign = 'right';
    ctx.fillText(`${hr}h`, pad.l - 6, y);
  }

  const yTarget = yM(450);
  ctx.strokeStyle = cEmerald;
  ctx.globalAlpha = 0.55;
  ctx.setLineDash([4, 4]);
  ctx.beginPath(); ctx.moveTo(pad.l, yTarget); ctx.lineTo(w - pad.r, yTarget); ctx.stroke();
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;

  const slot = cw / series.length;
  const bw = Math.max(5, Math.min(22, slot * 0.68));
  const xC = i => pad.l + (i + 0.5) * slot;

  series.forEach((s, i) => {
    const x = xC(i) - bw / 2;
    const isHov = state.hoverSleep === i;
    ctx.globalAlpha = isHov ? 1 : 0.86;

    if (isStages && (s.sleep_deep_min != null || s.sleep_rem_min != null)) {
      const segs = [
        [s.sleep_deep_min || 0, cDeep],
        [s.sleep_rem_min || 0, cRem],
        [s.sleep_light_min || 0, cLight],
        [s.sleep_awake_min || 0, cAwake],
      ];
      let base = 0;
      segs.forEach(([mins, col]) => {
        if (mins <= 0) return;
        const y0 = yM(base), y1 = yM(base + mins);
        ctx.fillStyle = col;
        ctx.fillRect(x, y1, bw, Math.max(1, y0 - y1));
        base += mins;
      });
    } else {
      const y0 = yM(0), y1 = yM(s.sleep_min);
      ctx.fillStyle = s.sleep_min >= 420 ? cRem : (s.sleep_min >= 360 ? cAmber : cAwake);
      ctx.fillRect(x, y1, bw, Math.max(2, y0 - y1));
    }
    if (isHov) {
      ctx.strokeStyle = css('--fg', '#f8fafc');
      ctx.lineWidth = 1.5;
      const topMin = isStages && (s.sleep_deep_min != null || s.sleep_rem_min != null)
        ? (s.sleep_deep_min || 0) + (s.sleep_rem_min || 0) + (s.sleep_light_min || 0) + (s.sleep_awake_min || 0)
        : s.sleep_min;
      ctx.strokeRect(x - 0.5, yM(topMin) - 0.5, bw + 1, yM(0) - yM(topMin) + 1);
    }
    ctx.globalAlpha = 1;
  });

  if (!isStages && series.length >= 2) {
    ctx.strokeStyle = cEmerald;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    series.forEach((s, i) => {
      const slice = series.slice(Math.max(0, i - 6), i + 1);
      const avg = slice.reduce((a, b) => a + b.sleep_min, 0) / slice.length;
      const x = xC(i), y = yM(avg);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.stroke();
  }

  ctx.fillStyle = muted;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  const step = Math.max(1, Math.ceil(series.length / 7));
  series.forEach((s, i) => {
    if (i % step === 0 || i === series.length - 1) {
      ctx.fillText(s.date.slice(5), xC(i), pad.t + ch + 7);
    }
  });
}

export function bindRecoveryEvents() {
  $('#sleep-mode-pills')?.addEventListener('click', e => {
    const p = e.target.closest('.pill');
    if (!p) return;
    state.sleepMode = p.dataset.mode;
    $$('#sleep-mode-pills .pill').forEach(x => x.classList.toggle('active', x === p));
    drawSleepChart();
  });

  $('#btn-sleep-connect')?.addEventListener('click', () => {
    window.location.href = '/api/google-health/connect';
  });

  $('#chart-bio')?.addEventListener('mousemove', e => {
    const bio = (state.analytics?.biometrics || []).slice(-30);
    if (!bio.length) return;
    const rect = e.target.getBoundingClientRect(), mx = e.clientX - rect.left;
    const idx = bio.length === 1 ? 0 : Math.round(((mx - 38) / (rect.width - 76)) * (bio.length - 1));
    if (idx >= 0 && idx < bio.length) {
      state.hoverBio = idx;
      const b = bio[idx];
      const extras = [
        b.sleep_min != null ? `Sleep ${fmtHM(b.sleep_min)}` : '',
        b.vo2max != null ? `VO2 ${b.vo2max}` : '',
        b.resp_rate != null ? `Resp ${b.resp_rate}` : '',
        b.spo2 != null ? `SpO₂ ${b.spo2}%` : '',
      ].filter(Boolean).join(' · ');
      placeTooltip($('#tip-bio'), `<div style="font-weight:700">${b.date}</div><div>HRV: ${b.hrv_ms ?? '—'} ms · RHR: ${b.rhr ?? '—'} bpm</div>${extras ? `<div>${extras}</div>` : ''}`, mx, rect.width, 190);
      drawBioChart();
    }
  });
  $('#chart-bio')?.addEventListener('mouseleave', () => { state.hoverBio = -1; $('#tip-bio').classList.add('hidden'); drawBioChart(); });

  $('#chart-pmc')?.addEventListener('mousemove', e => {
    const series = state.analytics?.load_series || [];
    if (!series.length) return;
    const rect = e.target.getBoundingClientRect(), mx = e.clientX - rect.left;
    const idx = series.length === 1 ? 0 : Math.round(((mx - 38) / (rect.width - 74)) * (series.length - 1));
    if (idx >= 0 && idx < series.length) {
      state.hoverPmc = idx;
      const d = series[idx];
      placeTooltip($('#tip-pmc'), `<div style="font-weight:700">${d.date} · TRIMP ${d.trimp}</div><div>Fitness (CTL) ${d.ctl} · Fatigue (ATL) ${d.atl}</div><div>Form (TSB): ${d.tsb >= 0 ? '+' : ''}${d.tsb}</div>`, mx, rect.width, 210);
      drawPmcChart();
    }
  });
  $('#chart-pmc')?.addEventListener('mouseleave', () => { state.hoverPmc = -1; $('#tip-pmc').classList.add('hidden'); drawPmcChart(); });

  $('#chart-sleep')?.addEventListener('mousemove', e => {
    const series = getSleepSeries();
    if (!series.length) return;
    const rect = e.target.getBoundingClientRect(), mx = e.clientX - rect.left;
    const idx = Math.floor(((mx - 42) / (rect.width - 58)) * series.length);
    const tip = $('#tip-sleep');
    if (idx >= 0 && idx < series.length) {
      state.hoverSleep = idx;
      const s = series[idx];
      const span = s.sleep_bedtime && s.sleep_waketime ? ` · ${s.sleep_bedtime}→${s.sleep_waketime}` : '';
      const eff = s.sleep_eff_pct != null ? ` (${s.sleep_eff_pct.toFixed(0)}% eff)` : '';
      const stagesTxt = (s.sleep_deep_min != null || s.sleep_rem_min != null)
        ? `<div>Deep ${s.sleep_deep_min || 0}m · REM ${s.sleep_rem_min || 0}m · Light ${s.sleep_light_min || 0}m · Awake ${s.sleep_awake_min || 0}m</div>`
        : '';
      const bioExtras = [
        s.hrv_ms != null ? `HRV ${s.hrv_ms}ms` : '',
        s.sleep_hr != null ? `Sleep HR ${s.sleep_hr}` : '',
        s.skin_temp_delta_c != null ? `Skin ${s.skin_temp_delta_c >= 0 ? '+' : ''}${s.skin_temp_delta_c.toFixed(1)}°C` : '',
      ].filter(Boolean).join(' · ');
      placeTooltip(tip, `<div style="font-weight:700">${s.date}${span}</div><div>Asleep: ${fmtHM(s.sleep_min)}${eff}${s.sleep_nap_min ? ` (+${s.sleep_nap_min}m nap)` : ''}</div>${stagesTxt}${bioExtras ? `<div>${bioExtras}</div>` : ''}`, mx, rect.width, 255);
      drawSleepChart();
    } else {
      state.hoverSleep = -1; tip.classList.add('hidden'); drawSleepChart();
    }
  });
  $('#chart-sleep')?.addEventListener('mouseleave', () => { state.hoverSleep = -1; $('#tip-sleep')?.classList.add('hidden'); drawSleepChart(); });
}
