import os
import sqlite3
import threading
from datetime import datetime, timezone
from typing import Any, Optional

from .config import settings

_lock = threading.Lock()
_conn: Optional[sqlite3.Connection] = None

SCHEMA = """
CREATE TABLE IF NOT EXISTS tools (
    name                 TEXT PRIMARY KEY COLLATE NOCASE,
    type                 TEXT NOT NULL CHECK (type IN ('push', 'ping')),
    host                 TEXT,
    message              TEXT,
    reported_utc         TEXT,
    next_expected_utc    TEXT,
    received_utc         TEXT,
    target_host          TEXT,
    target_port          INTEGER,
    last_check_utc       TEXT,
    last_latency_ms      REAL,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    last_alert_state     TEXT,
    created_utc          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS hosts (
    ip                TEXT PRIMARY KEY,
    friendly_name     TEXT,
    first_seen_utc    TEXT NOT NULL,
    last_heartbeat_utc TEXT
);
"""

MIGRATIONS = {
    "tools": {"source_ip": "TEXT", "alert_message_id": "TEXT", "alert_down_utc": "TEXT", "link_url": "TEXT"},
}


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def to_iso(dt: Optional[datetime]) -> Optional[str]:
    if dt is None:
        return None
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def from_iso(value: Optional[str]) -> Optional[datetime]:
    if not value:
        return None
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def init_db() -> None:
    global _conn
    directory = os.path.dirname(settings.db_path)
    if directory:
        os.makedirs(directory, exist_ok=True)
    _conn = sqlite3.connect(settings.db_path, check_same_thread=False)
    _conn.row_factory = sqlite3.Row
    with _lock:
        _conn.execute("PRAGMA journal_mode=WAL")
        _conn.executescript(SCHEMA)
        for table, columns in MIGRATIONS.items():
            existing = {r["name"] for r in _conn.execute(f"PRAGMA table_info({table})")}
            for column, ddl in columns.items():
                if column not in existing:
                    _conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {ddl}")
        _conn.execute(
            "INSERT OR IGNORE INTO hosts (ip, first_seen_utc) "
            "SELECT DISTINCT target_host, created_utc FROM tools WHERE type = 'ping'"
        )
        _conn.commit()


def close_db() -> None:
    global _conn
    if _conn is not None:
        _conn.close()
        _conn = None


def _execute(sql: str, params: tuple = ()) -> sqlite3.Cursor:
    assert _conn is not None, "Database not initialised"
    with _lock:
        cur = _conn.execute(sql, params)
        _conn.commit()
        return cur


def _query(sql: str, params: tuple = ()) -> list[dict[str, Any]]:
    assert _conn is not None, "Database not initialised"
    with _lock:
        return [dict(r) for r in _conn.execute(sql, params).fetchall()]


def get_tool(name: str) -> Optional[dict[str, Any]]:
    rows = _query("SELECT * FROM tools WHERE name = ?", (name,))
    return rows[0] if rows else None


def list_tools() -> list[dict[str, Any]]:
    return _query("SELECT * FROM tools ORDER BY name COLLATE NOCASE")


def list_ping_tools() -> list[dict[str, Any]]:
    return _query("SELECT * FROM tools WHERE type = 'ping'")


def upsert_push(
    name: str,
    reported_utc: datetime,
    next_expected_utc: datetime,
    source_ip: Optional[str],
    message: Optional[str],
) -> None:
    now = to_iso(utc_now())
    _execute(
        """
        INSERT INTO tools (name, type, source_ip, message, reported_utc, next_expected_utc, received_utc, created_utc)
        VALUES (?, 'push', ?, ?, ?, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET
            source_ip = excluded.source_ip,
            message = excluded.message,
            reported_utc = excluded.reported_utc,
            next_expected_utc = excluded.next_expected_utc,
            received_utc = excluded.received_utc
        WHERE tools.type = 'push'
        """,
        (name, source_ip, message, to_iso(reported_utc), to_iso(next_expected_utc), now, now),
    )
    if source_ip:
        _execute(
            """
            INSERT INTO hosts (ip, first_seen_utc, last_heartbeat_utc) VALUES (?, ?, ?)
            ON CONFLICT(ip) DO UPDATE SET last_heartbeat_utc = excluded.last_heartbeat_utc
            """,
            (source_ip, now, now),
        )


