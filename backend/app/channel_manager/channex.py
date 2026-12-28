"""
Channex API client.

Staybooker owns ONE Channex account. The platform key lives in the
CHANNEX_API_KEY env var and is never exposed to hoteliers — each hotel is a
separate Channex property under that account.
Docs: https://docs.channex.io/api-v.1-documentation/api-reference
"""
import time
from typing import Any, List, Optional, Tuple
from urllib.parse import urlencode, urlsplit

import httpx

from app.core.utils.config import get_settings


class ChannexError(Exception):
    """Channex rejected a call or could not be reached. Message is UI-safe."""


def base_url() -> str:
    return get_settings().CHANNEX_BASE_URL.rstrip("/")


def is_configured() -> bool:
    return bool(get_settings().CHANNEX_API_KEY)


def environment_tag() -> str:
    """Marks IDs with the Channex server that issued them, so staging IDs are
    never reused against production (and hand-typed legacy IDs are ignored)."""
    return f"channex:{urlsplit(base_url()).hostname}"


async def request(method: str, path: str, *, params: Optional[dict] = None, json: Any = None) -> dict:
    key = get_settings().CHANNEX_API_KEY
    if not key:
        raise ChannexError("Channel manager is not set up yet. Please contact Staybooker support.")
    try:
        async with httpx.AsyncClient(timeout=30.0) as client:
            res = await client.request(
                method, f"{base_url()}/api/v1{path}",
                params=params, json=json, headers={"user-api-key": key},
            )
    except httpx.HTTPError as e:
        raise ChannexError("Could not reach the channel gateway. Please try again.") from e

    try:
        body = res.json()
    except ValueError:
        body = {}
    if not isinstance(body, dict):
        body = {}
    if res.is_success:
        return body

    if res.status_code == 401:
        raise ChannexError("Channel gateway rejected the platform API key.")
    if res.status_code == 429:
        raise ChannexError("Too many updates right now. Please try again in a minute.")
    errors = body.get("errors")
    errors = errors if isinstance(errors, dict) else {}
    message = errors.get("title") or f"HTTP {res.status_code}"
    if errors.get("details"):
        message = f"{message}: {errors['details']}"
    raise ChannexError(f"Channel gateway error: {message}"[:500])


async def create(path: str, key: str, payload: dict) -> str:
    """POST a resource and return its new ID."""
    body = await request("POST", path, json={key: payload})
    new_id = (body.get("data") or {}).get("id")
    if not new_id:
        raise ChannexError("Channel gateway returned no ID for the new record.")
    return new_id


async def list_options(resource: str, property_id: str) -> List[dict]:
    """Un-paginated {id, title, room_type_id…} list, limited to one property."""
    body = await request("GET", f"/{resource}/options", params={"filter[property_id]": property_id})
    items = [i.get("attributes") or {} for i in body.get("data") or []]
    # The account holds every hotel, so never rely on the remote filter alone.
    return [i for i in items if i.get("property_id") == property_id]


async def push_values(path: str, values: List[dict]) -> Tuple[List[dict], List[str]]:
    """Send ARI values in one call; returns the warnings (rejected values) and
    the task IDs Channex support uses to trace the call."""
    if not values:
        return [], []
    body = await request("POST", path, json={"values": values})
    tasks = [t["id"] for t in body.get("data") or [] if isinstance(t, dict) and t.get("id")]
    return (body.get("meta") or {}).get("warnings") or [], tasks


async def list_channels(property_id: str) -> List[dict]:
    """OTA connections of one property."""
    channels, page = [], 1
    while True:
        body = await request("GET", "/channels", params={
            "filter[property_id]": property_id, "pagination[page]": page, "pagination[limit]": 100,
        })
        data = body.get("data") or []
        for item in data:
            attributes = item.get("attributes") or {}
            if property_id in (attributes.get("properties") or []):
                channels.append({**attributes, "id": item.get("id")})
        if len(data) < 100:
            return channels
        page += 1


# Shown as shortcuts, in this order: (adapter code, code the embedded screen
# filters by, name). Everything else is reachable from the full list.
_POPULAR = [
    ("BookingCom", "BDC", "Booking.com"), ("Goibibo", "GMT", "MakeMyTrip & Goibibo"),
    ("AirBNB", "ABB", "Airbnb"), ("Agoda", "AGO", "Agoda"), ("Expedia", "EXP", "Expedia"),
    ("Yatra", "YTR", "Yatra"), ("Hostelworld", "HWL", "Hostelworld"),
]
_offered: dict = {"at": 0.0, "codes": set()}


async def popular_channels() -> List[dict]:
    """Popular OTAs this gateway account can connect."""
    if time.monotonic() - _offered["at"] > 3600 or not _offered["codes"]:
        body = await request("GET", "/channels/list")
        codes = {c.get("code") for c in body.get("data") or [] if isinstance(c, dict)}
        _offered.update(at=time.monotonic(), codes=codes)
    return [{"code": code, "name": name} for adapter, code, name in _POPULAR if adapter in _offered["codes"]]


async def unacknowledged_revisions() -> List[dict]:
    """New, modified and cancelled OTA bookings of every hotel, oldest first."""
    revisions, page = [], 1
    while True:
        body = await request("GET", "/booking_revisions/feed", params={
            "order[inserted_at]": "asc", "pagination[page]": page, "pagination[limit]": 100,
        })
        data = body.get("data") or []
        revisions += [{**(r.get("attributes") or {}), "id": r.get("id")} for r in data]
        if len(data) < 100:
            return revisions
        page += 1


async def acknowledge(revision_id: str) -> None:
    await request("POST", f"/booking_revisions/{revision_id}/ack")


async def ensure_webhook(callback_url: str, secret: str) -> None:
    """Register the account-wide booking webhook once."""
    body = await request("GET", "/webhooks", params={"pagination[limit]": 100})
    for item in body.get("data") or []:
        if (item.get("attributes") or {}).get("callback_url") == callback_url:
            return
    await request("POST", "/webhooks", json={"webhook": {
        "callback_url": callback_url, "event_mask": "booking", "property_id": None, "is_global": True,
        "headers": {"X-Channel-Secret": secret}, "request_params": {}, "is_active": True, "send_data": False,
    }})


async def channels_iframe_url(property_id: str, username: str, channel: Optional[str] = None) -> str:
    """Single-use URL for the embedded channel screen, scoped to one property."""
    body = await request("POST", "/auth/one_time_token", json={
        "one_time_token": {"property_id": property_id, "username": username},
    })
    token = (body.get("data") or {}).get("token")
    if not token:
        raise ChannexError("Could not open the channel screen. Please try again.")
    query = {
        "oauth_session_key": token,
        "app_mode": "headless",
        "redirect_to": "/channels",
        "property_id": property_id,
    }
    if channel:
        query["available_channels"] = channel
    return f"{base_url()}/auth/exchange?" + urlencode(query)
