"""Open-Meteo historical weather lookup and 15°C heat-adjusted EF_HRR scaling."""

from __future__ import annotations

import json
import urllib.request
from datetime import datetime, timezone

from backend.storage import get_local_tz


def deg_to_compass(deg: float | None) -> str:
    if deg is None:
        return ""
    dirs = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"]
    return dirs[int((deg + 22.5) // 45) % 8]


def fetch_weather_open_meteo(lat: float, lon: float, start_time_iso: str) -> dict | None:
    """Fetch exact hourly temperature, RH, wind, and precip from Open-Meteo (free, no key)."""
    try:
        dt = datetime.fromisoformat(start_time_iso.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=get_local_tz())
        dt_utc = dt.astimezone(timezone.utc)
        date_s = dt_utc.strftime("%Y-%m-%d")
        hour = dt_utc.hour
        age_days = (datetime.now(timezone.utc).date() - dt_utc.date()).days

        if age_days <= 3:
            url = (
                f"https://api.open-meteo.com/v1/forecast?latitude={lat:.4f}&longitude={lon:.4f}"
                f"&hourly=temperature_2m,relative_humidity_2m,wind_speed_10m,wind_direction_10m,precipitation"
                f"&past_days=4&forecast_days=1&timezone=UTC"
            )
        else:
            url = (
                f"https://archive-api.open-meteo.com/v1/archive?latitude={lat:.4f}&longitude={lon:.4f}"
                f"&start_date={date_s}&end_date={date_s}"
                f"&hourly=temperature_2m,relative_humidity_2m,wind_speed_10m,wind_direction_10m,precipitation"
                f"&timezone=UTC"
            )

        data = json.loads(urllib.request.urlopen(url, timeout=12).read().decode("utf-8"))
        hourly = data.get("hourly") or {}
        times = hourly.get("time") or []
        target_key = f"{date_s}T{hour:02d}:00"
        idx = times.index(target_key) if target_key in times else -1
        if idx < 0:
            return None

        temp_c = hourly["temperature_2m"][idx]
        rh = hourly["relative_humidity_2m"][idx]
        wind_k = hourly["wind_speed_10m"][idx]
        wind_d = hourly["wind_direction_10m"][idx]
        precip = hourly["precipitation"][idx]
        if temp_c is None:
            return None

        compass = deg_to_compass(wind_d)
        rain_str = ", rain" if (precip and precip >= 0.3) else ""
        label = f"{temp_c:.1f}°C, {int(round(rh))}% RH, {compass} {wind_k:.0f} km/h{rain_str}"
        return {
            "label": label,
            "temp_c": round(float(temp_c), 1),
            "rh_pct": int(round(float(rh))) if rh is not None else None,
            "wind_kmh": round(float(wind_k), 1) if wind_k is not None else None,
            "wind_dir": compass,
            "precip_mm": round(float(precip or 0.0), 1),
        }
    except Exception:
        return None


def heat_adjust_ef(ef_hrr: float | None, temp_c: float | None, rh_pct: float | None = None) -> float | None:
    """Adjust EF_HRR to a 15°C cool reference baseline (+0.35%/°C >15°C + mild RH penalty)."""
    if ef_hrr is None or temp_c is None:
        return None
    if temp_c <= 15.0:
        return round(ef_hrr, 3)
    factor = 1.0 + (temp_c - 15.0) * 0.0035
    if rh_pct is not None and rh_pct > 65 and temp_c >= 17.0:
        factor += (rh_pct - 65) * 0.0007
    return round(ef_hrr * factor, 3)
