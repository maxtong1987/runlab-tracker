"""Workout merging, data hygiene, Banister TRIMP fitness/fatigue/form, and Running Form analytics."""

from __future__ import annotations

import math
import re
from datetime import date, datetime, timedelta
from typing import Any

from backend.storage import (
    BIOMETRICS_FILE,
    DEFAULT_LOCAL_STATE,
    DEFAULT_RHR,
    LOCAL_WORKOUTS,
    MOBILITY_CACHE_FILE,
    RUN_VO2_CACHE_FILE,
    SKILL_HISTORY,
    WEATHER_CACHE_FILE,
    get_local_tz,
    read_json,
    read_local_state,
    read_plan,
    update_json,
)
from backend.telemetry import find_tcx_files
from backend.validation import sanitize_workout_patch

import google_health  # type: ignore

DELETE_MATCH_TOLERANCE_S = 120.0
LOAD_WINDOW_DAYS = 365
LOAD_DISPLAY_DAYS = 90
DEFAULT_HRMAX = 190.0


def _safe_float(value, default: float = 0.0) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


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
    act = _safe_float(item.get("active_time_s"))
    dist = _safe_float(item.get("distance_km"))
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


def patch_local_workout(body) -> dict:
    st, patch = sanitize_workout_patch(body)
    result: dict = {}

    def _apply(state: dict) -> dict:
        if not isinstance(state, dict):
            state = {}
        overrides = state.setdefault("overrides", {})
        cur = dict(overrides.get(st) or {})
        cur.update(patch)
        overrides[st] = cur
        result.update(cur)
        return state

    update_json(LOCAL_WORKOUTS, DEFAULT_LOCAL_STATE, _apply)
    return result


def delete_local_workout(start_time: str) -> None:
    if not start_time:
        raise ValueError("Missing start_time")

    def _apply(state: dict) -> dict:
        if not isinstance(state, dict):
            state = {}
        state["custom"] = [c for c in state.get("custom", []) if c.get("start_time") != start_time]
        state.setdefault("overrides", {}).pop(start_time, None)
        deleted = state.setdefault("deleted", [])
        if start_time not in deleted:
            deleted.append(start_time)
        return state

    update_json(LOCAL_WORKOUTS, DEFAULT_LOCAL_STATE, _apply)


def deleted_epochs(local_state: dict) -> list[float]:
    return [
        ep for st in local_state.get("deleted", [])
        if (ep := google_health.parse_start_epoch(str(st))) is not None
    ]


def _is_deleted(start_time: str, deleted_keys: set, del_epochs: list[float]) -> bool:
    """Match deletions by exact key OR by start epoch (±120 s) so re-synced copies with a
    differently formatted timestamp (e.g. UTC vs +08:00) stay hidden."""
    if start_time in deleted_keys:
        return True
    if not del_epochs:
        return False
    ep = google_health.parse_start_epoch(start_time)
    return ep is not None and any(abs(ep - d) <= DELETE_MATCH_TOLERANCE_S for d in del_epochs)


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
            dist = _safe_float(w.get("distance_km"))
            ep = google_health.parse_start_epoch(w.get("start_time", ""))
            if not (0 < dist <= 2.5 and ep is not None):
                continue
            for other in d_list:
                if other is w or _safe_float(other.get("distance_km")) < 5.0:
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
    if not isinstance(skill_runs, list):
        skill_runs = []
    local_state = read_local_state()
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
    plan_rhr = read_plan().get("rhr") or DEFAULT_RHR
    latest_rhr = next((b["rhr"] for b in reversed(biometrics) if b.get("rhr") is not None), plan_rhr)

    overrides = local_state.get("overrides", {})
    custom = local_state.get("custom", [])
    deleted = set(local_state.get("deleted", []))
    del_epochs = deleted_epochs(local_state)

    combined_bike_dates = {
        r.get("date")
        for r in skill_runs
        if r.get("type") == "cross_train_bike" and (r.get("distance_km") or 0) >= 30
    }

    by_key: dict[str, dict] = {}
    for src_list, default_src, filter_custom in ((skill_runs, "history_log", False), (custom, "google_health", True)):
        for r in src_list:
            st = r.get("start_time")
            if not st or _is_deleted(st, deleted, del_epochs):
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


_TRIMP_SPORT_SCALE = {"cross_train_bike": 0.70, "cross_train_row": 0.80, "cross_other": 0.70, "walk": 0.50}
_ARCHIVE_SPORT_TYPE = {
    "run_out": "easy_aerobic",
    "treadmill": "easy_aerobic",
    "bike": "cross_train_bike",
    "row": "cross_train_row",
}


