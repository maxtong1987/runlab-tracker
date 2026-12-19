"""Multi-year Fitbit / Google Health career archive aggregation."""

from __future__ import annotations

from datetime import date, datetime

from backend.storage import (
    ARCHIVE_META_FILE,
    BIOMETRICS_FILE,
    CAREER_BIO_FILE,
    DEFAULT_RHR,
    PLAN_FILE,
    get_local_tz,
    read_json,
)

import google_health  # type: ignore

_CAREER_CACHE: dict = {"mtime": 0.0, "data": None}


def invalidate_career_cache() -> None:
    _CAREER_CACHE["data"] = None


def _map_sport(et: str) -> str:
    u = (et or "").upper()
    if u == "RUNNING":
        return "run_out"
    if u == "TREADMILL":
        return "treadmill"
    if u in ("OUTDOOR_BIKE", "BIKING", "SPINNING"):
        return "bike"
    if u == "ROWING_MACHINE":
        return "row"
    if u in ("ELLIPTICAL", "SWIMMING", "HIKING", "SPORT", "CARDIO_WORKOUT"):
        return "other_cardio"
    return "ignore"


def _median(xs: list[float]) -> float | None:
    if not xs:
        return None
    s = sorted(xs)
    n = len(s)
    return round((s[n // 2] + s[(n - 1) // 2]) / 2.0, 3)


def _span_label(earliest: str | None, latest: str | None) -> str:
    if not earliest or not latest:
        return "—"
    try:
        d0 = date.fromisoformat(earliest)
        d1 = date.fromisoformat(latest)
        days = max(1, (d1 - d0).days)
        if days >= 365:
            yrs = days / 365.25
            return f"{yrs:.1f} Years" if yrs < 10 else f"{int(round(yrs))} Years"
        months = max(1, round(days / 30.4))
        return f"{months} Month{'s' if months != 1 else ''}"
    except Exception:
        return "—"


def compute_career_archive() -> dict:
    """Compute career stats, yearly/monthly volume, EF_HRR evolution, PRs,
    and searchable archive list from gh_archive_meta.json (cached by file mtime)."""
    if not ARCHIVE_META_FILE.exists():
        return {"available": False, "error": "No archive cache found."}
    mtime = ARCHIVE_META_FILE.stat().st_mtime
    bio_mtime = CAREER_BIO_FILE.stat().st_mtime if CAREER_BIO_FILE.exists() else 0.0
    plan_mtime = PLAN_FILE.stat().st_mtime if PLAN_FILE.exists() else 0.0
    cache_sig = (mtime, bio_mtime, plan_mtime)
    if _CAREER_CACHE["data"] is not None and _CAREER_CACHE["mtime"] == cache_sig:
        return _CAREER_CACHE["data"]

    raw = read_json(ARCHIVE_META_FILE, [])
    plan = read_json(PLAN_FILE, {})
    bio_raw = read_json(BIOMETRICS_FILE, [])
    bio_daily = bio_raw if isinstance(bio_raw, list) else (bio_raw.get("days") or [])
    latest_bio_rhr = next((b.get("rhr") for b in reversed(bio_daily) if isinstance(b, dict) and b.get("rhr") is not None), None)
    rhr = int(round(float(latest_bio_rhr or plan.get("rhr") or DEFAULT_RHR)))
    annual_target = float(plan.get("annual_km_goal") or 1000.0)
    local_tz = get_local_tz()

    yearly: dict[str, dict] = {}
    monthly: dict[str, dict] = {}
    quarterly_ef: dict[str, list[tuple[float, float, float, str]]] = {}
    devices_cnt: dict[str, int] = {}
    items: list[dict] = []

    total_run_km = 0.0
    total_out_runs = 0
    total_tm_runs = 0
    total_run_s = 0.0
    total_bike = 0
    total_row = 0
    earliest = None
    latest = None

    for dp in raw:
        ex = dp.get("exercise") or {}
        et = ex.get("exerciseType") or ""
        sport = _map_sport(et)
        raw_dev = (((dp.get("dataSource") or {}).get("device") or {}).get("displayName") or "").strip()
        if raw_dev:
            devices_cnt[raw_dev] = devices_cnt.get(raw_dev, 0) + 1
        dev = raw_dev or "Manual / App"

        iv = ex.get("interval") or {}
        st_raw = iv.get("startTime") or ""
        if not st_raw:
            continue
        try:
            ex_tz = google_health._parse_offset_tz(iv.get("startUtcOffset")) if iv.get("startUtcOffset") else local_tz
            dt_loc = datetime.fromisoformat(st_raw.replace("Z", "+00:00")).astimezone(ex_tz)
        except Exception:
            continue

        date_s = dt_loc.strftime("%Y-%m-%d")
        st_iso = dt_loc.isoformat()
        yr, mo = date_s[:4], date_s[:7]
        qtr = f"{yr}-Q{(dt_loc.month - 1) // 3 + 1}"

        if earliest is None or date_s < earliest:
            earliest = date_s
        if latest is None or date_s > latest:
            latest = date_s
        if sport == "ignore":
            continue

        ms = ex.get("metricsSummary") or {}
        dist_km = round(float(ms.get("distanceMillimeters") or 0) / 1_000_000.0, 2)
        try:
            dur_s = float(str(ex.get("activeDuration") or "0s").rstrip("s"))
        except Exception:
            dur_s = 0.0
        if dur_s < 120:
            continue

        avg_hr = round(float(ms["averageHeartRateBeatsPerMinute"]), 1) if ms.get("averageHeartRateBeatsPerMinute") else None
        has_gps = bool((ex.get("exerciseMetadata") or {}).get("hasGps"))
        rec_method = ((dp.get("dataSource") or {}).get("recordingMethod") or "").upper()
        mob = google_health.extract_mobility_metrics(dp)

        avg_pace_s = None
        ef_hrr = None
        if sport in ("run_out", "treadmill") and dist_km >= 0.3 and dur_s > 0:
            p = dur_s / dist_km
            if 170 <= p <= 780:
                avg_pace_s = round(p, 1)
                if sport == "run_out" and rec_method != "MANUAL" and avg_hr and avg_hr > rhr + 25:
                    spd = (dist_km * 1000.0) / (dur_s / 60.0)
                    cand_ef = spd / (avg_hr - rhr)
                    if 1.1 <= cand_ef <= 3.6:
                        ef_hrr = round(cand_ef, 3)

        yb = yearly.setdefault(yr, {
            "year": yr, "out_km": 0.0, "tm_km": 0.0, "total_km": 0.0,
            "out_runs": 0, "tm_runs": 0, "run_hrs": 0.0, "bike": 0, "row": 0,
            "ef_vals": [], "devices": {},
        })
        mb = monthly.setdefault(mo, {
            "month": mo, "out_km": 0.0, "tm_km": 0.0, "total_km": 0.0, "runs": 0, "run_hrs": 0.0,
        })

        if sport == "run_out":
            total_run_km += dist_km
            total_out_runs += 1
            total_run_s += dur_s
            yb["out_km"] += dist_km
            yb["total_km"] += dist_km
            yb["out_runs"] += 1
            yb["run_hrs"] += dur_s / 3600.0
            yb["devices"][dev] = yb["devices"].get(dev, 0) + 1
            mb["out_km"] += dist_km
            mb["total_km"] += dist_km
            mb["runs"] += 1
            mb["run_hrs"] += dur_s / 3600.0
            if ef_hrr and dist_km >= 4.0 and avg_hr and avg_hr >= 115:
                yb["ef_vals"].append(ef_hrr)
                quarterly_ef.setdefault(qtr, []).append((ef_hrr, avg_pace_s or 0.0, avg_hr, dev))
        elif sport == "treadmill":
            total_run_km += dist_km
            total_tm_runs += 1
            total_run_s += dur_s
            yb["tm_km"] += dist_km
            yb["total_km"] += dist_km
            yb["tm_runs"] += 1
            yb["run_hrs"] += dur_s / 3600.0
            yb["devices"][dev] = yb["devices"].get(dev, 0) + 1
            mb["tm_km"] += dist_km
            mb["total_km"] += dist_km
            mb["runs"] += 1
            mb["run_hrs"] += dur_s / 3600.0
        elif sport == "bike":
            total_bike += 1
            yb["bike"] += 1
        elif sport == "row":
            total_row += 1
            yb["row"] += 1

        items.append({
            "date": date_s,
            "start_time": st_iso,
            "sport": sport,
            "exercise_type": et,
            "display_name": ex.get("displayName") or et,
            "distance_km": dist_km,
            "active_time_s": round(dur_s, 1),
            "avg_pace_s": avg_pace_s,
            "avg_hr": avg_hr,
            "ef_hrr": ef_hrr,
            "device": dev,
            "has_gps": has_gps,
            "gh_name": dp.get("name") or "",
            "mobility": {
                k: mob[k] for k in ("cadence_spm", "stride_m", "vo_mm", "vert_ratio_pct", "gct_ms", "steps")
                if k in mob
            } if mob else None,
        })

    items.sort(key=lambda x: x["start_time"], reverse=True)

    yearly_list = []
    for yr in sorted(yearly.keys()):
        b = yearly[yr]
        top_dev = max(b["devices"].items(), key=lambda kv: kv[1])[0] if b["devices"] else ""
        yearly_list.append({
            "year": yr,
            "out_km": round(b["out_km"], 1),
            "tm_km": round(b["tm_km"], 1),
            "total_km": round(b["total_km"], 1),
            "out_runs": b["out_runs"],
            "tm_runs": b["tm_runs"],
            "run_hrs": round(b["run_hrs"], 1),
            "bike": b["bike"],
            "row": b["row"],
            "median_ef_hrr": _median(b["ef_vals"]),
            "primary_device": top_dev,
        })

    monthly_list = [
        {
            "month": mo,
            "out_km": round(monthly[mo]["out_km"], 1),
            "tm_km": round(monthly[mo]["tm_km"], 1),
            "total_km": round(monthly[mo]["total_km"], 1),
            "runs": monthly[mo]["runs"],
            "run_hrs": round(monthly[mo]["run_hrs"], 1),
        }
        for mo in sorted(monthly.keys())
    ]

    ef_evolution = []
    for qtr in sorted(quarterly_ef.keys()):
        rows = quarterly_ef[qtr]
        efs = [r[0] for r in rows]
        paces = [r[1] for r in rows if r[1] > 0]
        hrs = [r[2] for r in rows]
        dev_counts: dict[str, int] = {}
        for r in rows:
            dev_counts[r[3]] = dev_counts.get(r[3], 0) + 1
        ef_evolution.append({
            "quarter": qtr,
            "count": len(rows),
            "median_ef": _median(efs),
            "best_ef": round(max(efs), 3),
            "avg_pace_s": round(sum(paces) / len(paces), 1) if paces else None,
            "avg_hr": round(sum(hrs) / len(hrs), 1) if hrs else None,
            "device": max(dev_counts.items(), key=lambda kv: kv[1])[0],
        })

    out_runs = [x for x in items if x["sport"] == "run_out" and x["avg_pace_s"] and x["avg_pace_s"] >= 180]
    def _best_band(lo: float, hi: float):
        cands = [x for x in out_runs if lo <= x["distance_km"] <= hi]
        return min(cands, key=lambda x: x["avg_pace_s"]) if cands else None

    now_loc = datetime.now(local_tz).date()
    cur_yr_str = str(now_loc.year)
    y_cur = next((y for y in yearly_list if y["year"] == cur_yr_str), None)
    cur_yr_km = y_cur["total_km"] if y_cur else 0.0
    goal_obj = {
        "year": cur_yr_str,
        "current_km": cur_yr_km,
        "target_km": round(annual_target, 1),
        "remaining_km": round(max(0.0, annual_target - cur_yr_km), 1),
        "pct": round(min(100.0, (cur_yr_km / annual_target) * 100.0), 1) if annual_target > 0 else 0.0,
        "days_left": max(0, (date(now_loc.year, 12, 31) - now_loc).days),
        "runs": (y_cur["out_runs"] + y_cur["tm_runs"]) if y_cur else 0,
    }

    result = {
        "available": True,
        "totals": {
            "total_archived": len(raw),
            "total_filtered": len(items),
            "run_km": round(total_run_km, 1),
            "out_runs": total_out_runs,
            "tm_runs": total_tm_runs,
            "total_runs": total_out_runs + total_tm_runs,
            "run_hrs": round(total_run_s / 3600.0, 1),
            "bike_sessions": total_bike,
            "row_sessions": total_row,
            "earliest_date": earliest,
            "latest_date": latest,
            "span_label": _span_label(earliest, latest),
            "devices": sorted(devices_cnt.items(), key=lambda kv: kv[1], reverse=True),
        },
        "goal_year": goal_obj,
        "goal_2026": goal_obj,
        "prs": {
            "5k": _best_band(4.9, 5.5),
            "10k": _best_band(9.8, 10.8),
            "hm": _best_band(20.8, 22.0),
            "longest": max(out_runs, key=lambda x: x["distance_km"]) if out_runs else None,
            "best_month": max(monthly_list, key=lambda x: x["total_km"]) if monthly_list else None,
            "best_year": max(yearly_list, key=lambda x: x["total_km"]) if yearly_list else None,
        },
        "yearly": yearly_list,
        "monthly": monthly_list,
        "ef_evolution": ef_evolution,
        "career_bio": read_json(CAREER_BIO_FILE, None),
        "items": items,
    }
    _CAREER_CACHE["mtime"] = cache_sig
    _CAREER_CACHE["data"] = result
    return result
