// Theme toggle, realtime sporty style switcher, dynamic favicon & mobile theme-color sync.

import { $, css, toast } from './state.js';

const VALID_STYLES = new Set(['ember', 'volt', 'apex', 'editorial', 'classic']);
const ic = name => `<svg class="ic"><use href="#ic-${name}" /></svg>`;

function updateFavicon() {
  const link = $('#app-favicon');
  const st = document.documentElement.dataset.style || 'ember';
  const isLight = document.documentElement.classList.contains('light');
  const isVoltLight = st === 'volt' && isLight;
  const bg = isVoltLight ? '#111619' : css('--surface-2', '#111619');
  const acc = isVoltLight ? '#d4ff00' : css('--accent', '#fc4c02');
  if (link) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none"><rect x="2" y="2" width="60" height="60" rx="14" fill="${bg}" stroke="${acc}" stroke-opacity="0.5" stroke-width="2.5"/><path d="M18 48L24.5 16H41.5C47.8 16 51.2 19.6 49.8 25.8C48.7 30.6 45.2 33.7 39.6 34.7L46.5 48H36.6L30.8 35.6H29.4L26.8 48H18ZM31.2 28.4H37.8C40.4 28.4 41.8 27.1 42.3 25.1C42.8 23.1 41.6 22 39 22H32.5L31.2 28.4Z" fill="${acc}"/><path d="M13 36.5L51 22.5L51 26.2L13 40.2Z" fill="${bg}"/></svg>`;
    link.href = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  }
  const themeMeta = $('#meta-theme-color');
  if (themeMeta) themeMeta.setAttribute('content', css('--bg', '#090a0e'));
}

export function initTheme(onAfterChange = () => {}) {
  const themeBtn = $('#btn-theme');
  const styleSelect = $('#style-select');

  const applyTheme = light => {
    document.documentElement.classList.toggle('light', light);
    if (themeBtn) themeBtn.innerHTML = ic(light ? 'moon' : 'sun');
    localStorage.setItem('runlab-theme', light ? 'light' : 'dark');
    requestAnimationFrame(() => { updateFavicon(); onAfterChange(); });
  };

  const applyStyle = (styleName, announce = false) => {
    const st = VALID_STYLES.has(styleName) ? styleName : 'ember';
    document.documentElement.dataset.style = st;
    localStorage.setItem('runlab-style', st);
    if (styleSelect && styleSelect.value !== st) styleSelect.value = st;
    requestAnimationFrame(() => { updateFavicon(); onAfterChange(); });
    if (announce) {
      const label = styleSelect?.selectedOptions?.[0]?.textContent || st;
      toast(`Style: ${label}`);
    }
  };

  themeBtn?.addEventListener('click', () => applyTheme(!document.documentElement.classList.contains('light')));
  styleSelect?.addEventListener('change', e => applyStyle(e.target.value, true));

  applyStyle(localStorage.getItem('runlab-style') || 'ember', false);
  if (localStorage.getItem('runlab-theme') === 'light') applyTheme(true);
}
