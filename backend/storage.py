"""Shared paths, thread-safe JSON persistence, and default athlete plan configuration."""

from __future__ import annotations

import copy
import json
import os
import shutil
import sys
import tempfile
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable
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

# Re-entrant lock guarding every read-modify-write of the JSON data files.
# ThreadingHTTPServer serves requests concurrently, so all mutations must go through it.
DATA_LOCK = threading.RLock()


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

DEFAULT_LOCAL_STATE = {"overrides": {}, "custom": [], "deleted": []}


def _log(msg: str) -> None:
    try:
        sys.stderr.write(f"[storage] {msg}\n")
        sys.stderr.flush()
    except OSError:
        pass


def read_json(path: Path, default):
    """Read JSON, returning a deep copy of `default` when missing.

    A corrupt file is backed up (never silently discarded) so a later write
    cannot wipe user data that merely failed to parse.
    """
    if not path.exists():
        return copy.deepcopy(default)
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:
        backup = path.with_name(f"{path.name}.corrupt-{datetime.now().strftime('%Y%m%d%H%M%S')}")
        try:
            shutil.copy2(path, backup)
            _log(f"Corrupt JSON in {path.name} ({exc}); backed up to {backup.name}")
        except OSError:
            _log(f"Corrupt JSON in {path.name} ({exc}); backup failed")
        return copy.deepcopy(default)


def write_json(path: Path, data, mode: int = 0o644) -> None:
    """Atomically write JSON using a unique temp file + fsync + os.replace."""
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(data, indent=2, ensure_ascii=False) + "\n"
    with DATA_LOCK:
        fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(payload)
                fh.flush()
                os.fsync(fh.fileno())
            os.chmod(tmp_name, mode)
            os.replace(tmp_name, path)
        except BaseException:
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
            raise


def update_json(path: Path, default, mutator: Callable[[Any], Any], mode: int = 0o644):
    """Locked read-modify-write. `mutator` receives the current data and returns the new data."""
    with DATA_LOCK:
        current = read_json(path, default)
        new_data = mutator(current)
        if new_data is None:
            new_data = current
        write_json(path, new_data, mode=mode)
        return new_data


def read_plan() -> dict:
    """Read plan.json, always returning a dict (falls back to DEFAULT_PLAN on bad content)."""
    plan = read_json(PLAN_FILE, DEFAULT_PLAN)
    return plan if isinstance(plan, dict) else copy.deepcopy(DEFAULT_PLAN)


def read_local_state() -> dict:
    """Read workouts.json overrides/custom/deleted, always returning a well-formed dict."""
    state = read_json(LOCAL_WORKOUTS, DEFAULT_LOCAL_STATE)
    if not isinstance(state, dict):
        state = copy.deepcopy(DEFAULT_LOCAL_STATE)
    if not isinstance(state.get("overrides"), dict):
        state["overrides"] = {}
    if not isinstance(state.get("custom"), list):
        state["custom"] = []
    if not isinstance(state.get("deleted"), list):
        state["deleted"] = []
    return state
