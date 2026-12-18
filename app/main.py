import asyncio
import logging
import re
import secrets
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from fastapi import BackgroundTasks, FastAPI, Header, HTTPException, Request
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, field_validator, model_validator

from . import db, netmap
from .checker import check_and_evaluate_ping, evaluate_tool, run_forever
from .config import settings
from .status import STATUS_ORDER, present

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

STATIC_DIR = Path(__file__).resolve().parent.parent / "static"
HOSTNAME_RE = re.compile(r"^[A-Za-z0-9.\-:\[\]]+$")


@asynccontextmanager
async def lifespan(_: FastAPI):
    db.init_db()
    logging.getLogger("heartbeat.netmap").info(netmap.describe())
    task = asyncio.create_task(run_forever())
    try:
        yield
    finally:
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
        db.close_db()


app = FastAPI(title="BES Heartbeat Monitor", lifespan=lifespan)


def _clean_name(value: str) -> str:
    value = value.strip()
    if not value:
        raise ValueError("name must not be empty")
    if len(value) > 100:
        raise ValueError("name must be 100 characters or fewer")
    return value


def _as_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


class HeartbeatIn(BaseModel):
    name: str
    current_utc: datetime
    next_expected_utc: datetime
    message: Optional[str] = Field(default=None, max_length=500)

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str) -> str:
        return _clean_name(value)

    @field_validator("current_utc", "next_expected_utc")
    @classmethod
    def validate_utc(cls, value: datetime) -> datetime:
        return _as_utc(value)

    @model_validator(mode="after")
    def validate_order(self):
        if self.next_expected_utc <= self.current_utc:
            raise ValueError("next_expected_utc must be later than current_utc")
        return self


class MonitorIn(BaseModel):
    name: str
    host: str = Field(max_length=253)
    port: int = Field(ge=1, le=65535)
    url: Optional[str] = Field(default=None, max_length=500)

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str) -> str:
        return _clean_name(value)

    @field_validator("url")
    @classmethod
    def validate_url(cls, value: Optional[str]) -> Optional[str]:
        value = (value or "").strip()
        if not value:
            return None
        if not re.match(r"^https?://[^\s]+$", value, re.IGNORECASE):
            raise ValueError("link URL must start with http:// or https://")
        return value

    @field_validator("host")
    @classmethod
    def validate_host(cls, value: str) -> str:
        value = value.strip()
        if not value or not HOSTNAME_RE.match(value):
            raise ValueError("host must be an IP address or hostname")
        return value


class HostNameIn(BaseModel):
    friendly_name: Optional[str] = Field(default=None, max_length=100)

    @field_validator("friendly_name")
    @classmethod
    def validate_friendly_name(cls, value: Optional[str]) -> Optional[str]:
        return value.strip() or None if value else None


def _client_ip(request: Request) -> Optional[str]:
    if not request.client:
        return None
    ip = request.client.host
    if ip.startswith("::ffff:"):
        ip = ip[7:]
    return netmap.remap(ip)


def _require_key(x_api_key: Optional[str]) -> None:
    if not x_api_key or not secrets.compare_digest(x_api_key.encode(), settings.api_key.encode()):
        raise HTTPException(status_code=401, detail="Invalid or missing API key")


@app.get("/health")
def health():
    return {"status": "ok"}


@app.get("/api/config")
def get_config():
    return {
        "grace_minutes": settings.grace_minutes,
        "check_interval_seconds": settings.check_interval_seconds,
        "ping_fail_threshold": settings.ping_fail_threshold,
        "ping_timeout_seconds": settings.ping_timeout_seconds,
        "alerts_enabled": bool(settings.alert_webhook_url),
        "public_url": settings.public_url,
        "api_key": settings.api_key if settings.show_api_key else None,
    }


@app.post("/api/heartbeat")
def heartbeat(
    body: HeartbeatIn,
    request: Request,
    background: BackgroundTasks,
    x_api_key: Optional[str] = Header(default=None),
):
    _require_key(x_api_key)
    existing = db.get_tool(body.name)
    if existing and existing["type"] == "ping":
        raise HTTPException(status_code=409, detail=f"'{body.name}' is a ping monitor; choose a different name")
    source_ip = _client_ip(request)
    db.upsert_push(body.name, body.current_utc, body.next_expected_utc, source_ip, body.message)
    background.add_task(evaluate_tool, body.name)
    return {
        "status": "accepted",
        "name": body.name,
        "source_ip": source_ip,
        "received_utc": db.to_iso(db.utc_now()),
    }


@app.get("/api/tools")
def list_tools():
    now = db.utc_now()
    names = db.host_names()
    tools = [present(t, names, now) for t in db.list_tools()]
    tools.sort(key=lambda t: (STATUS_ORDER.get(t["status"], 9), t["name"].lower()))
    return {"generated_utc": db.to_iso(now), "tools": tools}


@app.post("/api/monitors", status_code=201)
def add_monitor(body: MonitorIn, background: BackgroundTasks):
    if not db.insert_ping(body.name, body.host, body.port, body.url):
        raise HTTPException(status_code=409, detail=f"A tool named '{body.name}' already exists")
    background.add_task(check_and_evaluate_ping, body.name)
    return {"status": "created", "name": body.name}


@app.put("/api/monitors/{name:path}")
def edit_monitor(name: str, body: MonitorIn, background: BackgroundTasks):
    result = db.update_ping(name, body.name, body.host, body.port, body.url)
    if result == "not_found":
        raise HTTPException(status_code=404, detail=f"No ping monitor named '{name}'")
    if result == "conflict":
        raise HTTPException(status_code=409, detail=f"A tool named '{body.name}' already exists")
    background.add_task(check_and_evaluate_ping, body.name)
    return {"status": "updated", "name": body.name}


@app.delete("/api/tools/{name:path}")
def remove_tool(name: str):
    if not db.delete_tool(name):
        raise HTTPException(status_code=404, detail=f"No tool named '{name}'")
    return {"status": "deleted", "name": name}


@app.get("/api/hosts")
def list_hosts():
    return {"hosts": db.list_hosts()}


@app.put("/api/hosts/{ip}")
def name_host(ip: str, body: HostNameIn):
    if not db.set_host_name(ip, body.friendly_name):
        raise HTTPException(status_code=404, detail=f"No host with IP '{ip}'")
    return {"status": "updated", "ip": ip, "friendly_name": body.friendly_name}


@app.delete("/api/hosts/{ip}")
def remove_host(ip: str):
    if not db.delete_host(ip):
        raise HTTPException(status_code=404, detail=f"No host with IP '{ip}'")
    return {"status": "deleted", "ip": ip}


app.mount("/", StaticFiles(directory=STATIC_DIR, html=True), name="static")
