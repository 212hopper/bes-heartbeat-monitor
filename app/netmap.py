"""Map heartbeats from tools on the hub's own Docker host to that host's LAN IP.

When a container on the same server calls the hub via the server's IP and published port,
Docker forwards the connection and the hub sees the gateway of its own Docker network
(e.g. 172.18.0.1 or 192.168.96.1) instead of the server's real address.
"""
import ipaddress
import logging
import os
import socket
import struct
from typing import Optional
from urllib.parse import urlparse

log = logging.getLogger("heartbeat.netmap")


def _docker_gateways() -> set[str]:
    gateways: set[str] = set()
    try:
        with open("/proc/net/route") as f:
            next(f)
            for line in f:
                fields = line.split()
                if len(fields) > 2 and fields[2] != "00000000":
                    gateways.add(socket.inet_ntoa(struct.pack("<L", int(fields[2], 16))))
    except (OSError, ValueError, StopIteration):
        pass
    return gateways


def _local_host_ip() -> Optional[str]:
    explicit = os.getenv("LOCAL_HOST_IP", "").strip()
    if explicit:
        return explicit
    hub_host = os.getenv("HUB_HOST", "").strip()
    if not hub_host:
        return None
    if "://" not in hub_host:
        hub_host = f"http://{hub_host}"
    return urlparse(hub_host).hostname


def _extra_sources() -> list:
    nets = []
    for item in os.getenv("LOCAL_SOURCE_IPS", "").split(","):
        item = item.strip()
        if not item:
            continue
        try:
            nets.append(ipaddress.ip_network(item, strict=False))
        except ValueError:
            raise RuntimeError(f"LOCAL_SOURCE_IPS contains an invalid IP or CIDR: {item!r}")
    return nets


LOCAL_HOST_IP = _local_host_ip()
GATEWAYS = _docker_gateways()
EXTRA_SOURCES = _extra_sources()


def is_local_source(ip: str) -> bool:
    if ip in GATEWAYS:
        return True
    try:
        addr = ipaddress.ip_address(ip)
    except ValueError:
        return False
    return any(addr in net for net in EXTRA_SOURCES)


def remap(ip: Optional[str]) -> Optional[str]:
    if ip and LOCAL_HOST_IP and is_local_source(ip):
        return LOCAL_HOST_IP
    return ip


def describe() -> str:
    if not LOCAL_HOST_IP:
        return "local remap disabled (set HUB_HOST or LOCAL_HOST_IP)"
    sources = sorted(GATEWAYS) + [str(n) for n in EXTRA_SOURCES]
    return f"heartbeats from {', '.join(sources) or 'none'} are recorded as {LOCAL_HOST_IP}"
