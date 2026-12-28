#!/usr/bin/env python3
"""
RunLab Tracker HTTP Server
Thin stdlib ThreadingHTTPServer routing to modular backend/ services and serving static/ ES modules.
Binds to 0.0.0.0 for LAN / Tailscale access.
"""

from __future__ import annotations

import json
import mimetypes
import os
import socket
import sys
import traceback
from datetime import datetime
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlencode, urlparse

BASE_DIR = Path(__file__).resolve().parent
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))

import google_health  # type: ignore
from backend.analytics import compute_analytics, delete_local_workout, get_merged_workouts, patch_local_workout
from backend.career import compute_career_archive
from backend.storage import (
    GH_CLIENT_FILE,
    GH_TOKEN_FILE,
    PLAN_FILE,
    STATIC_DIR,
    read_plan,
    write_json,
)
from backend.sync_service import (
    SyncInProgressError,
    backfill_career_archive,
    backfill_mobility,
    backfill_weather,
    get_or_fetch_cadence,
    sync_google_health,
)
from backend.handoff import consume_tcx_handoff, create_tcx_handoff
from backend.telemetry import get_or_fetch_archive_telemetry, get_raw_tcx, get_telemetry
from backend.treadmills import get_treadmills_payload, save_treadmills_payload
from backend.validation import sanitize_plan


MAX_BODY_BYTES = 2 * 1024 * 1024  # 2 MiB cap for JSON request bodies


