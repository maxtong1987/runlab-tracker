"""Google Health daily biometrics (RHR, HRV, VO2max, Resp, SpO2, Skin Temp, Sleep) and Readiness scoring."""

from __future__ import annotations

import math
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta

from backend.gh_auth import _fmt_proto_date, _paginate_datatype, _parse_sleep_dt


def _parse_dur_min(val) -> float | None:
    if val is None:
        return None
    if isinstance(val, (int, float)):
        return float(val)
    s = str(val).strip()
    if not s:
        return None
    try:
        return float(s[:-1]) / 60.0 if s.endswith("s") else float(s)
    except Exception:
        return None


def _norm_stage_name(raw: str | None) -> str:
    s = str(raw or "").upper()
    if "DEEP" in s:
        return "deep"
    if "REM" in s:
        return "rem"
    if "LIGHT" in s:
        return "light"
    if "AWAKE" in s or "WAKE" in s or "RESTLESS" in s:
        return "awake"
    if "ASLEEP" in s:
        return "light"
    return ""


def _fmt_hm(mins: int | float | None) -> str:
    if mins is None:
        return "—"
    m = int(round(mins))
    return f"{m // 60}h {m % 60:02d}m"


def fetch_sleep_sessions(access_token: str, days: int = 60) -> dict[str, dict]:
    """Fetch sleep sessions from Google Health API v4 and aggregate by wake-up local date."""
    cutoff = (datetime.now() - timedelta(days=days)).strftime("%Y-%m-%d")
    dps = _paginate_datatype(access_token, "sleep", limit=days + 30)
    sessions_by_date: dict[str, list[dict]] = {}

    for dp in dps:
        body = dp.get("sleep") or dp
        interval = body.get("interval") or {}
        st_dt = _parse_sleep_dt(
            interval.get("startTime") or interval.get("civilStartTime") or body.get("startTime"),
            interval.get("startUtcOffset") or interval.get("startOffset") or interval.get("utcOffset"),
        )
        en_dt = _parse_sleep_dt(
            interval.get("endTime") or interval.get("civilEndTime") or body.get("endTime"),
            interval.get("endUtcOffset") or interval.get("endOffset") or interval.get("startUtcOffset") or interval.get("startOffset") or interval.get("utcOffset"),
        )
        if not en_dt:
            continue
        ds = en_dt.strftime("%Y-%m-%d")
        if ds < cutoff:
            continue

        dur_span_min = max(0.0, (en_dt - st_dt).total_seconds() / 60.0) if st_dt else 0.0
        summary = body.get("summary") or {}

        stage_mins = {"deep": 0.0, "rem": 0.0, "light": 0.0, "awake": 0.0}
        for seg in body.get("stages") or body.get("sleepStages") or []:
            st_name = _norm_stage_name(seg.get("type") or seg.get("stageType") or seg.get("stage"))
            if not st_name:
                continue
            seg_min = _parse_dur_min(seg.get("duration") or seg.get("minutes"))
            if seg_min is None:
                seg_iv = seg.get("interval") or seg
                s0 = _parse_sleep_dt(seg_iv.get("startTime") or seg_iv.get("civilStartTime"))
                s1 = _parse_sleep_dt(seg_iv.get("endTime") or seg_iv.get("civilEndTime"))
                if s0 and s1 and s1 > s0:
                    seg_min = (s1 - s0).total_seconds() / 60.0
            if seg_min and seg_min > 0:
                stage_mins[st_name] += seg_min

        if sum(stage_mins.values()) < 1.0:
            ss = summary.get("stagesSummary") or summary.get("stageSummaries")
            if isinstance(ss, list):
                for entry in ss:
                    st_name = _norm_stage_name(entry.get("type") or entry.get("stageType") or entry.get("stage"))
                    m = _parse_dur_min(entry.get("minutes") or entry.get("totalMinutes") or entry.get("duration"))
                    if st_name and m and m > 0:
                        stage_mins[st_name] += m
            elif isinstance(ss, dict):
                for k, v in ss.items():
                    st_name = _norm_stage_name(k)
                    m = _parse_dur_min(v.get("minutes") if isinstance(v, dict) else v)
                    if st_name and m and m > 0:
                        stage_mins[st_name] += m

        asleep_from_stages = stage_mins["deep"] + stage_mins["rem"] + stage_mins["light"]
        minutes_asleep = _parse_dur_min(summary.get("minutesAsleep"))
        if minutes_asleep is None or minutes_asleep <= 0:
            minutes_asleep = asleep_from_stages if asleep_from_stages > 0 else dur_span_min

        minutes_awake = _parse_dur_min(summary.get("minutesAwake"))
        if minutes_awake is None:
            minutes_awake = stage_mins["awake"] if stage_mins["awake"] > 0 else max(0.0, dur_span_min - minutes_asleep)

        minutes_in_bed = _parse_dur_min(summary.get("minutesInSleepPeriod") or summary.get("minutesInBed"))
        if minutes_in_bed is None or minutes_in_bed <= 0:
            minutes_in_bed = dur_span_min if dur_span_min > 0 else (minutes_asleep + minutes_awake)

        if minutes_asleep < 15:
            continue

        meta = body.get("metadata") or {}
        is_main = bool(body.get("isMainSleep") or meta.get("mainSleep") or meta.get("main") or meta.get("isMainSleep"))
        sessions_by_date.setdefault(ds, []).append({
            "is_main": is_main,
            "sleep_type": str(body.get("type") or body.get("sleepType") or ("STAGES" if (stage_mins["deep"] or stage_mins["rem"]) else "CLASSIC")),
            "bedtime": st_dt.strftime("%H:%M") if st_dt else None,
            "waketime": en_dt.strftime("%H:%M"),
            "sleep_min": round(minutes_asleep),
            "awake_min": round(minutes_awake),
            "time_in_bed_min": round(minutes_in_bed),
            "deep_min": round(stage_mins["deep"]) if stage_mins["deep"] > 0 else 0,
            "rem_min": round(stage_mins["rem"]) if stage_mins["rem"] > 0 else 0,
            "light_min": round(stage_mins["light"]) if stage_mins["light"] > 0 else 0,
        })

    out: dict[str, dict] = {}
    for ds, sess_list in sessions_by_date.items():
        sess_list.sort(key=lambda s: (1 if s["is_main"] else 0, s["sleep_min"]), reverse=True)
        main = sess_list[0]
        total_asleep = sum(s["sleep_min"] for s in sess_list)
        total_awake = sum(s["awake_min"] for s in sess_list)
        total_in_bed = sum(s["time_in_bed_min"] for s in sess_list)
        total_deep = sum(s["deep_min"] for s in sess_list)
        total_rem = sum(s["rem_min"] for s in sess_list)
        total_light = sum(s["light_min"] for s in sess_list)
        nap_min = sum(s["sleep_min"] for s in sess_list[1:])

        has_stages = (total_deep + total_rem) > 0
        eff = round(min(100.0, (total_asleep / total_in_bed) * 100.0), 1) if total_in_bed > 0 else None
        restorative_pct = round(((total_deep + total_rem) / total_asleep) * 100.0, 1) if (has_stages and total_asleep > 0) else None

        row = {
            "sleep_min": total_asleep,
            "sleep_in_bed_min": total_in_bed,
            "sleep_awake_min": total_awake,
            "sleep_eff_pct": eff,
            "sleep_bedtime": main["bedtime"],
            "sleep_waketime": main["waketime"],
            "sleep_type": main["sleep_type"],
        }
        if has_stages:
            row["sleep_deep_min"] = total_deep
            row["sleep_rem_min"] = total_rem
            row["sleep_light_min"] = total_light
            row["sleep_restorative_pct"] = restorative_pct
        if nap_min > 0:
            row["sleep_nap_min"] = nap_min
        out[ds] = row
    return out


