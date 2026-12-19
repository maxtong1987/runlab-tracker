"""Google Health API v4 OAuth 2.0 authentication, token lifecycle, HTTP pagination, and time parsing."""

from __future__ import annotations

import json
import os
import secrets
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

from backend.storage import get_local_tz

SCOPES = [
    "https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly",
    "https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly",
    "https://www.googleapis.com/auth/googlehealth.location.readonly",
    "https://www.googleapis.com/auth/googlehealth.sleep.readonly",
]

API_BASE = "https://health.googleapis.com/v4"
GOOGLE_AUTH_URI = "https://accounts.google.com/o/oauth2/auth"
GOOGLE_TOKEN_URI = "https://oauth2.googleapis.com/token"
PENDING_STATES: dict[str, float] = {}
_PENDING_STATES_LOCK = threading.Lock()


def _load_client_config(client_file: Path) -> dict | None:
    if not client_file.exists():
        return None
    raw = json.loads(client_file.read_text(encoding="utf-8"))
    cfg = raw.get("web") or raw.get("installed")
    if not cfg or not cfg.get("client_id") or not cfg.get("client_secret"):
        return None
    return cfg


def save_client_credentials(client_file: Path, raw_payload) -> dict:
    """Validate and save Google OAuth 2.0 client JSON with chmod 600 permissions."""
    if isinstance(raw_payload, str):
        data = json.loads(raw_payload)
    elif isinstance(raw_payload, dict):
        data = raw_payload
    else:
        raise ValueError("Invalid credentials format; expected Google OAuth JSON.")
    cfg = data.get("web") or data.get("installed")
    if not isinstance(cfg, dict) or not cfg.get("client_id") or not cfg.get("client_secret"):
        raise ValueError("JSON must contain a 'web' or 'installed' object with client_id and client_secret.")
    client_file.parent.mkdir(parents=True, exist_ok=True)
    tmp = client_file.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    os.chmod(tmp, 0o600)
    tmp.replace(client_file)
    redirects = cfg.get("redirect_uris") or []
    return {"ok": True, "redirect_uri": redirects[0] if redirects else ""}


def _load_tokens(token_file: Path) -> dict | None:
    if not token_file.exists():
        return None
    try:
        return json.loads(token_file.read_text(encoding="utf-8"))
    except Exception:
        return None


def _save_tokens(token_file: Path, tokens: dict) -> None:
    token_file.parent.mkdir(parents=True, exist_ok=True)
    tmp = token_file.with_suffix(".tmp")
    tmp.write_text(json.dumps(tokens, indent=2) + "\n", encoding="utf-8")
    os.chmod(tmp, 0o600)
    tmp.replace(token_file)


def get_status(client_file: Path, token_file: Path) -> dict:
    cfg = _load_client_config(client_file)
    tok = _load_tokens(token_file)
    now = time.time()
    connected = bool(tok and (tok.get("refresh_token") or (tok.get("access_token") and tok.get("expires_at", 0) > now)))
    scope_str = str(tok.get("scope") or "") if tok else ""
    return {
        "configured": cfg is not None,
        "connected": connected,
        "has_refresh_token": bool(tok and tok.get("refresh_token")),
        "has_sleep_scope": "sleep" in scope_str,
        "expires_at": tok.get("expires_at") if tok else None,
        "last_sync": tok.get("last_sync") if tok else None,
        "latest_rhr": tok.get("latest_rhr") if tok else None,
        "redirect_uri": (cfg.get("redirect_uris") or ["http://localhost:8765/api/google-health/callback"])[0] if cfg else None,
    }


def build_auth_url(client_file: Path) -> str:
    cfg = _load_client_config(client_file)
    if not cfg:
        raise RuntimeError("Missing google_oauth_client.json in data/")
    state = secrets.token_urlsafe(24)
    now = time.time()
    with _PENDING_STATES_LOCK:
        for k in [k for k, t in PENDING_STATES.items() if now - t > 900]:
            PENDING_STATES.pop(k, None)
        PENDING_STATES[state] = now

    redirect_uri = (cfg.get("redirect_uris") or ["http://localhost:8765/api/google-health/callback"])[0]
    params = {
        "client_id": cfg["client_id"],
        "redirect_uri": redirect_uri,
        "response_type": "code",
        "scope": " ".join(SCOPES),
        "access_type": "offline",
        "prompt": "consent",
        "include_granted_scopes": "true",
        "state": state,
    }
    return f"{GOOGLE_AUTH_URI}?{urllib.parse.urlencode(params)}"


