"""Google Health sync, weather backfill, mobility backfill, and intraday cadence services."""

from __future__ import annotations

import threading
import time
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path

from backend.analytics import deleted_epochs, get_merged_workouts, is_noise_workout
from backend.career import invalidate_career_cache
from backend.storage import (
    ARCHIVE_META_FILE,
    BIOMETRICS_FILE,
    CADENCE_CACHE_FILE,
    CAREER_BIO_FILE,
    DEFAULT_LOCAL_STATE,
    DEFAULT_RHR,
    GH_CLIENT_FILE,
    GH_TOKEN_FILE,
    LOCAL_WORKOUTS,
    MOBILITY_CACHE_FILE,
    RUN_VO2_CACHE_FILE,
    TCX_DIR,
    WEATHER_CACHE_FILE,
    read_json,
    read_local_state,
    read_plan,
    update_json,
    write_json,
)
from backend.telemetry import clear_telemetry_cache, parse_indoor_tcx

import analyze_run  # type: ignore
import google_health  # type: ignore

# Only one Google Health sync / backfill may run at a time (they rewrite the same files).
_SYNC_LOCK = threading.Lock()


class SyncInProgressError(RuntimeError):
    """Raised when a sync/backfill is requested while another one is still running."""


@contextmanager
def _exclusive_sync():
    if not _SYNC_LOCK.acquire(blocking=False):
        raise SyncInProgressError("A Google Health sync is already running — try again in a moment.")
    try:
        yield
    finally:
        _SYNC_LOCK.release()


def _merge_dict_cache(path: Path, new_entries: dict) -> None:
    if new_entries:
        update_json(path, {}, lambda cur: {**(cur if isinstance(cur, dict) else {}), **new_entries})


def _refresh_biometrics(token: str, vo2_days: int = 180) -> list[dict]:
    biometrics = google_health.fetch_daily_biometrics(token, days=60)
    if biometrics:
        write_json(BIOMETRICS_FILE, biometrics)
    try:
        run_vo2 = google_health.fetch_run_vo2_max(token, days=vo2_days)
        if run_vo2:
            write_json(RUN_VO2_CACHE_FILE, run_vo2)
    except Exception:
        pass
    return biometrics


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
        _merge_dict_cache(CADENCE_CACHE_FILE, {start_time: res})
    return res


def backfill_weather() -> dict:
    workouts = get_merged_workouts()
    wx_cache = read_json(WEATHER_CACHE_FILE, {})
    new_wx: dict = {}
    for w in workouts:
        st = w.get("start_time", "")
        if not st or st in wx_cache:
            continue
        rb = (w.get("route_bearing") or "").lower()
        if "indoor" in rb or "treadmill" in rb or "row" in (w.get("type") or ""):
            continue
        coords = w.get("start_coords")
        if not coords or "," not in str(coords):
            continue
        try:
            a, b = str(coords).split(",")[:2]
            lat, lon = float(a), float(b)
        except Exception:
            continue
        wx = google_health.fetch_weather_open_meteo(lat, lon, st)
        if wx:
            new_wx[st] = wx
    _merge_dict_cache(WEATHER_CACHE_FILE, new_wx)
    return {"ok": True, "updated": len(new_wx), "total_cached": len(read_json(WEATHER_CACHE_FILE, {}))}


def backfill_mobility(days: int = 120) -> dict:
    days = max(7, min(365, int(days or 120)))
    with _exclusive_sync():
        token = google_health.get_valid_access_token(GH_CLIENT_FILE, GH_TOKEN_FILE)
        exercises = google_health.list_exercises(token, days=days, max_pages=10)
        known = set(read_json(MOBILITY_CACHE_FILE, {}).keys())
        new_mob: dict = {}
        for dp in exercises:
            mob = google_health.extract_mobility_metrics(dp)
            if mob and mob.get("gh_start_time"):
                new_mob[mob["gh_start_time"]] = mob
        _merge_dict_cache(MOBILITY_CACHE_FILE, new_mob)
        biometrics = _refresh_biometrics(token, vo2_days=max(180, days))
    return {
        "ok": True,
        "scanned": len(exercises),
        "updated": len(set(new_mob) - known),
        "total_cached": len(read_json(MOBILITY_CACHE_FILE, {})),
        "biometrics_days": len(biometrics),
    }


