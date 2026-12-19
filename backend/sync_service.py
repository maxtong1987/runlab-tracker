"""Google Health sync, weather backfill, mobility backfill, and intraday cadence services."""

from __future__ import annotations

import time
from datetime import datetime

from backend.analytics import get_merged_workouts, is_noise_workout
from backend.career import invalidate_career_cache
from backend.storage import (
    ARCHIVE_META_FILE,
    BIOMETRICS_FILE,
    CADENCE_CACHE_FILE,
    CAREER_BIO_FILE,
    DEFAULT_RHR,
    GH_CLIENT_FILE,
    GH_TOKEN_FILE,
    LOCAL_WORKOUTS,
    MOBILITY_CACHE_FILE,
    PLAN_FILE,
    RUN_VO2_CACHE_FILE,
    TCX_DIR,
    WEATHER_CACHE_FILE,
    read_json,
    write_json,
)
from backend.telemetry import clear_telemetry_cache, parse_indoor_tcx

import analyze_run  # type: ignore
import google_health  # type: ignore


def get_or_fetch_cadence(start_time: str, duration_s: float = 0.0) -> dict:
    cad_cache = read_json(CADENCE_CACHE_FILE, {})
    if start_time in cad_cache and cad_cache[start_time].get("series"):
        return cad_cache[start_time]

    if duration_s < 120:
        for w in get_merged_workouts():
            if w.get("start_time") == start_time:
                duration_s = float(w.get("elapsed_time_s") or w.get("active_time_s") or 0)
                break

    token = google_health.get_valid_access_token(GH_CLIENT_FILE, GH_TOKEN_FILE)
    res = google_health.fetch_intraday_cadence(token, start_time, duration_s)
    if res.get("series"):
        cad_cache[start_time] = res
        write_json(CADENCE_CACHE_FILE, cad_cache)
    return res


def backfill_weather() -> dict:
    workouts = get_merged_workouts()
    wx_cache = read_json(WEATHER_CACHE_FILE, {})
    updated = 0
    for w in workouts:
        st = w.get("start_time", "")
        if not st or st in wx_cache:
            continue
        rb = (w.get("route_bearing") or "").lower()
        if "indoor" in rb or "treadmill" in rb or "row" in (w.get("type") or ""):
            continue
        coords = w.get("start_coords")
        lat, lon = 24.999, 121.455
        if coords and "," in str(coords):
            try:
                a, b = str(coords).split(",")[:2]
                lat, lon = float(a), float(b)
            except Exception:
                pass
        wx = google_health.fetch_weather_open_meteo(lat, lon, st)
        if wx:
            wx_cache[st] = wx
            updated += 1
    write_json(WEATHER_CACHE_FILE, wx_cache)
    return {"ok": True, "updated": updated, "total_cached": len(wx_cache)}


def backfill_mobility(days: int = 120) -> dict:
    days = max(7, min(365, int(days or 120)))
    token = google_health.get_valid_access_token(GH_CLIENT_FILE, GH_TOKEN_FILE)
    exercises = google_health.list_exercises(token, days=days, max_pages=10)
    mob_cache = read_json(MOBILITY_CACHE_FILE, {})
    updated = 0
    for dp in exercises:
        mob = google_health.extract_mobility_metrics(dp)
        if mob and mob.get("gh_start_time"):
            key = mob["gh_start_time"]
            if key not in mob_cache:
                updated += 1
            mob_cache[key] = mob
    write_json(MOBILITY_CACHE_FILE, mob_cache)

    biometrics = google_health.fetch_daily_biometrics(token, days=60)
    if biometrics:
        write_json(BIOMETRICS_FILE, biometrics)
    try:
        run_vo2 = google_health.fetch_run_vo2_max(token, days=max(180, days))
        if run_vo2:
            write_json(RUN_VO2_CACHE_FILE, run_vo2)
    except Exception:
        pass

    return {
        "ok": True,
        "scanned": len(exercises),
        "updated": updated,
        "total_cached": len(mob_cache),
        "biometrics_days": len(biometrics),
    }


