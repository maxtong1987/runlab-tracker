"""Google Health exercise listing, running dynamics (mobilityMetrics), intraday cadence/HR, and TCX export."""

from __future__ import annotations

import json
import urllib.parse
from datetime import datetime, timedelta, timezone

from backend.gh_auth import API_BASE, _api_get, _paginate_datatype, _parse_offset_tz, parse_start_epoch
from backend.storage import get_local_tz


def fetch_run_vo2_max(access_token: str, days: int = 180) -> list[dict]:
    """Fetch per-run VO2max estimates from Google Health dataTypes/run-vo2-max."""
    cutoff_ep = (datetime.now(timezone.utc) - timedelta(days=days)).timestamp()
    dps = _paginate_datatype(access_token, "run-vo2-max", limit=200)
    out: list[dict] = []
    local_tz = get_local_tz()
    for dp in dps:
        rv = dp.get("runVo2Max") or {}
        val = rv.get("runVo2Max")
        ts = (rv.get("sampleTime") or {}).get("physicalTime")
        if val is None or not ts:
            continue
        ep = parse_start_epoch(ts)
        if ep is None or ep < cutoff_ep:
            continue
        dt_loc = datetime.fromtimestamp(ep, tz=local_tz)
        out.append({
            "time": ts,
            "date": dt_loc.strftime("%Y-%m-%d"),
            "vo2max": round(float(val), 2),
        })
    out.sort(key=lambda x: x["time"])
    return out


def list_exercises(access_token: str, days: int = 30, max_pages: int = 4) -> list[dict]:
    cutoff = datetime.now(timezone.utc) - timedelta(days=days)
    items: list[dict] = []
    page_token: str | None = None

    for _ in range(max_pages):
        params: dict[str, str] = {"pageSize": "25"}
        if page_token:
            params["pageToken"] = page_token
        url = f"{API_BASE}/users/me/dataTypes/exercise/dataPoints?{urllib.parse.urlencode(params)}"
        payload = json.loads(_api_get(access_token, url).decode("utf-8"))
        batch = payload.get("exerciseDataPoints") or payload.get("dataPoints") or []
        if not batch:
            break
        for dp in batch:
            ex = dp.get("exercise") or dp
            interval = ex.get("interval") or {}
            st_raw = interval.get("startTime") or interval.get("civilStartTime") or ""
            if st_raw:
                try:
                    dt = datetime.fromisoformat(st_raw.replace("Z", "+00:00"))
                    if dt.tzinfo is None:
                        dt = dt.replace(tzinfo=get_local_tz())
                    if dt < cutoff:
                        continue
                except Exception:
                    pass
            items.append(dp)
        page_token = payload.get("nextPageToken")
        if not page_token:
            break
    return items


def fetch_all_exercises(access_token: str, max_pages: int = 80) -> list[dict]:
    """Paginate the user's entire historical Google Health exercise archive (strips bulky splits)."""
    items: list[dict] = []
    seen: set[str] = set()
    page_token: str | None = None
    for _ in range(max_pages):
        params: dict[str, str] = {"pageSize": "100"}
        if page_token:
            params["pageToken"] = page_token
        url = f"{API_BASE}/users/me/dataTypes/exercise/dataPoints?{urllib.parse.urlencode(params)}"
        payload = json.loads(_api_get(access_token, url).decode("utf-8"))
        batch = payload.get("exerciseDataPoints") or payload.get("dataPoints") or []
        if not batch:
            break
        for dp in batch:
            nm = dp.get("name") or ""
            if nm and nm in seen:
                continue
            if nm:
                seen.add(nm)
            ex = dp.get("exercise") or {}
            items.append({
                "name": nm,
                "dataSource": dp.get("dataSource"),
                "exercise": {k: v for k, v in ex.items() if k != "splits"},
            })
        page_token = payload.get("nextPageToken")
        if not page_token:
            break
    return items


