// Instagram Share Studio controller: modal state, form bindings, background photo upload, and PNG export/share.

import { $, $$, efVal, fmtPace, toast } from './state.js';
import { defaultSubtitle, defaultTitle, ensureSportyFonts, renderShareCard } from './share/renderer.js';

const shareState = {
  workout: null,
  telemetry: null,
  format: 'story',
  theme: 'ember',
  graphic: 'auto', // auto | hr_wave | none
  photoImg: null,
  scrim: 0.48,
  title: '',
  subtitle: '',
  customDist: '',
  customPace: '',
  showHr: true,
  showCadence: true,
  showEf: true,
  showWeather: true,
};

export function renderShareCanvas() {
  renderShareCard($('#share-canvas'), shareState);
}

export function openShareStudio(workout, telemetry) {
  if (!workout) {
    toast('Open a workout in the Inspector first');
    return;
  }
  shareState.workout = workout;
  shareState.telemetry = telemetry;
  shareState.title = defaultTitle(workout);
  shareState.subtitle = defaultSubtitle(workout);
  shareState.customDist = workout.distance_km ? workout.distance_km.toFixed(2) : '';
  shareState.customPace = workout.avg_pace_s && !workout.is_treadmill ? fmtPace(workout.avg_pace_s) : '';

  const isTm = Boolean(workout.is_treadmill || (workout.route_bearing || '').toLowerCase().includes('treadmill'));
  shareState.showEf = !isTm && Boolean(efVal(workout) || workout.ef_hrr);
  shareState.showCadence = Boolean(workout.mobility?.cadence_spm);
  shareState.showHr = Boolean(workout.avg_hr);
  shareState.showWeather = Boolean(workout.weather);

  $('#sh-title').value = shareState.title;
  $('#sh-subtitle').value = shareState.subtitle;
  $('#sh-dist').value = shareState.customDist;
  $('#sh-pace').value = shareState.customPace;
  $('#sh-scrim').value = String(Math.round(shareState.scrim * 100));
  $('#sh-show-hr').checked = shareState.showHr;
  $('#sh-show-cad').checked = shareState.showCadence;
  $('#sh-show-ef').checked = shareState.showEf;
  $('#sh-show-wx').checked = shareState.showWeather;

  syncPills();
  $('#share-backdrop').classList.remove('hidden');
  renderShareCanvas();
  ensureSportyFonts(() => renderShareCanvas());
}

function closeShareStudio() {
  $('#share-backdrop').classList.add('hidden');
}

function syncPills() {
  $$('#sh-format-pills .pill').forEach(p => p.classList.toggle('active', p.dataset.val === shareState.format));
  $$('#sh-theme-pills .pill').forEach(p => p.classList.toggle('active', p.dataset.val === shareState.theme));
  $$('#sh-graphic-pills .pill').forEach(p => p.classList.toggle('active', p.dataset.val === shareState.graphic));
  const isTrans = shareState.format === 'sticker' || shareState.theme.startsWith('sticker_');
  $('#sh-canvas-stage').classList.toggle('checkerboard', isTrans);
  $('#sh-photo-controls').style.display = shareState.photoImg ? 'flex' : 'none';
}

function canvasToBlob() {
  return new Promise(resolve => $('#share-canvas').toBlob(resolve, 'image/png'));
}

async function downloadPng() {
  const blob = await canvasToBlob();
  if (!blob) return;
  const w = shareState.workout;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `runlab-${w?.date || 'workout'}-${shareState.format}.png`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  toast('Downloaded 1080p PNG for Instagram!');
}

async function copyPng() {
  const blob = await canvasToBlob();
  if (!blob) return;
  try {
    if (navigator.clipboard && window.ClipboardItem) {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      toast('Copied PNG! Paste straight into IG Stories');
      return;
    }
    throw new Error('Clipboard image unsupported over HTTP');
  } catch {
    downloadPng();
    toast('Saved PNG (copy requires HTTPS/localhost)');
  }
}

