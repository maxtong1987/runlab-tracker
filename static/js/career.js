// 8-Year Career (2018-2026) Archive: KPIs, 2,000 km goal bar, PR Board, Volume & EF Arc charts, Searchable Archive.

import { $, $$, css, esc, fmtPace, fmtTime, state, toast } from './state.js';
import { drawCrosshair, placeTooltip, setupCanvas } from './charts.js';

let onInspectArchive = () => {};
let onCareerBackfill = () => {};
let onOpenSettings = () => {};

export function populateArchiveFilters() {
  const c = state.career;
  if (!c?.available) return;
  const yrSel = $('#arch-year'), curYr = yrSel.value;
  yrSel.innerHTML = '<option value="all">All Years</option>' +
    (c.yearly || []).slice().reverse().map(y => `<option value="${y.year}">${y.year} (${y.total_km} km)</option>`).join('');
  if (curYr) yrSel.value = curYr;

  const devSel = $('#arch-device'), curDev = devSel.value;
  const devs = [...new Set((c.items || []).map(x => x.device).filter(Boolean))];
  devSel.innerHTML = '<option value="all">All Watches</option>' +
    devs.map(d => `<option value="${esc(d)}">${esc(d)}</option>`).join('');
  if (curDev) devSel.value = curDev;
}

