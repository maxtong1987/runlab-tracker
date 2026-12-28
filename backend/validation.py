"""Request-body validation and type coercion for mutating API endpoints."""

from __future__ import annotations

import math
import re
from typing import Any

_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_TYPE_RE = re.compile(r"^[a-z][a-z0-9_]{0,39}$")
_MAX_TEXT = 4000


def _num(value: Any, field: str, lo: float, hi: float, *, integer: bool = False, allow_none: bool = False):
    if value is None or value == "":
        if allow_none:
            return None
        raise ValueError(f"'{field}' is required")
    if isinstance(value, bool):
        raise ValueError(f"'{field}' must be a number")
    try:
        num = float(value)
    except (TypeError, ValueError):
        raise ValueError(f"'{field}' must be a number") from None
    if not math.isfinite(num) or num < lo or num > hi:
        raise ValueError(f"'{field}' must be between {lo:g} and {hi:g}")
    return int(round(num)) if integer else num


def _text(value: Any, field: str, max_len: int = _MAX_TEXT) -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ValueError(f"'{field}' must be a string")
    if len(value) > max_len:
        raise ValueError(f"'{field}' is too long (max {max_len} chars)")
    return value


def require_dict(body: Any) -> dict:
    if not isinstance(body, dict):
        raise ValueError("Request body must be a JSON object")
    return body


def sanitize_plan(body: Any) -> dict:
    """Validate & coerce plan.json payloads. Unknown keys are preserved untouched."""
    plan = dict(require_dict(body))

    if "race_name" in plan:
        plan["race_name"] = _text(plan["race_name"], "race_name", 200)
    if "race_date" in plan:
        rd = _text(plan["race_date"], "race_date", 10).strip()
        if rd and not _DATE_RE.match(rd):
            raise ValueError("'race_date' must be YYYY-MM-DD")
        plan["race_date"] = rd
    if "target_time_sec" in plan:
        plan["target_time_sec"] = _num(plan["target_time_sec"], "target_time_sec", 600, 36000, integer=True)
    if "pr_time_sec" in plan:
        plan["pr_time_sec"] = _num(plan["pr_time_sec"], "pr_time_sec", 600, 36000, integer=True, allow_none=True)
    if "annual_km_goal" in plan:
        plan["annual_km_goal"] = _num(plan["annual_km_goal"], "annual_km_goal", 1, 50000)
    if "rhr" in plan:
        plan["rhr"] = _num(plan["rhr"], "rhr", 25, 120, integer=True)
    if "hrmax" in plan:
        plan["hrmax"] = _num(plan["hrmax"], "hrmax", 120, 230, integer=True, allow_none=True)
    if "age" in plan:
        plan["age"] = _num(plan["age"], "age", 10, 110, integer=True)
    if "sex" in plan:
        sex = _text(plan["sex"], "sex", 10).strip().lower() or "male"
        if sex not in ("male", "female"):
            raise ValueError("'sex' must be 'male' or 'female'")
        plan["sex"] = sex
    if "flyover_url" in plan:
        plan["flyover_url"] = _text(plan["flyover_url"], "flyover_url", 500).strip()

    items = plan.get("items", [])
    if not isinstance(items, list):
        raise ValueError("'items' must be a list")
    clean_items = []
    for idx, it in enumerate(items):
        if not isinstance(it, dict):
            raise ValueError(f"items[{idx}] must be an object")
        item = dict(it)
        item["id"] = _text(item.get("id"), f"items[{idx}].id", 80) or f"item-{idx}"
        for key in ("week", "day", "title", "linked_date"):
            if key in item:
                item[key] = _text(item[key], f"items[{idx}].{key}", 500)
        item["done"] = bool(item.get("done", False))
        clean_items.append(item)
    plan["items"] = clean_items
    return plan


ALLOWED_WORKOUT_PATCH_FIELDS = ("notes", "weather", "type", "distance_km", "avg_hr", "max_hr", "route_bearing")


def sanitize_workout_patch(body: Any) -> tuple[str, dict]:
    """Return (start_time, patch) with only allowed, correctly-typed fields."""
    data = require_dict(body)
    st = data.get("start_time")
    if not isinstance(st, str) or not st.strip():
        raise ValueError("Missing start_time")

    patch: dict[str, Any] = {}
    for key in ("notes", "weather", "route_bearing"):
        if key in data:
            patch[key] = _text(data[key], key)
    if "type" in data:
        wtype = _text(data["type"], "type", 40).strip()
        if not _TYPE_RE.match(wtype):
            raise ValueError("'type' must be a lowercase identifier (e.g. easy_aerobic)")
        patch["type"] = wtype
    if "distance_km" in data:
        patch["distance_km"] = _num(data["distance_km"], "distance_km", 0, 500, allow_none=True)
    if "avg_hr" in data:
        patch["avg_hr"] = _num(data["avg_hr"], "avg_hr", 30, 240, allow_none=True)
    if "max_hr" in data:
        patch["max_hr"] = _num(data["max_hr"], "max_hr", 30, 250, integer=True, allow_none=True)
    return st, patch


def sanitize_treadmill_points(points: Any, tm_name: str) -> list[dict]:
    if points is None:
        return []
    if not isinstance(points, list):
        raise ValueError(f"'{tm_name}.points' must be a list")
    clean = []
    for idx, p in enumerate(points):
        if not isinstance(p, dict):
            raise ValueError(f"{tm_name}.points[{idx}] must be an object")
        pt = dict(p)
        pt["tm"] = _num(pt.get("tm"), f"{tm_name}.points[{idx}].tm", 0.5, 30)
        pt["out"] = _num(pt.get("out"), f"{tm_name}.points[{idx}].out", 0.5, 30)
        if "hr" in pt:
            pt["hr"] = _num(pt.get("hr"), f"{tm_name}.points[{idx}].hr", 30, 240, allow_none=True)
        if "fit" in pt:
            pt["fit"] = bool(pt["fit"])
        for key in ("label", "shoe", "kind", "dur"):
            if key in pt:
                pt[key] = _text(pt[key], f"{tm_name}.points[{idx}].{key}", 200)
        clean.append(pt)
    return clean