def exchange_code(client_file: Path, token_file: Path, code: str, state: str) -> dict:
    with _PENDING_STATES_LOCK:
        issued_at = PENDING_STATES.pop(state, None)
    if issued_at is None or (time.time() - issued_at) > 900:
        raise RuntimeError("Invalid or expired OAuth state. Please click Connect Google Health again.")

    cfg = _load_client_config(client_file)
    if not cfg:
        raise RuntimeError("Missing google_oauth_client.json")
    redirect_uri = (cfg.get("redirect_uris") or ["http://localhost:8765/api/google-health/callback"])[0]

    form = urllib.parse.urlencode({
        "code": code,
        "client_id": cfg["client_id"],
        "client_secret": cfg["client_secret"],
        "redirect_uri": redirect_uri,
        "grant_type": "authorization_code",
    }).encode("utf-8")

    req = urllib.request.Request(GOOGLE_TOKEN_URI, data=form, headers={"Content-Type": "application/x-www-form-urlencoded"})
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            tok = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"Token exchange failed ({e.code}): {detail}")

    existing = _load_tokens(token_file) or {}
    if not tok.get("refresh_token") and existing.get("refresh_token"):
        tok["refresh_token"] = existing["refresh_token"]
    tok["expires_at"] = time.time() + int(tok.get("expires_in", 3600)) - 60
    tok["connected_at"] = datetime.now().isoformat()
    _save_tokens(token_file, tok)
    return tok


def get_valid_access_token(client_file: Path, token_file: Path) -> str:
    tok = _load_tokens(token_file)
    if not tok:
        raise RuntimeError("Google Health is not connected yet.")
    if tok.get("access_token") and tok.get("expires_at", 0) > time.time():
        return tok["access_token"]

    refresh_token = tok.get("refresh_token")
    if not refresh_token:
        raise RuntimeError("Session expired and no refresh token stored. Please reconnect Google Health.")

    cfg = _load_client_config(client_file)
    if not cfg:
        raise RuntimeError("Missing google_oauth_client.json")
    form = urllib.parse.urlencode({
        "client_id": cfg["client_id"],
        "client_secret": cfg["client_secret"],
        "refresh_token": refresh_token,
        "grant_type": "refresh_token",
    }).encode("utf-8")
    req = urllib.request.Request(GOOGLE_TOKEN_URI, data=form, headers={"Content-Type": "application/x-www-form-urlencoded"})
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            fresh = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"Token refresh failed ({e.code}) — if >7 days in Testing mode, please reconnect: {detail}")

    tok["access_token"] = fresh["access_token"]
    tok["expires_at"] = time.time() + int(fresh.get("expires_in", 3600)) - 60
    if fresh.get("refresh_token"):
        tok["refresh_token"] = fresh["refresh_token"]
    _save_tokens(token_file, tok)
    return tok["access_token"]


def disconnect(token_file: Path) -> None:
    if token_file.exists():
        token_file.unlink()


def _api_get(access_token: str, url: str) -> bytes:
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {access_token}"})
    try:
        with urllib.request.urlopen(req, timeout=25) as resp:
            return resp.read()
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"Google Health API error {e.code} on {url}: {detail[:400]}")


def _paginate_datatype(access_token: str, slug: str, limit: int = 60) -> list[dict]:
    out: list[dict] = []
    page_token: str | None = None
    while len(out) < limit:
        params: dict[str, str] = {"pageSize": str(min(50, limit - len(out)))}
        if page_token:
            params["pageToken"] = page_token
        url = f"{API_BASE}/users/me/dataTypes/{slug}/dataPoints?{urllib.parse.urlencode(params)}"
        payload = json.loads(_api_get(access_token, url).decode("utf-8"))
        batch = payload.get("dataPoints") or []
        if not batch:
            break
        out.extend(batch)
        page_token = payload.get("nextPageToken")
        if not page_token:
            break
    return out


def _fmt_proto_date(d: dict | None) -> str | None:
    if not d or not d.get("year"):
        return None
    return f"{int(d['year']):04d}-{int(d['month']):02d}-{int(d['day']):02d}"


def _parse_offset_tz(offset_val):
    """Parse Google Health offset string ('28800s', '+08:00') into a timezone; defaults to local TZ."""
    default_tz = get_local_tz()
    if not offset_val:
        return default_tz
    s = str(offset_val).strip()
    try:
        if s.endswith("s"):
            return timezone(timedelta(seconds=int(float(s[:-1]))))
        if ":" in s:
            sign = -1 if s.startswith("-") else 1
            hh, mm = s.lstrip("+-").split(":")[:2]
            return timezone(timedelta(minutes=sign * (int(hh) * 60 + int(mm))))
    except Exception:
        pass
    return default_tz


def _parse_sleep_dt(ts_str: str | None, offset_val=None) -> datetime | None:
    if not ts_str:
        return None
    tz = _parse_offset_tz(offset_val)
    try:
        dt = datetime.fromisoformat(ts_str.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            return dt.replace(tzinfo=tz)
        return dt.astimezone(tz)
    except Exception:
        return None


def parse_start_epoch(start_str: str) -> float | None:
    if not start_str:
        return None
    try:
        dt = datetime.fromisoformat(start_str.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=get_local_tz())
        return dt.timestamp()
    except Exception:
        return None
