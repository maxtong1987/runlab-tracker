"""Workout merging, data hygiene, Banister TRIMP fitness/fatigue/form, and Running Form analytics."""

from __future__ import annotations

import math
import re
from datetime import date, datetime, timedelta
from typing import Any

from backend.storage import (
    BIOMETRICS_FILE,
    DEFAULT_RHR,
    LOCAL_WORKOUTS,
    MOBILITY_CACHE_FILE,
    PLAN_FILE,
    RUN_VO2_CACHE_FILE,
    SKILL_HISTORY,
    WEATHER_CACHE_FILE,
    read_json,
    write_json,
)
from backend.telemetry import find_tcx_files

import google_health  # type: ignore

ALLOWED_WORKOUT_PATCH_FIELDS = {"notes", "weather", "type", "distance_km", "avg_hr", "max_hr", "route_bearing"}
DEFAULT_LOCAL_STATE = {"overrides": {}, "custom": [], "deleted": []}


def _extract_temp_from_text(wx: str | None) -> tuple[float | None, int | None]:
    if not wx:
        return None, None
    t_match = re.findall(r"(\d+(?:\.\d+)?)\s*(?:-\s*(\d+(?:\.\d+)?))?\s*°?\s*C", wx)
    rh_match = re.findall(r"(\d+)\s*(?:-\s*(\d+))?\s*%\s*RH", wx)
    temp = None
    if t_match:
        a, b = t_match[0]
        temp = (float(a) + float(b)) / 2.0 if b else float(a)
    rh = None
    if rh_match:
        a, b = rh_match[0]
        rh = int(round((float(a) + float(b)) / 2.0)) if b else int(a)
    return temp, rh


def is_noise_workout(item: dict) -> bool:
    act = float(item.get("active_time_s") or 0)
    dist = float(item.get("distance_km") or 0)
    hr = item.get("avg_hr")
    return act < 120 or (dist <= 0.05 and hr is None)


def is_treadmill(item: dict) -> bool:
    """Detect treadmill / indoor-watch-estimated runs whose distance & pace are inaccurate for EF_HRR."""
    rb = (item.get("route_bearing") or "").lower()
    fn = (item.get("file") or "").lower()
    et = (item.get("exercise_type") or "").upper()
    if et == "TREADMILL" or "treadmill" in rb or "treadmill" in fn:
        return True
    return rb.startswith("indoor/") and not (item.get("type") or "").startswith("cross_")


def patch_local_workout(body: dict) -> dict:
    st = body.get("start_time")
    if not st:
        raise ValueError("Missing start_time")
    patch = {k: v for k, v in body.items() if k in ALLOWED_WORKOUT_PATCH_FIELDS}
    local_state = read_json(LOCAL_WORKOUTS, dict(DEFAULT_LOCAL_STATE))
    cur = local_state.setdefault("overrides", {}).get(st, {})
    cur.update(patch)
    local_state["overrides"][st] = cur
    write_json(LOCAL_WORKOUTS, local_state)
    return cur


def delete_local_workout(start_time: str) -> None:
    if not start_time:
        raise ValueError("Missing start_time")
    local_state = read_json(LOCAL_WORKOUTS, dict(DEFAULT_LOCAL_STATE))
    local_state["custom"] = [c for c in local_state.get("custom", []) if c.get("start_time") != start_time]
    local_state.get("overrides", {}).pop(start_time, None)
    if start_time not in local_state.setdefault("deleted", []):
        local_state["deleted"].append(start_time)
    write_json(LOCAL_WORKOUTS, local_state)


def _nearest_by_epoch(entries: list[tuple[float, Any]], target_ep: float | None, max_diff_s: float) -> Any:
    if target_ep is None or not entries:
        return None
    best_diff = max_diff_s
    best_val = None
    for ep, val in entries:
        diff = abs(target_ep - ep)
        if diff < best_diff:
            best_diff = diff
            best_val = val
    return best_val


def _auto_tag_warmups(merged: list[dict], overrides: dict) -> None:
    """Auto-tag short pre-run warmups (<2.5 km within 45 min before a >=5 km run)."""
    by_date_runs: dict[str, list[dict]] = {}
    for w in merged:
        if not (w.get("type") or "").startswith("cross_") and w.get("type") != "walk":
            by_date_runs.setdefault(w.get("date", ""), []).append(w)

    for d_list in by_date_runs.values():
        if len(d_list) < 2:
            continue
        for w in d_list:
            if w.get("start_time") in overrides and "type" in overrides[w["start_time"]]:
                continue
            dist = float(w.get("distance_km") or 0)
            ep = google_health.parse_start_epoch(w.get("start_time", ""))
            if not (0 < dist <= 2.5 and ep is not None):
                continue
            for other in d_list:
                if other is w or float(other.get("distance_km") or 0) < 5.0:
                    continue
                o_ep = google_health.parse_start_epoch(other.get("start_time", ""))
                if o_ep is not None and 0 < (o_ep - ep) <= 2700:
                    w["type"] = "warmup"
                    if not w.get("notes"):
                        w["notes"] = f"Pre-run warmup before {other.get('distance_km', 0):.1f} km run"
                    break


