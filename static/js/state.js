// Shared client state, formatters, canvas setup, and HTTP helper.

export const state = {
  workouts: [],
  plan: null,
  ghStatus: null,
  analytics: null,
  career: null,
  treadmills: [],
  selectedTreadmillId: null,
  tmSliderVal: null,
  selectedStartTime: null,
  telemetry: null,
  loadMode: 'hours',
  efFilter: 'all',
  heatAdj: false,
  formMetric: 'cadence_spm',
  sleepMode: 'stages',
  careerVolMode: 'yearly',
  careerEfMode: 'median',
  careerBioMode: 'hr',
  archPage: 1,
  cadenceData: null,
  hoverWeekly: -1,
  hoverEf: -1,
  hoverForm: -1,
  hoverSleep: -1,
  hoverCareerVol: -1,
  hoverCareerEf: -1,
  hoverCareerBio: -1,
  hoverInsp: -1,
  hoverCadence: -1,
  hoverBio: -1,
  hoverPmc: -1,
  hoverTm: -1,
  inspLttbPts: Number(localStorage.getItem('runlab-lttb-pts') || 450),
  inspLttbRaw: localStorage.getItem('runlab-lttb-raw') === '1',
  inspPaceSmooth: Number(localStorage.getItem('runlab-pace-smooth') || 0),
  autoSyncedOnce: false,
};

export const $ = sel => document.querySelector(sel);
export const $$ = sel => Array.from(document.querySelectorAll(sel));

const _ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => _ESC[c]);

export function fmtPace(s) {
  if (s == null || !isFinite(s) || s <= 0) return '—';
  const m = Math.floor(s / 60);
  const sec = Math.round(s % 60);
  return sec === 60 ? `${m + 1}:00` : `${m}:${String(sec).padStart(2, '0')}`;
}

export function fmtTime(sec) {
  if (sec == null || !isFinite(sec)) return '—';
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}

export function fmtHM(mins) {
  if (mins == null || !isFinite(mins)) return '—';
  const m = Math.round(mins);
  const h = Math.floor(m / 60);
  const r = m % 60;
  return h > 0 ? `${h}h ${String(r).padStart(2, '0')}m` : `${r}m`;
}

export function typeInfo(t) {
  const map = {
    tempo_threshold: { label: 'Tempo', cls: 'b-tempo', color: '--amber' },
    intervals: { label: 'Intervals', cls: 'b-tempo', color: '--amber' },
    long_run: { label: '21K / Long', cls: 'b-long', color: '--emerald' },
    progression_long: { label: 'Prog Long', cls: 'b-long', color: '--emerald' },
    hm_race: { label: 'HM Race', cls: 'b-race', color: '--rose' },
    easy_aerobic: { label: 'Easy / Base', cls: 'b-easy', color: '--accent' },
    warmup: { label: 'Warmup', cls: 'b-warmup', color: '--muted' },
    walk: { label: 'Walk', cls: 'b-warmup', color: '--muted' },
    cross_train_bike: { label: 'Biking', cls: 'b-cross', color: '--violet' },
    cross_train_row: { label: 'L2 Rowing', cls: 'b-cross', color: '--violet' },
  };
  return map[t] || { label: t || 'Workout', cls: 'b-easy', color: '--accent' };
}

export function css(name, fb) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fb;
}

export function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), 2600);
}

export function efVal(w) {
  if (state.heatAdj && w.ef_hrr_heat_adj) return w.ef_hrr_heat_adj;
  return w.ef_hrr_clean_steady ?? w.ef_hrr_overall ?? null;
}

export function weekStartISO(dateStr) {
  const d = new Date(dateStr + 'T12:00:00');
  const day = (d.getDay() + 6) % 7;
  d.setDate(d.getDate() - day);
  return d.toISOString().slice(0, 10);
}

// Local-calendar YYYY-MM-DD (never toISOString(), which is UTC and lags local time in UTC+ zones).
export function localISODate(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function addDaysISO(dateStr, days) {
  const d = new Date(dateStr + 'T12:00:00');
  d.setDate(d.getDate() + days);
  return localISODate(d);
}

export { lttb, setupCanvas } from './charts.js';

export async function api(url, opts = {}) {
  const res = await fetch(url, opts);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}
