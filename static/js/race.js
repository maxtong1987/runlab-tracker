// Race Plan Checklist & Half Marathon Pace / Split / 3-Gel Planner.

import { $, $$, api, esc, fmtPace, fmtTime, state, toast } from './state.js';

export function renderPlan() {
  if (!state.plan) return;
  const items = state.plan.items || [];
  const heading = $('#plan-heading');
  if (heading) {
    const rName = state.plan.race_name || 'Race Training Plan';
    const rDate = state.plan.race_date ? ` → ${state.plan.race_date}` : '';
    heading.textContent = `${rName}${rDate}`;
  }
  const done = items.filter(i => i.done).length;
  $('#plan-progress').textContent = items.length
    ? `${done} / ${items.length} key sessions completed`
    : 'Configure your target race & checklist in Settings or data/plan.json';

  if (!items.length) {
    $('#plan-list').innerHTML = `
      <div class="muted" style="font-size:13px;line-height:1.6;padding:8px 0">
        No training checklist items yet. Set your race name, date, and target time in <strong>Settings</strong> (gear icon) or add weekly sessions to <code>data/plan.json</code>.
      </div>
    `;
    return;
  }

  const grouped = new Map();
  items.forEach(it => {
    if (!grouped.has(it.week)) grouped.set(it.week, []);
    grouped.get(it.week).push(it);
  });

  $('#plan-list').innerHTML = Array.from(grouped.entries()).map(([wk, list]) => `
    <div class="plan-week">
      <div class="plan-week-title">${esc(wk)}</div>
      ${list.map(it => `
        <label class="plan-item ${it.done ? 'done' : ''}">
          <input type="checkbox" data-id="${esc(it.id)}" ${it.done ? 'checked' : ''} />
          <span class="plan-day mono">${esc(it.day)}</span>
          <span class="plan-text">${esc(it.title)}</span>
        </label>
      `).join('')}
    </div>
  `).join('');

  $$('#plan-list input[type="checkbox"]').forEach(cb => {
    cb.addEventListener('change', async () => {
      const it = state.plan.items.find(x => x.id === cb.dataset.id);
      if (it) it.done = cb.checked;
      renderPlan();
      await api('/api/plan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(state.plan) });
      toast('Plan updated');
    });
  });
}

export function renderRaceCalc(syncSlider = false) {
  const slider = $('#calc-slider');
  if (syncSlider && state.plan?.target_time_sec && slider) {
    const clamped = Math.max(Number(slider.min), Math.min(Number(slider.max), Number(state.plan.target_time_sec)));
    slider.value = String(clamped);
  }
  const sec = Number(slider.value);
  $('#calc-time-display').textContent = fmtTime(sec);

  const badge = $('#race-age-badge');
  if (badge) {
    const sex = state.plan?.sex ? (String(state.plan.sex).toLowerCase().startsWith('f') ? 'F' : 'M') : '';
    const age = state.plan?.age;
    badge.textContent = sex && age ? `${sex}${age} · 21.1 km` : '21.1 km Planner';
  }

  const avgPace = sec / 21.0975;
  const openWr = String(state.plan?.sex || '').toLowerCase().startsWith('f') ? 3772 : 3451;
  const gradePct = (openWr / sec) * 100;
  const k10Eq = avgPace * 10;
  const fmEst = sec * 2.09;

  $('#calc-kpis').innerHTML = [
    ['Avg Pace', `${fmtPace(avgPace)}/km`],
    ['10K Split', fmtTime(k10Eq)],
    ['World-Std %', `${gradePct.toFixed(1)}%`],
    ['Est. Marathon', fmtTime(fmEst)],
  ].map(([l, v]) => `<div class="mini-kpi"><div class="lbl">${l}</div><div class="val mono">${v}</div></div>`).join('');

  const p1 = avgPace + 2.0, p2 = avgPace, p3 = avgPace - 2.5;
  const t5 = p1 * 5, t10 = t5 + p2 * 5, t15 = t10 + p2 * 5;
  const g1m = Math.round((sec / 60) * 0.26);
  const g2m = Math.round((sec / 60) * 0.50);
  const g3m = Math.round((sec / 60) * 0.72);

  $('#calc-splits').innerHTML = `
    <table>
      <thead><tr><th>Segment</th><th>Target Pace</th><th>Split Target</th><th>Cue</th></tr></thead>
      <tbody>
        <tr><td>KM 1–5</td><td class="mono">${fmtPace(p1)}/km</td><td class="mono">${fmtTime(t5)}</td><td class="muted">Relaxed start, hold back early surges</td></tr>
        <tr><td>KM 6–10</td><td class="mono">${fmtPace(p2)}/km</td><td class="mono">${fmtTime(t10)}</td><td class="muted">Lock rhythm · Gel #1 @ ${g1m}m</td></tr>
        <tr><td>KM 11–15</td><td class="mono">${fmtPace(p2)}/km</td><td class="mono">${fmtTime(t15)}</td><td class="muted">Gel #2 (+Caf) @ ${g2m}m · stay smooth</td></tr>
        <tr><td>KM 16–21.1</td><td class="mono" style="color:var(--emerald);font-weight:700">${fmtPace(p3)}/km</td><td class="mono" style="font-weight:700">${fmtTime(sec)}</td><td class="muted">Gel #3 @ ${g3m}m · strong negative split</td></tr>
      </tbody>
    </table>
  `;

  $('#calc-gels').innerHTML = `
    <div class="gel-box"><div class="mono" style="font-weight:700;color:var(--amber)">${g1m} min (~KM ${(g1m * 60 / avgPace).toFixed(1)})</div><div style="font-size:12px;margin-top:2px">Gel #1 + water</div><div class="muted" style="font-size:11px">25–30g carbs · electrolytes</div></div>
    <div class="gel-box"><div class="mono" style="font-weight:700;color:var(--amber)">${g2m} min (~KM ${(g2m * 60 / avgPace).toFixed(1)})</div><div style="font-size:12px;margin-top:2px">Gel #2 + Caffeine</div><div class="muted" style="font-size:11px">25g carbs · 50–75mg caf</div></div>
    <div class="gel-box"><div class="mono" style="font-weight:700;color:var(--amber)">${g3m} min (~KM ${(g3m * 60 / avgPace).toFixed(1)})</div><div style="font-size:12px;margin-top:2px">Gel #3 + water</div><div class="muted" style="font-size:11px">25–30g carbs · final 5k fuel</div></div>
  `;
}

export function bindRaceEvents() {
  $('#calc-slider').addEventListener('input', () => renderRaceCalc(false));
}
