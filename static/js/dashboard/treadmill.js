// Dashboard multi-treadmill empirical speed calibration chart & interactive panel converter.

import { $, $$, css, esc, fmtPace, state } from '../state.js';
import { setupCanvas } from '../charts.js';

let projectedPts = [];

function getActiveTreadmill() {
  const list = state.treadmills || [];
  if (!list.length) return null;
  return list.find(t => t.id === state.selectedTreadmillId) || list[0];
}

function fmtKmhPace(kmh) {
  if (!kmh || !isFinite(kmh) || kmh <= 0) return '—';
  return fmtPace(3600 / kmh);
}

function kindColor(kind) {
  if (kind === 'racer' || kind === 'kick') return css('--amber', '#f59e0b');
  if (kind === 'ref') return css('--emerald', '#10b981');
  if (kind === 'other') return css('--violet', '#a78bfa');
  return css('--accent', '#38bdf8');
}

function populateSelector() {
  const sel = $('#tm-select');
  const list = state.treadmills || [];
  if (!sel) return;
  if (!state.selectedTreadmillId || !list.some(t => t.id === state.selectedTreadmillId)) {
    const saved = localStorage.getItem('runlab-treadmill-id');
    state.selectedTreadmillId = (saved && list.some(t => t.id === saved)) ? saved : (list[0]?.id || null);
  }
  sel.innerHTML = list.map(t => {
    const loc = t.location ? ` · ${t.location}` : '';
    const inc = t.incline_label ? ` (${t.incline_label})` : '';
    return `<option value="${esc(t.id)}">${esc(t.name)}${esc(loc)}${esc(inc)}</option>`;
  }).join('');
  if (state.selectedTreadmillId) sel.value = state.selectedTreadmillId;
}

function syncSliderBounds(tm, resetValue = false) {
  const slider = $('#tm-slider');
  if (!slider || !tm) return;
  const s = tm.slider || {};
  const min = Number(s.min ?? 8.0);
  const max = Number(s.max ?? 18.0);
  const step = Number(s.step ?? 0.1);
  const def = Number(s.default ?? ((min + max) / 2));
  slider.min = String(min);
  slider.max = String(max);
  slider.step = String(step);
  if (resetValue || state.tmSliderVal == null || state.tmSliderVal < min || state.tmSliderVal > max) {
    state.tmSliderVal = def;
  }
  slider.value = String(state.tmSliderVal);
}

function renderZonePills(tm) {
  const wrap = $('#tm-zone-pills');
  if (!wrap) return;
  const zones = tm?.zones || [];
  if (!zones.length) {
    wrap.innerHTML = '';
    return;
  }
  const cur = Number(state.tmSliderVal);
  wrap.innerHTML = zones.map(z => {
    const active = Math.abs(cur - Number(z.tm)) < 0.06 ? ' active' : '';
    return `<button type="button" class="pill${active}" data-tm="${esc(z.tm)}">${esc(z.label)}</button>`;
  }).join('');
}