export function renderCareer() {
  const c = state.career;
  const sections = $('#career-data-sections');
  if (!c?.available) {
    if (sections) sections.style.display = 'none';
    const connected = Boolean(state.ghStatus?.connected);
    $('#career-kpi-grid').innerHTML = `
      <div class="card" style="grid-column:1 / -1;padding:22px">
        <h2 class="card-title" style="margin-bottom:6px">Build Your Multi-Year Career Archive</h2>
        <div class="muted" style="font-size:13px;line-height:1.6;margin-bottom:14px">
          Pull your full Fitbit / Google Health workout history, all-time PRs, yearly mileage trends, and multi-year cardiac remodeling (Sleep HR, RHR, HRV, VO2max) in one click.
        </div>
        <div style="display:flex;gap:10px;flex-wrap:wrap">
          ${connected
            ? `<button id="btn-career-empty-backfill" class="btn btn-primary" type="button">Backfill Full Career History</button>`
            : `<button id="btn-career-empty-setup" class="btn btn-primary" type="button">Connect Google Health in Settings</button>`
          }
        </div>
      </div>
    `;
    $('#btn-career-empty-backfill')?.addEventListener('click', () => onCareerBackfill());
    $('#btn-career-empty-setup')?.addEventListener('click', () => onOpenSettings());
    return;
  }
  if (sections) sections.style.display = '';
  const t = c.totals, g = c.goal_year || c.goal_2026, prs = c.prs || {};
  const goalYr = g.year || String(new Date().getFullYear());
  $('#career-span').textContent = `${t.earliest_date} → ${t.latest_date} · ${t.total_archived.toLocaleString()} Fitbit/GH logs`;

  const watchChain = (t.devices || []).map(([d]) => d.replace('Google Pixel Watch ', 'PW')).slice(0, 6).join(' · ');
  const bestM = prs.best_month;
  $('#career-kpi-grid').innerHTML = `
    <div class="card">
      <div class="kpi-label"><span>Lifetime Running</span><span class="mono">${t.total_runs.toLocaleString()} runs</span></div>
      <div class="kpi-val mono" style="color:var(--accent)">${t.run_km.toLocaleString()} km</div>
      <div class="kpi-sub">${t.out_runs} outdoor · ${t.tm_runs} treadmill · ${t.run_hrs.toFixed(0)} hrs</div>
    </div>
    <div class="card">
      <div class="kpi-label"><span>${goalYr} → ${g.target_km.toLocaleString()} km Goal</span><span class="mono">${g.pct}% · ${g.days_left}d left</span></div>
      <div class="kpi-val mono" style="color:var(--emerald)">${g.current_km.toLocaleString()} km</div>
      <div class="goal-bar-track"><div class="goal-bar-fill" style="width:${g.pct}%"></div></div>
      <div class="kpi-sub">${g.remaining_km > 0 ? `${g.remaining_km} km to go (${g.runs} runs YTD)` : `${g.target_km.toLocaleString()} km milestone achieved!`}</div>
    </div>
    <div class="card">
      <div class="kpi-label"><span>All-Time Peak Month</span><span class="mono">${bestM ? bestM.month : '—'}</span></div>
      <div class="kpi-val mono" style="color:var(--amber)">${bestM ? bestM.total_km + ' km' : '—'}</div>
      <div class="kpi-sub">${bestM ? `${bestM.runs} runs · ${bestM.run_hrs} hrs` : '—'}</div>
    </div>
    <div class="card">
      <div class="kpi-label"><span>Watch Lineage</span><span class="mono">${(t.devices || []).length} devices</span></div>
      <div class="kpi-val mono" style="color:var(--violet);font-size:19px">${esc(t.span_label || 'Archive')}</div>
      <div class="kpi-sub" title="${esc(watchChain)}">${esc(watchChain || '—')}</div>
    </div>
  `;

  const prCards = [];
  const addRunPR = (tag, obj) => {
    if (!obj) return;
    prCards.push({
      tag,
      val: fmtTime(obj.active_time_s),
      sub: `${obj.distance_km.toFixed(2)}k · ${fmtPace(obj.avg_pace_s)}/km · HR ${obj.avg_hr ?? '—'}`,
      meta: `${obj.date} · ${obj.device.replace('Google Pixel Watch ', 'PW')}`,
      item: obj,
    });
  };
  addRunPR('Fastest 5K Run', prs['5k']);
  addRunPR('Fastest 10K Run', prs['10k']);
  addRunPR('Fastest Half Marathon', prs.hm);
  if (prs.longest) {
    prCards.push({
      tag: 'Longest Run',
      val: `${prs.longest.distance_km.toFixed(2)} km`,
      sub: `${fmtTime(prs.longest.active_time_s)} · ${fmtPace(prs.longest.avg_pace_s)}/km`,
      meta: `${prs.longest.date} · ${prs.longest.device.replace('Google Pixel Watch ', 'PW')}`,
      item: prs.longest,
    });
  }
  if (prs.best_year) {
    prCards.push({
      tag: 'Biggest Year',
      val: `${prs.best_year.total_km.toLocaleString()} km`,
      sub: `${prs.best_year.out_runs + prs.best_year.tm_runs} runs · ${prs.best_year.run_hrs} hrs`,
      meta: `${prs.best_year.year} (${prs.best_year.out_km}k out / ${prs.best_year.tm_km}k TM)`,
      item: null,
    });
  }
  if (t.bike_sessions || t.row_sessions) {
    prCards.push({
      tag: 'Cross-Training Archive',
      val: `${t.bike_sessions + t.row_sessions}x`,
      sub: `${t.bike_sessions} bike rides · ${t.row_sessions} rowing sessions`,
      meta: 'Filterable below',
      item: null,
    });
  }

  $('#career-pr-grid').innerHTML = prCards.map((p, idx) => `
    <div class="pr-card ${p.item ? 'clickable' : ''}" data-pr-idx="${idx}">
      <div class="pr-tag">${esc(p.tag)}</div>
      <div class="pr-val mono">${esc(p.val)}</div>
      <div class="pr-sub mono">${esc(p.sub)}</div>
      <div class="pr-sub">${esc(p.meta)}</div>
    </div>
  `).join('');
  $$('#career-pr-grid .pr-card.clickable').forEach(el => {
    el.addEventListener('click', () => {
      const pr = prCards[Number(el.dataset.prIdx)];
      if (pr?.item) onInspectArchive(pr.item);
    });
  });

  drawCareerVolChart();
  drawCareerEfChart();
  renderCareerBioPanel();
  renderArchiveTable();
}

export function redrawCareerCharts() {
  drawCareerVolChart();
  drawCareerEfChart();
  drawCareerBioChart();
}

function getCareerVolBuckets() {
  const c = state.career;
  if (!c?.available) return [];
  if (state.careerVolMode === 'yearly') return c.yearly || [];
  const m = c.monthly || [];
  return state.careerVolMode === 'monthly24' ? m.slice(-24) : m;
}

