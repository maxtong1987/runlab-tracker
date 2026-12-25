"""Shared paths, JSON persistence, and default athlete plan configuration."""

from __future__ import annotations

import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.environ.get("RUNLAB_DATA_DIR", str(BASE_DIR / "data")))
TCX_DIR = DATA_DIR / "tcx"
STATIC_DIR = BASE_DIR / "static"
VENDOR_DIR = BASE_DIR / "vendor"

LOCAL_WORKOUTS = DATA_DIR / "workouts.json"
PLAN_FILE = DATA_DIR / "plan.json"
TREADMILLS_FILE = DATA_DIR / "treadmills.json"
BIOMETRICS_FILE = DATA_DIR / "biometrics.json"
WEATHER_CACHE_FILE = DATA_DIR / "weather_cache.json"
MOBILITY_CACHE_FILE = DATA_DIR / "mobility_cache.json"
CADENCE_CACHE_FILE = DATA_DIR / "cadence_cache.json"
RUN_VO2_CACHE_FILE = DATA_DIR / "run_vo2_cache.json"
CAREER_BIO_FILE = DATA_DIR / "career_biometrics.json"
ARCHIVE_META_FILE = DATA_DIR / "gh_archive_meta.json"
GH_CLIENT_FILE = DATA_DIR / "google_oauth_client.json"
GH_TOKEN_FILE = DATA_DIR / "google_health_tokens.json"

SKILL_DIR = Path(os.environ.get("RUNLAB_SKILL_DIR", str(Path.home() / ".gemini" / "config" / "skills" / "running-analysis")))
SKILL_HISTORY = SKILL_DIR / "data" / "history.json"
SKILL_SCRIPTS = SKILL_DIR / "scripts"

for _p in (str(BASE_DIR), str(VENDOR_DIR), str(SKILL_SCRIPTS)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

DATA_DIR.mkdir(parents=True, exist_ok=True)
TCX_DIR.mkdir(parents=True, exist_ok=True)
STATIC_DIR.mkdir(parents=True, exist_ok=True)

DEFAULT_RHR = 60


def get_local_tz():
    """Return configured TZ (IANA name) or system local timezone."""
    tz_name = os.environ.get("TZ", "").strip()
    if tz_name:
        try:
            return ZoneInfo(tz_name)
        except Exception:
            pass
    return datetime.now().astimezone().tzinfo or timezone.utc


DEFAULT_PLAN = {
    "race_name": "",
    "race_date": "",
    "target_time_sec": 6000,   # 1:40:00 default HM pace-planner anchor
    "pr_time_sec": None,
    "annual_km_goal": 1000,
    "rhr": DEFAULT_RHR,
    "age": 35,
    "sex": "male",
    "items": [],
}


def read_json(path: Path, default):
    if not path.exists():
        return default
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return default


def write_json(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    tmp.replace(path)
