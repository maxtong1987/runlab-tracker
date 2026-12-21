"""TCX / GPX telemetry loading, indoor HR parsing, bike leg maps, and on-demand archive export."""

from __future__ import annotations

import math
import re
import secrets
import threading
import time
import xml.etree.ElementTree as ET
from datetime import datetime
from pathlib import Path
from urllib.parse import urlparse

from backend.storage import ARCHIVE_META_FILE, DEFAULT_RHR, GH_CLIENT_FILE, GH_TOKEN_FILE, TCX_DIR, read_json

import analyze_run  # type: ignore
import google_health  # type: ignore

TELEMETRY_CACHE: dict[str, dict] = {}
_HANDOFF_LOCK = threading.Lock()
_HANDOFF_TOKENS: dict[str, dict] = {}
_HANDOFF_TTL_SECONDS = 120
_HANDOFF_MAX_USES = 3
_MAX_HANDOFF_TOKENS = 64
_SAFE_TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{16,64}$")
_TCX_NS = {"t": "http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2"}
_SAFE_PREFIX_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9T._-]{0,63}$")
_SAFE_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def clear_telemetry_cache() -> None:
    TELEMETRY_CACHE.clear()


def _safe_tcx_prefix(raw: str) -> str:
    """Restrict TCX filename prefixes to safe single-segment tokens (blocks traversal and glob metacharacters)."""
    cleaned = raw.replace(":", "-").strip()
    if not cleaned or ".." in cleaned or not _SAFE_PREFIX_RE.fullmatch(cleaned):
        return ""
    return cleaned


def _safe_tcx_children(pattern: str) -> list[Path]:
    root = TCX_DIR.resolve()
    out: list[Path] = []
    for candidate in sorted(TCX_DIR.glob(pattern)):
        try:
            resolved = candidate.resolve()
            if resolved.is_file() and resolved.is_relative_to(root):
                out.append(candidate)
        except OSError:
            continue
    return out


def find_tcx_files(start_time: str, date_str: str = "", run_type: str = "") -> list[Path]:
    """Locate matching TCX/GPX file(s) in data/tcx/."""
    if not start_time:
        return []
    safe_date = date_str.strip() if _SAFE_DATE_RE.fullmatch((date_str or "").strip()) else ""
    prefix = _safe_tcx_prefix(start_time[:19])
    if prefix:
        exact = _safe_tcx_children(f"{prefix}*.tcx") + _safe_tcx_children(f"{prefix}*.gpx")
        if exact:
            if run_type == "cross_train_bike" and safe_date:
                all_bike = _safe_tcx_children(f"{safe_date}*Biking*.tcx")
                if all_bike:
                    return all_bike
            return exact
    hm_prefix = _safe_tcx_prefix(start_time[:16])
    if hm_prefix:
        near = _safe_tcx_children(f"{hm_prefix}*.tcx") + _safe_tcx_children(f"{hm_prefix}*.gpx")
        if near:
            return near
    if run_type == "cross_train_bike" and safe_date:
        return _safe_tcx_children(f"{safe_date}*Biking*.tcx")
    return []


def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = math.radians(lat2 - lat1), math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


