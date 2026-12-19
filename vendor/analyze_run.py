#!/usr/bin/env python3
"""Reusable running performance analyzer for TCX and GPX files.

Zero external dependencies (Python 3 stdlib only).
Computes 1 km / 5 km splits, Minetti Grade-Adjusted Pace (GAP), Efficiency Factor (EF),
clean aerobic decoupling, optical HR artifact checks, warmup diagnostics, pace smoothness,
turn/obstacle dip forensics, and longitudinal history comparisons.
"""

from __future__ import annotations

import argparse
import json
import math
import statistics
import sys
import xml.etree.ElementTree as ET
from datetime import datetime
from pathlib import Path

SKILL_DIR = Path(__file__).resolve().parent.parent
DEFAULT_HISTORY = SKILL_DIR / "data" / "history.json"
DEFAULT_RHR = 59


# ---------------------------------------------------------------------------
# Math & Formatting Helpers
# ---------------------------------------------------------------------------

def haversine(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = math.radians(lat2 - lat1), math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))


def bearing(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dl = math.radians(lon2 - lon1)
    y = math.sin(dl) * math.cos(p2)
    x = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return (math.degrees(math.atan2(y, x)) + 360.0) % 360.0


def angle_diff(a: float, b: float) -> float:
    d = abs(a - b) % 360.0
    return min(d, 360.0 - d)


def minetti_cost(grade: float) -> float:
    """Minetti et al. (2002) energy cost of running (J/kg/m) on gradient (rise/run)."""
    g = max(-0.25, min(0.25, grade))
    return 155.4 * g**5 - 30.4 * g**4 - 43.3 * g**3 + 46.3 * g**2 + 19.5 * g + 3.6


FLAT_COST = 3.6


def fmt_pace(sec_per_km: float | None) -> str:
    if sec_per_km is None or math.isinf(sec_per_km) or sec_per_km <= 0:
        return "--:--"
    m = int(sec_per_km // 60)
    s = sec_per_km - m * 60
    if s >= 59.95:
        m += 1
        s = 0.0
    return f"{m}:{s:04.1f}"


def fmt_time(sec: float) -> str:
    sec = max(0.0, sec)
    h = int(sec // 3600)
    m = int((sec % 3600) // 60)
    s = sec % 60
    if h > 0:
        return f"{h}:{m:02d}:{s:04.1f}"
    return f"{m}:{s:04.1f}"


def local_tag(tag: str) -> str:
    return tag.split("}", 1)[-1] if "}" in tag else tag


def find_child(el: ET.Element, name: str) -> ET.Element | None:
    for c in el:
        if local_tag(c.tag) == name:
            return c
    return None


def find_descendant(el: ET.Element, name: str) -> ET.Element | None:
    for c in el.iter():
        if local_tag(c.tag) == name:
            return c
    return None


# ---------------------------------------------------------------------------
# Parsers (TCX & GPX)
# ---------------------------------------------------------------------------

def parse_tcx(path: Path) -> tuple[dict, list[dict]]:
    tree = ET.parse(path)
    root = tree.getroot()
    meta: dict = {"format": "tcx", "device": "Unknown", "lap_distance_m": 0.0, "lap_time_s": 0.0, "calories": 0}

    creator = find_descendant(root, "Creator")
    if creator is not None:
        name_el = find_child(creator, "Name")
        if name_el is not None and name_el.text:
            meta["device"] = name_el.text.strip()

    for el in root.iter():
        if local_tag(el.tag) == "Lap":
            dm = find_child(el, "DistanceMeters")
            ts = find_child(el, "TotalTimeSeconds")
            cal = find_child(el, "Calories")
            if dm is not None and dm.text:
                meta["lap_distance_m"] += float(dm.text)
            if ts is not None and ts.text:
                meta["lap_time_s"] += float(ts.text)
            if cal is not None and cal.text:
                meta["calories"] += int(float(cal.text))

    pts: list[dict] = []
    for tp in root.iter():
        if local_tag(tp.tag) != "Trackpoint":
            continue
        t_el = find_child(tp, "Time")
        if t_el is None or not t_el.text:
            continue
        t = datetime.fromisoformat(t_el.text.strip().replace("Z", "+00:00"))
        pos = find_child(tp, "Position")
        lat = lon = None
        if pos is not None:
            lat_el, lon_el = find_child(pos, "LatitudeDegrees"), find_child(pos, "LongitudeDegrees")
            if lat_el is not None and lon_el is not None and lat_el.text and lon_el.text:
                lat, lon = float(lat_el.text), float(lon_el.text)
        alt_el = find_child(tp, "AltitudeMeters")
        alt = float(alt_el.text) if (alt_el is not None and alt_el.text) else None
        dist_el = find_child(tp, "DistanceMeters")
        dist = float(dist_el.text) if (dist_el is not None and dist_el.text) else None
        hr_el = find_child(tp, "HeartRateBpm")
        hr = None
        if hr_el is not None:
            val_el = find_child(hr_el, "Value")
            if val_el is not None and val_el.text:
                hr = int(float(val_el.text))
        cad = None
        cad_el = find_descendant(tp, "RunCadence") or find_child(tp, "Cadence")
        if cad_el is not None and cad_el.text:
            cad = int(float(cad_el.text))
        pts.append({"t": t, "lat": lat, "lon": lon, "alt": alt, "dist": dist, "hr": hr, "cad": cad})
    return meta, pts


def parse_gpx(path: Path) -> tuple[dict, list[dict]]:
    tree = ET.parse(path)
    root = tree.getroot()
    meta = {"format": "gpx", "device": root.attrib.get("creator", "Unknown"), "lap_distance_m": 0.0, "lap_time_s": 0.0, "calories": 0}
    pts: list[dict] = []
    for trkpt in root.iter():
        if local_tag(trkpt.tag) != "trkpt":
            continue
        t_el = find_child(trkpt, "time")
        if t_el is None or not t_el.text:
            continue
        t = datetime.fromisoformat(t_el.text.strip().replace("Z", "+00:00"))
        lat = float(trkpt.attrib["lat"])
        lon = float(trkpt.attrib["lon"])
        ele_el = find_child(trkpt, "ele")
        alt = float(ele_el.text) if (ele_el is not None and ele_el.text) else None
        hr_el = find_descendant(trkpt, "hr")
        hr = int(float(hr_el.text)) if (hr_el is not None and hr_el.text) else None
        cad_el = find_descendant(trkpt, "cad")
        cad = int(float(cad_el.text)) if (cad_el is not None and cad_el.text) else None
        pts.append({"t": t, "lat": lat, "lon": lon, "alt": alt, "dist": None, "hr": hr, "cad": cad})
    return meta, pts


def load_activity(path: Path) -> tuple[dict, list[dict]]:
    ext = path.suffix.lower()
    if ext == ".tcx":
        meta, pts = parse_tcx(path)
    elif ext == ".gpx":
        meta, pts = parse_gpx(path)
    else:
        raise ValueError(f"Unsupported file format '{ext}'. Expected .tcx or .gpx.")

    if len(pts) < 10:
        raise ValueError(f"Too few trackpoints ({len(pts)}) in {path}")

    # Fill missing altitudes (forward then backward)
    first_alt = next((p["alt"] for p in pts if p["alt"] is not None), 0.0)
    missing_alt = 0
    cur_alt = first_alt
    for p in pts:
        if p["alt"] is None:
            missing_alt += 1
            p["alt"] = cur_alt
        else:
            cur_alt = p["alt"]
    meta["missing_alt_points"] = missing_alt

    # Fill missing distances using Haversine; compute dt, dd, run_sec (excluding >5s pauses)
    t0 = pts[0]["t"]
    cum_hav = 0.0
    cum_run = 0.0
    pause_count = 0
    pause_sec = 0.0
    prev_pos = None
    for i, p in enumerate(pts):
        p["sec"] = (p["t"] - t0).total_seconds()
        if i == 0:
            p["dt"] = 0.0
            p["dhav"] = 0.0
            if p["dist"] is None:
                p["dist"] = 0.0
            p["dd"] = 0.0
            p["run_sec"] = 0.0
            if p["lat"] is not None and p["lon"] is not None:
                prev_pos = (p["lat"], p["lon"])
            continue

        dt = (p["t"] - pts[i - 1]["t"]).total_seconds()
        p["dt"] = max(0.0, dt)
        dhav = 0.0
        if p["lat"] is not None and p["lon"] is not None:
            if prev_pos is not None:
                dhav = haversine(prev_pos[0], prev_pos[1], p["lat"], p["lon"])
            prev_pos = (p["lat"], p["lon"])
        p["dhav"] = dhav
        cum_hav += dhav
        if p["dist"] is None:
            p["dist"] = cum_hav
        p["dd"] = max(0.0, p["dist"] - pts[i - 1]["dist"])

        if dt > 5.0:
            pause_count += 1
            pause_sec += dt
        else:
            cum_run += dt
        p["run_sec"] = cum_run

    meta["haversine_m"] = cum_hav
    meta["pause_count"] = pause_count
    meta["pause_sec"] = pause_sec
    return meta, pts


# ---------------------------------------------------------------------------
# Core Analytics
# ---------------------------------------------------------------------------

def analyze_activity(
    path: Path, run_type: str = "auto", notes: str = "", rhr: int = DEFAULT_RHR, weather: str = ""
) -> dict:
    meta, pts = load_activity(path)
    n = len(pts)
    alts = [p["alt"] for p in pts]
    sm_alts = [
        sum(alts[max(0, i - 7) : min(n, i + 8)]) / len(alts[max(0, i - 7) : min(n, i + 8)])
        for i in range(n)
    ]
    for i, a in enumerate(sm_alts):
        pts[i]["sm_alt"] = a

    final_dist = pts[-1]["dist"]
    elapsed_sec = pts[-1]["sec"]
    active_sec = pts[-1]["run_sec"]
    sm_gain = sum(max(0.0, sm_alts[i] - sm_alts[i - 1]) for i in range(1, n))
    sm_loss = sum(max(0.0, sm_alts[i - 1] - sm_alts[i]) for i in range(1, n))

    def interp(td: float) -> dict:
        if td <= 0:
            return {"idx": 0, "sec": 0.0, "run_sec": 0.0, "alt": sm_alts[0], "lat": pts[0]["lat"], "lon": pts[0]["lon"]}
        for i in range(1, n):
            if pts[i]["dist"] >= td:
                d0, d1 = pts[i - 1]["dist"], pts[i]["dist"]
                f = (td - d0) / (d1 - d0) if d1 > d0 else 0.0
                lat = None
                lon = None
                if pts[i - 1]["lat"] is not None and pts[i]["lat"] is not None:
                    lat = pts[i - 1]["lat"] + f * (pts[i]["lat"] - pts[i - 1]["lat"])
                    lon = pts[i - 1]["lon"] + f * (pts[i]["lon"] - pts[i - 1]["lon"])
                return {
                    "idx": i,
                    "sec": pts[i - 1]["sec"] + f * (pts[i]["sec"] - pts[i - 1]["sec"]),
                    "run_sec": pts[i - 1]["run_sec"] + f * (pts[i]["run_sec"] - pts[i - 1]["run_sec"]),
                    "alt": sm_alts[i - 1] + f * (sm_alts[i] - sm_alts[i - 1]),
                    "lat": lat,
                    "lon": lon,
                }
        return {"idx": n - 1, "sec": elapsed_sec, "run_sec": active_sec, "alt": sm_alts[-1], "lat": pts[-1]["lat"], "lon": pts[-1]["lon"]}

    # 1 km splits
    splits = []
    prev_m = interp(0.0)
    prev_d = 0.0
    km = 1
    while prev_d < final_dist - 40.0:
        nd = min(km * 1000.0, final_dist)
        m = interp(nd)
        seg = [p for p in pts if prev_d <= p["dist"] <= nd]
        sd = nd - prev_d
        rsec = m["run_sec"] - prev_m["run_sec"]
        esec = m["sec"] - prev_m["sec"]
        pace = rsec / (sd / 1000.0) if sd > 0 else 0.0
        hrs = [p["hr"] for p in seg if p["hr"] is not None]
        avg_hr = statistics.mean(hrs) if hrs else None
        max_hr = max(hrs) if hrs else None
        i0, i1 = prev_m["idx"], m["idx"]
        eg = sum(max(0.0, sm_alts[j] - sm_alts[j - 1]) for j in range(max(1, i0), i1 + 1))
        el = sum(max(0.0, sm_alts[j - 1] - sm_alts[j]) for j in range(max(1, i0), i1 + 1))

        gap_d = 0.0
        for j in range(max(1, i0), i1 + 1, 10):
            je = min(i1, j + 10)
            dd = pts[je]["dist"] - pts[j]["dist"]
            if dd > 1.0:
                gap_d += dd * (minetti_cost((sm_alts[je] - sm_alts[j]) / dd) / FLAT_COST)
        gap = rsec / (gap_d / 1000.0) if gap_d > 0 else pace
        ef = ((sd / rsec) * 60.0) / avg_hr if (rsec > 0 and avg_hr) else None
        gap_ef = ((gap_d / rsec) * 60.0) / avg_hr if (rsec > 0 and avg_hr and gap_d > 0) else ef
        work_hr = (avg_hr - rhr) if (avg_hr is not None and avg_hr > rhr + 5) else None
        ef_hrr = ((sd / rsec) * 60.0) / work_hr if (rsec > 0 and work_hr) else None
        gap_ef_hrr = ((gap_d / rsec) * 60.0) / work_hr if (rsec > 0 and work_hr and gap_d > 0) else ef_hrr

        splits.append({
            "km": km,
            "dist_m": round(sd, 1),
            "run_sec": round(rsec, 1),
            "elap_sec": round(esec, 1),
            "pace": round(pace, 1),
            "gap": round(gap, 1),
            "avg_hr": round(avg_hr, 1) if avg_hr else None,
            "max_hr": max_hr,
            "elev_gain": round(eg, 1),
            "elev_loss": round(el, 1),
            "ef": round(ef, 3) if ef else None,
            "gap_ef": round(gap_ef, 3) if gap_ef else None,
            "ef_hrr": round(ef_hrr, 3) if ef_hrr else None,
            "gap_ef_hrr": round(gap_ef_hrr, 3) if gap_ef_hrr else None,
            "cum_sec": round(m["run_sec"], 1),
        })
        prev_m = m
        prev_d = nd
        km += 1

    # 5 km blocks
    blocks_5k = []
    d_start = 0.0
    while d_start < final_dist - 40.0:
        d_end = min(d_start + 5000.0, final_dist)
        m0, m1 = interp(d_start), interp(d_end)
        seg = [p for p in pts if d_start <= p["dist"] <= d_end]
        rsec = m1["run_sec"] - m0["run_sec"]
        hrs = [p["hr"] for p in seg if p["hr"] is not None]
        avg_hr = statistics.mean(hrs) if hrs else None
        ef = (((d_end - d_start) / rsec) * 60.0) / avg_hr if (rsec > 0 and avg_hr) else None
        i0, i1 = m0["idx"], m1["idx"]
        eg = sum(max(0.0, sm_alts[j] - sm_alts[j - 1]) for j in range(max(1, i0), i1 + 1))
        el = sum(max(0.0, sm_alts[j - 1] - sm_alts[j]) for j in range(max(1, i0), i1 + 1))
        blocks_5k.append({
            "label": f"{d_start/1000:.0f}-{d_end/1000:.2f} km" if d_end == final_dist else f"{d_start/1000:.0f}-{d_end/1000:.0f} km",
            "time_s": round(rsec, 1),
            "pace": round(rsec / ((d_end - d_start) / 1000.0), 1),
            "avg_hr": round(avg_hr, 1) if avg_hr else None,
            "ef": round(ef, 3) if ef else None,
            "elev_gain": round(eg, 1),
            "elev_loss": round(el, 1),
        })
        d_start = d_end

    # Half-by-half
    mid = final_dist / 2.0
    mm = interp(mid)
    t1, t2 = mm["run_sec"], active_sec - mm["run_sec"]
    p1, p2 = t1 / (mid / 1000.0), t2 / (mid / 1000.0)
    hrs_all = [p["hr"] for p in pts if p["hr"] is not None]
    hrs1 = [p["hr"] for p in pts if p["dist"] <= mid and p["hr"] is not None]
    hrs2 = [p["hr"] for p in pts if p["dist"] > mid and p["hr"] is not None]
    hr1 = statistics.mean(hrs1) if hrs1 else None
    hr2 = statistics.mean(hrs2) if hrs2 else None
    ef1 = ((mid / t1) * 60.0) / hr1 if (t1 > 0 and hr1) else None
    ef2 = ((mid / t2) * 60.0) / hr2 if (t2 > 0 and hr2) else None
    decoupling_raw = ((ef1 - ef2) / ef1 * 100.0) if (ef1 and ef2) else None
    neg_split_pct = (t2 - t1) / t1 * 100.0 if t1 > 0 else 0.0

    # Optical HR Glitch Detection (after first 60s warmup)
    ohr_glitches = []
    last_g = -999
    for i in range(10, n):
        if pts[i]["sec"] < 60.0:
            continue
        if pts[i]["hr"] is None or pts[i - 10]["hr"] is None:
            continue
        if pts[i]["sec"] - pts[i - 10]["sec"] > 15.0:
            continue
        dhr = pts[i]["hr"] - pts[i - 10]["hr"]
        if abs(dhr) >= 12 and i - last_g >= 25:
            sp = (pts[i]["dist"] - pts[i - 10]["dist"]) / max(1.0, pts[i]["sec"] - pts[i - 10]["sec"])
            ohr_glitches.append({
                "km": round(pts[i]["dist"] / 1000.0, 2),
                "sec": round(pts[i]["run_sec"], 1),
                "hr_from": pts[i - 10]["hr"],
                "hr_to": pts[i]["hr"],
                "delta": dhr,
                "pace": round(1000.0 / sp, 1) if sp > 0.5 else None,
            })
            last_g = i

    # Check early cadence-lock anomaly (KM 0-0.5 HR > 180 while pace > 5:20/km)
    early_seg = [p for p in pts if 15.0 <= p["sec"] <= 90.0 and p["hr"] is not None]
    if len(early_seg) >= 10:
        e_hr = statistics.mean(p["hr"] for p in early_seg)
        e_dd = early_seg[-1]["dist"] - early_seg[0]["dist"]
        e_dt = early_seg[-1]["sec"] - early_seg[0]["sec"]
        e_pace = e_dt / (e_dd / 1000.0) if e_dd > 20 else 999
        if e_hr >= 180 and e_pace >= 320:
            ohr_glitches.insert(0, {
                "km": 0.15,
                "sec": 45.0,
                "hr_from": early_seg[0]["hr"],
                "hr_to": max(p["hr"] for p in early_seg),
                "delta": max(p["hr"] for p in early_seg) - early_seg[0]["hr"],
                "pace": round(e_pace, 1),
                "note": "Suspected early cadence lock (high HR at slow jog)",
            })

    # Clean decoupling (KM 2..mid vs mid..last-1, excluding splits within 0.5 km of glitch jumps)
    glitch_kms = {int(g["km"]) + 1 for g in ohr_glitches}
    full_splits = [s for s in splits if s["dist_m"] >= 990 and s["ef"] is not None]
    clean_splits = [s for s in full_splits if s["km"] >= 2 and s["km"] not in glitch_kms]
    decoupling_clean = None
    ef_clean_steady = None
    ef_hrr_clean_steady = None
    decoupling_hrr_clean = None
    if len(clean_splits) >= 6:
        half_idx = len(clean_splits) // 2
        c1 = statistics.mean(s["gap_ef"] for s in clean_splits[:half_idx])
        c2 = statistics.mean(s["gap_ef"] for s in clean_splits[half_idx:])
        decoupling_clean = round((c1 - c2) / c1 * 100.0, 2)
        ef_clean_steady = round(statistics.mean(s["gap_ef"] for s in clean_splits), 3)
        hrr_splits = [s for s in clean_splits if s.get("gap_ef_hrr") is not None]
        if len(hrr_splits) >= 6:
            h_idx = len(hrr_splits) // 2
            h1 = statistics.mean(s["gap_ef_hrr"] for s in hrr_splits[:h_idx])
            h2 = statistics.mean(s["gap_ef_hrr"] for s in hrr_splits[h_idx:])
            decoupling_hrr_clean = round((h1 - h2) / h1 * 100.0, 2)
            ef_hrr_clean_steady = round(statistics.mean(s["gap_ef_hrr"] for s in hrr_splits), 3)

    # 30s rolling pace smoothness (KM 2 to end-0.5km)
    p30 = []
    for i in range(15, n - 15):
        if pts[i]["dist"] < 1000.0 or pts[i]["dist"] > final_dist - 300.0:
            continue
        dt = pts[i + 15]["sec"] - pts[i - 15]["sec"]
        dd = pts[i + 15]["dist"] - pts[i - 15]["dist"]
        if dt <= 35.0 and dd > 30.0:
            p30.append(1000.0 / (dd / dt))

    pace_stdev_30s = round(statistics.stdev(p30), 1) if len(p30) >= 10 else None
    pct_lt_400 = round(sum(1 for x in p30 if x < 240.0) / len(p30) * 100.0, 1) if p30 else 0.0
    pct_lt_413 = round(sum(1 for x in p30 if x < 253.0) / len(p30) * 100.0, 1) if p30 else 0.0
    sub_413_km = round(sum(s["dist_m"] for s in splits if s["gap"] <= 253.0) / 1000.0, 2)

    # Warmup diagnostic: compare first 25% full kms EF vs middle 50% EF
    warmup_note = None
    if len(full_splits) >= 8:
        early_ef = statistics.mean(s["gap_ef"] for s in full_splits[1:min(5, len(full_splits))])
        mid_ef = statistics.mean(s["gap_ef"] for s in full_splits[5:min(14, len(full_splits))])
        if mid_ef > early_ef * 1.03:
            warmup_note = f"Slow diesel warmup: KM 2-5 GAP-EF {early_ef:.3f} -> KM 6+ {mid_ef:.3f} (+{(mid_ef-early_ef)/early_ef*100:.1f}%)"

    # Dip & turn forensics (10s rolling pace > 35s/km slower than local 3-min rolling pace)
    sm10 = []
    sm180 = []
    for i in range(n):
        j0, j1 = max(0, i - 5), min(n - 1, i + 5)
        dt = pts[j1]["sec"] - pts[j0]["sec"]
        dd = pts[j1]["dist"] - pts[j0]["dist"]
        sm10.append(dd / dt if dt > 0 else 0.0)
        k0, k1 = max(0, i - 90), min(n - 1, i + 90)
        dt3 = pts[k1]["sec"] - pts[k0]["sec"]
        dd3 = pts[k1]["dist"] - pts[k0]["dist"]
        sm180.append(dd3 / dt3 if dt3 > 0 else 0.0)

    dips = []
    in_dip = False
    s_i = 0
    for i, sp in enumerate(sm10):
        loc_pace = (1000.0 / sm180[i]) if sm180[i] > 0.5 else (active_sec / (final_dist / 1000.0))
        slow_thresh_sp = 1000.0 / (loc_pace + 35.0)
        if sp < slow_thresh_sp and not in_dip:
            in_dip = True
            s_i = i
        elif (sp >= slow_thresh_sp or i == n - 1) and in_dip:
            in_dip = False
            e_i = i
            dur = pts[e_i]["sec"] - pts[s_i]["sec"]
            if dur >= 5.0 and pts[s_i]["dist"] >= 300.0:
                turn = 0.0
                if pts[s_i]["lat"] is not None and pts[e_i]["lat"] is not None:
                    a0, a1 = max(0, s_i - 20), max(0, s_i - 5)
                    b0, b1 = min(n - 1, e_i + 5), min(n - 1, e_i + 20)
                    if all(pts[k]["lat"] is not None for k in (a0, a1, b0, b1)):
                        turn = angle_diff(
                            bearing(pts[a0]["lat"], pts[a0]["lon"], pts[a1]["lat"], pts[a1]["lon"]),
                            bearing(pts[b0]["lat"], pts[b0]["lon"], pts[b1]["lat"], pts[b1]["lon"]),
                        )
                d_alt = sm_alts[e_i] - sm_alts[s_i]
                min_sp = min(sm10[s_i : e_i + 1])
                kind = "U-TURN" if turn > 135 else ("SHARP TURN" if turn > 55 else ("CLIMB" if d_alt > 1.8 else "STRAIGHT (aid/obstacle)"))
                dips.append({
                    "km": round(pts[s_i]["dist"] / 1000.0, 2),
                    "dur_s": round(dur, 0),
                    "min_pace": round(1000.0 / min_sp, 1) if min_sp > 0.2 else None,
                    "turn_deg": round(turn, 1),
                    "d_alt_m": round(d_alt, 1),
                    "kind": kind,
                    "lat": pts[s_i]["lat"],
                    "lon": pts[s_i]["lon"],
                })

    # Detect out-and-back mirror obstacles (two dips >3 km apart within 150 m geographically)
    for d in dips:
        if d["lat"] is None:
            continue
        for other in dips:
            if other is d or other["lat"] is None:
                continue
            if abs(d["km"] - other["km"]) >= 3.0 and haversine(d["lat"], d["lon"], other["lat"], other["lon"]) <= 180.0:
                d["mirror_km"] = other["km"]
                break

    # Overall GAP
    total_gap_d = 0.0
    for j in range(0, n - 1, 10):
        je = min(n - 1, j + 10)
        dd = pts[je]["dist"] - pts[j]["dist"]
        if dd > 1.0:
            total_gap_d += dd * (minetti_cost((sm_alts[je] - sm_alts[j]) / dd) / FLAT_COST)
    overall_pace = active_sec / (final_dist / 1000.0)
    overall_gap = active_sec / (total_gap_d / 1000.0) if total_gap_d > 0 else overall_pace
    avg_hr_all = statistics.mean(hrs_all) if hrs_all else None
    max_hr_all = max(hrs_all) if hrs_all else None
    overall_ef = ((final_dist / active_sec) * 60.0) / avg_hr_all if (active_sec > 0 and avg_hr_all) else None
    overall_ef_hrr = (
        ((final_dist / active_sec) * 60.0) / (avg_hr_all - rhr)
        if (active_sec > 0 and avg_hr_all and avg_hr_all > rhr + 5)
        else None
    )

    # Auto-infer workout type if 'auto'
    if run_type == "auto":
        dist_km = final_dist / 1000.0
        if dist_km >= 20.5 and overall_pace <= 260.0:
            run_type = "hm_race"
        elif dist_km >= 16.0 and neg_split_pct <= -4.0:
            run_type = "progression_long"
        elif dist_km >= 16.0:
            run_type = "long_run"
        elif overall_pace <= 255.0:
            run_type = "tempo_threshold"
        else:
            run_type = "easy_aerobic"

    # Build 150m series for visualization export
    series = []
    d_cur = 0.0
    ps = interp(0.0)
    while d_cur < final_dist:
        nd = min(d_cur + 150.0, final_dist)
        if nd - d_cur < 40.0:
            break
        m = interp(nd)
        seg = [p for p in pts if d_cur <= p["dist"] <= nd]
        sec = m["run_sec"] - ps["run_sec"]
        p_s = round(sec / ((nd - d_cur) / 1000.0), 1) if sec > 0 else round(overall_pace, 1)
        hrs_seg = [p["hr"] for p in seg if p["hr"] is not None]
        h_s = round(statistics.mean(hrs_seg), 1) if hrs_seg else None
        series.append([
            round((d_cur + nd) / 2000.0, 2),
            p_s,
            h_s,
            round(m["alt"], 1),
            round(m["lat"], 5) if m["lat"] is not None else None,
            round(m["lon"], 5) if m["lon"] is not None else None,
        ])
        ps = m
        d_cur = nd

    start_iso = pts[0]["t"].isoformat()
    start_lat = round(pts[0]["lat"], 5) if pts[0]["lat"] is not None else None
    start_lon = round(pts[0]["lon"], 5) if pts[0]["lon"] is not None else None
    # Dominant bearing from start to farthest point (useful for wind head/tailwind alignment)
    route_bearing = None
    if start_lat is not None and start_lon is not None:
        far_pt = max(
            (p for p in pts if p["lat"] is not None and p["lon"] is not None),
            key=lambda p: haversine(start_lat, start_lon, p["lat"], p["lon"]),
        )
        far_dist = haversine(start_lat, start_lon, far_pt["lat"], far_pt["lon"])
        if far_dist >= 500.0:
            deg = bearing(start_lat, start_lon, far_pt["lat"], far_pt["lon"])
            dirs = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"]
            out_dir = dirs[int(((deg + 22.5) % 360) // 45)]
            in_dir = dirs[(int(((deg + 22.5) % 360) // 45) + 4) % 8]
            route_bearing = f"{out_dir}->{in_dir} ({deg:.0f}°)"
        else:
            route_bearing = "Track/Loop"

    summary = {
        "date": pts[0]["t"].strftime("%Y-%m-%d"),
        "start_time": start_iso,
        "start_coords": f"{start_lat},{start_lon}" if start_lat is not None else None,
        "route_bearing": route_bearing,
        "weather": weather,
        "file": path.name,
        "device": meta["device"],
        "type": run_type,
        "distance_km": round(final_dist / 1000.0, 2),
        "lap_distance_km": round(meta["lap_distance_m"] / 1000.0, 2) if meta["lap_distance_m"] > 0 else None,
        "active_time_s": round(active_sec, 1),
        "elapsed_time_s": round(elapsed_sec, 1),
        "pause_count": meta["pause_count"],
        "pause_sec": round(meta["pause_sec"], 1),
        "avg_pace_s": round(overall_pace, 1),
        "avg_gap_s": round(overall_gap, 1),
        "avg_hr": round(avg_hr_all, 1) if avg_hr_all else None,
        "max_hr": max_hr_all,
        "elev_gain_m": round(sm_gain, 1),
        "elev_loss_m": round(sm_loss, 1),
        "rhr": rhr,
        "ef_overall": round(overall_ef, 3) if overall_ef else None,
        "ef_clean_steady": ef_clean_steady,
        "ef_hrr_overall": round(overall_ef_hrr, 3) if overall_ef_hrr else None,
        "ef_hrr_clean_steady": ef_hrr_clean_steady,
        "negative_split_pct": round(neg_split_pct, 2),
        "decoupling_raw_pct": round(decoupling_raw, 2) if decoupling_raw is not None else None,
        "decoupling_clean_pct": decoupling_clean,
        "decoupling_hrr_pct": decoupling_hrr_clean,
        "pace_stdev_30s": pace_stdev_30s,
        "pct_lt_400": pct_lt_400,
        "pct_lt_413": pct_lt_413,
        "sub_413_gap_km": sub_413_km,
        "ohr_glitch_count": len(ohr_glitches),
        "notes": notes,
    }

    return {
        "summary": summary,
        "meta": meta,
        "splits": splits,
        "blocks_5k": blocks_5k,
        "halves": {
            "h1_time_s": round(t1, 1), "h1_pace": round(p1, 1), "h1_hr": round(hr1, 1) if hr1 else None, "h1_ef": round(ef1, 3) if ef1 else None,
            "h2_time_s": round(t2, 1), "h2_pace": round(p2, 1), "h2_hr": round(hr2, 1) if hr2 else None, "h2_ef": round(ef2, 3) if ef2 else None,
        },
        "ohr_glitches": ohr_glitches,
        "warmup_note": warmup_note,
        "dips": dips,
        "series": series,
    }


# ---------------------------------------------------------------------------
# History Management & Printing
# ---------------------------------------------------------------------------

def load_history(hist_path: Path) -> list[dict]:
    if not hist_path.exists():
        return []
    return json.loads(hist_path.read_text(encoding="utf-8"))


def merge_history(hist: list[dict], summary: dict) -> list[dict]:
    merged = [r for r in hist if r.get("start_time") != summary["start_time"]]
    merged.append(summary)
    merged.sort(key=lambda r: r.get("start_time", ""))
    return merged


def save_to_history(hist_path: Path, summary: dict, fallback_out: Path | None = None) -> list[dict]:
    hist = merge_history(load_history(hist_path), summary)
    target = fallback_out or hist_path
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(hist, indent=2) + "\n", encoding="utf-8")
    except OSError as exc:
        if fallback_out is None:
            print(
                f"[Notice] Could not write directly to {hist_path} ({exc}). "
                "Re-run with --history-out <scratch_path> and copy to history.json with write_file.",
                file=sys.stderr,
            )
        else:
            raise
    return hist


def print_report(res: dict, hist: list[dict]) -> None:
    s = res["summary"]
    m = res["meta"]
    print(f"=== RUN SUMMARY ({s['date']} · {s['type']}) ===")
    loc_str = f" | Loc: {s['start_coords']} ({s['route_bearing']})" if s.get("start_coords") else ""
    print(f"Device: {s['device']} | Start: {s['start_time']}{loc_str}")
    if s.get("weather"):
        print(f"Weather: {s['weather']}")
    dist_note = ""
    if s["lap_distance_km"] and abs(s["lap_distance_km"] - s["distance_km"]) >= 0.15:
        dist_note = f"  [Note: Lap header={s['lap_distance_km']:.2f} km vs GPS={s['distance_km']:.2f} km]"
    print(f"Distance: {s['distance_km']:.2f} km{dist_note}")
    print(f"Time: Active {fmt_time(s['active_time_s'])} | Elapsed {fmt_time(s['elapsed_time_s'])} (Pauses: {s['pause_count']}, {s['pause_sec']:.0f}s)")
    print(f"Pace: {fmt_pace(s['avg_pace_s'])}/km | GAP: {fmt_pace(s['avg_gap_s'])}/km | Elev: +{s['elev_gain_m']:.0f}m / -{s['elev_loss_m']:.0f}m")
    hr_str = f"Avg {s['avg_hr']:.1f} bpm (Max {s['max_hr']})" if s["avg_hr"] else "No HR"
    print(f"HR: {hr_str} (RHR={s.get('rhr', DEFAULT_RHR)}) | EF: {s['ef_overall']} (Clean: {s['ef_clean_steady']}) | EF_HRR: {s.get('ef_hrr_overall')} (Clean: {s.get('ef_hrr_clean_steady')})")
    print(f"Pacing: 2nd-vs-1st half {s['negative_split_pct']:+.2f}% | Decoupling raw={s['decoupling_raw_pct']}% clean={s['decoupling_clean_pct']}% HRR={s.get('decoupling_hrr_pct')}%")
    print(f"Smoothness (KM 2+): 30s stdev={s['pace_stdev_30s']}s/km | <4:00: {s['pct_lt_400']}% | <4:13: {s['pct_lt_413']}% | Sub-4:13 GAP dist: {s['sub_413_gap_km']} km")
    if m.get("missing_alt_points", 0) > 0:
        print(f"Data Hygiene: Back-filled {m['missing_alt_points']} missing altitude points.")
    if res["warmup_note"]:
        print(f"Warmup Flag: {res['warmup_note']}")

    print("\n=== 1 KM SPLITS ===")
    print(f"{'KM':>4} | {'Dist':>5} | {'Pace':>6} | {'GAP':>6} | {'AvgHR':>5} | {'MaxHR':>5} | {'El+':>4} | {'El-':>4} | {'EF':>5} | {'EFhrr':>5} | {'CumTime':>8}")
    print("-" * 88)
    for sp in res["splits"]:
        lbl = f"{sp['km']}" if sp["dist_m"] >= 990 else f"{sp['km']}*"
        hr_a = f"{sp['avg_hr']:5.1f}" if sp["avg_hr"] is not None else "  -- "
        hr_m = f"{sp['max_hr']:5d}" if sp["max_hr"] is not None else "  -- "
        ef_s = f"{sp['ef']:5.3f}" if sp["ef"] is not None else "  -- "
        hrr_s = f"{sp['ef_hrr']:5.3f}" if sp.get("ef_hrr") is not None else "  -- "
        print(f"{lbl:>4} | {sp['dist_m']:5.0f} | {fmt_pace(sp['pace']):>6} | {fmt_pace(sp['gap']):>6} | {hr_a} | {hr_m} | {sp['elev_gain']:4.1f} | {sp['elev_loss']:4.1f} | {ef_s} | {hrr_s} | {fmt_time(sp['cum_sec']):>8}")

    print("\n=== 5 KM BLOCKS ===")
    for b in res["blocks_5k"]:
        print(f"  {b['label']:12s} | {fmt_time(b['time_s']):>7} | {fmt_pace(b['pace'])}/km | HR {b['avg_hr']} | EF {b['ef']} | +{b['elev_gain']:.0f}/-{b['elev_loss']:.0f}m")

    if res["ohr_glitches"]:
        print(f"\n=== SUSPECTED OPTICAL HR GLITCHES ({len(res['ohr_glitches'])}) ===")
        for g in res["ohr_glitches"][:10]:
            extra = f" ({g['note']})" if "note" in g else ""
            print(f"  KM {g['km']:5.2f} (t={fmt_time(g['sec'])}): HR {g['hr_from']}->{g['hr_to']} ({g['delta']:+d}) @ {fmt_pace(g['pace'])}{extra}")
    else:
        print("\n=== OPTICAL HR QUALITY: CLEAN (0 sudden glitches detected) ===")

    if res["dips"]:
        print(f"\n=== NOTABLE SLOWDOWNS / TURNS ({len(res['dips'])}) ===")
        for d in res["dips"][:12]:
            mir = f" [same spot as KM {d['mirror_km']}]" if "mirror_km" in d else ""
            print(f"  KM {d['km']:5.2f} | dur={d['dur_s']:3.0f}s | min={fmt_pace(d['min_pace'])} | turn={d['turn_deg']:5.1f}° | dAlt={d['d_alt_m']:+4.1f}m | {d['kind']}{mir}")

    if hist:
        print(f"\n=== HISTORY COMPARISON ({len(hist)} logged runs) ===")
        print(f"{'Date':10s} | {'Type':16s} | {'Dist':>6} | {'Time':>8} | {'Pace':>6} | {'GAP':>6} | {'HR':>5} | {'EF':>5} | {'EFhrr':>5} | {'Stdev':>5} | {'Device'}")
        print("-" * 110)
        for r in hist[-8:]:
            hr_s = f"{r['avg_hr']:5.1f}" if r.get("avg_hr") else "  -- "
            ef_s = f"{r['ef_clean_steady'] or r['ef_overall']:5.3f}" if (r.get("ef_clean_steady") or r.get("ef_overall")) else "  -- "
            hrr_s = f"{r['ef_hrr_clean_steady'] or r['ef_hrr_overall']:5.3f}" if (r.get("ef_hrr_clean_steady") or r.get("ef_hrr_overall")) else "  -- "
            sd_s = f"{r['pace_stdev_30s']:5.1f}" if r.get("pace_stdev_30s") is not None else "  -- "
            print(f"{r['date']:10s} | {r['type'][:16]:16s} | {r['distance_km']:5.2f}k | {fmt_time(r['active_time_s']):>8} | {fmt_pace(r['avg_pace_s']):>6} | {fmt_pace(r['avg_gap_s']):>6} | {hr_s} | {ef_s} | {hrr_s} | {sd_s} | {r.get('device','')}")


def main() -> int:
    parser = argparse.ArgumentParser(description="Analyze TCX/GPX running activities.")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_an = sub.add_parser("analyze", help="Analyze a single TCX/GPX file.")
    p_an.add_argument("file", type=Path, help="Path to .tcx or .gpx file")
    p_an.add_argument("--type", default="auto", help="Workout type: auto, hm_race, progression_long, long_run, tempo_threshold, intervals, easy_aerobic")
    p_an.add_argument("--rhr", type=int, default=DEFAULT_RHR, help=f"Resting heart rate in bpm for HRR efficiency (default: {DEFAULT_RHR})")
    p_an.add_argument("--weather", default="", help="Weather at run time (e.g. '16°C, 75%% RH, NE 18 km/h')")
    p_an.add_argument("--notes", default="", help="Optional notes for history log")
    p_an.add_argument("--log", action="store_true", help="Save summary to history.json")
    p_an.add_argument("--history", type=Path, default=DEFAULT_HISTORY, help="Path to existing history JSON")
    p_an.add_argument("--history-out", type=Path, default=None, help="Optional writable path for updated history JSON (useful in read-only sandboxes)")
    p_an.add_argument("--export-viz", type=Path, default=None, help="Write compact JSON dataset for interactive visualization")

    p_hi = sub.add_parser("history", help="Show logged run history.")
    p_hi.add_argument("--history", type=Path, default=DEFAULT_HISTORY)
    p_hi.add_argument("--limit", type=int, default=20)

    args = parser.parse_args()

    if args.cmd == "history":
        hist = load_history(args.history)
        if not hist:
            print("No runs logged yet.")
            return 0
        print(f"{'Date':10s} | {'Type':16s} | {'Dist':>6} | {'Time':>8} | {'Pace':>6} | {'HR':>5} | {'EF':>5} | {'EF_HRR':>6} | {'Weather':20s} | {'Notes'}")
        print("-" * 126)
        for r in hist[-args.limit :]:
            hr_s = f"{r['avg_hr']:5.1f}" if r.get("avg_hr") else "  -- "
            ef_s = f"{r['ef_clean_steady'] or r['ef_overall']:5.3f}" if (r.get("ef_clean_steady") or r.get("ef_overall")) else "  -- "
            hrr_s = f"{r['ef_hrr_clean_steady'] or r['ef_hrr_overall']:6.3f}" if (r.get("ef_hrr_clean_steady") or r.get("ef_hrr_overall")) else "   -- "
            wx_s = (r.get("weather") or "--")[:20]
            print(f"{r['date']:10s} | {r['type'][:16]:16s} | {r['distance_km']:5.2f}k | {fmt_time(r['active_time_s']):>8} | {fmt_pace(r['avg_pace_s']):>6} | {hr_s} | {ef_s} | {hrr_s} | {wx_s:20s} | {r.get('notes','')}")
        return 0

    res = analyze_activity(args.file, run_type=args.type, notes=args.notes, rhr=args.rhr, weather=args.weather)
    hist = (
        save_to_history(args.history, res["summary"], fallback_out=args.history_out)
        if (args.log or args.history_out)
        else load_history(args.history)
    )
    print_report(res, hist)

    if args.export_viz:
        viz = {
            "summary": res["summary"],
            "splits": [
                [sp["km"], sp["dist_m"], sp["pace"], sp["gap"], sp["avg_hr"], sp["elev_gain"], sp["elev_loss"], sp["ef"]]
                for sp in res["splits"]
            ],
            "ohr_glitches": res["ohr_glitches"],
            "dips": res["dips"],
            "series": res["series"],
        }
        args.export_viz.parent.mkdir(parents=True, exist_ok=True)
        args.export_viz.write_text(json.dumps(viz, separators=(",", ":")), encoding="utf-8")
        print(f"\nExported viz JSON to {args.export_viz}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
