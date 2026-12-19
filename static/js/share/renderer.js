// Pure 1080p Canvas renderer for Instagram Share Studio cards & transparent stickers.

import { efVal, fmtPace, fmtTime, typeInfo } from '../state.js';
import { lttb } from '../charts.js';

export const FORMATS = {
  story:   { w: 1080, h: 1920, label: 'IG Story 9:16' },
  post:    { w: 1080, h: 1350, label: 'IG Post 4:5' },
  square:  { w: 1080, h: 1080, label: 'Square 1:1' },
  sticker: { w: 1080, h: 1350, label: 'Transparent Sticker', transparent: true },
};

export const THEMES = {
  ember: {
    bg1: '#0b0c10', bg2: '#1a1110', glow: 'rgba(252, 76, 2, 0.34)',
    fg: '#ffffff', muted: 'rgba(255,255,255,0.68)', accent: '#fc4c02',
    accent2: '#ff8a3d', cardBg: 'rgba(255,255,255,0.08)', cardBorder: 'rgba(255,255,255,0.14)',
  },
  midnight: {
    bg1: '#070b14', bg2: '#0f1b33', glow: 'rgba(56, 189, 248, 0.28)',
    fg: '#f8fafc', muted: 'rgba(226,232,240,0.68)', accent: '#38bdf8',
    accent2: '#10b981', cardBg: 'rgba(255,255,255,0.07)', cardBorder: 'rgba(148,163,184,0.18)',
  },
  emerald: {
    bg1: '#06110e', bg2: '#0c241d', glow: 'rgba(16, 185, 129, 0.30)',
    fg: '#f8fafc', muted: 'rgba(209,250,229,0.70)', accent: '#10b981',
    accent2: '#34d399', cardBg: 'rgba(255,255,255,0.07)', cardBorder: 'rgba(16,185,129,0.24)',
  },
  light: {
    bg1: '#f8fafc', bg2: '#e2e8f0', glow: 'rgba(252, 76, 2, 0.14)',
    fg: '#0f172a', muted: 'rgba(15,23,42,0.60)', accent: '#fc4c02',
    accent2: '#0284c7', cardBg: 'rgba(15,23,42,0.05)', cardBorder: 'rgba(15,23,42,0.12)',
  },
  sticker_white: {
    transparent: true,
    fg: '#ffffff', muted: 'rgba(255,255,255,0.82)', accent: '#fc4c02',
    accent2: '#ff8a3d', cardBg: 'rgba(0,0,0,0.28)', cardBorder: 'rgba(255,255,255,0.22)',
    shadow: 'rgba(0,0,0,0.55)',
  },
  sticker_dark: {
    transparent: true,
    fg: '#0f172a', muted: 'rgba(15,23,42,0.75)', accent: '#fc4c02',
    accent2: '#0284c7', cardBg: 'rgba(255,255,255,0.55)', cardBorder: 'rgba(15,23,42,0.16)',
    shadow: 'rgba(255,255,255,0.35)',
  },
};

const FONT_DISPLAY = '"Barlow Condensed", "Arial Narrow", "Impact", "Helvetica Neue", sans-serif';
const FONT_TECH = '"Chakra Petch", "Barlow Condensed", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
const KINETIC_R_D = 'M18 48L24.5 16H41.5C47.8 16 51.2 19.6 49.8 25.8C48.7 30.6 45.2 33.7 39.6 34.7L46.5 48H36.6L30.8 35.6H29.4L26.8 48H18ZM31.2 28.4H37.8C40.4 28.4 41.8 27.1 42.3 25.1C42.8 23.1 41.6 22 39 22H32.5L31.2 28.4Z';
const KINETIC_CUT_D = 'M13 36.5L51 22.5L51 26.2L13 40.2Z';

let sportyFontsLoaded = false;
export function ensureSportyFonts(onReady) {
  if (sportyFontsLoaded || !document.fonts?.load) return;
  Promise.all([
    document.fonts.load('italic 900 72px "Barlow Condensed"'),
    document.fonts.load('italic 800 58px "Barlow Condensed"'),
    document.fonts.load('700 28px "Barlow Condensed"'),
    document.fonts.load('700 24px "Chakra Petch"'),
  ]).then(() => {
    sportyFontsLoaded = true;
    if (onReady) onReady();
  }).catch(() => {});
}