def _enrich_workout(
    item: dict,
    wx_cache: dict,
    rhr_by_date: dict,
    latest_rhr: float,
    mob_cache: dict,
    mob_entries: list[tuple[float, dict]],
    vo2_entries: list[tuple[float, float]],
) -> None:
    st = item.get("start_time", "")
    item["has_telemetry"] = bool(find_tcx_files(st, item.get("date", ""), item.get("type", "")))

    wx_obj = wx_cache.get(st)
    if wx_obj:
        item["weather_data"] = wx_obj
        if not item.get("weather"):
            item["weather"] = wx_obj.get("label", "")

    is_tm = is_treadmill(item)
    item["is_treadmill"] = is_tm
    if is_tm:
        for k in ("ef_overall", "ef_clean_steady", "ef_hrr_overall", "ef_hrr_clean_steady", "ef_hrr_heat_adj"):
            item[k] = None
    else:
        ef_base = item.get("ef_hrr_clean_steady") or item.get("ef_hrr_overall")
        temp_c = wx_obj.get("temp_c") if wx_obj else None
        rh_pct = wx_obj.get("rh_pct") if wx_obj else None
        if temp_c is None and item.get("weather") and "indoor" not in (item.get("weather") or "").lower():
            temp_c, rh_pct = _extract_temp_from_text(item.get("weather"))
        if ef_base and temp_c is not None and "indoor" not in (item.get("route_bearing") or "").lower():
            item["ef_hrr_heat_adj"] = google_health.heat_adjust_ef(ef_base, temp_c, rh_pct)
        else:
            item["ef_hrr_heat_adj"] = None

    item["rhr_daily"] = rhr_by_date.get(item.get("date", ""), item.get("rhr") or latest_rhr)

    w_ep = None
    mob = mob_cache.get(st)
    if mob is None and mob_entries:
        w_ep = google_health.parse_start_epoch(st)
        mob = _nearest_by_epoch(mob_entries, w_ep, 121.0)
    if mob:
        item["mobility"] = mob

    if vo2_entries and not is_tm and not (item.get("type") or "").startswith("cross_"):
        if w_ep is None:
            w_ep = google_health.parse_start_epoch(st)
        best_vo2 = _nearest_by_epoch(vo2_entries, w_ep, 360.0)
        if best_vo2 is not None:
            item["run_vo2max"] = round(best_vo2, 1)


def get_merged_workouts() -> list[dict]:
    """Merge history.json with local UI overrides/synced items, apply hygiene rules,
    and enrich with Open-Meteo weather, heat-adjusted EF_HRR, daily RHR, and mobilityMetrics."""
    skill_runs = read_json(SKILL_HISTORY, [])
    local_state = read_json(LOCAL_WORKOUTS, dict(DEFAULT_LOCAL_STATE))
    biometrics = read_json(BIOMETRICS_FILE, [])
    wx_cache = read_json(WEATHER_CACHE_FILE, {})
    mob_cache = read_json(MOBILITY_CACHE_FILE, {})
    run_vo2_list = read_json(RUN_VO2_CACHE_FILE, [])

    mob_entries = [
        (ep, mv)
        for mk, mv in mob_cache.items()
        if (ep := google_health.parse_start_epoch(mv.get("gh_start_time") or mk)) is not None
    ]
    vo2_entries = [
        (ep, float(rv["vo2max"]))
        for rv in run_vo2_list
        if rv.get("vo2max") is not None and (ep := google_health.parse_start_epoch(rv.get("time") or "")) is not None
    ]

    rhr_by_date = {b["date"]: b["rhr"] for b in biometrics if b.get("rhr") is not None}
    plan_rhr = read_json(PLAN_FILE, {}).get("rhr") or DEFAULT_RHR
    latest_rhr = next((b["rhr"] for b in reversed(biometrics) if b.get("rhr") is not None), plan_rhr)

    overrides = local_state.get("overrides", {})
    custom = local_state.get("custom", [])
    deleted = set(local_state.get("deleted", []))

    combined_bike_dates = {
        r.get("date")
        for r in skill_runs
        if r.get("type") == "cross_train_bike" and (r.get("distance_km") or 0) >= 30
    }

    by_key: dict[str, dict] = {}
    for src_list, default_src, filter_custom in ((skill_runs, "history_log", False), (custom, "google_health", True)):
        for r in src_list:
            st = r.get("start_time")
            if not st or st in deleted:
                continue
            if filter_custom and (
                is_noise_workout(r)
                or (r.get("type") == "cross_train_bike" and r.get("date") in combined_bike_dates and r.get("source") == "google_health")
            ):
                continue
            item = dict(r)
            item.setdefault("source", default_src)
            if st in overrides:
                item.update(overrides[st])
            by_key[st] = item

    merged = sorted(by_key.values(), key=lambda x: x.get("start_time", ""), reverse=True)
    _auto_tag_warmups(merged, overrides)
    for item in merged:
        _enrich_workout(item, wx_cache, rhr_by_date, latest_rhr, mob_cache, mob_entries, vo2_entries)
    return merged


