// Flyover Studio integration: GPS detection, URL resolution, and ephemeral PWA link-capture handoff.

import { $, api, state, toast, typeInfo } from '../state.js';

export function hasGpsTelemetry(tel) {
  if (!tel) return false;
  if (tel.mode === 'gps_run') return Array.isArray(tel.route) && tel.route.length >= 2;
  if (tel.mode === 'bike_map') return Array.isArray(tel.legs) && tel.legs.some(l => Array.isArray(l.pts) && l.pts.length >= 2);
  return false;
}

export function setFlyoverButtonVisible(visible) {
  const btn = $('#btn-send-flyover');
  if (btn) btn.classList.toggle('hidden', !visible);
}

export function resolveFlyoverBaseUrl() {
  const configured = (state.plan?.flyover_url || '').trim().replace(/\/+$/, '');
  if (configured) {
    try {
      const u = new URL(configured);
      if (u.protocol === 'http:' || u.protocol === 'https:') return u.origin + u.pathname.replace(/\/+$/, '');
    } catch {
      // Fall back to automatic resolution
    }
  }
  const proto = window.location.protocol === 'https:' ? 'https:' : 'http:';
  const host = window.location.hostname;
  // Reverse-proxy / Tailscale Services subdomain convention: runlab.<domain> -> flyover.<domain>
  if (/^runlab\./i.test(host)) {
    const portPart = window.location.port ? `:${window.location.port}` : '';
    return `${proto}//${host.replace(/^runlab\./i, 'flyover.')}${portPart}`;
  }
  return `${proto}//${host}:3456`;
}

export async function sendWorkoutToFlyover(workout, tel) {
  if (!workout || !hasGpsTelemetry(tel)) {
    toast('No GPS trackpoints available for 3D Flyover');
    return;
  }

  const flyoverBase = resolveFlyoverBaseUrl();
  let flyoverOrigin;
  try {
    flyoverOrigin = new URL(flyoverBase).origin;
  } catch {
    toast('Invalid Flyover Studio URL in Settings');
    return;
  }

  const btn = $('#btn-send-flyover');
  const origHtml = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `<svg class="ic ic-sm ic-spin"><use href="#ic-sync" /></svg>Opening...`;
  }

  try {
    const handoff = await api('/api/telemetry/handoff', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        start_time: workout.start_time,
        date: workout.date || '',
        type: workout.type || '',
        target_origin: flyoverOrigin,
      }),
    });

    const ti = typeInfo(workout.type);
    const distPart = workout.distance_km ? ` (${workout.distance_km.toFixed(1)} km)` : '';
    const title = `${workout.date || ''} · ${ti.label}${distPart}`.replace(/^\s*·\s*/, '');
    const sport = workout.type === 'cross_train_bike' ? 'Biking' : 'Running';
    const tcxHandoffUrl = `${window.location.origin}/api/telemetry/handoff/${encodeURIComponent(handoff.token)}`;

    const launchUrl = new URL(`${flyoverBase}/`);
    launchUrl.searchParams.set('runlab_tcx', tcxHandoffUrl);
    launchUrl.searchParams.set('title', title);
    launchUrl.searchParams.set('sport', sport);

    // Opener-less navigation enables PWA link capturing into an installed Flyover Studio app,
    // and automatically falls back to a normal browser tab if Flyover Studio is not installed.
    const link = document.createElement('a');
    link.href = launchUrl.toString();
    link.target = '_blank';
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();

    toast('Opening GPS route in Flyover Studio...');
  } catch (err) {
    toast(`Flyover handoff failed: ${err.message}`);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = origHtml;
    }
  }
}