function updateReadout(tm) {
  if (!tm) return;
  const valEl = $('#tm-panel-val');
  const chipsEl = $('#tm-chips');
  const metaEl = $('#tm-meta');
  const legendEl = $('#tm-legend');
  const fit = tm.fit;
  const panelKmh = Number(state.tmSliderVal ?? tm.slider?.default ?? 12.0);

  if (valEl) valEl.textContent = `${panelKmh.toFixed(1)} km/h`;

  if (metaEl) {
    const parts = [];
    if (tm.incline_label) parts.push(tm.incline_label);
    if (tm.specs) parts.push(tm.specs);
    metaEl.textContent = parts.length ? `(${parts.join(' · ')})` : '';
  }

  if (chipsEl) {
    const chips = [];
    if (fit) {
      const real = fit.slope * panelKmh + fit.intercept;
      const biasPct = (panelKmh / real - 1) * 100;
      const biasSign = biasPct >= 0 ? '+' : '';
      const biasCol = Math.abs(biasPct) > 6 ? 'var(--amber)' : 'var(--emerald)';
      chips.push(`<span>Real <b style="color:var(--accent)">${real.toFixed(2)} km/h</b></span>`);
      chips.push(`<span>Pace <b>${fmtKmhPace(real)}/km</b></span>`);
      if (tm.hr_model && tm.hr_model.slope) {
        const estHr = Math.round((real - Number(tm.hr_model.intercept || 0)) / Number(tm.hr_model.slope));
        if (estHr >= 90 && estHr <= 210) {
          chips.push(`<span>Est HR <b style="color:var(--rose)">~${estHr} bpm</b></span>`);
        }
      }
      chips.push(`<span>Panel <b style="color:${biasCol}">${biasSign}${biasPct.toFixed(1)}%</b></span>`);
      chips.push(
        `<span class="muted">y = ${fit.slope.toFixed(3)}x + ${fit.intercept.toFixed(2)} · R² ${fit.r2.toFixed(2)}` +
        (fit.se > 0 ? ` (±${fit.se.toFixed(2)})` : '') +
        `</span>`
      );
    } else {
      chips.push(`<span class="muted">Add ≥2 calibration points to fit linear curve (${(tm.points || []).length} logged)</span>`);
    }
    chipsEl.innerHTML = chips.join('');
  }

  if (legendEl) {
    const entries = tm.legend && tm.legend.length
      ? tm.legend
      : [
          { kind: 'daily', label: 'Daily Trainer', shape: 'dot' },
          { kind: 'racer', label: 'Carbon Racer', shape: 'dot' },
        ];
    const itemsHtml = entries.map(item => {
      const col = kindColor(item.kind);
      let swatch;
      if (item.shape === 'ring') {
        swatch = `<span class="tm-swatch tm-swatch-ring" style="border-color:${col}"></span>`;
      } else if (item.shape === 'diamond') {
        swatch = `<span class="tm-swatch tm-swatch-diamond" style="background:${col}"></span>`;
      } else {
        swatch = `<span class="tm-swatch" style="background:${col}"></span>`;
      }
      return `<span class="tm-leg-item">${swatch}${esc(item.label)}</span>`;
    }).join('');
    legendEl.innerHTML =
      `<span class="tm-leg-group">${itemsHtml}<span class="tm-leg-item"><span class="tm-swatch-dash"></span>1:1 True Speed</span></span>` +
      `<span>Hover points for session details · Drag slider to convert speed</span>`;
  }

  // Highlight active zone pill
  $$('#tm-zone-pills .pill').forEach(btn => {
    btn.classList.toggle('active', Math.abs(panelKmh - Number(btn.dataset.tm)) < 0.06);
  });
}

export function renderTreadmillCard(resetSlider = false) {
  const card = $('#card-treadmill');
  if (!card) return;
  const list = state.treadmills || [];
  if (!list.length) {
    card.classList.add('hidden');
    return;
  }
  card.classList.remove('hidden');
  populateSelector();
  const tm = getActiveTreadmill();
  syncSliderBounds(tm, resetSlider);
  renderZonePills(tm);
  updateReadout(tm);
  drawTreadmillChart();
}

