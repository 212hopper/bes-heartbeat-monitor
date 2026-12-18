import asyncio
import logging
import time
from datetime import timedelta
from typing import Any, Optional

from . import db
from .alerts import send_alert
from .config import settings
from .status import compute_status

log = logging.getLogger("heartbeat.checker")


async def tcp_check(host: str, port: int) -> tuple[bool, Optional[float], str]:
    start = time.perf_counter()
    try:
        _, writer = await asyncio.wait_for(
            asyncio.open_connection(host, port), timeout=settings.ping_timeout_seconds
        )
    except asyncio.TimeoutError:
        return False, None, f"Timeout after {settings.ping_timeout_seconds}s"
    except ConnectionRefusedError:
        return False, None, "Connection refused"
    except OSError as exc:
        return False, None, exc.strerror or str(exc) or exc.__class__.__name__
    latency_ms = round((time.perf_counter() - start) * 1000, 1)
    writer.close()
    try:
        await writer.wait_closed()
    except OSError:
        pass
    return True, latency_ms, f"OK ({latency_ms} ms)"


async def check_ping_tool(tool: dict[str, Any]) -> None:
    ok, latency, message = await tcp_check(tool["target_host"], tool["target_port"])
    db.record_ping_result(tool["name"], ok, latency, message)


async def evaluate_tool(name: str) -> None:
    tool = db.get_tool(name)
    if tool is None:
        return
    status = compute_status(tool)
    previous = tool["last_alert_state"]
    if tool["type"] == "ping":
        label = f"{tool['target_host']}:{tool['target_port']}"
    else:
        label = tool.get("source_ip") or ""

    if status == "red" and previous != "red":
        down_utc = db.to_iso(db.utc_now())
        db.set_alert_state(name, "red", down_utc=down_utc)
        if tool["type"] == "ping":
            detail = f"{tool['consecutive_failures']} consecutive failed checks. Last error: {tool['message']}"
        else:
            detail = (
                f"Last heartbeat {_friendly(tool['received_utc'], with_ago=True)}. "
                f"Next was expected by {_friendly(tool['next_expected_utc'])} ({settings.grace_minutes} min grace)."
            )
        message_id = await send_alert(tool, "red", detail, label)
        if message_id:
            db.set_alert_message_id(name, message_id)
    elif status == "green" and previous == "red":
        db.set_alert_state(name, None)
        if tool["type"] == "ping":
            detail = f"Reachable again. {tool['message']}"
        else:
            detail = f"Heartbeat received {_friendly(tool['received_utc'])}."
        down_since = db.from_iso(tool.get("alert_down_utc"))
        if down_since:
            detail += f" Down alert was raised {_friendly(tool['alert_down_utc'], with_ago=True)}."
        await send_alert(tool, "recovered", detail, label, reply_to=tool.get("alert_message_id"))


def _friendly(iso: Optional[str], with_ago: bool = False) -> str:
    dt = db.from_iso(iso)
    if dt is None:
        return "never"
    now = db.utc_now()
    text = f"{dt:%H:%M} UTC" if dt.date() == now.date() else f"{dt.day} {dt:%b %H:%M} UTC"
    if with_ago:
        text += f" ({_duration(now - dt)} ago)"
    return text


def _duration(delta: timedelta) -> str:
    minutes = int(delta.total_seconds() // 60)
    if minutes < 1:
        return "under 1m"
    if minutes < 60:
        return f"{minutes}m"
    hours, minutes = divmod(minutes, 60)
    if hours < 24:
        return f"{hours}h {minutes}m"
    days, hours = divmod(hours, 24)
    return f"{days}d {hours}h"


async def check_and_evaluate_ping(name: str) -> None:
    tool = db.get_tool(name)
    if tool is None or tool["type"] != "ping":
        return
    await check_ping_tool(tool)
    await evaluate_tool(name)


async def run_cycle() -> None:
    pings = db.list_ping_tools()
    if pings:
        results = await asyncio.gather(*(check_ping_tool(t) for t in pings), return_exceptions=True)
        for tool, result in zip(pings, results):
            if isinstance(result, Exception):
                log.warning("Ping check for %s failed unexpectedly: %s", tool["name"], result)

    for tool in db.list_tools():
        await evaluate_tool(tool["name"])


async def run_forever() -> None:
    log.info("Checker started (interval %ss)", settings.check_interval_seconds)
    while True:
        try:
            await run_cycle()
        except asyncio.CancelledError:
            raise
        except Exception:
            log.exception("Checker cycle failed")
        await asyncio.sleep(settings.check_interval_seconds)
