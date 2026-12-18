from datetime import datetime, timedelta
from typing import Any, Optional

from .config import settings
from .db import from_iso, to_iso, utc_now

STATUS_ORDER = {"red": 0, "amber": 1, "pending": 2, "green": 3}


def compute_status(tool: dict[str, Any], now: Optional[datetime] = None) -> str:
    now = now or utc_now()
    if tool["type"] == "ping":
        if not tool["last_check_utc"]:
            return "pending"
        failures = tool["consecutive_failures"] or 0
        if failures == 0:
            return "green"
        if failures >= settings.ping_fail_threshold:
            return "red"
        return "amber"

    expected = from_iso(tool["next_expected_utc"])
    if expected is None:
        return "pending"
    if now <= expected:
        return "green"
    if now <= expected + timedelta(minutes=settings.grace_minutes):
        return "amber"
    return "red"


def host_info(tool: dict[str, Any], names: dict[str, str]) -> tuple[Optional[str], Optional[str], str]:
    """Return (ip, friendly_name, display_label) for a tool."""
    if tool["type"] == "ping":
        ip = tool["target_host"]
        friendly = names.get(ip)
        return ip, friendly, f"{friendly or ip}:{tool['target_port']}"
    ip = tool.get("source_ip")
    friendly = names.get(ip) if ip else None
    return ip, friendly, friendly or ip or "-"


def link_url(tool: dict[str, Any]) -> Optional[str]:
    if tool["type"] != "ping":
        return None
    if tool.get("link_url"):
        return tool["link_url"]
    host = tool["target_host"]
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    port = tool["target_port"]
    if port == 443:
        return f"https://{host}"
    if port == 80:
        return f"http://{host}"
    return f"http://{host}:{port}"


def present(tool: dict[str, Any], names: dict[str, str], now: Optional[datetime] = None) -> dict[str, Any]:
    now = now or utc_now()
    ip, friendly, label = host_info(tool, names)
    status = compute_status(tool, now)
    next_expected = tool["next_expected_utc"]
    if tool["type"] == "ping" and tool["last_check_utc"]:
        next_expected = to_iso(from_iso(tool["last_check_utc"]) + timedelta(seconds=settings.check_interval_seconds))

    return {
        "name": tool["name"],
        "type": tool["type"],
        "status": status,
        "host": label,
        "host_ip": ip,
        "host_name": friendly,
        "target_host": tool["target_host"],
        "target_port": tool["target_port"],
        "link_url_override": tool.get("link_url"),
        "link_url": link_url(tool),
        "message": tool["message"],
        "last_seen_utc": tool["received_utc"],
        "reported_utc": tool["reported_utc"],
        "next_expected_utc": next_expected,
        "last_check_utc": tool["last_check_utc"],
        "last_latency_ms": tool["last_latency_ms"],
        "consecutive_failures": tool["consecutive_failures"],
        "created_utc": tool["created_utc"],
    }