def _parse_tcx_exercise(tmp: Path, is_tm_ex: bool, mapped_type: str, rhr: float) -> tuple[dict, str]:
    if is_tm_ex or mapped_type in ("cross_train_bike", "cross_train_row"):
        summary = parse_indoor_tcx(tmp, rhr=rhr)["summary"]
        if is_tm_ex:
            summary["route_bearing"] = "Indoor/Treadmill"
            summary["type"] = "easy_aerobic"
            return summary, "Treadmill"
        if mapped_type == "cross_train_bike":
            summary["type"] = "cross_train_bike"
            return summary, "Biking"
        summary["route_bearing"] = "Indoor/Rowing"
        summary["type"] = "cross_train_row"
        return summary, "Rowing"

    try:
        return analyze_run.analyze_activity(tmp, run_type=mapped_type, rhr=rhr)["summary"], "Running"
    except Exception:
        summary = parse_indoor_tcx(tmp, rhr=rhr)["summary"]
        if mapped_type != "auto":
            summary["type"] = mapped_type
        return summary, "Other"


def _build_fallback_summary(
    dp: dict,
    ex: dict,
    interval: dict,
    res_name: str,
    disp_name: str,
    mapped_type: str,
    is_tm_ex: bool,
    rhr: float,
) -> dict | None:
    st_raw = interval.get("civilStartTime") or interval.get("startTime") or ""
    end_raw = interval.get("civilEndTime") or interval.get("endTime") or ""
    ms = ex.get("metricsSummary") or {}
    dist_km = round(float(ms.get("distanceMillimeters") or 0) / 1_000_000.0, 2)
    st_ep = google_health.parse_start_epoch(interval.get("startTime") or st_raw) or time.time()
    en_ep = google_health.parse_start_epoch(interval.get("endTime") or end_raw) or st_ep
    dur_s = max(0.0, round(en_ep - st_ep, 1))
    avg_hr = float(ms["averageHeartRateBeatsPerMinute"]) if ms.get("averageHeartRateBeatsPerMinute") else None
    max_hr = int(round(float(ms["maxHeartRateBeatsPerMinute"]))) if ms.get("maxHeartRateBeatsPerMinute") else None
    if dur_s < 120 or (dist_km <= 0.05 and avg_hr is None):
        return None

    dt_local = datetime.fromtimestamp(st_ep).astimezone()
    avg_pace_s = round(dur_s / dist_km, 1) if (dist_km > 0.1 and dur_s > 0 and "bike" not in mapped_type) else None
    ef = round(((dist_km * 1000) / (dur_s / 60)) / avg_hr, 3) if (not is_tm_ex and dist_km > 0.1 and dur_s > 0 and avg_hr and mapped_type != "cross_train_bike") else None
    ef_hrr = round(((dist_km * 1000) / (dur_s / 60)) / (avg_hr - rhr), 3) if (ef and avg_hr and avg_hr > rhr) else None
    return {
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


def _append_to_archive_meta(exercises: list[dict]) -> None:
    if not (ARCHIVE_META_FILE.exists() and exercises):
        return
    try:
        arch = read_json(ARCHIVE_META_FILE, [])
        seen_n = {a.get("name") for a in arch}
        new_arch = 0
        for dp in exercises:
            nm = dp.get("name")
            if nm and nm not in seen_n:
                ex = dp.get("exercise") or {}
                arch.append({
                    "name": nm,
                    "dataSource": dp.get("dataSource"),
                    "exercise": {k: v for k, v in ex.items() if k != "splits"},
                })
                seen_n.add(nm)
                new_arch += 1
        if new_arch > 0:
            write_json(ARCHIVE_META_FILE, arch)
            invalidate_career_cache()
    except Exception:
        pass


def sync_google_health(days: int = 30) -> dict:
    days = max(1, min(180, int(days or 30)))
    with _exclusive_sync():
        return _sync_google_health(days)


def _merge_synced_workouts(added: list[dict], combined_bike_dates: set) -> None:
    """Re-read workouts.json under the data lock and merge only the newly synced entries,
    so overrides/deletions saved while the (slow) sync was running are never overwritten."""
    new_keys = {s["start_time"] for s in added}

    def _apply(state):
        if not isinstance(state, dict):
            state = {}
        custom = state.get("custom") if isinstance(state.get("custom"), list) else []
        custom = [
            c for c in custom
            if isinstance(c, dict)
            and not is_noise_workout(c)
            and not (c.get("type") == "cross_train_bike" and c.get("date") in combined_bike_dates and c.get("source") == "google_health")
            and c.get("start_time") not in new_keys
        ]
        state["custom"] = custom + added
        state.setdefault("overrides", {})
        state.setdefault("deleted", [])
        return state

    update_json(LOCAL_WORKOUTS, DEFAULT_LOCAL_STATE, _apply)


def _sync_google_health(days: int) -> dict:
    token = google_health.get_valid_access_token(GH_CLIENT_FILE, GH_TOKEN_FILE)
    exercises = google_health.list_exercises(token, days=days)
    biometrics = _refresh_biometrics(token, vo2_days=180)
    latest_rhr = next((b["rhr"] for b in reversed(biometrics) if b.get("rhr") is not None), None)
    plan_rhr = read_plan().get("rhr") or DEFAULT_RHR
    rhr = latest_rhr or plan_rhr

    existing = get_merged_workouts()
    existing_epochs = [
        ep for w in existing
        if (ep := google_health.parse_start_epoch(w.get("start_time", ""))) is not None
    ]
    # Deleted workouts are hidden from `existing`; include them so they are not re-downloaded.
    existing_epochs.extend(deleted_epochs(read_local_state()))
    combined_bike_dates = {
        w.get("date") for w in existing
        if w.get("type") == "cross_train_bike" and (w.get("distance_km") or 0) >= 30
    }
    wx_cache = read_json(WEATHER_CACHE_FILE, {})
    new_wx: dict = {}
    new_mob: dict = {}

    added: list[dict] = []
    skipped = 0
    errors: list[str] = []

    for dp in exercises:
        ex = dp.get("exercise") or dp
        res_name = dp.get("name") or ""
        mob = google_health.extract_mobility_metrics(dp)
        if mob and mob.get("gh_start_time"):
            new_mob[mob["gh_start_time"]] = mob

        interval = ex.get("interval") or {}
        st_raw = interval.get("civilStartTime") or interval.get("startTime") or ""
        end_raw = interval.get("civilEndTime") or interval.get("endTime") or ""
        ep = google_health.parse_start_epoch(interval.get("startTime") or st_raw)
        en_ep_chk = google_health.parse_start_epoch(interval.get("endTime") or end_raw)
        if (ep is not None and en_ep_chk is not None and (en_ep_chk - ep) < 120) or (
            ep is not None and any(abs(ep - e) <= 120 for e in existing_epochs)
        ):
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

        is_tm_ex = "TREADMILL" in ex_type.upper() or "TREADMILL" in disp_name.upper()
        tcx_bytes = google_health.export_exercise_tcx(token, res_name, dp=dp) if res_name else None
        summary = None
        if tcx_bytes:
            tmp = TCX_DIR / f"_gh_{datetime.now().strftime('%Y%m%d%H%M%S%f')}.tcx"
            tmp.write_bytes(tcx_bytes)
            try:
                summary, sport_tag = _parse_tcx_exercise(tmp, is_tm_ex, mapped_type, rhr)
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
                summary = None

        if summary is None:
            summary = _build_fallback_summary(dp, ex, interval, res_name, disp_name, mapped_type, is_tm_ex, rhr)
            if summary is None:
                skipped += 1
                continue

        coords = summary.get("start_coords")
        if coords and "," in str(coords) and summary["start_time"] not in wx_cache:
            try:
                lat, lon = [float(x) for x in str(coords).split(",")[:2]]
                wx = google_health.fetch_weather_open_meteo(lat, lon, summary["start_time"])
                if wx:
                    new_wx[summary["start_time"]] = wx
                    summary["weather"] = wx["label"]
            except Exception:
                pass

        summary["source"] = "google_health"
        summary["google_health_name"] = res_name
        added = [a for a in added if a.get("start_time") != summary["start_time"]]
        added.append(summary)
        if ep is not None:
            existing_epochs.append(ep)

    _merge_synced_workouts(added, combined_bike_dates)
    _merge_dict_cache(WEATHER_CACHE_FILE, new_wx)
    _merge_dict_cache(MOBILITY_CACHE_FILE, new_mob)
    clear_telemetry_cache()
    _append_to_archive_meta(exercises)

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
    with _exclusive_sync():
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
