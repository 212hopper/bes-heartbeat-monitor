import os
from dataclasses import dataclass


def _int(name: str, default: int, minimum: int = 1) -> int:
    raw = os.getenv(name, "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        raise RuntimeError(f"{name} must be an integer, got {raw!r}")
    if value < minimum:
        raise RuntimeError(f"{name} must be >= {minimum}, got {value}")
    return value


@dataclass(frozen=True)
class Settings:
    api_key: str
    db_path: str
    grace_minutes: int
    check_interval_seconds: int
    ping_timeout_seconds: int
    ping_fail_threshold: int
    alert_webhook_url: str
    alert_webhook_type: str
    public_url: str
    show_api_key: bool


def _bool(name: str, default: bool) -> bool:
    raw = os.getenv(name, "").strip().lower()
    if not raw:
        return default
    if raw in ("1", "true", "yes", "on"):
        return True
    if raw in ("0", "false", "no", "off"):
        return False
    raise RuntimeError(f"{name} must be true or false, got {raw!r}")


def _public_url() -> str:
    host = os.getenv("HUB_HOST", "").strip().rstrip("/")
    if not host:
        return ""
    if "://" not in host:
        host = f"http://{host}"
    port = os.getenv("PUBLIC_PORT", "").strip()
    after_scheme = host.split("://", 1)[1]
    if port and ":" not in after_scheme:
        host = f"{host}:{port}"
    return host


def load_settings() -> Settings:
    api_key = os.getenv("API_KEY", "").strip()
    if not api_key or api_key == "change-me":
        raise RuntimeError("API_KEY is not set (or is still 'change-me'). Refusing to start unprotected.")

    webhook_type = os.getenv("ALERT_WEBHOOK_TYPE", "teams").strip().lower()
    if webhook_type not in ("teams", "slack"):
        raise RuntimeError(f"ALERT_WEBHOOK_TYPE must be 'teams' or 'slack', got {webhook_type!r}")

    return Settings(
        api_key=api_key,
        db_path=os.getenv("DB_PATH", "./data/heartbeat.db"),
        grace_minutes=_int("GRACE_MINUTES", 15, minimum=0),
        check_interval_seconds=_int("CHECK_INTERVAL_SECONDS", 60, minimum=5),
        ping_timeout_seconds=_int("PING_TIMEOUT_SECONDS", 5),
        ping_fail_threshold=_int("PING_FAIL_THRESHOLD", 3),
        alert_webhook_url=os.getenv("ALERT_WEBHOOK_URL", "").strip(),
        alert_webhook_type=webhook_type,
        public_url=_public_url(),
        show_api_key=_bool("SHOW_API_KEY", False),
    )


settings = load_settings()