async function nativeShare() {
  const blob = await canvasToBlob();
  if (!blob) return;
  const w = shareState.workout;
  const file = new File([blob], `runlab-${w?.date || 'workout'}-${shareState.format}.png`, { type: 'image/png' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({
        files: [file],
        title: shareState.title || 'RunLab Workout',
        text: `${shareState.title} · ${shareState.customDist ? shareState.customDist + ' km' : ''}`,
      });
      toast('Shared!');
      return;
    } catch (err) {
      if (err.name === 'AbortError') return;
    }
  }
  await downloadPng();
}

export function bindShareEvents() {
  $('#btn-close-share')?.addEventListener('click', closeShareStudio);
  $('#share-backdrop')?.addEventListener('click', e => { if (e.target === $('#share-backdrop')) closeShareStudio(); });

  $('#sh-format-pills')?.addEventListener('click', e => {
    const p = e.target.closest('.pill');
    if (!p) return;
    shareState.format = p.dataset.val;
    if (shareState.format === 'sticker' && !shareState.theme.startsWith('sticker_')) {
      shareState.theme = 'sticker_white';
    } else if (shareState.format !== 'sticker' && shareState.theme.startsWith('sticker_')) {
      shareState.theme = 'ember';
    }
    syncPills();
    renderShareCanvas();
  });

  $('#sh-theme-pills')?.addEventListener('click', e => {
    const p = e.target.closest('.pill');
    if (!p) return;
    shareState.theme = p.dataset.val;
    syncPills();
    renderShareCanvas();
  });

  $('#sh-graphic-pills')?.addEventListener('click', e => {
    const p = e.target.closest('.pill');
    if (!p) return;
    shareState.graphic = p.dataset.val;
    syncPills();
    renderShareCanvas();
  });

  $('#sh-title')?.addEventListener('input', e => { shareState.title = e.target.value; renderShareCanvas(); });
  $('#sh-subtitle')?.addEventListener('input', e => { shareState.subtitle = e.target.value; renderShareCanvas(); });
  $('#sh-dist')?.addEventListener('input', e => { shareState.customDist = e.target.value; renderShareCanvas(); });
  $('#sh-pace')?.addEventListener('input', e => { shareState.customPace = e.target.value; renderShareCanvas(); });
  $('#sh-scrim')?.addEventListener('input', e => { shareState.scrim = Number(e.target.value) / 100; renderShareCanvas(); });

  $('#sh-show-hr')?.addEventListener('change', e => { shareState.showHr = e.target.checked; renderShareCanvas(); });
  $('#sh-show-cad')?.addEventListener('change', e => { shareState.showCadence = e.target.checked; renderShareCanvas(); });
  $('#sh-show-ef')?.addEventListener('change', e => { shareState.showEf = e.target.checked; renderShareCanvas(); });
  $('#sh-show-wx')?.addEventListener('change', e => { shareState.showWeather = e.target.checked; renderShareCanvas(); });

  const photoInput = $('#sh-photo-input');
  $('#btn-sh-photo')?.addEventListener('click', () => photoInput.click());
  photoInput?.addEventListener('change', () => {
    const f = photoInput.files?.[0];
    if (!f) return;
    const img = new Image();
    img.onload = () => {
      shareState.photoImg = img;
      if (shareState.format === 'sticker') shareState.format = 'story';
      if (shareState.theme.startsWith('sticker_')) shareState.theme = 'ember';
      syncPills();
      renderShareCanvas();
    };
    img.src = URL.createObjectURL(f);
  });
  $('#btn-sh-clear-photo')?.addEventListener('click', () => {
    shareState.photoImg = null;
    photoInput.value = '';
    syncPills();
    renderShareCanvas();
  });

  $('#btn-sh-download')?.addEventListener('click', downloadPng);
  $('#btn-sh-copy')?.addEventListener('click', copyPng);
  $('#btn-sh-native')?.addEventListener('click', nativeShare);
}
