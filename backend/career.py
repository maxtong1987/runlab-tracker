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
    read_plan,
)

import google_health  # type: ignore

_CAREER_CACHE: dict = {"mtime": 0.0, "data": None}
_MOBILITY_KEYS = ("cadence_spm", "stride_m", "vo_mm", "vert_ratio_pct", "gct_ms", "steps")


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
        days = max(1, (date.fromisoformat(latest) - date.fromisoformat(earliest)).days)
        if days >= 365:
            yrs = days / 365.25
            return f"{yrs:.1f} Years" if yrs < 10 else f"{int(round(yrs))} Years"
        months = max(1, round(days / 30.4))
        return f"{months} Month{'s' if months != 1 else ''}"
    except Exception:
        return "—"


def _resolve_rhr(plan: dict) -> int:
    bio_raw = read_json(BIOMETRICS_FILE, [])
    bio_daily = bio_raw if isinstance(bio_raw, list) else (bio_raw.get("days") or [])
    latest_bio_rhr = next((b.get("rhr") for b in reversed(bio_daily) if isinstance(b, dict) and b.get("rhr") is not None), None)
    return int(round(float(latest_bio_rhr or plan.get("rhr") or DEFAULT_RHR)))


def _parse_archive_entry(dp: dict, rhr: int, local_tz) -> tuple[str | None, str | None, str | None, dict | None]:
    """Parse one raw Google Health datapoint -> (raw_dev, date_s, qtr, item_or_none)."""
    ex = dp.get("exercise") or {}
    et = ex.get("exerciseType") or ""
    sport = _map_sport(et)
    raw_dev = (((dp.get("dataSource") or {}).get("device") or {}).get("displayName") or "").strip()

    iv = ex.get("interval") or {}
    st_raw = iv.get("startTime") or ""
    if not st_raw:
        return raw_dev, None, None, None
    try:
        ex_tz = google_health._parse_offset_tz(iv.get("startUtcOffset")) if iv.get("startUtcOffset") else local_tz
        dt_loc = datetime.fromisoformat(st_raw.replace("Z", "+00:00")).astimezone(ex_tz)
    except Exception:
        return raw_dev, None, None, None

    date_s = dt_loc.strftime("%Y-%m-%d")
    qtr = f"{date_s[:4]}-Q{(dt_loc.month - 1) // 3 + 1}"
    if sport == "ignore":
        return raw_dev, date_s, qtr, None

    ms = ex.get("metricsSummary") or {}
    dist_km = round(float(ms.get("distanceMillimeters") or 0) / 1_000_000.0, 2)
    try:
        dur_s = float(str(ex.get("activeDuration") or "0s").rstrip("s"))
    except Exception:
        dur_s = 0.0
    if dur_s < 120:
        return raw_dev, date_s, qtr, None

    avg_hr = round(float(ms["averageHeartRateBeatsPerMinute"]), 1) if ms.get("averageHeartRateBeatsPerMinute") else None
    rec_method = ((dp.get("dataSource") or {}).get("recordingMethod") or "").upper()
    mob = google_health.extract_mobility_metrics(dp)

    avg_pace_s = None
    ef_hrr = None
    if sport in ("run_out", "treadmill") and dist_km >= 0.3 and dur_s > 0:
        p = dur_s / dist_km
        if 170 <= p <= 780:
            avg_pace_s = round(p, 1)
            if sport == "run_out" and rec_method != "MANUAL" and avg_hr and avg_hr > rhr + 25:
                cand_ef = ((dist_km * 1000.0) / (dur_s / 60.0)) / (avg_hr - rhr)
                if 1.1 <= cand_ef <= 3.6:
                    ef_hrr = round(cand_ef, 3)

    item = {
        "date": date_s,
        "start_time": dt_loc.isoformat(),
        "sport": sport,
        "exercise_type": et,
        "display_name": ex.get("displayName") or et,
        "distance_km": dist_km,
        "active_time_s": round(dur_s, 1),
        "avg_pace_s": avg_pace_s,
        "avg_hr": avg_hr,
        "ef_hrr": ef_hrr,
        "device": raw_dev or "Manual / App",
        "has_gps": bool((ex.get("exerciseMetadata") or {}).get("hasGps")),
        "gh_name": dp.get("name") or "",
        "mobility": {k: mob[k] for k in _MOBILITY_KEYS if k in mob} if mob else None,
    }
    return raw_dev, date_s, qtr, item


