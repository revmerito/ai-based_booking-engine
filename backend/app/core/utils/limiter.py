"""
Rate Limiter Configuration
Uses slowapi/limits to prevent brute-force attacks.
"""
from ipaddress import ip_address, ip_network
from typing import Optional
import logging

from slowapi import Limiter, _rate_limit_exceeded_handler
from slowapi.errors import RateLimitExceeded
from fastapi import Request

from app.core.utils.config import get_settings

logger = logging.getLogger(__name__)

# https://www.cloudflare.com/ips/
_CLOUDFLARE = [ip_network(n) for n in (
    "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18",
    "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17",
    "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
    "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32",
    "2a06:98c0::/29", "2c0f:f248::/32",
)]


def _address(value: Optional[str]):
    try:
        return ip_address((value or "").strip())
    except ValueError:
        return None


def _last_hop(request: Request) -> str:
    """Who connected to our own proxy."""
    # RL-2: X-Forwarded-For is "client, proxy1, proxy2, ...". The left-most entry
    # is client-supplied and trivially spoofable, so trusting it lets an attacker
    # dodge IP rate limits by rotating a fake header. When TRUSTED_PROXY_COUNT is
    # configured we instead take the entry added by our own outermost trusted
    # proxy (the real client as that proxy saw it). 0 = legacy behavior.
    x_forwarded_for = request.headers.get("X-Forwarded-For")
    if x_forwarded_for:
        parts = [p.strip() for p in x_forwarded_for.split(",") if p.strip()]
        if parts:
            trusted = max(0, get_settings().TRUSTED_PROXY_COUNT)
            if trusted > 0 and len(parts) > trusted:
                # The right-most `trusted` entries were appended by our proxies;
                # the client IP is the one immediately to their left.
                return parts[-(trusted + 1)]
            return parts[0]
    return request.client.host if request.client else "127.0.0.1"


def get_real_ip(request: Request) -> str:
    """The visitor's address. For the public API our proxy sees Cloudflare, whose addresses
    many visitors share. Cloudflare names the visitor in CF-Connecting-IP and overwrites any
    value they send, so it is believed only when Cloudflare is the one that connected."""
    hop = _last_hop(request)
    address = _address(hop)
    if address and any(address.version == n.version and address in n for n in _CLOUDFLARE):
        visitor = _address(request.headers.get("CF-Connecting-IP"))
        if visitor:
            return str(visitor)
        logger.warning("Cloudflare did not name the visitor: rate limits count its own address")
    return hop


def _rate_key(request: Request) -> str:
    """One visitor. An IPv6 user has a whole /64 to pick addresses from: count it as one."""
    value = get_real_ip(request)
    address = _address(value)
    if address and address.version == 6 and not address.ipv4_mapped:
        return str(ip_network(f"{address}/64", strict=False))
    return value


# RL-1: back the limiter with Redis when available so limits are shared across
# workers/instances instead of being per-process in-memory (which resets on
# restart and is trivially defeated by horizontal scaling).
_settings = get_settings()
_storage_uri = _settings.REDIS_URL or None

# Initialize limiter with remote address key
limiter = Limiter(key_func=_rate_key, storage_uri=_storage_uri)
