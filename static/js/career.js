// 8-Year Career Archive: KPIs, Annual Goal bar, PR Board, and Searchable Archive Table.

import { $, $$, esc, fmtPace, fmtTime, state, toast } from './state.js';
import {
  bindCareerChartEvents,
  drawCareerEfChart,
  drawCareerVolChart,
  redrawCareerCharts,
  renderCareerBioPanel,
} from './career/charts.js';

export { redrawCareerCharts };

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

  const watchChain = (t.devices || []).map(([d]) => d.replace('Google Pixel Watch ', 'PW')).join(' · ');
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

  bindCareerChartEvents(year => {
    $('#arch-year').value = year;
    state.archPage = 1;
    renderArchiveTable();
    toast(`Filtered archive to ${year}`);
  });

  ['#arch-search', '#arch-year', '#arch-sport', '#arch-device'].forEach(sel => {
    const el = $(sel);
    if (!el) return;
    el.addEventListener(sel === '#arch-search' ? 'input' : 'change', () => {
      state.archPage = 1;
      renderArchiveTable();
    });
  });
}
