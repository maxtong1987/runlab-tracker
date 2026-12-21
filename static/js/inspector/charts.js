// Inspector charts: Pace/HR/Map Canvas renderer, 1-min Cadence/Stride chart, LTTB/smoothing controls, hover tooltips.

import { $, $$, css, fmtPace, fmtTime, state } from '../state.js';
import { drawCrosshair, getLttbCached, nearestByKey, placeTooltip, setupCanvas, smoothPairs } from '../charts.js';

export function syncChartControlBar(tel) {
  const ctrlBar = $('#insp-chart-controls');
  const smoothWrap = $('#insp-smooth-wrap');
  if (ctrlBar) ctrlBar.style.display = (!tel || tel.mode === 'bike_map') ? 'none' : 'flex';
  if (smoothWrap) smoothWrap.style.display = tel?.mode === 'gps_run' ? 'flex' : 'none';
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

  syncChartControlBar(tel);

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

    if (135 <= hrMax && 125 >= hrMin) {
      ctx.fillStyle = cEm; ctx.globalAlpha = 0.10;
      ctx.fillRect(pad.l, yH(135), cw, yH(125) - yH(135));
      ctx.globalAlpha = 1;
    }

    const rawMode = Boolean(state.inspLttbRaw);
    const hrTarget = rawMode ? 1e9 : Math.max(80, Math.min(2000, Number(state.inspLttbPts) || 450));
    const drawPts = rawMode ? pts : getLttbCached(tel, 'indoor_hr', pts, hrTarget);

    ctx.beginPath();
    drawPts.forEach((pt, i) => { const x = xS(pt[0]), y = yH(pt[1]); if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
    ctx.lineTo(xS(drawPts[drawPts.length - 1][0]), pad.t + ch);
    ctx.lineTo(xS(drawPts[0][0]), pad.t + ch);
    ctx.closePath();
    ctx.fillStyle = cHr; ctx.globalAlpha = 0.08; ctx.fill(); ctx.globalAlpha = 1;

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
    drawCrosshair(ctx, x, pad.t, ch, muted);
    if (p.spm >= 100) { ctx.fillStyle = cCad; ctx.beginPath(); ctx.arc(x, yS(p.spm), 4, 0, Math.PI * 2); ctx.fill(); }
    if (p.stride_m != null) { ctx.fillStyle = cStr; ctx.beginPath(); ctx.arc(x, yL(p.stride_m), 4, 0, Math.PI * 2); ctx.fill(); }
  }

  ctx.fillStyle = muted; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  const stepM = Math.max(5, Math.round(maxM / 7 / 5) * 5);
  for (let m = 0; m <= maxM; m += stepM) ctx.fillText(`${m}m`, xM(m), pad.t + ch + 7);
}

export function bindInspectorChartEvents() {
  $('#chart-insp')?.addEventListener('mousemove', e => {
    const tel = state.telemetry, tip = $('#tip-insp');
    if (!tel || !tip) return;
    const rect = e.target.getBoundingClientRect(), mx = e.clientX - rect.left;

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
        const html = `<div style="font-weight:700">${timeHdr}</div><div>Pace: ${pv != null ? fmtPace(pv) + '/km' : '—'}</div><div>HR: ${hv ? Math.round(hv) + ' bpm' : '—'}</div>`;
        placeTooltip(tip, html, mx, rect.width, 175, 14);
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
        const html = `<div style="font-weight:700">${fmtTime(pt[0])}</div><div>HR: ${Math.round(pt[1])} bpm</div>`;
        placeTooltip(tip, html, mx, rect.width, 135, 14);
        drawInspectorChart();
      }
    }
  });
  $('#chart-insp')?.addEventListener('mouseleave', () => { state.hoverInsp = -1; $('#tip-insp')?.classList.add('hidden'); drawInspectorChart(); });

  $('#chart-cadence')?.addEventListener('mousemove', e => {
    const pts = state.cadenceData?.series || [];
    const tip = $('#tip-cadence');
    if (!pts.length || !tip) return;
    const rect = e.target.getBoundingClientRect(), mx = e.clientX - rect.left;
    const maxM = Math.max(1, pts[pts.length - 1].min);
    const targetM = ((mx - 44) / (rect.width - 88)) * maxM;
    const best = nearestByKey(pts, p => p.min, targetM);
    if (best >= 0) {
      state.hoverCadence = best;
      const p = pts[best];
      const html = `<div style="font-weight:700">Min ${p.min}</div><div>Cadence: ${p.spm} spm</div><div>Stride: ${p.stride_m != null ? p.stride_m.toFixed(2) + ' m' : '—'} · ${p.dist_m} m</div>`;
      placeTooltip(tip, html, mx, rect.width, 175, 10);
      drawCadenceChart();
    }
  });
  $('#chart-cadence')?.addEventListener('mouseleave', () => { state.hoverCadence = -1; $('#tip-cadence')?.classList.add('hidden'); drawCadenceChart(); });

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