def compute_trimp(w: dict, hrmax: float = DEFAULT_HRMAX) -> float:
    """Exponential Banister TRIMP with sport-specific mechanical/metabolic scaling."""
    dur_min = _safe_float(w.get("active_time_s")) / 60.0
    hr = w.get("avg_hr")
    if dur_min <= 1 or hr is None:
        return 0.0
    hr_f = _safe_float(hr, default=-1.0)
    if hr_f <= 0:
        return 0.0
    rhr = _safe_float(w.get("rhr_daily") or w.get("rhr"), 58.0) or 58.0
    hrr = max(0.08, min(1.0, (hr_f - rhr) / max(40.0, hrmax - rhr)))
    raw = dur_min * hrr * 0.64 * math.exp(1.92 * hrr)
    return round(raw * _TRIMP_SPORT_SCALE.get(w.get("type") or "", 1.0), 1)


def _resolve_hrmax(plan: dict) -> float:
    try:
        val = float(plan.get("hrmax") or 0)
    except (TypeError, ValueError):
        val = 0.0
    return val if 120 <= val <= 230 else DEFAULT_HRMAX


def _daily_trimp(workouts: list[dict], hrmax: float, fallback_rhr: float, start_iso: str) -> dict[str, float]:
    """Daily TRIMP from detailed merged workouts, back-filled from the Google Health career archive
    for any day with no merged workout, so CTL/ATL warm up from real history instead of a magic seed."""
    trimp_by_date: dict[str, float] = {}
    for w in workouts:
        d = w.get("date", "")
        if d >= start_iso:
            trimp_by_date[d] = trimp_by_date.get(d, 0.0) + compute_trimp(w, hrmax)
    merged_dates = set(trimp_by_date)

    try:
        from backend.career import compute_career_archive  # local import: avoid import cycle at module load
        career = compute_career_archive()
    except Exception:
        career = {}
    if not career.get("available"):
        return trimp_by_date

    del_epochs = deleted_epochs(read_local_state())
    for it in career.get("items", []):
        d = it.get("date", "")
        if d < start_iso or d in merged_dates:
            continue
        if del_epochs:
            ep = google_health.parse_start_epoch(it.get("start_time", ""))
            if ep is not None and any(abs(ep - de) <= DELETE_MATCH_TOLERANCE_S for de in del_epochs):
                continue
        pseudo = {
            "active_time_s": it.get("active_time_s"),
            "avg_hr": it.get("avg_hr"),
            "type": _ARCHIVE_SPORT_TYPE.get(it.get("sport"), "cross_other"),
            "rhr": fallback_rhr,
        }
        trimp_by_date[d] = trimp_by_date.get(d, 0.0) + compute_trimp(pseudo, hrmax)
    return trimp_by_date


def _compute_load_series(workouts: list[dict]) -> tuple[list[dict], dict]:
    plan = read_plan()
    hrmax = _resolve_hrmax(plan)
    fallback_rhr = _safe_float(plan.get("rhr"), DEFAULT_RHR) or DEFAULT_RHR

    today_d = datetime.now(get_local_tz()).date()
    start_d = today_d - timedelta(days=LOAD_WINDOW_DAYS)
    trimp_by_date = _daily_trimp(workouts, hrmax, fallback_rhr, start_d.isoformat())

    # Rolling 365-day window from zero: the 42-day CTL time constant fully forgets the
    # initial condition long before the displayed range, so no hardcoded seed/date is needed.
    ctl, atl = 0.0, 0.0
    full_series: list[dict] = []
    cur = start_d
    while cur <= today_d:
        ds = cur.isoformat()
        trimp = round(trimp_by_date.get(ds, 0.0), 1)
        ctl = ctl + (trimp - ctl) / 42.0
        atl = atl + (trimp - atl) / 7.0
        full_series.append({
            "date": ds,
            "trimp": trimp,
            "ctl": round(ctl, 1),
            "atl": round(atl, 1),
            "tsb": round(ctl - atl, 1),
        })
        cur += timedelta(days=1)

    load_series = full_series[-LOAD_DISPLAY_DAYS:]
    latest = full_series[-1]
    prev_7 = full_series[-8] if len(full_series) >= 8 else full_series[0]
    ramp_7d = round(latest["ctl"] - prev_7["ctl"], 1)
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