def fetch_daily_biometrics(access_token: str, days: int = 60) -> list[dict]:
    """Concurrently fetch RHR, HRV, VO2max, Resp Rate, SpO2, Skin Temp Δ, and Sleep sessions."""
    cutoff = (datetime.now() - timedelta(days=days)).strftime("%Y-%m-%d")
    lim = days + 10

    def _safe_pag(slug: str) -> list[dict]:
        try:
            return _paginate_datatype(access_token, slug, limit=lim)
        except Exception:
            return []

    def _safe_sleep() -> dict[str, dict]:
        try:
            return fetch_sleep_sessions(access_token, days=days)
        except Exception:
            return {}

    with ThreadPoolExecutor(max_workers=7) as pool:
        f_rhr = pool.submit(_safe_pag, "daily-resting-heart-rate")
        f_hrv = pool.submit(_safe_pag, "daily-heart-rate-variability")
        f_vo2 = pool.submit(_safe_pag, "daily-vo2-max")
        f_resp = pool.submit(_safe_pag, "daily-respiratory-rate")
        f_spo2 = pool.submit(_safe_pag, "daily-oxygen-saturation")
        f_temp = pool.submit(_safe_pag, "daily-sleep-temperature-derivations")
        f_sleep = pool.submit(_safe_sleep)

        rhr_dps = f_rhr.result()
        hrv_dps = f_hrv.result()
        vo2_dps = f_vo2.result()
        resp_dps = f_resp.result()
        spo2_dps = f_spo2.result()
        temp_dps = f_temp.result()
        sleep_by_date = f_sleep.result()

    by_date: dict[str, dict] = {}

    rhr_watch: dict[str, int] = {}
    rhr_other: dict[str, int] = {}
    for dp in rhr_dps:
        body = dp.get("dailyRestingHeartRate") or {}
        ds = _fmt_proto_date(body.get("date"))
        if ds and ds >= cutoff and body.get("beatsPerMinute") is not None:
            plat = str((dp.get("dataSource") or {}).get("platform") or "").upper()
            val = int(round(float(body["beatsPerMinute"])))
            if plat == "FITBIT":
                rhr_watch[ds] = val
            else:
                rhr_other[ds] = val
    for ds, val in {**rhr_other, **rhr_watch}.items():
        by_date.setdefault(ds, {"date": ds})["rhr"] = val

    for dp in hrv_dps:
        body = dp.get("dailyHeartRateVariability") or {}
        ds = _fmt_proto_date(body.get("date"))
        if not ds or ds < cutoff:
            continue
        row = by_date.setdefault(ds, {"date": ds})
        if body.get("averageHeartRateVariabilityMilliseconds") is not None:
            row["hrv_ms"] = round(float(body["averageHeartRateVariabilityMilliseconds"]), 1)
        if body.get("deepSleepRootMeanSquareOfSuccessiveDifferencesMilliseconds") is not None:
            row["deep_hrv_ms"] = round(float(body["deepSleepRootMeanSquareOfSuccessiveDifferencesMilliseconds"]), 1)
        if body.get("nonRemHeartRateBeatsPerMinute") is not None:
            row["sleep_hr"] = int(round(float(body["nonRemHeartRateBeatsPerMinute"])))

    for dp in vo2_dps:
        body = dp.get("dailyVo2Max") or {}
        ds = _fmt_proto_date(body.get("date"))
        if ds and ds >= cutoff and body.get("vo2Max") is not None:
            row = by_date.setdefault(ds, {"date": ds})
            row["vo2max"] = round(float(body["vo2Max"]), 1)
            if body.get("cardioFitnessLevel"):
                row["cardio_level"] = body["cardioFitnessLevel"]

    for dp in resp_dps:
        body = dp.get("dailyRespiratoryRate") or {}
        ds = _fmt_proto_date(body.get("date"))
        if ds and ds >= cutoff and body.get("breathsPerMinute") is not None:
            by_date.setdefault(ds, {"date": ds})["resp_rate"] = round(float(body["breathsPerMinute"]), 1)

    for dp in spo2_dps:
        body = dp.get("dailyOxygenSaturation") or {}
        ds = _fmt_proto_date(body.get("date"))
        if ds and ds >= cutoff and body.get("averagePercentage") is not None:
            by_date.setdefault(ds, {"date": ds})["spo2"] = round(float(body["averagePercentage"]), 1)

    for ds, srow in sleep_by_date.items():
        if ds >= cutoff:
            by_date.setdefault(ds, {"date": ds}).update(srow)

    for dp in temp_dps:
        body = dp.get("dailySleepTemperatureDerivations") or dp.get("dailySleepTemperatureDerivation") or {}
        ds = _fmt_proto_date(body.get("date"))
        if not ds or ds < cutoff:
            continue
        val = None
        if body.get("nightlyTemperatureCelsius") is not None and body.get("baselineTemperatureCelsius") is not None:
            val = float(body["nightlyTemperatureCelsius"]) - float(body["baselineTemperatureCelsius"])
        elif body.get("nightlyRelativeTemperature") is not None:
            val = float(body["nightlyRelativeTemperature"])
        elif body.get("relativeTemperatureCelsius") is not None:
            val = float(body["relativeTemperatureCelsius"])
        if val is not None and math.isfinite(val):
            by_date.setdefault(ds, {"date": ds})["skin_temp_delta_c"] = round(val, 2)

    return [by_date[k] for k in sorted(by_date.keys())]