export function defaultTitle(w) {
  const ti = typeInfo(w.type);
  if (w.is_treadmill || (w.route_bearing || '').toLowerCase().includes('treadmill')) {
    return (w.type === 'intervals' || w.type === 'tempo_threshold') ? 'Treadmill Threshold' : 'Treadmill Run';
  }
  if (w.type === 'cross_train_row') return 'Indoor Rowing · L2';
  if (w.type === 'cross_train_bike') return 'Cycling Session';
  if ((w.distance_km || 0) >= 20.5) return 'Half Marathon Run';
  return `${ti.label} Run`;
}

export function defaultSubtitle(w) {
  const parts = [];
  if (w.is_treadmill || (w.route_bearing || '').toLowerCase().includes('treadmill')) {
    const m = (w.notes || '').match(/(4×6m[^)]+|15\.?0?\s*km\/h[^,.]*|11\.?0?\s*km\/h[^,.]*)/i);
    parts.push(m ? m[1].trim() : 'Indoor Treadmill');
  } else if (w.route_bearing && !w.route_bearing.startsWith('Indoor/')) {
    parts.push(w.route_bearing.replace(/\s*\(.*?\)/, '').replace(/->/g, '→'));
  }
  if (w.weather && w.weather !== 'Indoor AC') parts.push(w.weather.split(',').slice(0, 2).join(','));
  else if (w.weather) parts.push(w.weather);
  return parts.join(' · ') || (w.device || 'Watch');
}

function fmtPrettyDate(dateStr) {
  if (!dateStr) return '';
  try {
    return new Date(dateStr + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }).toUpperCase();
  } catch {
    return dateStr;
  }
}

function drawRoundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawCoverImage(ctx, img, w, h) {
  const iw = img.naturalWidth || img.width;
  const ih = img.naturalHeight || img.height;
  const scale = Math.max(w / iw, h / ih);
  const sw = iw * scale, sh = ih * scale;
  ctx.drawImage(img, (w - sw) / 2, (h - sh) / 2, sw, sh);
}

function drawFittedText(ctx, text, x, y, maxW, {
  weight = '800', style = '', size = 48, minSize = 16,
  family = FONT_DISPLAY, color = '#fff', align = 'left', baseline = 'top', tracking = 0,
} = {}) {
  const s = String(text ?? '');
  let sz = size;
  const setFont = cur => { ctx.font = `${style ? style + ' ' : ''}${weight} ${cur}px ${family}`; };
  if ('letterSpacing' in ctx) ctx.letterSpacing = tracking ? `${tracking}px` : '0px';
  setFont(sz);
  while (sz > minSize && ctx.measureText(s).width > maxW) {
    sz -= 2;
    setFont(sz);
  }
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.textBaseline = baseline;
  ctx.fillText(s, x, y, maxW);
  if ('letterSpacing' in ctx) ctx.letterSpacing = '0px';
  return sz;
}

function drawValueUnit(ctx, val, unit, x, y, maxW, {
  valSize = 86, unitSize = 30, minValSize = 26,
  valStyle = 'italic', valWeight = '900',
  unitWeight = '700', unitStyle = 'italic',
  valColor = '#fff', unitColor = 'rgba(255,255,255,0.68)',
  gap = 8,
} = {}) {
  const v = String(val ?? ''), u = String(unit ?? '');
  let vs = valSize, us = unitSize;
  const measurePair = (curV, curU) => {
    ctx.font = `${valStyle ? valStyle + ' ' : ''}${valWeight} ${curV}px ${FONT_DISPLAY}`;
    const vw = ctx.measureText(v).width;
    if (!u) return { vw, uw: 0, total: vw };
    ctx.font = `${unitStyle ? unitStyle + ' ' : ''}${unitWeight} ${curU}px ${FONT_TECH}`;
    const uw = ctx.measureText(u).width;
    return { vw, uw, total: vw + gap + uw };
  };
  let m = measurePair(vs, us);
  while (vs > minValSize && m.total > maxW) {
    vs = Math.max(minValSize, vs - 2);
    us = Math.max(14, Math.round(unitSize * (vs / valSize)));
    m = measurePair(vs, us);
  }
  const baseY = y + Math.round(valSize * 0.82);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.font = `${valStyle ? valStyle + ' ' : ''}${valWeight} ${vs}px ${FONT_DISPLAY}`;
  ctx.fillStyle = valColor;
  ctx.fillText(v, x, baseY);
  if (u) {
    ctx.font = `${unitStyle ? unitStyle + ' ' : ''}${unitWeight} ${us}px ${FONT_TECH}`;
    ctx.fillStyle = unitColor;
    ctx.fillText(u, x + m.vw + gap, baseY - 2);
  }
}

