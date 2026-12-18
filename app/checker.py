import asyncio
import logging
import time
from typing import Any, Optional

from . import db
from .alerts import send_alert
from .config import settings
from .status import compute_status, host_info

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
    label = host_info(tool, db.host_names())[2] if status in ("red", "green") else ""

    if status == "red" and previous != "red":
        db.set_alert_state(name, "red")
        if tool["type"] == "ping":
            detail = f"{tool['consecutive_failures']} consecutive failed checks. Last error: {tool['message']}"
        else:
            detail = f"No heartbeat since {tool['received_utc']} (expected by {tool['next_expected_utc']}, grace {settings.grace_minutes} min)"
        await send_alert(tool, "red", detail, label)
    elif status == "green" and previous == "red":
        db.set_alert_state(name, None)
        if tool["type"] == "ping":
            detail = f"Reachable again. {tool['message']}"
        else:
            detail = f"Heartbeat received at {tool['received_utc']}"
        await send_alert(tool, "recovered", detail, label)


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