def extract_mobility_metrics(dp: dict) -> dict | None:
    """Extract Pixel Watch running dynamics from a Google Health exercise dataPoint."""
    ex = dp.get("exercise") or dp
    ms = ex.get("metricsSummary") or {}
    mm = ms.get("mobilityMetrics") or {}
    if not mm:
        return None
    out: dict = {}
    if mm.get("avgCadenceStepsPerMinute") is not None:
        out["cadence_spm"] = int(round(float(mm["avgCadenceStepsPerMinute"])))
    if mm.get("avgStrideLengthMillimeters") is not None:
        out["stride_m"] = round(float(mm["avgStrideLengthMillimeters"]) / 1000.0, 3)
    if mm.get("avgVerticalOscillationMillimeters") is not None:
        out["vo_mm"] = round(float(mm["avgVerticalOscillationMillimeters"]), 1)
    if mm.get("avgVerticalRatio") is not None:
        out["vert_ratio_pct"] = round(float(mm["avgVerticalRatio"]), 2)
    gct_raw = mm.get("avgGroundContactTimeDuration")
    if gct_raw:
        try:
            out["gct_ms"] = int(round(float(str(gct_raw).rstrip("s")) * 1000.0))
        except Exception:
            pass
    if ms.get("steps") is not None:
        try:
            out["steps"] = int(ms["steps"])
        except Exception:
            pass
    if not out:
        return None
    iv = ex.get("interval") or {}
    if iv.get("startTime"):
        out["gh_start_time"] = iv["startTime"]
    if iv.get("endTime"):
        out["gh_end_time"] = iv["endTime"]
    if dp.get("name"):
        out["gh_name"] = dp["name"]
    return out


def _is_watch_source(dp: dict) -> bool:
    ds = dp.get("dataSource") or {}
    plat = str(ds.get("platform") or "").upper()
    dev = ds.get("device") or {}
    ff = str(dev.get("formFactor") or "").upper()
    name = str(dev.get("displayName") or "").lower()
    if ff == "PHONE" or (plat == "HEALTH_CONNECT" and ff != "WATCH" and "watch" not in name):
        return False
    return plat == "FITBIT" or ff == "WATCH" or "watch" in name or "fitbit" in name