def _build_ef_evolution(quarterly_ef: dict[str, list[tuple[float, float, float, str]]]) -> list[dict]:
    out: list[dict] = []
    for qtr in sorted(quarterly_ef.keys()):
        rows = quarterly_ef[qtr]
        efs = [r[0] for r in rows]
        paces = [r[1] for r in rows if r[1] > 0]
        hrs = [r[2] for r in rows]
        dev_counts: dict[str, int] = {}
        for r in rows:
            dev_counts[r[3]] = dev_counts.get(r[3], 0) + 1
        out.append({
            "quarter": qtr,
            "count": len(rows),
            "median_ef": _median(efs),
            "best_ef": round(max(efs), 3),
            "avg_pace_s": round(sum(paces) / len(paces), 1) if paces else None,
            "avg_hr": round(sum(hrs) / len(hrs), 1) if hrs else None,
            "device": max(dev_counts.items(), key=lambda kv: kv[1])[0],
        })
    return out


def _build_goal_obj(yearly_list: list[dict], annual_target: float, local_tz) -> dict:
    now_loc = datetime.now(local_tz).date()
    cur_yr_str = str(now_loc.year)
    y_cur = next((y for y in yearly_list if y["year"] == cur_yr_str), None)
    cur_yr_km = y_cur["total_km"] if y_cur else 0.0
    return {
        "year": cur_yr_str,
        "current_km": cur_yr_km,
        "target_km": round(annual_target, 1),
        "remaining_km": round(max(0.0, annual_target - cur_yr_km), 1),
        "pct": round(min(100.0, (cur_yr_km / annual_target) * 100.0), 1) if annual_target > 0 else 0.0,
        "days_left": max(0, (date(now_loc.year, 12, 31) - now_loc).days),
        "runs": (y_cur["out_runs"] + y_cur["tm_runs"]) if y_cur else 0,
    }