def compute_trimp(w: dict, hrmax: float = 190.0) -> float:
    """Exponential Banister TRIMP with sport-specific mechanical/metabolic scaling."""
    dur_min = float(w.get("active_time_s") or 0) / 60.0
    hr = w.get("avg_hr")
    if dur_min <= 1 or hr is None:
        return 0.0
    rhr = float(w.get("rhr_daily") or w.get("rhr") or 58.0)
    hrr = max(0.08, min(1.0, (float(hr) - rhr) / max(40.0, hrmax - rhr)))
    raw = dur_min * hrr * 0.64 * math.exp(1.92 * hrr)
    scale = {"cross_train_bike": 0.70, "cross_train_row": 0.80, "walk": 0.50}.get(w.get("type") or "", 1.0)
    return round(raw * scale, 1)


def _compute_load_series(workouts: list[dict]) -> tuple[list[dict], dict]:
    trimp_by_date: dict[str, float] = {}
    for w in workouts:
        d = w.get("date", "")
        if d >= "2026-11-01":
            trimp_by_date[d] = trimp_by_date.get(d, 0.0) + compute_trimp(w)

    start_d = date(2026, 11, 18)
    today_d = max(start_d, datetime.now().date())
    ctl, atl = 36.0, 36.0
    load_series: list[dict] = []
    cur = start_d
    while cur <= today_d:
        ds = cur.isoformat()
        trimp = round(trimp_by_date.get(ds, 0.0), 1)
        ctl = ctl + (trimp - ctl) / 42.0
        atl = atl + (trimp - atl) / 7.0
        load_series.append({
            "date": ds,
            "trimp": trimp,
            "ctl": round(ctl, 1),
            "atl": round(atl, 1),
            "tsb": round(ctl - atl, 1),
        })
        cur += timedelta(days=1)

    latest = load_series[-1] if load_series else {"ctl": 0, "atl": 0, "tsb": 0}
    prev_7 = load_series[-8] if len(load_series) >= 8 else load_series[0]
    ramp_7d = round(latest["ctl"] - prev_7["ctl"], 1) if load_series else 0.0
    tsb = latest["tsb"]
    if tsb >= 8:
        form_label, form_zone = "Fresh / Race Ready", "green"
    elif tsb >= -8:
        form_label, form_zone = "Optimal Training", "green"
    elif tsb >= -20:
        form_label, form_zone = "Productive Load", "amber"
    else:
        form_label, form_zone = "High Fatigue — Recover", "red"

    today_load = {
        "ctl": latest["ctl"],
        "atl": latest["atl"],
        "tsb": latest["tsb"],
        "ramp_7d": ramp_7d,
        "form_label": form_label,
        "form_zone": form_zone,
    }
    return load_series, today_load


def _build_form_series(workouts: list[dict]) -> list[dict]:
    form_series: list[dict] = []
    for w in sorted(workouts, key=lambda x: x.get("start_time", "")):
        mob = w.get("mobility")
        if not mob or w.get("type") in ("warmup", "walk") or (w.get("type") or "").startswith("cross_"):
            continue
        form_series.append({
            "date": w.get("date"),
            "start_time": w.get("start_time"),
            "type": w.get("type"),
            "distance_km": w.get("distance_km"),
            "avg_pace_s": w.get("avg_pace_s"),
            "avg_hr": w.get("avg_hr"),
            "cadence_spm": mob.get("cadence_spm"),
            "stride_m": mob.get("stride_m"),
            "vo_mm": mob.get("vo_mm"),
            "vert_ratio_pct": mob.get("vert_ratio_pct"),
            "gct_ms": mob.get("gct_ms"),
            "steps": mob.get("steps"),
            "run_vo2max": w.get("run_vo2max"),
        })
    return form_series


def compute_analytics() -> dict:
    workouts = get_merged_workouts()
    biometrics = read_json(BIOMETRICS_FILE, [])
    readiness = google_health.compute_readiness(biometrics)
    load_series, today_load = _compute_load_series(workouts)
    return {
        "readiness": readiness,
        "biometrics": biometrics[-45:],
        "load_series": load_series,
        "form_series": _build_form_series(workouts),
        "today_load": today_load,
    }