def parse_indoor_tcx(path: Path, rhr: int = DEFAULT_RHR) -> dict:
    """Parse HR-only indoor TCX (treadmill / rowing / stationary). Never computes EF_HRR."""
    tree = ET.parse(path)
    act = tree.find(".//t:Activity", _TCX_NS)
    sport = act.attrib.get("Sport", "Other") if act is not None else "Other"
    creator_el = tree.find(".//t:Creator/t:Name", _TCX_NS)
    creator = creator_el.text if creator_el is not None else "Watch"
    laps = tree.findall(".//t:Lap", _TCX_NS)
    lap_d = sum(float(l.find("t:DistanceMeters", _TCX_NS).text) for l in laps if l.find("t:DistanceMeters", _TCX_NS) is not None)
    lap_t = sum(float(l.find("t:TotalTimeSeconds", _TCX_NS).text) for l in laps if l.find("t:TotalTimeSeconds", _TCX_NS) is not None)
    tps = tree.findall(".//t:Trackpoint", _TCX_NS)

    pts = []
    t0 = None
    for tp in tps:
        ts_el = tp.find("t:Time", _TCX_NS)
        if ts_el is None:
            continue
        ts = datetime.fromisoformat(ts_el.text.replace("Z", "+00:00"))
        if t0 is None:
            t0 = ts
        hr_el = tp.find(".//t:HeartRateBpm/t:Value", _TCX_NS)
        pts.append(((ts - t0).total_seconds(), int(hr_el.text) if hr_el is not None else None))

    elapsed = pts[-1][0] if pts else lap_t
    active_t = lap_t if lap_t > 0 else elapsed
    hrs = [p[1] for p in pts if p[1] is not None]
    avg_hr = round(sum(hrs) / len(hrs), 1) if hrs else None
    max_hr = max(hrs) if hrs else None

    hr_series = []
    max_min = int(elapsed // 60) + 1
    for m in range(max_min):
        seg = [p[1] for p in pts if m * 60 <= p[0] < (m + 1) * 60 and p[1] is not None]
        if seg:
            hr_series.append([m, round(sum(seg) / len(seg), 1), max(seg), min(seg)])

    # Full per-second HR series [[elapsed_sec, bpm], ...]
    hr_sec_series = [[round(p[0], 1), p[1]] for p in pts if p[1] is not None]

    zones = [
        {"name": "Z1 Recovery (<120)", "min": 0, "max": 119, "sec": 0.0},
        {"name": "Z1/Z2 Base (120–135)", "min": 120, "max": 135, "sec": 0.0},
        {"name": "Z2 Aerobic (136–150)", "min": 136, "max": 150, "sec": 0.0},
        {"name": "Z3 Tempo (151–165)", "min": 151, "max": 165, "sec": 0.0},
        {"name": "Z4+ Threshold (166+)", "min": 166, "max": 300, "sec": 0.0},
    ]
    for i in range(1, len(pts)):
        dt = pts[i][0] - pts[i - 1][0]
        h = pts[i][1]
        if h is None or dt <= 0 or dt > 30:
            continue
        for z in zones:
            if z["min"] <= h <= z["max"]:
                z["sec"] += dt
                break
    tot_z = sum(z["sec"] for z in zones) or 1.0
    for z in zones:
        z["min_time"] = round(z["sec"] / 60.0, 1)
        z["pct"] = round(z["sec"] / tot_z * 100.0, 1)

    trim = 300 if elapsed > 1800 else 60
    steady = [p for p in pts if trim <= p[0] <= elapsed - trim and p[1] is not None]
    drift_bpm = None
    drift_hrr = None
    if len(steady) > 20:
        mid = len(steady) // 2
        h1 = sum(p[1] for p in steady[:mid]) / mid
        h2 = sum(p[1] for p in steady[mid:]) / (len(steady) - mid)
        drift_bpm = round(h2 - h1, 1)
        if h1 > rhr:
            drift_hrr = round(((h2 - rhr) / (h1 - rhr) - 1.0) * 100.0, 1)

    dist_km = round(lap_d / 1000.0, 2)
    avg_pace_s = round(active_t / dist_km, 1) if dist_km > 0.1 else None
    summary = {
        "date": t0.strftime("%Y-%m-%d") if t0 else datetime.now().strftime("%Y-%m-%d"),
        "start_time": t0.isoformat() if t0 else datetime.now().isoformat(),
        "start_coords": None,
        "route_bearing": f"Indoor/{sport}",
        "weather": "Indoor AC",
        "file": path.name,
        "device": creator,
        "type": "easy_aerobic" if sport in ("Other", "Running") else "cross_train_row",
        "distance_km": dist_km,
        "lap_distance_km": dist_km,
        "active_time_s": round(active_t, 1),
        "elapsed_time_s": round(elapsed, 1),
        "pause_count": 0,
        "pause_sec": 0.0,
        "avg_pace_s": avg_pace_s,
        "avg_gap_s": None,
        "avg_hr": avg_hr,
        "max_hr": max_hr,
        "elev_gain_m": 0.0,
        "elev_loss_m": 0.0,
        "rhr": rhr,
        "ef_overall": None,
        "ef_clean_steady": None,
        "ef_hrr_overall": None,
        "ef_hrr_clean_steady": None,
        "decoupling_hrr_pct": drift_hrr,
        "ohr_glitch_count": 0,
    }
    return {
        "mode": "indoor_hr",
        "summary": summary,
        "hr_series": hr_series,
        "hr_sec_series": hr_sec_series,
        "zones": zones,
        "drift_bpm": drift_bpm,
        "drift_hrr": drift_hrr,
    }


def parse_bike_legs(files: list[Path]) -> dict:
    legs = []
    for idx, f in enumerate(files, 1):
        tree = ET.parse(f)
        laps = tree.findall(".//t:Lap", _TCX_NS)
        lap_d = sum(float(l.find("t:DistanceMeters", _TCX_NS).text) for l in laps if l.find("t:DistanceMeters", _TCX_NS) is not None)
        lap_t = sum(float(l.find("t:TotalTimeSeconds", _TCX_NS).text) for l in laps if l.find("t:TotalTimeSeconds", _TCX_NS) is not None)
        tps = tree.findall(".//t:Trackpoint", _TCX_NS)
        pts = []
        for tp in tps:
            ts = datetime.fromisoformat(tp.find("t:Time", _TCX_NS).text.replace("Z", "+00:00"))
            hr = tp.find(".//t:HeartRateBpm/t:Value", _TCX_NS)
            pos = tp.find("t:Position", _TCX_NS)
            pts.append((
                ts,
                int(hr.text) if hr is not None else None,
                float(pos.find("t:LatitudeDegrees", _TCX_NS).text) if pos is not None else None,
                float(pos.find("t:LongitudeDegrees", _TCX_NS).text) if pos is not None else None,
            ))
        gps_d = 0.0
        mov_t = 0.0
        for i in range(1, len(pts)):
            dt = (pts[i][0] - pts[i - 1][0]).total_seconds()
            if 0 < dt <= 10 and pts[i][2] is not None and pts[i - 1][2] is not None:
                dd = haversine_m(pts[i - 1][2], pts[i - 1][3], pts[i][2], pts[i][3])
                gps_d += dd
                if (dd / dt) * 3.6 > 3.0:
                    mov_t += dt
        hrs = [p[1] for p in pts if p[1] is not None]
        gps_pts = [(p[2], p[3], p[1] or 110) for p in pts if p[2] is not None]
        step = max(1, len(gps_pts) // 80)
        sampled = [[round(lat, 5), round(lon, 5), hr] for lat, lon, hr in gps_pts[::step]]
        if gps_pts:
            sampled.append([round(gps_pts[-1][0], 5), round(gps_pts[-1][1], 5), gps_pts[-1][2]])
        legs.append({
            "name": f"Leg {idx}",
            "start": pts[0][0].strftime("%H:%M") if pts else "",
            "end": pts[-1][0].strftime("%H:%M") if pts else "",
            "dist_km": round(lap_d / 1000.0, 2),
            "active_min": round(lap_t / 60.0, 1),
            "moving_min": round(mov_t / 60.0, 1),
            "mov_spd": round((gps_d / 1000.0) / (mov_t / 3600.0), 1) if mov_t > 0 else 0,
            "avg_hr": round(sum(hrs) / len(hrs), 1) if hrs else None,
            "max_hr": max(hrs) if hrs else None,
            "pts": sampled,
        })
    return {"mode": "bike_map", "legs": legs}


def _extract_gps_route_and_sec_series(path: Path, max_route_pts: int = 160) -> tuple[list[list[float]], list[list]]:
    """Extract sampled [[lat, lon], ...] route polyline AND per-second [[sec, km, pace_s, hr], ...]
    telemetry directly from a TCX/GPX file in a single XML pass."""
    try:
        tree = ET.parse(path)
        root = tree.getroot()
        raw_pts: list[tuple[float, float | None, float | None, float | None, int | None]] = []
        t0: datetime | None = None
        if path.suffix.lower() == ".gpx":
            cum_d = 0.0
            prev_ll = None
            for el in root.iter():
                if not el.tag.endswith("trkpt"):
                    continue
                la, lo = el.attrib.get("lat"), el.attrib.get("lon")
                lat = float(la) if la else None
                lon = float(lo) if lo else None
                ts_el = next((c for c in el if c.tag.endswith("time")), None)
                if ts_el is None or not ts_el.text:
                    continue
                ts = datetime.fromisoformat(ts_el.text.replace("Z", "+00:00"))
                if t0 is None:
                    t0 = ts
                if lat is not None and lon is not None and prev_ll is not None:
                    cum_d += haversine_m(prev_ll[0], prev_ll[1], lat, lon)
                if lat is not None and lon is not None:
                    prev_ll = (lat, lon)
                hr_val = None
                for c in el.iter():
                    if c.tag.endswith("hr") and c.text:
                        try:
                            hr_val = int(round(float(c.text)))
                        except Exception:
                            pass
                        break
                raw_pts.append(((ts - t0).total_seconds(), lat, lon, cum_d, hr_val))
        else:
            cum_d = 0.0
            prev_ll = None
            for tp in root.findall(".//t:Trackpoint", _TCX_NS):
                ts_el = tp.find("t:Time", _TCX_NS)
                if ts_el is None or not ts_el.text:
                    continue
                ts = datetime.fromisoformat(ts_el.text.replace("Z", "+00:00"))
                if t0 is None:
                    t0 = ts
                pos = tp.find("t:Position", _TCX_NS)
                lat = float(pos.find("t:LatitudeDegrees", _TCX_NS).text) if (pos is not None and pos.find("t:LatitudeDegrees", _TCX_NS) is not None) else None
                lon = float(pos.find("t:LongitudeDegrees", _TCX_NS).text) if (pos is not None and pos.find("t:LongitudeDegrees", _TCX_NS) is not None) else None
                dist_el = tp.find("t:DistanceMeters", _TCX_NS)
                if dist_el is not None and dist_el.text:
                    cum_d = float(dist_el.text)
                elif lat is not None and lon is not None and prev_ll is not None:
                    cum_d += haversine_m(prev_ll[0], prev_ll[1], lat, lon)
                if lat is not None and lon is not None:
                    prev_ll = (lat, lon)
                hr_el = tp.find(".//t:HeartRateBpm/t:Value", _TCX_NS)
                hr_val = int(round(float(hr_el.text))) if (hr_el is not None and hr_el.text) else None
                raw_pts.append(((ts - t0).total_seconds(), lat, lon, cum_d, hr_val))

        # 1. Sampled route polyline
        ll_pts = [(p[1], p[2]) for p in raw_pts if p[1] is not None and p[2] is not None]
        route: list[list[float]] = []
        if len(ll_pts) >= 2:
            step = max(1, len(ll_pts) // max_route_pts)
            route = [[round(lat, 5), round(lon, 5)] for lat, lon in ll_pts[::step]]
            last = [round(ll_pts[-1][0], 5), round(ll_pts[-1][1], 5)]
            if route[-1] != last:
                route.append(last)

        # 2. Per-second telemetry with 10-second centered rolling pace (smooth & responsive)
        sec_series: list[list] = []
        n = len(raw_pts)
        j_lo = 0
        j_hi = 0
        for i in range(n):
            t_i, _, _, d_i, hr_i = raw_pts[i]
            while j_lo < i and (t_i - raw_pts[j_lo][0]) > 5.0:
                j_lo += 1
            while j_hi + 1 < n and (raw_pts[j_hi + 1][0] - t_i) <= 5.0:
                j_hi += 1
            dt = raw_pts[j_hi][0] - raw_pts[j_lo][0]
            dd = (raw_pts[j_hi][3] or 0.0) - (raw_pts[j_lo][3] or 0.0)
            pace_s = None
            if dt >= 2.0 and dd >= 3.0:
                p_val = (dt / dd) * 1000.0
                if 150.0 <= p_val <= 660.0:
                    pace_s = round(p_val, 1)
            sec_series.append([round(t_i, 1), round((d_i or 0.0) / 1000.0, 3), pace_s, hr_i])

        return route, sec_series
    except Exception:
        return [], []


def _parse_single_tcx(target: Path, run_type: str = "auto") -> dict:
    try:
        res = analyze_run.analyze_activity(target, run_type=run_type or "auto", rhr=DEFAULT_RHR)
        route, sec_series = _extract_gps_route_and_sec_series(target)
        return {
            "mode": "gps_run",
            "summary": res["summary"],
            "splits": res["splits"],
            "blocks_5k": res["blocks_5k"],
            "ohr_glitches": res["ohr_glitches"],
            "dips": res["dips"][:20],
            "series": res["series"],
            "sec_series": sec_series,
            "route": route,
            "warmup_note": res.get("warmup_note"),
        }
    except Exception:
        return parse_indoor_tcx(target, rhr=DEFAULT_RHR)


def _merge_tcx_files(files: list[Path]) -> bytes:
    """Merge multiple single-activity TCX files (e.g. multi-leg bike rides) into one valid TCX XML."""
    if len(files) == 1:
        return files[0].read_bytes()
    ET.register_namespace("", "http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2")
    base_tree = ET.parse(files[0])
    base_act = base_tree.find(".//t:Activity", _TCX_NS)
    if base_act is None:
        return files[0].read_bytes()
    for extra in files[1:]:
        try:
            extra_tree = ET.parse(extra)
            for lap in extra_tree.findall(".//t:Lap", _TCX_NS):
                base_act.append(lap)
        except Exception:
            continue
    return ET.tostring(base_tree.getroot(), encoding="utf-8", xml_declaration=True)


def get_raw_tcx(start_time: str, date_str: str = "", run_type: str = "") -> tuple[bytes, str] | None:
    """Return raw (xml_bytes, filename) for a workout's cached TCX/GPX file(s)."""
    files = find_tcx_files(start_time, date_str, run_type)
    if not files:
        return None
    if len(files) > 1 and all(f.suffix.lower() == ".tcx" for f in files):
        safe_date = date_str.strip() if _SAFE_DATE_RE.fullmatch((date_str or "").strip()) else files[0].stem[:10]
        return _merge_tcx_files(files), f"{safe_date}_merged.tcx"
    return files[0].read_bytes(), files[0].name


def _normalize_origin(raw: str) -> str:
    try:
        u = urlparse((raw or "").strip())
    except Exception:
        return ""
    if u.scheme not in ("http", "https") or not u.netloc:
        return ""
    return f"{u.scheme.lower()}://{u.netloc.lower()}"


def create_tcx_handoff(start_time: str, date_str: str, run_type: str, target_origin: str) -> dict | None:
    """Issue a short-lived, single-use, origin-locked handoff token for PWA link-capture launch."""
    norm_origin = _normalize_origin(target_origin)
    if not norm_origin:
        raise ValueError("Invalid target_origin")
    if not find_tcx_files(start_time, date_str, run_type):
        return None

    now = time.time()
    token = secrets.token_urlsafe(24)
    with _HANDOFF_LOCK:
        expired = [k for k, v in _HANDOFF_TOKENS.items() if v["expires_at"] <= now]
        for k in expired:
            _HANDOFF_TOKENS.pop(k, None)
        while len(_HANDOFF_TOKENS) >= _MAX_HANDOFF_TOKENS:
            oldest = min(_HANDOFF_TOKENS, key=lambda k: _HANDOFF_TOKENS[k]["expires_at"])
            _HANDOFF_TOKENS.pop(oldest, None)
        _HANDOFF_TOKENS[token] = {
            "start_time": start_time,
            "date": date_str,
            "type": run_type,
            "target_origin": norm_origin,
            "expires_at": now + _HANDOFF_TTL_SECONDS,
            "uses_left": _HANDOFF_MAX_USES,
        }
    return {"token": token, "expires_in": _HANDOFF_TTL_SECONDS}


def consume_tcx_handoff(token: str, request_origin: str) -> tuple[bytes | None, str | None, str, int]:
    """Validate an origin-locked, short-lived TCX handoff token (up to 3 reads within 120s
    so transient SW reloads never break launch). Returns (raw_bytes, filename, origin_or_err, status)."""
    clean_tok = (token or "").strip()
    if not _SAFE_TOKEN_RE.fullmatch(clean_tok):
        return None, None, "Invalid handoff token", 400

    norm_req_origin = _normalize_origin(request_origin)
    now = time.time()
    with _HANDOFF_LOCK:
        entry = _HANDOFF_TOKENS.get(clean_tok)
        if not entry or entry["expires_at"] <= now or entry["uses_left"] <= 0:
            _HANDOFF_TOKENS.pop(clean_tok, None)
            return None, None, "Handoff token expired or already used", 404
        if not norm_req_origin or norm_req_origin != entry["target_origin"]:
            return None, None, "Origin mismatch for handoff token", 403
        entry["uses_left"] -= 1
        if entry["uses_left"] <= 0:
            _HANDOFF_TOKENS.pop(clean_tok, None)
        snap = dict(entry)

    res = get_raw_tcx(snap["start_time"], snap["date"], snap["type"])
    if res is None:
        return None, None, "TCX file not found", 404
    raw_bytes, fname = res
    return raw_bytes, fname, snap["target_origin"], 200


def get_telemetry(start_time: str, date_str: str = "", run_type: str = "") -> dict | None:
    cache_key = f"{start_time}|{run_type}"
    if cache_key in TELEMETRY_CACHE:
        return TELEMETRY_CACHE[cache_key]

    files = find_tcx_files(start_time, date_str, run_type)
    if not files:
        return None

    data = parse_bike_legs(files) if run_type == "cross_train_bike" else _parse_single_tcx(files[0], run_type)
    TELEMETRY_CACHE[cache_key] = data
    return data


def get_or_fetch_archive_telemetry(gh_name: str, start_time: str, sport: str) -> tuple[dict | None, str | None]:
    """Return local TCX telemetry if cached, otherwise fetch on demand from Google Health API."""
    if start_time:
        local_tel = get_telemetry(start_time, start_time[:10], "cross_train_bike" if sport == "bike" else "auto")
        if local_tel is not None:
            return local_tel, None

    if not gh_name:
        return None, "No Google Health resource name available for on-demand fetch."

    token = google_health.get_valid_access_token(GH_CLIENT_FILE, GH_TOKEN_FILE)
    arch_dp = None
    try:
        for rec in read_json(ARCHIVE_META_FILE, []):
            if rec.get("name") == gh_name:
                arch_dp = rec
                break
    except Exception:
        arch_dp = None
    tcx_bytes = google_health.export_exercise_tcx(token, gh_name, dp=arch_dp)
    if not tcx_bytes:
        return None, "Google Health did not return telemetry for this historical activity."

    raw_prefix = start_time[:19] if start_time else gh_name.split("/")[-1]
    prefix = _safe_tcx_prefix(raw_prefix) or _safe_tcx_prefix(gh_name.split("/")[-1])
    if not prefix:
        return None, "Invalid workout identifier for telemetry storage."
    tag = "Biking" if sport == "bike" else ("Running" if sport == "run_out" else "Archive")
    tcx_root = TCX_DIR.resolve()
    dest = (tcx_root / f"{prefix}_{tag}.tcx").resolve()
    if not dest.is_relative_to(tcx_root):
        return None, "Invalid telemetry destination path."
    dest.write_bytes(tcx_bytes)
    TELEMETRY_CACHE.clear()

    data = parse_bike_legs([dest]) if sport == "bike" else _parse_single_tcx(dest, "auto")
    return data, None