def compute_readiness(biometrics: list[dict]) -> dict:
    """Compute a 0-100 daily readiness score comparing recent RHR, HRV & Sleep to 28-day baselines."""
    if not biometrics:
        return {"available": False, "score": None, "zone": "neutral", "summary": "Sync Google Health to load RHR & HRV readiness."}

    rhr_vals = [b["rhr"] for b in biometrics[-28:] if b.get("rhr") is not None]
    hrv_vals = [b["hrv_ms"] for b in biometrics[-28:] if b.get("hrv_ms") is not None]
    vo2_vals = [b["vo2max"] for b in biometrics[-28:] if b.get("vo2max") is not None]
    sleep_vals_28 = [b["sleep_min"] for b in biometrics[-28:] if b.get("sleep_min") is not None]
    sleep_vals_7 = [b["sleep_min"] for b in biometrics[-7:] if b.get("sleep_min") is not None]
    rest_vals_28 = [b["sleep_restorative_pct"] for b in biometrics[-28:] if b.get("sleep_restorative_pct") is not None]
    eff_vals_28 = [b["sleep_eff_pct"] for b in biometrics[-28:] if b.get("sleep_eff_pct") is not None]

    latest = biometrics[-1]
    latest_val = lambda k: next((b[k] for b in reversed(biometrics) if b.get(k) is not None), None)
    latest_rhr = latest_val("rhr")
    latest_hrv = latest_val("hrv_ms")
    latest_vo2 = latest_val("vo2max")
    latest_sleep_hr = latest_val("sleep_hr")
    latest_resp = latest_val("resp_rate")
    latest_spo2 = latest_val("spo2")
    latest_skin_temp = latest_val("skin_temp_delta_c")
    latest_sleep_row = next((b for b in reversed(biometrics) if b.get("sleep_min") is not None), None)

    def _stats(xs: list[float]) -> tuple[float | None, float]:
        if not xs:
            return None, 1.0
        m = sum(xs) / len(xs)
        sd = math.sqrt(sum((x - m) ** 2 for x in xs) / len(xs)) if len(xs) > 1 else 1.0
        return round(m, 1), max(sd, 1.0)

    rhr_m, rhr_sd = _stats(rhr_vals)
    hrv_m, hrv_sd = _stats(hrv_vals)
    sleep_m28 = round(sum(sleep_vals_28) / len(sleep_vals_28)) if sleep_vals_28 else None
    sleep_m7 = round(sum(sleep_vals_7) / len(sleep_vals_7)) if sleep_vals_7 else None
    rest_m28 = round(sum(rest_vals_28) / len(rest_vals_28), 1) if rest_vals_28 else None
    eff_m28 = round(sum(eff_vals_28) / len(eff_vals_28), 1) if eff_vals_28 else None

    score = 78.0
    notes: list[str] = []
    if latest_rhr is not None and rhr_m is not None:
        z_rhr = (rhr_m - latest_rhr) / max(rhr_sd, 1.5)
        score += max(-18.0, min(14.0, z_rhr * 8.0))
        diff = latest_rhr - rhr_m
        if diff <= -1.5:
            notes.append(f"RHR {latest_rhr} ({diff:+.1f} vs 28d avg {rhr_m}) — well recovered")
        elif diff >= 2.5:
            notes.append(f"RHR elevated ({latest_rhr} vs {rhr_m} avg)")
        else:
            notes.append(f"RHR {latest_rhr} (on baseline {rhr_m})")

    if latest_hrv is not None and hrv_m is not None:
        z_hrv = (latest_hrv - hrv_m) / max(hrv_sd, 4.0)
        score += max(-18.0, min(14.0, z_hrv * 9.0))
        diff_h = latest_hrv - hrv_m
        if diff_h >= 4.0:
            notes.append(f"HRV {latest_hrv}ms (+{diff_h:.0f}ms above avg)")
        elif diff_h <= -6.0:
            notes.append(f"HRV suppressed ({latest_hrv}ms vs {hrv_m}ms avg)")
        else:
            notes.append(f"HRV {latest_hrv}ms (baseline {hrv_m}ms)")

    if latest_sleep_row:
        sm = latest_sleep_row["sleep_min"]
        if sm < 360:
            score += max(-15.0, -10.0 - (360 - sm) * 0.08)
            notes.append(f"Short sleep {_fmt_hm(sm)}")
        elif sm < 420:
            score += -1.0 - (420 - sm) * 0.12
            notes.append(f"Sleep {_fmt_hm(sm)} (below 7h target)")
        elif sm <= 540:
            score += min(6.0, (sm - 420) * 0.07)
            rest_p = latest_sleep_row.get("sleep_restorative_pct")
            notes.append(f"Sleep {_fmt_hm(sm)}" + (f" ({rest_p:.0f}% Deep+REM)" if rest_p is not None else ""))
        else:
            score += 3.0
            notes.append(f"Sleep {_fmt_hm(sm)}")

    score_int = int(round(max(25, min(98, score))))
    zone = "green" if score_int >= 74 else ("amber" if score_int >= 58 else "red")
    cue = (
        "Green light for quality / threshold work" if zone == "green"
        else ("Moderate readiness — keep easy or trim intensity" if zone == "amber" else "Recovery priority — easy Z1 or rest")
    )

    sl = latest_sleep_row or {}
    return {
        "available": True,
        "date": latest["date"],
        "score": score_int,
        "zone": zone,
        "cue": cue,
        "summary": " · ".join(notes),
        "latest": {
            "rhr": latest_rhr,
            "hrv_ms": latest_hrv,
            "sleep_hr": latest_sleep_hr,
            "vo2max": latest_vo2,
            "resp_rate": latest_resp,
            "spo2": latest_spo2,
            "skin_temp_delta_c": latest_skin_temp,
            "sleep_date": sl.get("date"),
            "sleep_min": sl.get("sleep_min"),
            "sleep_in_bed_min": sl.get("sleep_in_bed_min"),
            "sleep_eff_pct": sl.get("sleep_eff_pct"),
            "sleep_deep_min": sl.get("sleep_deep_min"),
            "sleep_rem_min": sl.get("sleep_rem_min"),
            "sleep_light_min": sl.get("sleep_light_min"),
            "sleep_awake_min": sl.get("sleep_awake_min"),
            "sleep_restorative_pct": sl.get("sleep_restorative_pct"),
            "sleep_bedtime": sl.get("sleep_bedtime"),
            "sleep_waketime": sl.get("sleep_waketime"),
            "sleep_nap_min": sl.get("sleep_nap_min"),
        },
        "baseline_28d": {
            "rhr_mean": rhr_m,
            "hrv_mean": hrv_m,
            "vo2max_mean": round(sum(vo2_vals) / len(vo2_vals), 1) if vo2_vals else None,
            "sleep_mean_min": sleep_m28,
            "sleep_7d_mean_min": sleep_m7,
            "sleep_restorative_mean_pct": rest_m28,
            "sleep_eff_mean_pct": eff_m28,
        },
    }