def compute_career_archive() -> dict:
    """Compute career stats, yearly/monthly volume, EF_HRR evolution, PRs,
    and searchable archive list from gh_archive_meta.json (cached by file mtime)."""
    if not ARCHIVE_META_FILE.exists():
        return {"available": False, "error": "No archive cache found."}
    cache_sig = (
        ARCHIVE_META_FILE.stat().st_mtime,
        CAREER_BIO_FILE.stat().st_mtime if CAREER_BIO_FILE.exists() else 0.0,
        PLAN_FILE.stat().st_mtime if PLAN_FILE.exists() else 0.0,
        BIOMETRICS_FILE.stat().st_mtime if BIOMETRICS_FILE.exists() else 0.0,
        # Local calendar day: yearly goal / days_left / year rollover must refresh daily
        datetime.now(get_local_tz()).date().isoformat(),
    )
    if _CAREER_CACHE["data"] is not None and _CAREER_CACHE["mtime"] == cache_sig:
        return _CAREER_CACHE["data"]

    raw = read_json(ARCHIVE_META_FILE, [])
    plan = read_plan()
    rhr = _resolve_rhr(plan)
    annual_target = float(plan.get("annual_km_goal") or 1000.0)
    local_tz = get_local_tz()

    yearly: dict[str, dict] = {}
    monthly: dict[str, dict] = {}
    quarterly_ef: dict[str, list[tuple[float, float, float, str]]] = {}
    devices_cnt: dict[str, int] = {}
    items: list[dict] = []

    totals = {"run_km": 0.0, "out_runs": 0, "tm_runs": 0, "run_s": 0.0, "bike": 0, "row": 0}
    earliest: str | None = None
    latest: str | None = None

    for dp in raw:
        raw_dev, date_s, qtr, item = _parse_archive_entry(dp, rhr, local_tz)
        if raw_dev:
            devices_cnt[raw_dev] = devices_cnt.get(raw_dev, 0) + 1
        if date_s:
            if earliest is None or date_s < earliest:
                earliest = date_s
            if latest is None or date_s > latest:
                latest = date_s
        if item is None or not date_s or not qtr:
            continue

        yr, mo = date_s[:4], date_s[:7]
        yb = yearly.setdefault(yr, {
            "year": yr, "out_km": 0.0, "tm_km": 0.0, "total_km": 0.0,
            "out_runs": 0, "tm_runs": 0, "run_hrs": 0.0, "bike": 0, "row": 0,
            "ef_vals": [], "devices": {},
        })
        mb = monthly.setdefault(mo, {
            "month": mo, "out_km": 0.0, "tm_km": 0.0, "total_km": 0.0, "runs": 0, "run_hrs": 0.0,
        })

        sport = item["sport"]
        dist_km, dur_s, dev = item["distance_km"], item["active_time_s"], item["device"]
        if sport in ("run_out", "treadmill"):
            is_out = sport == "run_out"
            totals["run_km"] += dist_km
            totals["out_runs" if is_out else "tm_runs"] += 1
            totals["run_s"] += dur_s
            km_key = "out_km" if is_out else "tm_km"
            yb[km_key] += dist_km
            yb["total_km"] += dist_km
            yb["out_runs" if is_out else "tm_runs"] += 1
            yb["run_hrs"] += dur_s / 3600.0
            yb["devices"][dev] = yb["devices"].get(dev, 0) + 1
            mb[km_key] += dist_km
            mb["total_km"] += dist_km
            mb["runs"] += 1
            mb["run_hrs"] += dur_s / 3600.0
            if is_out and item["ef_hrr"] and dist_km >= 4.0 and item["avg_hr"] and item["avg_hr"] >= 115:
                yb["ef_vals"].append(item["ef_hrr"])
                quarterly_ef.setdefault(qtr, []).append((item["ef_hrr"], item["avg_pace_s"] or 0.0, item["avg_hr"], dev))
        elif sport in ("bike", "row"):
            totals[sport] += 1
            yb[sport] += 1

        items.append(item)

    items.sort(key=lambda x: x["start_time"], reverse=True)

    yearly_list = [
        {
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
            "primary_device": max(b["devices"].items(), key=lambda kv: kv[1])[0] if b["devices"] else "",
        }
        for yr, b in sorted(yearly.items())
    ]

    monthly_list = [
        {
            "month": mo,
            "out_km": round(b["out_km"], 1),
            "tm_km": round(b["tm_km"], 1),
            "total_km": round(b["total_km"], 1),
            "runs": b["runs"],
            "run_hrs": round(b["run_hrs"], 1),
        }
        for mo, b in sorted(monthly.items())
    ]

    out_runs = [x for x in items if x["sport"] == "run_out" and x["avg_pace_s"] and x["avg_pace_s"] >= 180]
    def _best_band(lo: float, hi: float):
        cands = [x for x in out_runs if lo <= x["distance_km"] <= hi]
        return min(cands, key=lambda x: x["avg_pace_s"]) if cands else None

    goal_obj = _build_goal_obj(yearly_list, annual_target, local_tz)
    result = {
        "available": True,
        "totals": {
            "total_archived": len(raw),
            "total_filtered": len(items),
            "run_km": round(totals["run_km"], 1),
            "out_runs": totals["out_runs"],
            "tm_runs": totals["tm_runs"],
            "total_runs": totals["out_runs"] + totals["tm_runs"],
            "run_hrs": round(totals["run_s"] / 3600.0, 1),
            "bike_sessions": totals["bike"],
            "row_sessions": totals["row"],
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
        "ef_evolution": _build_ef_evolution(quarterly_ef),
        "career_bio": read_json(CAREER_BIO_FILE, None),
        "items": items,
    }
    _CAREER_CACHE["mtime"] = cache_sig
    _CAREER_CACHE["data"] = result
    return result