export function drawCareerVolChart() {
  const canvas = $('#chart-career-vol');
  if (!canvas || !state.career?.available) return;
  const { ctx, w, h } = setupCanvas(canvas, 235);
  const buckets = getCareerVolBuckets();
  if (!buckets.length) return;

  const isYr = state.careerVolMode === 'yearly';
  const pad = { l: 46, r: 14, t: 22, b: 32 };
  const cw = w - pad.l - pad.r, ch = h - pad.t - pad.b;
  const targetKm = Number((state.career?.goal_year || state.career?.goal_2026)?.target_km || 1000);
  const maxV = isYr
    ? Math.max(targetKm, Math.ceil(Math.max(...buckets.map(b => b.total_km)) / 250) * 250)
    : Math.max(100, Math.ceil(Math.max(...buckets.map(b => b.total_km)) / 50) * 50);

  const yV = v => pad.t + (1 - v / maxV) * ch;
  const gridCol = css('--border', 'rgba(148,163,184,0.16)');
  const muted = css('--muted', '#94a3b8');
  const fg = css('--fg', '#f1f5f9');
  const cOut = css('--accent', '#38bdf8');
  const cTm = css('--emerald', '#10b981');

  ctx.font = '10.5px ui-monospace, monospace'; ctx.textBaseline = 'middle';
  for (let i = 0; i <= 4; i++) {
    const val = (maxV / 4) * i, y = yV(val);
    ctx.strokeStyle = gridCol; ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(w - pad.r, y); ctx.stroke();
    ctx.fillStyle = muted; ctx.textAlign = 'right'; ctx.fillText(`${Math.round(val)}k`, pad.l - 6, y);
  }

  if (isYr && targetKm > 0 && maxV >= targetKm) {
    const yGoal = yV(targetKm);
    ctx.strokeStyle = cTm; ctx.globalAlpha = 0.5; ctx.setLineDash([4, 4]);
    ctx.beginPath(); ctx.moveTo(pad.l, yGoal); ctx.lineTo(w - pad.r, yGoal); ctx.stroke();
    ctx.setLineDash([]); ctx.globalAlpha = 1;
  }

  const slot = cw / buckets.length;
  const bw = isYr ? Math.min(44, slot * 0.6) : Math.max(2.5, slot * 0.72);
  buckets.forEach((b, i) => {
    const cx = pad.l + slot * (i + 0.5), base = pad.t + ch;
    const hOut = (b.out_km / maxV) * ch, hTm = (b.tm_km / maxV) * ch;
    ctx.globalAlpha = state.hoverCareerVol === i ? 1 : 0.85;
    ctx.fillStyle = cOut; ctx.fillRect(cx - bw / 2, base - hOut, bw, hOut);
    ctx.fillStyle = cTm; ctx.fillRect(cx - bw / 2, base - hOut - hTm, bw, hTm);
    ctx.globalAlpha = 1;

    if (isYr) {
      ctx.fillStyle = fg; ctx.font = '600 10.5px ui-monospace, monospace'; ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
      ctx.fillText(`${Math.round(b.total_km)}`, cx, base - hOut - hTm - 3);
      ctx.fillStyle = muted; ctx.font = '10.5px ui-monospace, monospace'; ctx.textBaseline = 'top';
      ctx.fillText(b.year, cx, base + 7);
    } else if (i === 0 || i === buckets.length - 1 || i % Math.max(1, Math.ceil(buckets.length / 8)) === 0) {
      ctx.fillStyle = muted; ctx.font = '10px ui-monospace, monospace'; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
      ctx.fillText(b.month.slice(2), cx, base + 7);
    }
  });
}