def fetch_career_biometrics(access_token: str) -> dict:
    """Fetch full multi-year (2018-present) Watch RHR, Sleeping HR, HRV, Daily VO2max, and Weight,
    aggregated cleanly into quarterly & yearly series for the 8-Year Career Remodeling chart."""
    def _pull(slug: str, max_pts: int = 3200) -> list[dict]:
        try:
            return _paginate_datatype(access_token, slug, limit=max_pts)
        except Exception:
            return []

    with ThreadPoolExecutor(max_workers=4) as pool:
        f_rhr = pool.submit(_pull, "daily-resting-heart-rate", 3200)
        f_hrv = pool.submit(_pull, "daily-heart-rate-variability", 2600)
        f_vo2 = pool.submit(_pull, "daily-vo2-max", 3000)
        f_wt = pool.submit(_pull, "weight", 300)
        rhr_dps = f_rhr.result()
        hrv_dps = f_hrv.result()
        vo2_dps = f_vo2.result()
        wt_dps = f_wt.result()

    # Keep Watch/Fitbit RHR only (excludes 46-51 bpm Health Connect duplicates)
    rhr_watch: dict[str, float] = {}
    rhr_fallback: dict[str, float] = {}
    for dp in rhr_dps:
        b = dp.get("dailyRestingHeartRate") or {}
        ds = _fmt_proto_date(b.get("date"))
        v = b.get("beatsPerMinute")
        if not ds or v is None:
            continue
        plat = str((dp.get("dataSource") or {}).get("platform") or "").upper()
        if plat == "FITBIT":
            rhr_watch[ds] = float(v)
        else:
            rhr_fallback[ds] = float(v)
    rhr_daily = {**rhr_fallback, **rhr_watch}

    hrv_daily: dict[str, float] = {}
    sleep_hr_daily: dict[str, float] = {}
    for dp in hrv_dps:
        b = dp.get("dailyHeartRateVariability") or {}
        ds = _fmt_proto_date(b.get("date"))
        if not ds:
            continue
        v = b.get("averageHeartRateVariabilityMilliseconds")
        if v is not None and float(v) > 5:
            hrv_daily[ds] = float(v)
        shr = b.get("nonRemHeartRateBeatsPerMinute")
        if shr is not None and float(shr) > 30:
            sleep_hr_daily[ds] = float(shr)

    vo2_daily: dict[str, float] = {}
    for dp in vo2_dps:
        b = dp.get("dailyVo2Max") or {}
        ds = _fmt_proto_date(b.get("date"))
        v = b.get("vo2Max")
        if ds and v is not None:
            vo2_daily[ds] = float(v)

    weight_pts: list[dict] = []
    seen_wt: set[str] = set()
    for dp in wt_dps:
        w = dp.get("weight") or {}
        ts = ((w.get("sampleTime") or {}).get("physicalTime") or "")[:10]
        g = w.get("weightGrams")
        if ts and g is not None and ts not in seen_wt:
            seen_wt.add(ts)
            weight_pts.append({"date": ts, "kg": round(float(g) / 1000.0, 2)})
    weight_pts.sort(key=lambda x: x["date"])

    def _qtr(ds: str) -> str:
        return f"{ds[:4]}-Q{(int(ds[5:7]) - 1) // 3 + 1}"

    q_buckets: dict[str, dict[str, list[float]]] = {}
    y_buckets: dict[str, dict[str, list[float]]] = {}
    for metric_key, mapping in (
        ("rhr", rhr_daily),
        ("sleep_hr", sleep_hr_daily),
        ("hrv_ms", hrv_daily),
        ("vo2max", vo2_daily),
    ):
        for ds, val in mapping.items():
            q_buckets.setdefault(_qtr(ds), {}).setdefault(metric_key, []).append(val)
            y_buckets.setdefault(ds[:4], {}).setdefault(metric_key, []).append(val)

    def _agg(bucket_map: dict, label_key: str) -> list[dict]:
        rows = []
        for k in sorted(bucket_map.keys()):
            row: dict = {label_key: k}
            for mk in ("rhr", "sleep_hr", "hrv_ms", "vo2max"):
                xs = bucket_map[k].get(mk) or []
                if xs:
                    row[mk] = round(sum(xs) / len(xs), 1)
                    row[f"{mk}_n"] = len(xs)
            rows.append(row)
        return rows

    quarterly = _agg(q_buckets, "quarter")
    yearly = _agg(y_buckets, "year")

    def _delta(mk: str) -> dict | None:
        valid = [r for r in yearly if r.get(mk) is not None and (r.get(f"{mk}_n") or 0) >= 30]
        if len(valid) < 2:
            return None
        first, last = valid[0], valid[-1]
        return {
            "from_year": first["year"],
            "from_val": first[mk],
            "to_year": last["year"],
            "to_val": last[mk],
            "delta": round(last[mk] - first[mk], 1),
        }

    return {
        "updated_at": datetime.now().isoformat(),
        "counts": {
            "rhr_days": len(rhr_daily),
            "hrv_days": len(hrv_daily),
            "vo2_days": len(vo2_daily),
            "weight_entries": len(weight_pts),
        },
        "summary": {
            "sleep_hr": _delta("sleep_hr"),
            "rhr": _delta("rhr"),
            "vo2max": _delta("vo2max"),
            "hrv_ms": _delta("hrv_ms"),
            "weight": {
                "peak_kg": max((p["kg"] for p in weight_pts), default=None),
                "latest_kg": weight_pts[-1]["kg"] if weight_pts else None,
                "latest_date": weight_pts[-1]["date"] if weight_pts else None,
            } if weight_pts else None,
        },
        "quarterly": quarterly,
        "yearly": yearly,
        "weight": weight_pts,
    }