def sync_google_health(days: int = 30) -> dict:
    days = max(1, min(180, int(days or 30)))
    token = google_health.get_valid_access_token(GH_CLIENT_FILE, GH_TOKEN_FILE)
    exercises = google_health.list_exercises(token, days=days)
    biometrics = google_health.fetch_daily_biometrics(token, days=60)
    if biometrics:
        write_json(BIOMETRICS_FILE, biometrics)
    try:
        run_vo2 = google_health.fetch_run_vo2_max(token, days=180)
        if run_vo2:
            write_json(RUN_VO2_CACHE_FILE, run_vo2)
    except Exception:
        pass
    latest_rhr = next((b["rhr"] for b in reversed(biometrics) if b.get("rhr") is not None), None)

    existing = get_merged_workouts()
    existing_epochs = [
        ep for ep in (google_health.parse_start_epoch(w.get("start_time", "")) for w in existing)
        if ep is not None
    ]
    combined_bike_dates = {
        w.get("date") for w in existing
        if w.get("type") == "cross_train_bike" and (w.get("distance_km") or 0) >= 30
    }
    local_state = read_json(LOCAL_WORKOUTS, {"overrides": {}, "custom": [], "deleted": []})
    wx_cache = read_json(WEATHER_CACHE_FILE, {})
    mob_cache = read_json(MOBILITY_CACHE_FILE, {})

    local_state["custom"] = [
        c for c in local_state.get("custom", [])
        if not is_noise_workout(c)
        and not (c.get("type") == "cross_train_bike" and c.get("date") in combined_bike_dates and c.get("source") == "google_health")
    ]

    added: list[dict] = []
    skipped = 0
    errors: list[str] = []

    for dp in exercises:
        ex = dp.get("exercise") or dp
        res_name = dp.get("name") or ""
        mob = google_health.extract_mobility_metrics(dp)
        if mob and mob.get("gh_start_time"):
            mob_cache[mob["gh_start_time"]] = mob

        interval = ex.get("interval") or {}
        st_raw = interval.get("civilStartTime") or interval.get("startTime") or ""
        end_raw = interval.get("civilEndTime") or interval.get("endTime") or ""
        ep = google_health.parse_start_epoch(interval.get("startTime") or st_raw)
        en_ep_chk = google_health.parse_start_epoch(interval.get("endTime") or end_raw)
        if ep is not None and en_ep_chk is not None and (en_ep_chk - ep) < 120:
            skipped += 1
            continue
        if ep is not None and any(abs(ep - e) <= 120 for e in existing_epochs):
            skipped += 1
            continue

        ex_type = str(ex.get("exerciseType") or "")
        disp_name = str(ex.get("displayName") or ex_type or "Workout")
        if ex_type.upper() in ("WALKING", "TREADMILL_WALK", "MOTORCYCLE"):
            skipped += 1
            continue
        mapped_type = google_health.map_exercise_type(ex_type, disp_name)
        if mapped_type == "cross_train_bike" and st_raw[:10] in combined_bike_dates:
            skipped += 1
            continue

        plan_rhr = read_json(PLAN_FILE, {}).get("rhr") or DEFAULT_RHR
        rhr = latest_rhr or plan_rhr
        is_tm_ex = "TREADMILL" in ex_type.upper() or "TREADMILL" in disp_name.upper()
        tcx_bytes = google_health.export_exercise_tcx(token, res_name, dp=dp) if res_name else None
        summary = None
        if tcx_bytes:
            tmp = TCX_DIR / f"_gh_{datetime.now().strftime('%Y%m%d%H%M%S%f')}.tcx"
            tmp.write_bytes(tcx_bytes)
            try:
                if is_tm_ex or mapped_type == "cross_train_bike" or mapped_type == "cross_train_row":
                    indoor = parse_indoor_tcx(tmp, rhr=rhr)
                    summary = indoor["summary"]
                    if is_tm_ex:
                        summary["route_bearing"] = "Indoor/Treadmill"
                        summary["type"] = "easy_aerobic"
                        sport_tag = "Treadmill"
                    elif mapped_type == "cross_train_bike":
                        summary["type"] = "cross_train_bike"
                        sport_tag = "Biking"
                    else:
                        summary["route_bearing"] = "Indoor/Rowing"
                        summary["type"] = "cross_train_row"
                        sport_tag = "Rowing"
                else:
                    try:
                        res = analyze_run.analyze_activity(tmp, run_type=mapped_type, rhr=rhr)
                        summary = res["summary"]
                        sport_tag = "Running"
                    except Exception:
                        indoor = parse_indoor_tcx(tmp, rhr=rhr)
                        summary = indoor["summary"]
                        if mapped_type != "auto":
                            summary["type"] = mapped_type
                        sport_tag = "Other"
                if is_noise_workout(summary):
                    tmp.unlink(missing_ok=True)
                    skipped += 1
                    continue
                st_iso = summary["start_time"]
                final_path = TCX_DIR / f"{st_iso[:19].replace(':', '-')}_{sport_tag}.tcx"
                tmp.replace(final_path)
                summary["file"] = final_path.name
            except Exception as exc:
                tmp.unlink(missing_ok=True)
                errors.append(f"{disp_name}: {exc}")

        if summary is None:
            ms = ex.get("metricsSummary") or {}
            dist_km = round(float(ms.get("distanceMillimeters") or 0) / 1_000_000.0, 2)
            st_ep = google_health.parse_start_epoch(interval.get("startTime") or st_raw) or time.time()
            en_ep = google_health.parse_start_epoch(interval.get("endTime") or end_raw) or st_ep
            dur_s = max(0.0, round(en_ep - st_ep, 1))
            avg_hr = float(ms["averageHeartRateBeatsPerMinute"]) if ms.get("averageHeartRateBeatsPerMinute") else None
            max_hr = int(round(float(ms["maxHeartRateBeatsPerMinute"]))) if ms.get("maxHeartRateBeatsPerMinute") else None
            if dur_s < 120 or (dist_km <= 0.05 and avg_hr is None):
                skipped += 1
                continue
            dt_local = datetime.fromtimestamp(st_ep).astimezone()
            avg_pace_s = round(dur_s / dist_km, 1) if (dist_km > 0.1 and dur_s > 0 and "bike" not in mapped_type) else None
            ef = round(((dist_km * 1000) / (dur_s / 60)) / avg_hr, 3) if (not is_tm_ex and dist_km > 0.1 and dur_s > 0 and avg_hr and mapped_type != "cross_train_bike") else None
            ef_hrr = round(((dist_km * 1000) / (dur_s / 60)) / (avg_hr - rhr), 3) if (ef and avg_hr and avg_hr > rhr) else None
            summary = {
                "date": dt_local.strftime("%Y-%m-%d"),
                "start_time": dt_local.isoformat(),
                "start_coords": None,
                "route_bearing": "Indoor/Treadmill" if is_tm_ex else disp_name,
                "weather": "Indoor AC" if is_tm_ex else "",
                "file": res_name or "google_health",
                "device": (dp.get("dataSource", {}).get("device", {}).get("displayName")) or "Google Health",
                "type": "easy_aerobic" if mapped_type == "auto" else mapped_type,
                "distance_km": dist_km,
                "lap_distance_km": dist_km,
                "active_time_s": dur_s,
                "elapsed_time_s": dur_s,
                "pause_count": 0,
                "pause_sec": 0.0,
                "avg_pace_s": avg_pace_s,
                "avg_gap_s": None,
                "avg_hr": round(avg_hr, 1) if avg_hr else None,
                "max_hr": max_hr,
                "elev_gain_m": 0.0,
                "elev_loss_m": 0.0,
                "rhr": rhr,
                "ef_overall": ef,
                "ef_clean_steady": ef,
                "ef_hrr_overall": ef_hrr,
                "ef_hrr_clean_steady": ef_hrr,
                "ohr_glitch_count": 0,
                "notes": f"Synced from Google Health ({disp_name})",
            }

        coords = summary.get("start_coords")
        if coords and "," in str(coords) and summary["start_time"] not in wx_cache:
            try:
                lat, lon = [float(x) for x in str(coords).split(",")[:2]]
                wx = google_health.fetch_weather_open_meteo(lat, lon, summary["start_time"])
                if wx:
                    wx_cache[summary["start_time"]] = wx
                    summary["weather"] = wx["label"]
            except Exception:
                pass

        summary["source"] = "google_health"
        summary["google_health_name"] = res_name
        local_state["custom"] = [c for c in local_state.get("custom", []) if c.get("start_time") != summary["start_time"]]
        local_state["custom"].append(summary)
        added.append(summary)
        if ep is not None:
            existing_epochs.append(ep)

    write_json(LOCAL_WORKOUTS, local_state)
    write_json(WEATHER_CACHE_FILE, wx_cache)
    write_json(MOBILITY_CACHE_FILE, mob_cache)
    clear_telemetry_cache()

    if ARCHIVE_META_FILE.exists() and exercises:
        try:
            arch = read_json(ARCHIVE_META_FILE, [])
            seen_n = {a.get("name") for a in arch}
            new_arch = 0
            for dp in exercises:
                nm = dp.get("name")
                if nm and nm not in seen_n:
                    ex = dp.get("exercise") or {}
                    arch.append({"name": nm, "dataSource": dp.get("dataSource"), "exercise": {k: v for k, v in ex.items() if k != "splits"}})
                    seen_n.add(nm)
                    new_arch += 1
            if new_arch > 0:
                write_json(ARCHIVE_META_FILE, arch)
                invalidate_career_cache()
        except Exception:
            pass

    tok_data = read_json(GH_TOKEN_FILE, {})
    if tok_data:
        tok_data["last_sync"] = datetime.now().isoformat()
        if latest_rhr:
            tok_data["latest_rhr"] = latest_rhr
        google_health._save_tokens(GH_TOKEN_FILE, tok_data)

    return {
        "ok": True,
        "fetched": len(exercises),
        "added": len(added),
        "skipped_existing": skipped,
        "latest_rhr": latest_rhr,
        "biometrics_days": len(biometrics),
        "new_workouts": added,
        "errors": errors,
    }


def backfill_career_archive() -> dict:
    """Backfill the user's entire historical Google Health exercise archive & multi-year biometrics."""
    token = google_health.get_valid_access_token(GH_CLIENT_FILE, GH_TOKEN_FILE)
    exercises = google_health.fetch_all_exercises(token)
    write_json(ARCHIVE_META_FILE, exercises)

    bio_quarters = 0
    bio_err = None
    try:
        cb = google_health.fetch_career_biometrics(token)
        write_json(CAREER_BIO_FILE, cb)
        bio_quarters = len(cb.get("quarterly") or [])
    except Exception as exc:
        bio_err = str(exc)

    invalidate_career_cache()
    return {
        "ok": True,
        "exercises": len(exercises),
        "bio_quarters": bio_quarters,
        "bio_error": bio_err,
    }
