"""Workout merging, data hygiene, Banister TRIMP fitness/fatigue/form, and Running Form analytics."""

from __future__ import annotations

import math
import re
from datetime import date, datetime, timedelta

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
)
from backend.telemetry import find_tcx_files

import google_health  # type: ignore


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
    if act < 120:
        return True
    if dist <= 0.05 and hr is None:
        return True
    return False


def is_treadmill(item: dict) -> bool:
    """Detect treadmill / indoor-watch-estimated runs whose distance & pace are inaccurate for EF_HRR."""
    rb = (item.get("route_bearing") or "").lower()
    fn = (item.get("file") or "").lower()
    et = (item.get("exercise_type") or "").upper()
    if et == "TREADMILL" or "treadmill" in rb or "treadmill" in fn:
        return True
    if rb.startswith("indoor/") and not (item.get("type") or "").startswith("cross_"):
        return True
    return False


def get_merged_workouts() -> list[dict]:
    """Merge history.json with local UI overrides/synced items, apply hygiene rules,
    and enrich with Open-Meteo weather, heat-adjusted EF_HRR, daily RHR, and mobilityMetrics."""
    skill_runs = read_json(SKILL_HISTORY, [])
    local_state = read_json(LOCAL_WORKOUTS, {"overrides": {}, "custom": [], "deleted": []})
    biometrics = read_json(BIOMETRICS_FILE, [])
    wx_cache = read_json(WEATHER_CACHE_FILE, {})
    mob_cache = read_json(MOBILITY_CACHE_FILE, {})
    run_vo2_list = read_json(RUN_VO2_CACHE_FILE, [])

    mob_entries: list[tuple[float, dict]] = []
    for mk, mv in mob_cache.items():
        ep = google_health.parse_start_epoch(mv.get("gh_start_time") or mk)
        if ep is not None:
            mob_entries.append((ep, mv))

    vo2_entries: list[tuple[float, float]] = []
    for rv in run_vo2_list:
        ep = google_health.parse_start_epoch(rv.get("time") or "")
        if ep is not None and rv.get("vo2max") is not None:
            vo2_entries.append((ep, float(rv["vo2max"])))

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
    for r in skill_runs:
        st = r.get("start_time")
        if not st or st in deleted:
            continue
        item = dict(r)
        item.setdefault("source", "history_log")
        if st in overrides:
            item.update(overrides[st])
        by_key[st] = item

    for r in custom:
        st = r.get("start_time")
        if not st or st in deleted or is_noise_workout(r):
            continue
        if r.get("type") == "cross_train_bike" and r.get("date") in combined_bike_dates and r.get("source") == "google_health":
            continue
        item = dict(r)
        item.setdefault("source", "google_health")
        if st in overrides:
            item.update(overrides[st])
        by_key[st] = item

    merged = list(by_key.values())
    merged.sort(key=lambda x: x.get("start_time", ""), reverse=True)

    # Auto-tag short pre-run warmups (<2.5 km within 45 min before a >=5 km run)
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
            if 0 < dist <= 2.5 and ep is not None:
                for other in d_list:
                    if other is w or float(other.get("distance_km") or 0) < 5.0:
                        continue
                    o_ep = google_health.parse_start_epoch(other.get("start_time", ""))
                    if o_ep is not None and 0 < (o_ep - ep) <= 2700:
                        w["type"] = "warmup"
                        if not w.get("notes"):
                            w["notes"] = f"Pre-run warmup before {other.get('distance_km', 0):.1f} km run"
                        break

    for item in merged:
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
            item["ef_overall"] = None
            item["ef_clean_steady"] = None
            item["ef_hrr_overall"] = None
            item["ef_hrr_clean_steady"] = None
            item["ef_hrr_heat_adj"] = None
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

        mob = mob_cache.get(st)
        if mob is None and mob_entries:
            w_ep = google_health.parse_start_epoch(st)
            if w_ep is not None:
                best_diff = 121.0
                for m_ep, mv in mob_entries:
                    diff = abs(w_ep - m_ep)
                    if diff < best_diff:
                        best_diff = diff
                        mob = mv
        if mob:
            item["mobility"] = mob

        if vo2_entries and not is_tm and not (item.get("type") or "").startswith("cross_"):
            w_ep = google_health.parse_start_epoch(st)
            if w_ep is not None:
                best_diff = 360.0
                best_vo2 = None
                for v_ep, v_val in vo2_entries:
                    diff = abs(w_ep - v_ep)
                    if diff < best_diff:
                        best_diff = diff
                        best_vo2 = v_val
                if best_vo2 is not None:
                    item["run_vo2max"] = round(best_vo2, 1)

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
    wt = w.get("type") or ""
    if wt == "cross_train_bike":
        raw *= 0.70
    elif wt == "cross_train_row":
        raw *= 0.80
    elif wt == "walk":
        raw *= 0.50
    return round(raw, 1)


def compute_analytics() -> dict:
    workouts = get_merged_workouts()
    biometrics = read_json(BIOMETRICS_FILE, [])
    readiness = google_health.compute_readiness(biometrics)

    trimp_by_date: dict[str, float] = {}
    for w in workouts:
        d = w.get("date", "")
        if d >= "2026-11-01":
            trimp_by_date[d] = trimp_by_date.get(d, 0.0) + compute_trimp(w)

    start_d = date(2026, 11, 18)
    today_d = max(start_d, datetime.now().date())

    ctl = 36.0
    atl = 36.0
    load_series = []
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

    latest_load = load_series[-1] if load_series else {"ctl": 0, "atl": 0, "tsb": 0}
    prev_7 = load_series[-8] if len(load_series) >= 8 else load_series[0]
    ramp_7d = round(latest_load["ctl"] - prev_7["ctl"], 1) if load_series else 0.0
    tsb = latest_load["tsb"]
    if tsb >= 8:
        form_label, form_zone = "Fresh / Race Ready", "green"
    elif tsb >= -8:
        form_label, form_zone = "Optimal Training", "green"
    elif tsb >= -20:
        form_label, form_zone = "Productive Load", "amber"
    else:
        form_label, form_zone = "High Fatigue — Recover", "red"

    form_series = []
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

    return {
        "readiness": readiness,
        "biometrics": biometrics[-45:],
        "load_series": load_series,
        "form_series": form_series,
        "today_load": {
            "ctl": latest_load["ctl"],
            "atl": latest_load["atl"],
            "tsb": latest_load["tsb"],
            "ramp_7d": ramp_7d,
            "form_label": form_label,
            "form_zone": form_zone,
        },
    }
