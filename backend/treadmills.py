"""Multi-treadmill empirical speed calibration storage and dynamic OLS regression."""

from __future__ import annotations

import math
from typing import Any

from .storage import TREADMILLS_FILE, read_json, write_json
from .validation import _text, sanitize_treadmill_points

DEFAULT_TREADMILLS: dict[str, Any] = {"treadmills": []}


def compute_linear_fit(points: list[dict[str, Any]]) -> dict[str, Any] | None:
    """Compute OLS linear fit (real_kmh = slope * panel_kmh + intercept) for fit-included points."""
    fit_pts = []
    for p in points or []:
        if not isinstance(p, dict) or p.get("fit", True) is False:
            continue
        try:
            fit_pts.append((float(p["tm"]), float(p["out"])))
        except (KeyError, TypeError, ValueError):
            continue
    n = len(fit_pts)
    if n < 2:
        return None

    xs = [x for x, _ in fit_pts]
    ys = [y for _, y in fit_pts]
    mx = sum(xs) / n
    my = sum(ys) / n
    sxx = sum((x - mx) ** 2 for x in xs)
    if sxx <= 1e-9:
        return None

    sxy = sum((x - mx) * (y - my) for x, y in fit_pts)
    slope = sxy / sxx
    intercept = my - slope * mx

    ss_tot = sum((y - my) ** 2 for y in ys)
    ss_res = sum((y - (slope * x + intercept)) ** 2 for x, y in fit_pts)
    r2 = (1.0 - ss_res / ss_tot) if ss_tot > 1e-9 else 1.0
    se = math.sqrt(ss_res / (n - 2)) if n > 2 else 0.0
    crossover = (intercept / (1.0 - slope)) if abs(1.0 - slope) > 1e-6 else None

    return {
        "slope": round(slope, 4),
        "intercept": round(intercept, 4),
        "r2": round(r2, 4),
        "se": round(se, 3),
        "crossover_kmh": round(crossover, 2) if crossover is not None else None,
        "fit_count": n,
    }


def _enrich_treadmill(tm: dict[str, Any]) -> dict[str, Any]:
    out = dict(tm)
    points = [p for p in (tm.get("points") or []) if isinstance(p, dict)] if isinstance(tm.get("points"), list) else []
    out["points"] = points
    out["fit"] = compute_linear_fit(points)
    return out


def get_treadmills_payload() -> dict[str, Any]:
    raw = read_json(TREADMILLS_FILE, DEFAULT_TREADMILLS)
    items = raw.get("treadmills", []) if isinstance(raw, dict) else []
    return {"treadmills": [_enrich_treadmill(t) for t in items if isinstance(t, dict)]}


def save_treadmills_payload(body: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(body, dict) or not isinstance(body.get("treadmills"), list):
        raise ValueError("Payload must contain a 'treadmills' list")
    cleaned = []
    for item in body["treadmills"]:
        if not isinstance(item, dict) or not item.get("id") or not item.get("name"):
            raise ValueError("Each treadmill must have 'id' and 'name'")
        copy = {k: v for k, v in item.items() if k != "fit"}
        copy["id"] = _text(copy["id"], "id", 80)
        copy["name"] = _text(copy["name"], "name", 120)
        copy["points"] = sanitize_treadmill_points(copy.get("points"), copy["name"])
        cleaned.append(copy)
    write_json(TREADMILLS_FILE, {"treadmills": cleaned})
    return get_treadmills_payload()