export function drawCareerEfChart() {
  const canvas = $('#chart-career-ef');
  if (!canvas || !state.career?.available) return;
  const { ctx, w, h } = setupCanvas(canvas, 235);
  const pts = (state.career.ef_evolution || []).filter(p => p.median_ef != null);
  if (!pts.length) return;

  const valOf = p => state.careerEfMode === 'best' ? p.best_ef : p.median_ef;
  const vals = pts.map(valOf);
  const minV = Math.floor((Math.min(...vals) - 0.1) * 10) / 10;
  const maxV = Math.ceil((Math.max(...vals) + 0.1) * 10) / 10;

  const pad = { l: 44, r: 16, t: 18, b: 32 };
  const cw = w - pad.l - pad.r, ch = h - pad.t - pad.b;
  const xI = i => pad.l + (pts.length === 1 ? cw / 2 : (i / (pts.length - 1)) * cw);
  const yV = v => pad.t + (1 - (v - minV) / Math.max(0.1, maxV - minV)) * ch;

  const gridCol = css('--border', 'rgba(148,163,184,0.16)');
  const muted = css('--muted', '#94a3b8');
  const devColor = d => {
    if (!d) return css('--accent', '#38bdf8');
    if (d.includes('Pixel Watch 5')) return css('--emerald', '#10b981');
    if (d.includes('Pixel Watch 3')) return css('--accent', '#38bdf8');
    if (d.includes('Sense')) return css('--amber', '#f59e0b');
    return css('--violet', '#a78bfa');
  };

  ctx.font = '10.5px ui-monospace, monospace'; ctx.textBaseline = 'middle';
  for (let i = 0; i <= 4; i++) {
    const v = minV + ((maxV - minV) / 4) * i, y = yV(v);
    ctx.strokeStyle = gridCol; ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(w - pad.r, y); ctx.stroke();
    ctx.fillStyle = muted; ctx.textAlign = 'right'; ctx.fillText(v.toFixed(2), pad.l - 6, y);
  }

  ctx.strokeStyle = css('--emerald', '#10b981'); ctx.lineWidth = 2.2; ctx.beginPath();
  pts.forEach((p, i) => { const x = xI(i), y = yV(valOf(p)); if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
  ctx.stroke();

  pts.forEach((p, i) => {
    const x = xI(i), y = yV(valOf(p));
    ctx.fillStyle = devColor(p.device);
    ctx.beginPath(); ctx.arc(x, y, state.hoverCareerEf === i ? 6 : 3.8, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = css('--surface', '#121826'); ctx.lineWidth = 1.2; ctx.stroke();
    if (i === 0 || i === pts.length - 1 || p.quarter.endsWith('Q1')) {
      ctx.fillStyle = muted; ctx.font = '10px ui-monospace, monospace'; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
      ctx.fillText(p.quarter.slice(0, 4), x, pad.t + ch + 8);
    }
  });
}

function getCareerBioSeries() {
  const bio = state.career?.career_bio;
  if (!bio) return [];
  const mode = state.careerBioMode;
  if (mode === 'weight') return bio.weight || [];
  const q = bio.quarterly || [];
  if (mode === 'hr') return q.filter(r => r.rhr != null || r.sleep_hr != null);
  return q.filter(r => r[mode] != null);
}

function renderCareerBioPanel() {
  const card = $('#card-career-bio');
  if (!card) return;
  const bio = state.career?.career_bio;
  if (!bio) {
    card.classList.add('hidden');
    return;
  }
  card.classList.remove('hidden');
  const cnt = bio.counts || {};
  $('#career-bio-span').textContent = `${(cnt.rhr_days || 0).toLocaleString()}d RHR · ${(cnt.hrv_days || 0).toLocaleString()}n HRV · ${(cnt.vo2_days || 0).toLocaleString()}d VO2max`;

  const s = bio.summary || {};
  const chips = [];
  if (s.sleep_hr) chips.push(['Sleeping HR', `${s.sleep_hr.from_val} → ${s.sleep_hr.to_val} bpm`, `${s.sleep_hr.delta > 0 ? '+' : ''}${s.sleep_hr.delta} since ${s.sleep_hr.from_year}`]);
  if (s.rhr) chips.push(['Watch RHR', `${s.rhr.from_val} → ${s.rhr.to_val} bpm`, `${s.rhr.delta > 0 ? '+' : ''}${s.rhr.delta} since ${s.rhr.from_year}`]);
  if (s.vo2max) chips.push(['Daily VO2max', `${s.vo2max.from_val} → ${s.vo2max.to_val}`, `${s.vo2max.delta > 0 ? '+' : ''}${s.vo2max.delta}`]);
  if (s.hrv_ms) chips.push(['Overnight HRV', `${s.hrv_ms.to_val} ms`, `${s.hrv_ms.from_year}: ${s.hrv_ms.from_val} ms`]);
  if (s.weight?.latest_kg) chips.push(['Weight', `${s.weight.latest_kg.toFixed(1)} kg`, `peak ${s.weight.peak_kg.toFixed(1)} kg`]);

  $('#career-bio-chips').innerHTML = chips.map(([l, v, sub]) =>
    `<div class="bio-chip"><span class="muted">${l}</span><strong>${v}</strong>${sub ? ` <span class="muted">(${sub})</span>` : ''}</div>`
  ).join('');
  drawCareerBioChart();
}

export function drawCareerBioChart() {
  const canvas = $('#chart-career-bio');
  if (!canvas) return;
  const pts = getCareerBioSeries();
  const { ctx, w, h } = setupCanvas(canvas, 210);
  if (!pts.length) return;

  const mode = state.careerBioMode;
  const pad = { l: 46, r: 20, t: 16, b: 28 };
  const cw = w - pad.l - pad.r, ch = h - pad.t - pad.b;

  const gridCol = css('--border', 'rgba(148,163,184,0.16)');
  const muted = css('--muted', '#94a3b8');
  const surf = css('--surface', '#121826');
  const cAcc = css('--accent', '#38bdf8');
  const cEm = css('--emerald', '#10b981');
  const cRose = css('--rose', '#f43f5e');
  const cAmb = css('--amber', '#f59e0b');
  const cVio = css('--violet', '#a78bfa');

  let vals = [];
  if (mode === 'hr') vals = pts.flatMap(p => [p.rhr, p.sleep_hr]).filter(x => x != null);
  else if (mode === 'weight') vals = pts.map(p => p.kg);
  else vals = pts.map(p => p[mode]).filter(x => x != null);

  const minRaw = Math.min(...vals), maxRaw = Math.max(...vals);
  const span = Math.max(1, maxRaw - minRaw);
  const minV = minRaw - span * 0.16;
  const maxV = maxRaw + span * 0.16;

  const xI = i => pad.l + (pts.length === 1 ? cw / 2 : (i / (pts.length - 1)) * cw);
  const yV = v => pad.t + (1 - (v - minV) / Math.max(0.1, maxV - minV)) * ch;

  ctx.font = '10.5px ui-monospace, monospace'; ctx.textBaseline = 'middle';
  for (let i = 0; i <= 4; i++) {
    const v = minV + ((maxV - minV) / 4) * i, y = yV(v);
    ctx.strokeStyle = gridCol; ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(w - pad.r, y); ctx.stroke();
    ctx.fillStyle = muted; ctx.textAlign = 'right';
    ctx.fillText(mode === 'hr' ? String(Math.round(v)) : v.toFixed(1), pad.l - 6, y);
  }

  const drawLine = (key, color, dashed = false) => {
    ctx.strokeStyle = color; ctx.lineWidth = 2.2;
    if (dashed) ctx.setLineDash([5, 3]);
    ctx.beginPath();
    let started = false;
    pts.forEach((p, i) => {
      if (p[key] == null) return;
      const x = xI(i), y = yV(p[key]);
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.setLineDash([]);
    pts.forEach((p, i) => {
      if (p[key] == null) return;
      const x = xI(i), y = yV(p[key]);
      ctx.fillStyle = color;
      ctx.beginPath(); ctx.arc(x, y, state.hoverCareerBio === i ? 5.5 : 3.2, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = surf; ctx.lineWidth = 1.2; ctx.stroke();
    });
  };

  if (mode === 'hr') {
    drawLine('rhr', cRose, false);
    drawLine('sleep_hr', cAcc, false);
    // Inline mini legend top-right
    ctx.font = '10.5px ui-monospace, monospace'; ctx.textAlign = 'right'; ctx.textBaseline = 'top';
    ctx.fillStyle = cRose; ctx.fillText('■ Watch RHR', w - pad.r - 104, pad.t - 2);
    ctx.fillStyle = cAcc; ctx.fillText('■ Sleep HR', w - pad.r, pad.t - 2);
  } else if (mode === 'vo2max') {
    drawLine('vo2max', cEm, false);
  } else if (mode === 'hrv_ms') {
    drawLine('hrv_ms', cVio, false);
  } else {
    drawLine('kg', cAmb, false);
  }

  if (state.hoverCareerBio >= 0 && state.hoverCareerBio < pts.length) {
    drawCrosshair(ctx, xI(state.hoverCareerBio), pad.t, ch, muted);
  }

  ctx.fillStyle = muted; ctx.font = '10px ui-monospace, monospace'; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  pts.forEach((p, i) => {
    const lbl = mode === 'weight' ? p.date.slice(0, 7) : p.quarter;
    const show = mode === 'weight'
      ? (i === 0 || i === pts.length - 1 || i % Math.max(1, Math.ceil(pts.length / 7)) === 0)
      : (i === 0 || i === pts.length - 1 || p.quarter.endsWith('Q1'));
    if (show) ctx.fillText(mode === 'weight' ? lbl : lbl.slice(0, 4), xI(i), pad.t + ch + 7);
  });
}

function getFilteredArchiveItems() {
  const items = state.career?.items || [];
  const q = ($('#arch-search')?.value || '').toLowerCase();
  const yr = $('#arch-year')?.value || 'all';
  const sp = $('#arch-sport')?.value || 'runs';
  const dev = $('#arch-device')?.value || 'all';

  return items.filter(x => {
    if (yr !== 'all' && !x.date.startsWith(yr)) return false;
    if (dev !== 'all' && x.device !== dev) return false;
    if (sp === 'runs' && x.sport !== 'run_out' && x.sport !== 'treadmill') return false;
    else if (sp === 'run_out' && x.sport !== 'run_out') return false;
    else if (sp === 'treadmill' && x.sport !== 'treadmill') return false;
    else if (sp === 'hm' && !(x.sport === 'run_out' && x.distance_km >= 20.0)) return false;
    else if (sp === '10k' && !((x.sport === 'run_out' || x.sport === 'treadmill') && x.distance_km >= 9.8)) return false;
    else if (sp === 'bike' && x.sport !== 'bike') return false;
    else if (sp === 'row' && x.sport !== 'row') return false;
    if (q) {
      const hay = `${x.date} ${x.display_name} ${x.exercise_type} ${x.device}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function renderArchiveTable() {
  const rows = getFilteredArchiveItems();
  const perPage = 50;
  const totalPages = Math.max(1, Math.ceil(rows.length / perPage));
  state.archPage = Math.min(Math.max(1, state.archPage), totalPages);
  const start = (state.archPage - 1) * perPage;
  const slice = rows.slice(start, start + perPage);

  $('#arch-count').textContent = `(${rows.length.toLocaleString()} sessions)`;
  const sportMeta = {
    run_out: ['Outdoor Run', 'b-long'],
    treadmill: ['Treadmill', 'b-easy'],
    bike: ['Biking', 'b-cross'],
    row: ['Rowing', 'b-cross'],
    other_cardio: ['Cardio', 'b-warmup'],
  };

  $('#arch-tbody').innerHTML = slice.map((x, idx) => {
    const [lbl, cls] = sportMeta[x.sport] || [x.exercise_type, 'b-warmup'];
    const devShort = (x.device || '—').replace('Google Pixel Watch ', 'Pixel Watch ');
    const telBadge = x.has_gps ? `<span class="badge b-long">GPS · Inspect</span>` : `<span class="badge b-warmup">HR · Inspect</span>`;
    return `
      <tr class="clickable" data-arch-idx="${start + idx}">
        <td class="mono" style="white-space:nowrap;font-weight:600">${esc(x.date)}</td>
        <td><span class="badge ${esc(cls)}">${esc(lbl)}</span></td>
        <td class="mono">${x.distance_km ? x.distance_km.toFixed(2) + 'k' : '—'}</td>
        <td class="mono">${fmtTime(x.active_time_s)}</td>
        <td class="mono">${fmtPace(x.avg_pace_s)}</td>
        <td class="mono">${x.avg_hr ? x.avg_hr.toFixed(0) : '—'}</td>
        <td class="mono" style="color:var(--violet)">${x.mobility?.cadence_spm ? x.mobility.cadence_spm + ' spm' : '—'}</td>
        <td class="mono" style="color:var(--emerald);font-weight:600">${x.ef_hrr ? x.ef_hrr.toFixed(3) : '—'}</td>
        <td style="white-space:nowrap;font-size:12px" class="muted">${esc(devShort)}</td>
        <td style="white-space:nowrap">${telBadge}</td>
      </tr>
    `;
  }).join('');

  $$('#arch-tbody tr').forEach(tr => {
    tr.addEventListener('click', () => {
      const item = rows[Number(tr.dataset.archIdx)];
      if (item) onInspectArchive(item);
    });
  });

  $('#arch-pager').innerHTML = `
    <span class="mono">Showing ${rows.length ? start + 1 : 0}–${Math.min(rows.length, start + perPage)} of ${rows.length.toLocaleString()}</span>
    <div style="display:flex;gap:6px;align-items:center">
      <button class="btn btn-sm" id="btn-arch-prev" ${state.archPage <= 1 ? 'disabled' : ''}>← Prev</button>
      <span class="mono">Page ${state.archPage} / ${totalPages}</span>
      <button class="btn btn-sm" id="btn-arch-next" ${state.archPage >= totalPages ? 'disabled' : ''}>Next →</button>
    </div>
  `;
  $('#btn-arch-prev')?.addEventListener('click', () => { state.archPage--; renderArchiveTable(); });
  $('#btn-arch-next')?.addEventListener('click', () => { state.archPage++; renderArchiveTable(); });
}

export function bindCareerEvents(inspectArchiveFn, opts = {}) {
  onInspectArchive = inspectArchiveFn;
  if (opts.onBackfill) onCareerBackfill = opts.onBackfill;
  if (opts.onOpenSettings) onOpenSettings = opts.onOpenSettings;

  $('#career-vol-pills')?.addEventListener('click', e => {
    const p = e.target.closest('.pill');
    if (!p) return;
    state.careerVolMode = p.dataset.mode;
    $$('#career-vol-pills .pill').forEach(x => x.classList.toggle('active', x === p));
    drawCareerVolChart();
  });

  $('#career-ef-pills')?.addEventListener('click', e => {
    const p = e.target.closest('.pill');
    if (!p) return;
    state.careerEfMode = p.dataset.mode;
    $$('#career-ef-pills .pill').forEach(x => x.classList.toggle('active', x === p));
    drawCareerEfChart();
  });

  $('#career-bio-pills')?.addEventListener('click', e => {
    const p = e.target.closest('.pill');
    if (!p) return;
    state.careerBioMode = p.dataset.mode;
    $$('#career-bio-pills .pill').forEach(x => x.classList.toggle('active', x === p));
    drawCareerBioChart();
  });

  $('#chart-career-bio')?.addEventListener('mousemove', e => {
    const pts = getCareerBioSeries();
    if (!pts.length) return;
    const rect = e.target.getBoundingClientRect(), mx = e.clientX - rect.left;
    const idx = pts.length === 1 ? 0 : Math.round(((mx - 46) / (rect.width - 66)) * (pts.length - 1));
    if (idx >= 0 && idx < pts.length) {
      state.hoverCareerBio = idx;
      const p = pts[idx];
      const mode = state.careerBioMode;
      let body = '';
      if (mode === 'hr') {
        body = `<div style="font-weight:700">${p.quarter}</div><div>Watch RHR: ${p.rhr ?? '—'} bpm · Sleep HR: ${p.sleep_hr ?? '—'} bpm</div><div>${p.rhr_n ? `${p.rhr_n}d RHR` : ''}${p.sleep_hr_n ? ` · ${p.sleep_hr_n} nights` : ''}</div>`;
      } else if (mode === 'vo2max') {
        body = `<div style="font-weight:700">${p.quarter}</div><div>Daily VO2max: ${p.vo2max} (${p.vo2max_n}d)</div>`;
      } else if (mode === 'hrv_ms') {
        body = `<div style="font-weight:700">${p.quarter}</div><div>Overnight HRV: ${p.hrv_ms} ms (${p.hrv_ms_n} nights)</div>`;
      } else {
        body = `<div style="font-weight:700">${p.date}</div><div>Weight: ${p.kg.toFixed(1)} kg</div>`;
      }
      placeTooltip($('#tip-career-bio'), body, mx, rect.width, 235, 10);
      drawCareerBioChart();
    }
  });
  $('#chart-career-bio')?.addEventListener('mouseleave', () => { state.hoverCareerBio = -1; $('#tip-career-bio')?.classList.add('hidden'); drawCareerBioChart(); });

  ['#arch-search', '#arch-year', '#arch-sport', '#arch-device'].forEach(sel => {
    const el = $(sel);
    if (!el) return;
    el.addEventListener(sel === '#arch-search' ? 'input' : 'change', () => {
      state.archPage = 1;
      renderArchiveTable();
    });
  });

  $('#chart-career-vol')?.addEventListener('mousemove', e => {
    const buckets = getCareerVolBuckets();
    if (!buckets.length) return;
    const rect = e.target.getBoundingClientRect(), mx = e.clientX - rect.left;
    const idx = Math.floor(((mx - 46) / (rect.width - 60)) * buckets.length);
    const tip = $('#tip-career-vol');
    if (idx >= 0 && idx < buckets.length) {
      state.hoverCareerVol = idx;
      const b = buckets[idx];
      const lbl = b.year || b.month;
      const runCnt = b.runs != null ? b.runs : ((b.out_runs || 0) + (b.tm_runs || 0));
      tip.innerHTML = `<div style="font-weight:700">${lbl} · ${b.total_km} km (${runCnt} runs)</div><div>Outdoor ${b.out_km}k · Treadmill ${b.tm_km}k</div><div>${b.run_hrs} hrs${b.median_ef_hrr ? ` · Med EF ${b.median_ef_hrr}` : ''}</div>`;
      tip.classList.remove('hidden');
      tip.style.left = Math.min(rect.width - 220, Math.max(8, mx + 12)) + 'px';
      tip.style.top = '10px';
      drawCareerVolChart();
    }
  });
  $('#chart-career-vol')?.addEventListener('click', () => {
    if (state.careerVolMode !== 'yearly') return;
    const buckets = getCareerVolBuckets();
    if (state.hoverCareerVol >= 0 && state.hoverCareerVol < buckets.length) {
      $('#arch-year').value = buckets[state.hoverCareerVol].year;
      state.archPage = 1;
      renderArchiveTable();
      toast(`Filtered archive to ${buckets[state.hoverCareerVol].year}`);
    }
  });
  $('#chart-career-vol')?.addEventListener('mouseleave', () => { state.hoverCareerVol = -1; $('#tip-career-vol').classList.add('hidden'); drawCareerVolChart(); });

  $('#chart-career-ef')?.addEventListener('mousemove', e => {
    const pts = (state.career?.ef_evolution || []).filter(p => p.median_ef != null);
    if (!pts.length) return;
    const rect = e.target.getBoundingClientRect(), mx = e.clientX - rect.left;
    const idx = pts.length === 1 ? 0 : Math.round(((mx - 44) / (rect.width - 60)) * (pts.length - 1));
    const tip = $('#tip-career-ef');
    if (idx >= 0 && idx < pts.length) {
      state.hoverCareerEf = idx;
      const p = pts[idx];
      tip.innerHTML = `<div style="font-weight:700">${esc(p.quarter)} (${p.count} outdoor runs)</div><div>Median EF: ${p.median_ef} · Peak: ${p.best_ef}</div><div>Avg ${fmtPace(p.avg_pace_s)}/km @ ${p.avg_hr} bpm · ${esc(p.device.replace('Google Pixel Watch ', 'PW'))}</div>`;
      tip.classList.remove('hidden');
      tip.style.left = Math.min(rect.width - 250, Math.max(8, mx + 12)) + 'px';
      tip.style.top = '10px';
      drawCareerEfChart();
    }
  });
  $('#chart-career-ef')?.addEventListener('mouseleave', () => { state.hoverCareerEf = -1; $('#tip-career-ef').classList.add('hidden'); drawCareerEfChart(); });
}