def fetch_intraday_cadence(access_token: str, start_time_iso: str, duration_s: float) -> dict:
    """Fetch 1-minute intraday steps & distance buckets (preferring Watch sources over Phone)."""
    ep_start = parse_start_epoch(start_time_iso)
    if ep_start is None or duration_s < 120:
        return {"series": [], "summary": {}}

    t0 = datetime.fromtimestamp(int(ep_start // 60) * 60, tz=timezone.utc)
    t1 = datetime.fromtimestamp(int((ep_start + duration_s) // 60 + 2) * 60, tz=timezone.utc)
    st_z = t0.strftime("%Y-%m-%dT%H:%M:%SZ")
    et_z = t1.strftime("%Y-%m-%dT%H:%M:%SZ")

    def _query_window(slug: str) -> dict[str, float]:
        flt = f'{slug}.interval.start_time >= "{st_z}" AND {slug}.interval.start_time < "{et_z}"'
        watch_vals: dict[str, float] = {}
        other_vals: dict[str, float] = {}
        page_token: str | None = None
        for _ in range(8):
            params: dict[str, str] = {"filter": flt, "pageSize": "100"}
            if page_token:
                params["pageToken"] = page_token
            url = f"{API_BASE}/users/me/dataTypes/{slug}/dataPoints?{urllib.parse.urlencode(params)}"
            payload = json.loads(_api_get(access_token, url).decode("utf-8"))
            batch = payload.get("dataPoints") or []
            for dp in batch:
                body = dp.get(slug) or {}
                iv = body.get("interval") or {}
                ts, te = iv.get("startTime"), iv.get("endTime")
                if not ts:
                    continue
                raw_v = body.get("count") if slug == "steps" else body.get("millimeters")
                if raw_v is None:
                    continue
                val = float(raw_v)
                if te:
                    es, ee = parse_start_epoch(ts), parse_start_epoch(te)
                    if es is not None and ee is not None and ee > es:
                        dur_s = ee - es
                        if dur_s > 95:
                            continue
                        if 20 <= dur_s <= 95 and abs(dur_s - 60.0) > 3.0:
                            val = val * (60.0 / dur_s)
                target = watch_vals if _is_watch_source(dp) else other_vals
                if ts not in target or val > target[ts]:
                    target[ts] = val
            page_token = payload.get("nextPageToken")
            if not page_token or not batch:
                break
        return watch_vals if watch_vals else other_vals

    steps_map = _query_window("steps")
    try:
        dist_map = _query_window("distance")
    except Exception:
        dist_map = {}

    if not steps_map:
        return {"series": [], "summary": {}}

    by_min: dict[int, dict] = {}
    for ts in sorted(steps_map.keys()):
        ep = parse_start_epoch(ts)
        if ep is None:
            continue
        rel_min = int(round((ep - t0.timestamp()) / 60.0))
        spm = int(round(steps_map[ts]))
        if spm <= 0 or spm > 250:
            continue
        dist_m = round(dist_map.get(ts, 0.0) / 1000.0, 1)
        stride_m = round(dist_m / spm, 3) if (spm >= 90 and dist_m >= 60.0) else None
        if stride_m is not None and (stride_m < 0.55 or stride_m > 2.2):
            stride_m = None
        prev = by_min.get(rel_min)
        if prev is None or (prev["dist_m"] == 0 and dist_m > 0):
            by_min[rel_min] = {
                "min": rel_min,
                "time": ts,
                "spm": spm,
                "dist_m": dist_m,
                "stride_m": stride_m,
            }

    series = [by_min[m] for m in sorted(by_min.keys())]
    inner = series[1:-1] if len(series) > 4 else series
    run_pts = [p for p in inner if 130 <= p["spm"] <= 230]
    summary: dict = {}
    if run_pts:
        spms = [p["spm"] for p in run_pts]
        strides = [p["stride_m"] for p in run_pts if p["stride_m"] is not None]
        mid = len(run_pts) // 2
        h1 = sum(p["spm"] for p in run_pts[:mid]) / mid if mid > 0 else spms[0]
        h2 = sum(p["spm"] for p in run_pts[mid:]) / (len(run_pts) - mid) if len(run_pts) > mid else spms[-1]
        summary = {
            "avg_spm": round(sum(spms) / len(spms), 1),
            "max_spm": max(spms),
            "min_spm": min(spms),
            "first_half_spm": round(h1, 1),
            "second_half_spm": round(h2, 1),
            "fade_spm": round(h2 - h1, 1),
            "avg_stride_m": round(sum(strides) / len(strides), 3) if strides else None,
        }
    return {"series": series, "summary": summary}


def fetch_intraday_hr(access_token: str, start_time_iso: str, end_time_iso: str) -> list[tuple[str, int]]:
    """Fetch high-res intraday heart-rate samples (physicalTime, bpm) for a workout window."""
    ep_s, ep_e = parse_start_epoch(start_time_iso), parse_start_epoch(end_time_iso)
    if ep_s is None or ep_e is None or ep_e <= ep_s:
        return []
    st_z = datetime.fromtimestamp(ep_s, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    et_z = datetime.fromtimestamp(ep_e + 2, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    flt = f'heart_rate.sample_time.physical_time >= "{st_z}" AND heart_rate.sample_time.physical_time < "{et_z}"'
    pts: list[tuple[str, int]] = []
    page_token: str | None = None
    for _ in range(30):
        params: dict[str, str] = {"filter": flt, "pageSize": "100"}
        if page_token:
            params["pageToken"] = page_token
        url = f"{API_BASE}/users/me/dataTypes/heart-rate/dataPoints?{urllib.parse.urlencode(params)}"
        payload = json.loads(_api_get(access_token, url).decode("utf-8"))
        batch = payload.get("dataPoints") or []
        for dp in batch:
            hr = dp.get("heartRate") or {}
            ts = (hr.get("sampleTime") or {}).get("physicalTime")
            bpm = hr.get("beatsPerMinute")
            if ts and bpm is not None:
                pts.append((ts, int(round(float(bpm)))))
        page_token = payload.get("nextPageToken")
        if not page_token or not batch:
            break
    pts.sort(key=lambda x: x[0])
    return pts


def build_hr_tcx_from_exercise(access_token: str, dp: dict) -> bytes | None:
    """Synthesize a valid HR-only TCX from Google Health exercise metadata + intraday heart-rate."""
    ex = dp.get("exercise") or dp
    iv = ex.get("interval") or {}
    st_raw, en_raw = iv.get("startTime") or "", iv.get("endTime") or ""
    if not st_raw or not en_raw:
        return None
    pts = fetch_intraday_hr(access_token, st_raw, en_raw)
    if not pts:
        return None
    tz_loc = _parse_offset_tz(iv.get("startUtcOffset"))
    dt0 = datetime.fromisoformat(st_raw.replace("Z", "+00:00")).astimezone(tz_loc)
    ms = ex.get("metricsSummary") or {}
    dur_s = float(str(ex.get("activeDuration") or "0s").rstrip("s"))
    if dur_s <= 0:
        ep_s, ep_e = parse_start_epoch(st_raw), parse_start_epoch(en_raw)
        dur_s = max(0.0, ep_e - ep_s) if (ep_s and ep_e) else 0.0
    dist_m = float(ms.get("distanceMillimeters") or 0) / 1000.0
    kcal = int(round(float(ms.get("caloriesKcal") or 0)))
    dev = ((dp.get("dataSource") or {}).get("device") or {}).get("displayName") or "Watch"
    lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2">',
        '  <Activities>',
        '    <Activity Sport="Other">',
        f'      <Id>{dt0.isoformat()}</Id>',
        f'      <Lap StartTime="{dt0.isoformat()}">',
        f'        <TotalTimeSeconds>{dur_s:.1f}</TotalTimeSeconds>',
        f'        <DistanceMeters>{dist_m:.1f}</DistanceMeters>',
        f'        <Calories>{kcal}</Calories>',
        '        <Track>',
    ]
    for ts, bpm in pts:
        lines.append(f'          <Trackpoint><Time>{ts}</Time><HeartRateBpm><Value>{bpm}</Value></HeartRateBpm></Trackpoint>')
    lines += [
        '        </Track>',
        '      </Lap>',
        f'      <Creator><Name>{dev}</Name></Creator>',
        '    </Activity>',
        '  </Activities>',
        '</TrainingCenterDatabase>',
    ]
    return ("\n".join(lines) + "\n").encode("utf-8")


def export_exercise_tcx(access_token: str, resource_name: str, dp: dict | None = None) -> bytes | None:
    name = resource_name.lstrip("/")
    url = f"{API_BASE}/{name}:exportExerciseTcx?alt=media&partialData=true"
    try:
        data = _api_get(access_token, url)
        if b"<Trackpoint>" in data:
            return data
    except Exception:
        pass
    if dp is not None:
        try:
            return build_hr_tcx_from_exercise(access_token, dp)
        except Exception:
            return None
    return None


def map_exercise_type(ex_type: str, display_name: str = "") -> str:
    s = f"{ex_type} {display_name}".upper()
    if "ROW" in s:
        return "cross_train_row"
    if "BIK" in s or "CYCL" in s or "SPIN" in s:
        return "cross_train_bike"
    if "TREADMILL" in s:
        return "easy_aerobic"
    if "WALK" in s:
        return "walk"
    if "RUN" in s:
        return "auto"
    return "easy_aerobic"