function drawGpsRoute(ctx, pts, box, theme) {
  if (!pts || pts.length < 2) return false;
  const lats = pts.map(p => p[0]), lons = pts.map(p => p[1]);
  const minLat = Math.min(...lats), maxLat = Math.max(...lats);
  const minLon = Math.min(...lons), maxLon = Math.max(...lons);
  const cosLat = Math.cos(((minLat + maxLat) / 2) * Math.PI / 180);
  const spanX = Math.max(0.0005, (maxLon - minLon) * cosLat);
  const spanY = Math.max(0.0005, maxLat - minLat);

  const pad = 42;
  const availW = box.w - pad * 2, availH = box.h - pad * 2;
  const scale = Math.min(availW / spanX, availH / spanY);
  const ox = box.x + pad + (availW - spanX * scale) / 2;
  const oy = box.y + pad + (availH - spanY * scale) / 2;
  const proj = (lat, lon) => [ox + (lon - minLon) * cosLat * scale, oy + (maxLat - lat) * scale];

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = theme.accent;
  ctx.shadowColor = theme.accent;
  ctx.shadowBlur = 28;
  ctx.lineWidth = 11;
  ctx.beginPath();
  pts.forEach((p, i) => {
    const [x, y] = proj(p[0], p[1]);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();

  ctx.shadowBlur = 0;
  ctx.strokeStyle = theme.accent2;
  ctx.lineWidth = 4.5;
  ctx.stroke();

  const [sx, sy] = proj(pts[0][0], pts[0][1]);
  const [ex, ey] = proj(pts[pts.length - 1][0], pts[pts.length - 1][1]);
  ctx.fillStyle = '#10b981';
  ctx.beginPath(); ctx.arc(sx, sy, 12, 0, Math.PI * 2); ctx.fill();
  ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 4; ctx.stroke();

  ctx.fillStyle = theme.accent;
  ctx.beginPath(); ctx.arc(ex, ey, 13, 0, Math.PI * 2); ctx.fill();
  ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 4.5; ctx.stroke();
  ctx.restore();
  return true;
}

function getHrSeries(tel) {
  if (!tel) return [];
  const toLttb = (pairs, maxN = 220) => lttb(pairs, maxN).map(p => ({ x: p[0], hr: p[1] }));
  if (tel.mode === 'indoor_hr') {
    if (tel.hr_sec_series?.length >= 10) return toLttb(tel.hr_sec_series);
    if (tel.hr_series?.length) return toLttb(tel.hr_series);
  }
  if (tel.mode === 'gps_run') {
    if (tel.sec_series?.length >= 10) return toLttb(tel.sec_series.filter(p => p[3] > 60).map(p => [p[0], p[3]]));
    if (tel.series?.length) return toLttb(tel.series.filter(p => p[2] > 60).map(p => [p[0], p[2]]));
  }
  return [];
}

function drawHrWaveform(ctx, pts, box, theme, isTreadmill) {
  if (!pts || pts.length < 3) return false;
  const hrs = pts.map(p => p.hr);
  const minH = Math.max(70, Math.min(...hrs) - 10);
  const maxH = Math.min(205, Math.max(...hrs) + 8);
  const peakPt = pts.reduce((a, b) => (b.hr > a.hr ? b : a), pts[0]);
  const padX = 26, padTop = 52, padBot = 36;
  const cw = box.w - padX * 2, ch = box.h - padTop - padBot;

  const xI = i => box.x + padX + (i / (pts.length - 1)) * cw;
  const yH = v => box.y + padTop + (1 - (v - minH) / Math.max(10, maxH - minH)) * ch;

  ctx.save();
  ctx.strokeStyle = theme.cardBorder;
  ctx.lineWidth = 2;
  [0.25, 0.5, 0.75, 1].forEach(f => {
    const y = box.y + padTop + f * ch;
    ctx.beginPath(); ctx.moveTo(box.x + padX, y); ctx.lineTo(box.x + box.w - padX, y); ctx.stroke();
  });

  const grad = ctx.createLinearGradient(0, box.y + padTop, 0, box.y + padTop + ch);
  grad.addColorStop(0, theme.accent + '66');
  grad.addColorStop(1, theme.accent + '05');
  ctx.beginPath();
  pts.forEach((p, i) => {
    const x = xI(i), y = yH(p.hr);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.lineTo(xI(pts.length - 1), box.y + padTop + ch);
  ctx.lineTo(xI(0), box.y + padTop + ch);
  ctx.closePath();
  ctx.fillStyle = grad;
  ctx.fill();

  ctx.strokeStyle = theme.accent;
  ctx.shadowColor = theme.accent;
  ctx.shadowBlur = 22;
  ctx.lineWidth = 7.5;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  pts.forEach((p, i) => {
    const x = xI(i), y = yH(p.hr);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();
  ctx.shadowBlur = 0;

  const pkIdx = pts.indexOf(peakPt);
  const px = xI(pkIdx), py = yH(peakPt.hr);
  ctx.fillStyle = '#ffffff';
  ctx.beginPath(); ctx.arc(px, py, 9, 0, Math.PI * 2); ctx.fill();
  ctx.strokeStyle = theme.accent; ctx.lineWidth = 4; ctx.stroke();

  ctx.font = `italic 700 28px ${FONT_TECH}`;
  ctx.fillStyle = theme.fg;
  ctx.textAlign = px > box.x + box.w * 0.7 ? 'right' : (px < box.x + box.w * 0.3 ? 'left' : 'center');
  ctx.textBaseline = 'bottom';
  ctx.fillText(`PEAK ${Math.round(peakPt.hr)} BPM`, px, py - 16);

  ctx.font = `700 22px ${FONT_TECH}`;
  ctx.fillStyle = theme.muted;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillText(isTreadmill ? '// HEART RATE & INTERVAL EFFORT PROFILE' : '// HEART RATE PROFILE', box.x + padX, box.y + padTop + ch + 10);
  ctx.restore();
  return true;
}

export function renderShareCard(canvas, cfg) {
  const w = cfg.workout;
  if (!canvas || !w) return;

  const fmt = FORMATS[cfg.format] || FORMATS.story;
  const isStickerFmt = cfg.format === 'sticker';
  const themeKey = isStickerFmt && !cfg.theme.startsWith('sticker_') ? 'sticker_white' : cfg.theme;
  const theme = THEMES[themeKey] || THEMES.ember;
  const isTransparent = Boolean(theme.transparent || isStickerFmt);

  const W = fmt.w, H = fmt.h;
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, W, H);

  // 1. Background
  if (!isTransparent) {
    if (cfg.photoImg) {
      drawCoverImage(ctx, cfg.photoImg, W, H);
      const scrim = cfg.scrim;
      const g = ctx.createLinearGradient(0, 0, 0, H);
      g.addColorStop(0, `rgba(7, 10, 18, ${Math.min(0.88, scrim + 0.14)})`);
      g.addColorStop(0.42, `rgba(7, 10, 18, ${scrim * 0.65})`);
      g.addColorStop(1, `rgba(7, 10, 18, ${Math.min(0.92, scrim + 0.28)})`);
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, W, H);
    } else {
      const bg = ctx.createLinearGradient(0, 0, W * 0.4, H);
      bg.addColorStop(0, theme.bg1);
      bg.addColorStop(1, theme.bg2);
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, W, H);

      const rad = ctx.createRadialGradient(W * 0.5, H * 0.46, 40, W * 0.5, H * 0.46, W * 0.68);
      rad.addColorStop(0, theme.glow);
      rad.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = rad;
      ctx.fillRect(0, 0, W, H);

      ctx.strokeStyle = theme.cardBorder;
      ctx.lineWidth = 2;
      drawRoundedRect(ctx, 44, 44, W - 88, H - 88, 36);
      ctx.stroke();
    }
  }

  const fg = cfg.photoImg && !isTransparent ? '#ffffff' : theme.fg;
  const muted = cfg.photoImg && !isTransparent ? 'rgba(255,255,255,0.74)' : theme.muted;
  const effTheme = { ...theme, fg, muted };

  const applyTextShadow = () => {
    if (isTransparent || cfg.photoImg) {
      ctx.shadowColor = theme.shadow || 'rgba(0,0,0,0.65)';
      ctx.shadowBlur = 16;
      ctx.shadowOffsetY = 3;
    } else {
      ctx.shadowColor = 'transparent';
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
    }
  };
  const clearShadow = () => { ctx.shadowColor = 'transparent'; ctx.shadowBlur = 0; ctx.shadowOffsetY = 0; };

  const padX = 88;
  const topY = cfg.format === 'story' ? 195 : (cfg.format === 'square' ? 88 : 108);
  const botSafe = cfg.format === 'story' ? 175 : 84;

  // 2. Top Brand (Kinetic R) + Date Header
  ctx.save();
  applyTextShadow();
  const logoSize = 44;
  ctx.save();
  ctx.translate(padX, topY - 7);
  ctx.scale(logoSize / 64, logoSize / 64);
  const tileBg = isTransparent ? 'rgba(15,18,24,0.72)' : (theme.bg2 || '#14161c');
  ctx.fillStyle = tileBg;
  ctx.strokeStyle = theme.accent;
  ctx.lineWidth = 2.6;
  drawRoundedRect(ctx, 2, 2, 60, 60, 14);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = theme.accent;
  ctx.fill(new Path2D(KINETIC_R_D));
  ctx.fillStyle = tileBg;
  ctx.fill(new Path2D(KINETIC_CUT_D));
  ctx.restore();

  drawFittedText(ctx, 'RUNLAB', padX + logoSize + 14, topY + 15, 360, {
    weight: '800', style: 'italic', size: 34, family: FONT_TECH, color: fg, align: 'left', baseline: 'middle', tracking: 3,
  });
  drawFittedText(ctx, fmtPrettyDate(w.date), W - padX, topY + 15, 340, {
    weight: '700', size: 25, family: FONT_TECH, color: muted, align: 'right', baseline: 'middle', tracking: 2,
  });

  const titleY = topY + 68;
  drawFittedText(ctx, (cfg.title || defaultTitle(w)).trim().toUpperCase(), padX, titleY, W - padX * 2, {
    weight: '900', style: 'italic', size: 74, minSize: 40, family: FONT_DISPLAY, color: fg, align: 'left', baseline: 'top', tracking: 1,
  });
  drawFittedText(ctx, (cfg.subtitle || '').replace(/->/g, '→').toUpperCase(), padX, titleY + 80, W - padX * 2, {
    weight: '600', size: 26, minSize: 18, family: FONT_TECH, color: muted, align: 'left', baseline: 'top', tracking: 1.5,
  });
  clearShadow();
  ctx.restore();

  // 3. Center Graphic Zone
  const tel = cfg.telemetry;
  const isTm = Boolean(w.is_treadmill || (w.route_bearing || '').toLowerCase().includes('treadmill'));
  const hasRoute = Boolean(tel?.mode === 'gps_run' && tel.route?.length >= 4);
  const bikePts = tel?.mode === 'bike_map' ? tel.legs.flatMap(l => l.pts) : null;
  const hrSeries = getHrSeries(tel);

  const graphicTop = titleY + 132;
  const statsBlockH = cfg.format === 'square' ? 320 : 415;
  const graphicBot = H - botSafe - statsBlockH;
  const box = { x: padX, y: graphicTop, w: W - padX * 2, h: Math.max(180, graphicBot - graphicTop) };

  if (cfg.graphic !== 'none') {
    if (cfg.graphic === 'auto' && hasRoute) drawGpsRoute(ctx, tel.route, box, effTheme);
    else if (cfg.graphic === 'auto' && bikePts?.length >= 4) drawGpsRoute(ctx, bikePts, box, effTheme);
    else if (hrSeries.length >= 3) drawHrWaveform(ctx, hrSeries, box, effTheme, isTm);
  }

  // 4. Primary Hero Stats (Zero-Overlap Auto-Fit)
  const heroY = graphicBot + 24;
  const distNum = cfg.customDist ? cfg.customDist.trim() : (w.distance_km ? w.distance_km.toFixed(2) : null);
  const paceNum = cfg.customPace ? cfg.customPace.trim() : (w.avg_pace_s && !isTm ? fmtPace(w.avg_pace_s) : null);
  const primary = [];
  if (distNum) primary.push(['DISTANCE', distNum, 'KM']);
  if (paceNum) primary.push(['AVG PACE', paceNum, '/KM']);
  primary.push(['TIME', fmtTime(w.active_time_s), '']);
  if (primary.length < 3 && w.avg_hr) primary.push(['AVG HR', `${Math.round(w.avg_hr)}`, 'BPM']);
  if (primary.length < 3 && w.max_hr) primary.push(['MAX HR', `${w.max_hr}`, 'BPM']);

  ctx.save();
  ctx.fillStyle = theme.cardBorder;
  ctx.fillRect(padX, heroY - 18, W - padX * 2, 2);
  ctx.fillStyle = theme.accent;
  ctx.fillRect(padX, heroY - 19, 110, 4);

  applyTextShadow();
  const colGap = 28;
  const usableW = W - padX * 2;
  const colW = (usableW - colGap * (primary.length - 1)) / primary.length;

  primary.forEach(([lbl, num, unit], i) => {
    const cx = padX + i * (colW + colGap);
    if (i > 0) {
      clearShadow();
      ctx.fillStyle = theme.cardBorder;
      ctx.fillRect(cx - colGap / 2, heroY + 6, 1.5, 112);
      applyTextShadow();
    }
    drawFittedText(ctx, lbl, cx, heroY, colW, {
      weight: '700', size: 22, minSize: 16, family: FONT_TECH, color: muted, align: 'left', baseline: 'top', tracking: 2,
    });
    drawValueUnit(ctx, num, unit, cx, heroY + 26, colW - 6, {
      valSize: primary.length === 3 ? 96 : 108,
      unitSize: 30, minValSize: 44,
      valColor: i === 0 ? theme.accent : fg,
      unitColor: i === 0 ? theme.accent2 : muted,
      gap: 8,
    });
  });
  clearShadow();

  // 5. Secondary Telemetry Cards
  const chips = [];
  if (cfg.showHr && w.avg_hr && !primary.some(p => p[0] === 'AVG HR')) {
    chips.push(['AVG / MAX HR', `${Math.round(w.avg_hr)}${w.max_hr ? '/' + w.max_hr : ''}`, 'BPM']);
  }
  if (cfg.showCadence && w.mobility?.cadence_spm) chips.push(['CADENCE', `${w.mobility.cadence_spm}`, 'SPM']);
  const ef = efVal(w) || w.ef_hrr;
  if (cfg.showEf && ef && !isTm) chips.push(['EF_HRR', ef.toFixed(3), '']);
  if (cfg.showCadence && w.mobility?.stride_m && chips.length < 4) chips.push(['STRIDE', `${w.mobility.stride_m.toFixed(2)}`, 'M']);
  if (cfg.showWeather && w.weather && chips.length < 4) chips.push(['CONDITIONS', w.weather.split(',')[0].trim(), '']);

  if (chips.length) {
    const chipY = heroY + 152, chipH = 114, gap = 16, innerPad = 20;
    const cw = (usableW - gap * (chips.length - 1)) / chips.length;
    chips.forEach(([lbl, num, unit], i) => {
      const x = padX + i * (cw + gap);
      ctx.fillStyle = cfg.photoImg && !isTransparent ? 'rgba(10,14,24,0.56)' : theme.cardBg;
      ctx.strokeStyle = cfg.photoImg && !isTransparent ? 'rgba(255,255,255,0.22)' : theme.cardBorder;
      ctx.lineWidth = 2;
      drawRoundedRect(ctx, x, chipY, cw, chipH, 16);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = theme.accent;
      ctx.fillRect(x + innerPad, chipY, 34, 3.5);

      drawFittedText(ctx, lbl, x + innerPad, chipY + 16, cw - innerPad * 2, {
        weight: '700', size: 18, minSize: 13, family: FONT_TECH, color: muted, align: 'left', baseline: 'top', tracking: 1.5,
      });
      drawValueUnit(ctx, num, unit, x + innerPad, chipY + 46, cw - innerPad * 2, {
        valSize: 46, unitSize: 19, minValSize: 22, valWeight: '800', valColor: fg, unitColor: muted, gap: 6,
      });
    });
  }

  // Footer
  applyTextShadow();
  drawFittedText(ctx, (w.device || 'Google Health').toUpperCase(), padX, H - botSafe + 24, 460, {
    weight: '600', size: 20, family: FONT_TECH, color: muted, align: 'left', baseline: 'bottom', tracking: 1.5,
  });
  drawFittedText(ctx, 'RUNLAB // TRACKER', W - padX, H - botSafe + 24, 340, {
    weight: '700', style: 'italic', size: 20, family: FONT_TECH, color: muted, align: 'right', baseline: 'bottom', tracking: 2,
  });
  ctx.restore();
}