def insert_ping(name: str, target_host: str, target_port: int, link_url: Optional[str] = None) -> bool:
    try:
        _execute(
            """
            INSERT INTO tools (name, type, host, target_host, target_port, link_url, created_utc)
            VALUES (?, 'ping', ?, ?, ?, ?, ?)
            """,
            (name, f"{target_host}:{target_port}", target_host, target_port, link_url, to_iso(utc_now())),
        )
        _execute(
            "INSERT OR IGNORE INTO hosts (ip, first_seen_utc) VALUES (?, ?)",
            (target_host, to_iso(utc_now())),
        )
        return True
    except sqlite3.IntegrityError:
        return False


def update_ping(
    old_name: str, name: str, target_host: str, target_port: int, link_url: Optional[str] = None
) -> str:
    """Returns 'ok', 'not_found' or 'conflict'."""
    current = get_tool(old_name)
    if current is None or current["type"] != "ping":
        return "not_found"
    clash = get_tool(name)
    if clash is not None and clash["name"].lower() != current["name"].lower():
        return "conflict"

    target_changed = (current["target_host"], current["target_port"]) != (target_host, target_port)
    if target_changed:
        _execute(
            """
            UPDATE tools SET name = ?, host = ?, target_host = ?, target_port = ?,
                last_check_utc = NULL, received_utc = NULL, last_latency_ms = NULL,
                consecutive_failures = 0, message = NULL, last_alert_state = NULL,
                alert_message_id = NULL, alert_down_utc = NULL
            WHERE name = ?
            """,
            (name, f"{target_host}:{target_port}", target_host, target_port, current["name"]),
        )
        _execute(
            "INSERT OR IGNORE INTO hosts (ip, first_seen_utc) VALUES (?, ?)",
            (target_host, to_iso(utc_now())),
        )
    else:
        _execute("UPDATE tools SET name = ? WHERE name = ?", (name, current["name"]))
    _execute("UPDATE tools SET link_url = ? WHERE name = ?", (link_url, name))
    return "ok"


def record_ping_result(name: str, ok: bool, latency_ms: Optional[float], message: str) -> None:
    now = to_iso(utc_now())
    if ok:
        _execute(
            """
            UPDATE tools SET last_check_utc = ?, received_utc = ?, last_latency_ms = ?,
                consecutive_failures = 0, message = ?
            WHERE name = ? AND type = 'ping'
            """,
            (now, now, latency_ms, message, name),
        )
    else:
        _execute(
            """
            UPDATE tools SET last_check_utc = ?, last_latency_ms = NULL,
                consecutive_failures = consecutive_failures + 1, message = ?
            WHERE name = ? AND type = 'ping'
            """,
            (now, message, name),
        )


def set_alert_state(name: str, state: Optional[str], down_utc: Optional[str] = None) -> None:
    _execute(
        "UPDATE tools SET last_alert_state = ?, alert_down_utc = ?, alert_message_id = NULL WHERE name = ?",
        (state, down_utc, name),
    )


def set_alert_message_id(name: str, message_id: str) -> None:
    _execute("UPDATE tools SET alert_message_id = ? WHERE name = ?", (message_id, name))


def delete_tool(name: str) -> bool:
    return _execute("DELETE FROM tools WHERE name = ?", (name,)).rowcount > 0


def host_names() -> dict[str, str]:
    rows = _query("SELECT ip, friendly_name FROM hosts WHERE friendly_name IS NOT NULL AND friendly_name != ''")
    return {r["ip"]: r["friendly_name"] for r in rows}


def list_hosts() -> list[dict[str, Any]]:
    return _query(
        """
        SELECT h.ip, h.friendly_name, h.first_seen_utc, h.last_heartbeat_utc,
            (SELECT COUNT(*) FROM tools t
             WHERE (t.type = 'push' AND t.source_ip = h.ip)
                OR (t.type = 'ping' AND t.target_host = h.ip)) AS tool_count,
            (SELECT GROUP_CONCAT(t.name, ', ') FROM tools t
             WHERE (t.type = 'push' AND t.source_ip = h.ip)
                OR (t.type = 'ping' AND t.target_host = h.ip)) AS tool_names
        FROM hosts h
        ORDER BY h.friendly_name IS NULL OR h.friendly_name = '' DESC, h.ip
        """
    )


def set_host_name(ip: str, friendly_name: Optional[str]) -> bool:
    return _execute("UPDATE hosts SET friendly_name = ? WHERE ip = ?", (friendly_name or None, ip)).rowcount > 0


def delete_host(ip: str) -> bool:
    return _execute("DELETE FROM hosts WHERE ip = ?", (ip,)).rowcount > 0
