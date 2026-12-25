// Shared Canvas chart utilities: HiDPI setup, LTTB downsampling + WeakMap memo, binary search, crosshairs & tooltips.

export function setupCanvas(canvas, height) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 500;
  const targetW = Math.round(w * dpr);
  const targetH = Math.round(height * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, height);
  return { ctx, w, h: height };
}

// Largest-Triangle-Three-Buckets (LTTB) downsampling for clean, peak-preserving polylines.
export function lttb(data, threshold) {
  const len = data?.length || 0;
  if (!len || threshold >= len || threshold <= 2) return data || [];

  const sampled = new Array(threshold);
  const every = (len - 2) / (threshold - 2);
  let a = 0;
  sampled[0] = data[0];

  for (let i = 0; i < threshold - 2; i++) {
    const avgStart = Math.floor((i + 1) * every) + 1;
    const avgEnd = Math.min(Math.floor((i + 2) * every) + 1, len);
    const avgLen = Math.max(1, avgEnd - avgStart);
    let avgX = 0, avgY = 0;
    for (let j = avgStart; j < avgEnd; j++) {
      avgX += data[j][0];
      avgY += data[j][1];
    }
    avgX /= avgLen;
    avgY /= avgLen;

    const rangeStart = Math.floor(i * every) + 1;
    const rangeEnd = Math.min(Math.floor((i + 1) * every) + 1, len - 1);
    const ax = data[a][0];
    const ay = data[a][1];

    let maxArea = -1;
    let maxIdx = rangeStart;
    for (let j = rangeStart; j < rangeEnd; j++) {
      const area = Math.abs((ax - avgX) * (data[j][1] - ay) - (ax - data[j][0]) * (avgY - ay));
      if (area > maxArea) {
        maxArea = area;
        maxIdx = j;
      }
    }
    sampled[i + 1] = data[maxIdx];
    a = maxIdx;
  }

  sampled[threshold - 1] = data[len - 1];
  return sampled;
}

const lttbMemo = new WeakMap();
export function getLttbCached(ownerObj, key, rawPairs, threshold) {
  let map = lttbMemo.get(ownerObj);
  if (!map) {
    map = new Map();
    lttbMemo.set(ownerObj, map);
  }
  const ck = `${key}:${threshold}`;
  if (map.has(ck)) return map.get(ck);
  const out = lttb(rawPairs, threshold);
  map.set(ck, out);
  return out;
}

// Centered rolling average on [x, y] pairs (O(N) prefix sum) to tame 1s GPS pace jitter before LTTB.
export function smoothPairs(pairs, windowPts) {
  const n = pairs?.length || 0;
  if (!n || windowPts <= 1) return pairs || [];
  const half = Math.floor(windowPts / 2);
  const pref = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) pref[i + 1] = pref[i] + pairs[i][1];
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - half);
    const hi = Math.min(n - 1, i + half);
    out[i] = [pairs[i][0], (pref[hi + 1] - pref[lo]) / (hi - lo + 1)];
  }
  return out;
}

export function nearestByKey(arr, keyFn, target) {
  if (!arr.length) return -1;
  let lo = 0, hi = arr.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (keyFn(arr[mid]) < target) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(keyFn(arr[lo - 1]) - target) < Math.abs(keyFn(arr[lo]) - target)) return lo - 1;
  return lo;
}

export function drawCrosshair(ctx, x, yTop, height, color) {
  ctx.strokeStyle = color;
  ctx.setLineDash([3, 3]);
  ctx.beginPath();
  ctx.moveTo(x, yTop);
  ctx.lineTo(x, yTop + height);
  ctx.stroke();
  ctx.setLineDash([]);
}

export function placeTooltip(tipEl, html, mx, rectWidth, maxTipW = 220, topPx = 8) {
  tipEl.innerHTML = html;
  tipEl.classList.remove('hidden');
  tipEl.style.left = `${Math.min(rectWidth - maxTipW, Math.max(8, mx + 12))}px`;
  tipEl.style.top = `${topPx}px`;
}

export function placeFloatingTooltip(tipEl, html, px, py, rectWidth, rectHeight, fallbackW = 235, fallbackH = 72) {
  tipEl.innerHTML = html;
  tipEl.classList.remove('hidden');
  const tipW = tipEl.offsetWidth || fallbackW;
  const tipH = tipEl.offsetHeight || fallbackH;
  const left = px + 14 + tipW > rectWidth ? Math.max(8, px - tipW - 14) : px + 14;
  const top = Math.max(6, Math.min(rectHeight - tipH - 6, py - tipH / 2));
  tipEl.style.left = `${left}px`;
  tipEl.style.top = `${top}px`;
}