class WorkoutHandler(BaseHTTPRequestHandler):
    def log_message(self, fmt: str, *args) -> None:
        try:
            sys.stderr.write(f"[{datetime.now().strftime('%H:%M:%S')}] {self.address_string()} {fmt % args}\n")
            sys.stderr.flush()
        except OSError:
            pass

    def _send_security_headers(self) -> None:
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")

    def _check_same_origin(self) -> bool:
        """Block cross-site browser CSRF on mutating requests while allowing same-origin LAN/Tailscale."""
        sfs = (self.headers.get("Sec-Fetch-Site") or "").strip().lower()
        if sfs and sfs not in ("same-origin", "none"):
            self.send_json({"error": "Cross-site request blocked"}, status=403)
            return False
        origin = (self.headers.get("Origin") or "").strip()
        if origin:
            host = (self.headers.get("Host") or "").strip().lower()
            orig_netloc = urlparse(origin).netloc.lower()
            if not host or orig_netloc != host:
                self.send_json({"error": "Origin mismatch"}, status=403)
                return False
        return True

    def send_json(self, payload, status: int = 200) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self._send_security_headers()
        self.end_headers()
        self.wfile.write(raw)

    def send_redirect(self, location: str) -> None:
        self.send_response(302)
        self.send_header("Location", location)
        self._send_security_headers()
        self.end_headers()

    def read_json_body(self) -> dict:
        length = int(self.headers.get("Content-Length", "0"))
        if length < 0 or length > MAX_BODY_BYTES:
            raise OverflowError(f"Request body exceeds {MAX_BODY_BYTES} bytes")
        raw = self.rfile.read(length) if length > 0 else b"{}"
        return json.loads(raw.decode("utf-8"))

    def _read_json_or_send_error(self) -> dict | None:
        try:
            return self.read_json_body()
        except OverflowError as exc:
            self.send_json({"error": str(exc)}, status=413)
            return None
        except Exception as exc:
            self.send_json({"error": f"Invalid JSON: {exc}"}, status=400)
            return None

    def _send_xml_response(self, raw_bytes: bytes, filename: str, cors_origin: str | None = None) -> None:
        safe_fname = "".join(c if c.isalnum() or c in "._-" else "_" for c in (filename or "activity.tcx")) or "activity.tcx"
        self.send_response(200)
        self.send_header("Content-Type", "application/xml; charset=utf-8")
        self.send_header("Content-Disposition", f'inline; filename="{safe_fname}"')
        self.send_header("Content-Length", str(len(raw_bytes)))
        self.send_header("Cache-Control", "no-store")
        if cors_origin:
            self.send_header("Access-Control-Allow-Origin", cors_origin)
            self.send_header("Access-Control-Expose-Headers", "Content-Disposition")
            self.send_header("Vary", "Origin")
        self._send_security_headers()
        self.end_headers()
        self.wfile.write(raw_bytes)

    def do_OPTIONS(self) -> None:
        path = urlparse(self.path).path
        if path.startswith("/api/telemetry/handoff/"):
            origin = (self.headers.get("Origin") or "").strip()
            self.send_response(204)
            if origin:
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
                self.send_header("Access-Control-Allow-Headers", "Content-Type")
                self.send_header("Access-Control-Max-Age", "120")
                self.send_header("Vary", "Origin")
            self._send_security_headers()
            self.end_headers()
            return
        self.send_error(HTTPStatus.METHOD_NOT_ALLOWED)

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)

        if path == "/api/health":
            self.send_json({"ok": True, "time": datetime.now().isoformat()})
            return

        if path == "/api/workouts":
            self.send_json({"workouts": get_merged_workouts()})
            return

        if path == "/api/telemetry":
            data = get_telemetry(qs.get("start_time", [""])[0], qs.get("date", [""])[0], qs.get("type", [""])[0])
            if data is None:
                self.send_json({"error": "No TCX/GPX telemetry found for this workout."}, status=404)
            else:
                self.send_json(data)
            return

        if path == "/api/telemetry/tcx":
            res = get_raw_tcx(qs.get("start_time", [""])[0], qs.get("date", [""])[0], qs.get("type", [""])[0])
            if res is None:
                self.send_json({"error": "No TCX/GPX file found for this workout."}, status=404)
                return
            raw_bytes, fname = res
            self._send_xml_response(raw_bytes, fname)
            return

        if path.startswith("/api/telemetry/handoff/"):
            token = path[len("/api/telemetry/handoff/"):]
            req_origin = self.headers.get("Origin") or ""
            raw_bytes, fname, origin_or_err, status = consume_tcx_handoff(token, req_origin)
            if raw_bytes is None:
                self.send_json({"error": origin_or_err}, status=status)
                return
            self._send_xml_response(raw_bytes, fname or "activity.tcx", cors_origin=origin_or_err)
            return

        if path == "/api/plan":
            plan = read_plan()
            if not PLAN_FILE.exists():
                write_json(PLAN_FILE, plan)
            self.send_json(plan)
            return

        if path == "/api/treadmills":
            self.send_json(get_treadmills_payload())
            return

        if path == "/api/analytics":
            self.send_json(compute_analytics())
            return

        if path == "/api/career":
            self.send_json(compute_career_archive())
            return

        if path == "/api/archive/telemetry":
            gh_name = qs.get("gh_name", [""])[0]
            st = qs.get("start_time", [""])[0]
            sport = qs.get("sport", [""])[0]
            if not gh_name and not st:
                self.send_json({"error": "Missing gh_name or start_time"}, status=400)
                return
            try:
                data, err = get_or_fetch_archive_telemetry(gh_name, st, sport)
                if data is None:
                    self.send_json({"error": err or "Not found"}, status=404)
                else:
                    self.send_json(data)
            except Exception as exc:
                self.send_json({"error": f"On-demand TCX fetch failed: {exc}"}, status=500)
            return

        if path == "/api/cadence":
            st = qs.get("start_time", [""])[0]
            if not st:
                self.send_json({"error": "Missing start_time"}, status=400)
                return
            try:
                dur_s = max(0.0, float(qs.get("duration_s", ["0"])[0] or 0))
            except ValueError:
                self.send_json({"error": "duration_s must be a number"}, status=400)
                return
            try:
                self.send_json(get_or_fetch_cadence(st, dur_s))
            except Exception as exc:
                self.send_json({"series": [], "summary": {}, "error": str(exc)})
            return

        if path == "/api/google-health/status":
            self.send_json(google_health.get_status(GH_CLIENT_FILE, GH_TOKEN_FILE))
            return

        if path == "/api/google-health/connect":
            try:
                self.send_redirect(google_health.build_auth_url(GH_CLIENT_FILE))
            except Exception as exc:
                self.send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/google-health/callback":
            err = qs.get("error", [""])[0]
            if err:
                self.send_redirect(f"/?{urlencode({'gh_error': err})}")
                return
            try:
                google_health.exchange_code(GH_CLIENT_FILE, GH_TOKEN_FILE, qs.get("code", [""])[0], qs.get("state", [""])[0])
                self.send_redirect("/?gh_connected=1")
            except Exception as exc:
                self.send_redirect(f"/?{urlencode({'gh_error': str(exc)})}")
            return

        self._serve_static(path)

    def _serve_static(self, path: str) -> None:
        rel = "index.html" if path in ("/", "") else path.lstrip("/")
        static_root = STATIC_DIR.resolve()
        file_path = (static_root / rel).resolve()
        if not file_path.is_relative_to(static_root) or not file_path.is_file():
            self.send_error(HTTPStatus.NOT_FOUND, "Not found")
            return

        if file_path.suffix == ".js":
            ctype = "application/javascript; charset=utf-8"
        elif file_path.suffix == ".webmanifest":
            ctype = "application/manifest+json; charset=utf-8"
        else:
            guess, _ = mimetypes.guess_type(str(file_path))
            ctype = f"{guess}; charset=utf-8" if (guess or "").startswith("text/") else (guess or "application/octet-stream")

        data = file_path.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        if rel == "sw.js":
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Service-Worker-Allowed", "/")
        else:
            self.send_header("Cache-Control", "no-store")
        self._send_security_headers()
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self) -> None:
        if not self._check_same_origin():
            return
        path = urlparse(self.path).path
        body = self._read_json_or_send_error()
        if body is None:
            return
        if not isinstance(body, dict):
            self.send_json({"error": "Request body must be a JSON object"}, status=400)
            return

        if path == "/api/plan":
            try:
                plan = sanitize_plan(body)
            except ValueError as exc:
                self.send_json({"error": str(exc)}, status=400)
                return
            write_json(PLAN_FILE, plan)
            self.send_json({"ok": True, "plan": plan})
            return

        if path == "/api/treadmills":
            try:
                saved = save_treadmills_payload(body)
                self.send_json({"ok": True, **saved})
            except ValueError as exc:
                self.send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/telemetry/handoff":
            try:
                res = create_tcx_handoff(
                    str(body.get("start_time") or ""),
                    str(body.get("date") or ""),
                    str(body.get("type") or ""),
                    str(body.get("target_origin") or ""),
                )
                if res is None:
                    self.send_json({"error": "No TCX/GPX file found for this workout."}, status=404)
                else:
                    self.send_json({"ok": True, **res})
            except ValueError as exc:
                self.send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/google-health/credentials":
            try:
                raw_cred = body.get("credentials") if "credentials" in body else body
                res = google_health.save_client_credentials(GH_CLIENT_FILE, raw_cred)
                self.send_json(res)
            except Exception as exc:
                self.send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/google-health/disconnect":
            google_health.disconnect(GH_TOKEN_FILE)
            self.send_json({"ok": True})
            return

        if path == "/api/google-health/backfill-career":
            try:
                self.send_json(backfill_career_archive())
            except SyncInProgressError as exc:
                self.send_json({"error": str(exc)}, status=409)
            except Exception as exc:
                traceback.print_exc()
                self.send_json({"error": str(exc)}, status=500)
            return

        if path == "/api/weather/backfill":
            try:
                self.send_json(backfill_weather())
            except SyncInProgressError as exc:
                self.send_json({"error": str(exc)}, status=409)
            except Exception as exc:
                self.send_json({"error": str(exc)}, status=500)
            return

        if path == "/api/mobility/backfill":
            try:
                self.send_json(backfill_mobility(days=int(body.get("days") or 120)))
            except SyncInProgressError as exc:
                self.send_json({"error": str(exc)}, status=409)
            except Exception as exc:
                self.send_json({"error": str(exc)}, status=500)
            return

        if path == "/api/google-health/sync":
            try:
                self.send_json(sync_google_health(days=int(body.get("days") or 30)))
            except SyncInProgressError as exc:
                self.send_json({"error": str(exc)}, status=409)
            except Exception as exc:
                traceback.print_exc()
                self.send_json({"error": str(exc)}, status=500)
            return

        self.send_json({"error": "Unknown endpoint"}, status=404)

    def do_PATCH(self) -> None:
        if not self._check_same_origin():
            return
        if urlparse(self.path).path != "/api/workout":
            self.send_json({"error": "Unknown endpoint"}, status=404)
            return
        body = self._read_json_or_send_error()
        if body is None:
            return
        try:
            self.send_json({"ok": True, "override": patch_local_workout(body)})
        except ValueError as exc:
            self.send_json({"error": str(exc)}, status=400)

    def do_DELETE(self) -> None:
        if not self._check_same_origin():
            return
        parsed = urlparse(self.path)
        if parsed.path != "/api/workout":
            self.send_json({"error": "Unknown endpoint"}, status=404)
            return
        st = parse_qs(parsed.query).get("start_time", [""])[0]
        try:
            delete_local_workout(st)
            self.send_json({"ok": True})
        except ValueError as exc:
            self.send_json({"error": str(exc)}, status=400)