export function drawTreadmillChart() {
  const canvas = $('#chart-treadmill');
  const tm = getActiveTreadmill();
  if (!canvas || !tm || $('#card-treadmill')?.classList.contains('hidden')) return;

  const { ctx, w, h } = setupCanvas(canvas, 265);
  const fit = tm.fit;
  const pts = tm.points || [];
  const s = tm.slider || {};

  const cFg = css('--fg', '#f1f5f9');
  const cMuted = css('--muted', '#94a3b8');
  const cBorder = css('--border', 'rgba(148,163,184,0.16)');
  const cSurface = css('--surface', '#121826');
  const cAccent = css('--accent', '#38bdf8');
  const cWarn = css('--amber', '#f59e0b');

  // Dynamic axis ranges so future treadmills with different speeds scale cleanly
  const allX = [Number(s.min ?? 10), Number(s.max ?? 17), ...pts.map(p => Number(p.tm))];
  const allY = [...pts.map(p => Number(p.out))];
  if (fit) {
    allY.push(fit.slope * Number(s.min ?? 10) + fit.intercept);
    allY.push(fit.slope * Number(s.max ?? 17) + fit.intercept);
  } else {
    allY.push(Number(s.min ?? 10), Number(s.max ?? 17));
  }
  const xMin = Math.floor(Math.min(...allX) - 0.5);
  const xMax = Math.ceil(Math.max(...allX) + 0.3);
  const yMin = Math.floor(Math.min(...allY) - 0.8);
  const yMax = Math.ceil(Math.max(...allY, xMax - 0.5) + 0.5);

  const pad = { l: 48, r: 18, t: 16, b: 36 };
  const cw = w - pad.l - pad.r;
  const ch = h - pad.t - pad.b;
  const xOf = v => pad.l + ((v - xMin) / (xMax - xMin)) * cw;
  const yOf = v => pad.t + (1 - (v - yMin) / (yMax - yMin)) * ch;

  // Grid & integer ticks
  ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.strokeStyle = cBorder;
  ctx.lineWidth = 1;

  for (let y = Math.ceil(yMin); y <= Math.floor(yMax); y += 1) {
    const py = yOf(y);
    ctx.beginPath(); ctx.moveTo(pad.l, py); ctx.lineTo(w - pad.r, py); ctx.stroke();
    ctx.fillStyle = cMuted; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    ctx.fillText(String(y), pad.l - 8, py);
  }
  for (let x = Math.ceil(xMin); x <= Math.floor(xMax); x += 1) {
    const px = xOf(x);
    ctx.beginPath(); ctx.moveTo(px, pad.t); ctx.lineTo(px, pad.t + ch); ctx.stroke();
    ctx.fillStyle = cMuted; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    ctx.fillText(String(x), px, pad.t + ch + 6);
  }

  // Axis labels
  ctx.fillStyle = cMuted;
  ctx.font = '11.5px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
  const incTxt = tm.incline_label ? ` @ ${tm.incline_label}` : '';
  ctx.fillText(`${tm.name} Panel Speed${incTxt} (km/h)`, pad.l + cw / 2, h - 1);

  ctx.save();
  ctx.translate(12, pad.t + ch / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  ctx.fillText('Real Outdoor Speed (km/h)', 0, 0);
  ctx.restore();

  // Clip plot area
  ctx.save();
  ctx.beginPath(); ctx.rect(pad.l, pad.t, cw, ch); ctx.clip();

  // 1:1 identity line (y = x)
  const idLo = Math.max(xMin, yMin);
  const idHi = Math.min(xMax, yMax);
  ctx.strokeStyle = cMuted;
  ctx.globalAlpha = 0.55;
  ctx.setLineDash([5, 4]);
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(xOf(idLo), yOf(idLo));
  ctx.lineTo(xOf(idHi), yOf(idHi));
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;

  ctx.fillStyle = cMuted;
  ctx.font = '11px ui-monospace, monospace';
  ctx.textAlign = 'right'; ctx.textBaseline = 'bottom';
  const lblId = idHi - 0.65;
  ctx.fillText('1:1 True Speed', xOf(lblId), yOf(lblId) - 4);

  if (fit) {
    const fx1 = Math.max(xMin, Number(s.min ?? xMin) - 0.2);
    const fx2 = Math.min(xMax, Number(s.max ?? xMax) + 0.1);

    // +-1 SE shaded band
    if (fit.se > 0) {
      ctx.fillStyle = cAccent;
      ctx.globalAlpha = 0.12;
      ctx.beginPath();
      ctx.moveTo(xOf(fx1), yOf(fit.slope * fx1 + fit.intercept + fit.se));
      ctx.lineTo(xOf(fx2), yOf(fit.slope * fx2 + fit.intercept + fit.se));
      ctx.lineTo(xOf(fx2), yOf(fit.slope * fx2 + fit.intercept - fit.se));
      ctx.lineTo(xOf(fx1), yOf(fit.slope * fx1 + fit.intercept - fit.se));
      ctx.closePath();
      ctx.fill();
      ctx.globalAlpha = 1;
    }

    // Solid regression line
    ctx.strokeStyle = cAccent;
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.moveTo(xOf(fx1), yOf(fit.slope * fx1 + fit.intercept));
    ctx.lineTo(xOf(fx2), yOf(fit.slope * fx2 + fit.intercept));
    ctx.stroke();

    // Crossover marker
    if (fit.crossover_kmh != null && fit.crossover_kmh >= xMin && fit.crossover_kmh <= xMax) {
      const cxVal = fit.crossover_kmh;
      ctx.strokeStyle = cWarn;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(xOf(cxVal), yOf(cxVal), 5.5, 0, Math.PI * 2);
      ctx.stroke();
      if (w >= 460) {
        ctx.fillStyle = cFg;
        ctx.font = '11px ui-monospace, monospace';
        ctx.textAlign = 'left'; ctx.textBaseline = 'bottom';
        ctx.fillText(`1:1 @ ${cxVal.toFixed(1)}`, xOf(cxVal) + 8, yOf(cxVal) - 4);
      }
    }

    // Interactive slider crosshair
    const selTm = Number(state.tmSliderVal ?? s.default ?? 12.0);
    const selOut = fit.slope * selTm + fit.intercept;
    const sx = xOf(selTm), sy = yOf(selOut);

    ctx.strokeStyle = cAccent;
    ctx.globalAlpha = 0.45;
    ctx.setLineDash([3, 3]);
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.moveTo(sx, pad.t + ch); ctx.lineTo(sx, sy);
    ctx.lineTo(pad.l, sy);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;

    // Vertical gap indicator between 1:1 and fit at slider speed
    if (selTm <= yMax && Math.abs(selTm - selOut) > 0.2) {
      const yOne = yOf(selTm);
      ctx.strokeStyle = cWarn;
      ctx.globalAlpha = 0.55;
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(sx, yOne); ctx.lineTo(sx, sy); ctx.stroke();
      ctx.globalAlpha = 1;
    }

    ctx.fillStyle = cAccent;
    ctx.beginPath(); ctx.arc(sx, sy, 5, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = cSurface; ctx.lineWidth = 1.8; ctx.stroke();
  }

  // Empirical points
  projectedPts = pts.map((p, idx) => {
    const px = xOf(Number(p.tm));
    const py = yOf(Number(p.out));
    const isHover = idx === state.hoverTm;
    const r = isHover ? 7 : 5.2;
    const col = kindColor(p.kind);

    if (p.kind === 'ref') {
      ctx.save();
      ctx.translate(px, py);
      ctx.rotate(Math.PI / 4);
      ctx.fillStyle = col;
      ctx.fillRect(-r * 0.85, -r * 0.85, r * 1.7, r * 1.7);
      ctx.strokeStyle = cSurface; ctx.lineWidth = 1.5;
      ctx.strokeRect(-r * 0.85, -r * 0.85, r * 1.7, r * 1.7);
      ctx.restore();
      if (w >= 460 && p.label) {
        ctx.fillStyle = col;
        ctx.font = '11px ui-monospace, monospace';
        ctx.textAlign = 'right'; ctx.textBaseline = 'bottom';
        ctx.fillText(`${p.label.replace(/^.*\s/, '')} ${Number(p.tm).toFixed(1)}→${Number(p.out).toFixed(1)}`, px - 9, py - 5);
      }
    } else if (p.kind === 'kick') {
      ctx.fillStyle = cSurface;
      ctx.beginPath(); ctx.arc(px, py, r, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = col; ctx.lineWidth = 2.2; ctx.stroke();
    } else {
      ctx.fillStyle = col;
      ctx.beginPath(); ctx.arc(px, py, r, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = cSurface; ctx.lineWidth = 1.6; ctx.stroke();
    }
    return { px, py, p };
  });

  ctx.restore();
}

export function bindTreadmillEvents() {
  const sel = $('#tm-select');
  const slider = $('#tm-slider');
  const zoneWrap = $('#tm-zone-pills');
  const canvas = $('#chart-treadmill');
  const tip = $('#tip-treadmill');

  sel?.addEventListener('change', () => {
    state.selectedTreadmillId = sel.value;
    localStorage.setItem('runlab-treadmill-id', sel.value);
    state.hoverTm = -1;
    renderTreadmillCard(true);
  });

  slider?.addEventListener('input', () => {
    state.tmSliderVal = Number(slider.value);
    const tm = getActiveTreadmill();
    updateReadout(tm);
    drawTreadmillChart();
  });

  zoneWrap?.addEventListener('click', e => {
    const btn = e.target.closest('.pill[data-tm]');
    if (!btn) return;
    const val = Number(btn.dataset.tm);
    if (!isFinite(val)) return;
    state.tmSliderVal = val;
    if (slider) slider.value = String(val);
    const tm = getActiveTreadmill();
    updateReadout(tm);
    drawTreadmillChart();
  });

  canvas?.addEventListener('mousemove', e => {
    const rect = canvas.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    let best = -1, bestDist = 20;
    projectedPts.forEach((pt, i) => {
      const d = Math.hypot(pt.px - mx, pt.py - my);
      if (d < bestDist) { bestDist = d; best = i; }
    });
    if (best !== state.hoverTm) {
      state.hoverTm = best;
      drawTreadmillChart();
    }
    if (best >= 0 && tip) {
      const { p, px, py } = projectedPts[best];
      const tmV = Number(p.tm), outV = Number(p.out);
      const bias = (tmV / outV - 1) * 100;
      const meta = [p.shoe, p.dur].filter(Boolean).join(' · ');
      const hrStr = p.hr != null ? `HR ${Number(p.hr).toFixed(1)} bpm · ` : '';
      tip.innerHTML =
        `<div style="font-weight:700;color:var(--fg)">${esc(p.label || 'Calibration Point')}</div>` +
        (meta ? `<div class="muted">${esc(meta)}</div>` : '') +
        `<div>Panel <b>${tmV.toFixed(1)}</b> (${fmtKmhPace(tmV)}) → Real <b>${outV.toFixed(2)}</b> (${fmtKmhPace(outV)})</div>` +
        `<div class="muted">${hrStr}Panel ${bias >= 0 ? '+' : ''}${bias.toFixed(1)}%</div>`;
      tip.classList.remove('hidden');
      const tipW = tip.offsetWidth || 235;
      const tipH = tip.offsetHeight || 72;
      const left = px + 14 + tipW > rect.width ? Math.max(8, px - tipW - 14) : px + 14;
      const top = Math.max(6, Math.min(rect.height - tipH - 6, py - tipH / 2));
      tip.style.left = `${left}px`;
      tip.style.top = `${top}px`;
    } else if (tip) {
      tip.classList.add('hidden');
    }
  });

  canvas?.addEventListener('mouseleave', () => {
    if (state.hoverTm !== -1) {
      state.hoverTm = -1;
      drawTreadmillChart();
    }
    tip?.classList.add('hidden');
  });
}
