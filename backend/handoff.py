"""Ephemeral, origin-locked TCX handoff token store for cross-app PWA launches."""

from __future__ import annotations

import re
import secrets
import threading
import time
from urllib.parse import urlparse

from backend.telemetry import find_tcx_files, get_raw_tcx

_HANDOFF_LOCK = threading.Lock()
_HANDOFF_TOKENS: dict[str, dict] = {}
_HANDOFF_TTL_SECONDS = 120
_HANDOFF_MAX_USES = 3
_MAX_HANDOFF_TOKENS = 64
_SAFE_TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{16,64}$")


def _normalize_origin(raw: str) -> str:
    try:
        u = urlparse((raw or "").strip())
    except Exception:
        return ""
    if u.scheme not in ("http", "https") or not u.netloc:
        return ""
    return f"{u.scheme.lower()}://{u.netloc.lower()}"


def create_tcx_handoff(start_time: str, date_str: str, run_type: str, target_origin: str) -> dict | None:
    """Issue a short-lived, origin-locked handoff token for PWA link-capture launch."""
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