class DualStackHTTPServer(ThreadingHTTPServer):
    """ThreadingHTTPServer that binds dual-stack IPv6+IPv4 (:: with IPV6_V6ONLY=0)
    when binding to wildcard hosts so rootless Podman/pasta IPv6 localhost (::1) works."""

    allow_reuse_address = True

    def __init__(self, server_address, RequestHandlerClass, bind_and_activate: bool = True):
        host, port = server_address
        if host in ("0.0.0.0", "::", "") and socket.has_ipv6:
            try:
                self.address_family = socket.AF_INET6
                super().__init__(("::", port), RequestHandlerClass, bind_and_activate=False)
                self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
                if bind_and_activate:
                    self.server_bind()
                    self.server_activate()
                return
            except OSError:
                if getattr(self, "socket", None):
                    try:
                        self.socket.close()
                    except OSError:
                        pass
                self.address_family = socket.AF_INET
        super().__init__(server_address, RequestHandlerClass, bind_and_activate=bind_and_activate)


def main() -> None:
    import signal
    import threading
    if hasattr(signal, "SIGPIPE"):
        signal.signal(signal.SIGPIPE, signal.SIG_IGN)
    host = os.environ.get("HOST", "0.0.0.0")
    port = int(os.environ.get("PORT", "8765"))
    server = DualStackHTTPServer((host, port), WorkoutHandler)

    def _handle_sigterm(_signum, _frame) -> None:
        threading.Thread(target=server.shutdown, daemon=True).start()

    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, _handle_sigterm)

    try:
        print(f"RunLab Tracker running at http://{host}:{port}", flush=True)
    except OSError:
        pass
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
