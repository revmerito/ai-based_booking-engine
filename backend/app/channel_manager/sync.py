"""
Mirrors a hotel into Channex: property → room types → rate plans → ARI
(availability, rates, inventory restrictions). Staybooker is always the source
of truth; every value comes from the hotel's own dashboard data.
"""
from collections import defaultdict
from datetime import date, datetime, timedelta
from typing import Callable, Dict, List, Optional, Tuple
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from sqlmodel import select

from app.bookings.booking import Booking, BookingStatus
from app.brand_console.hotel import Hotel
from app.channel_manager import channex
from app.channel_manager.channel_manager_model import (
    ChannelAriState, ChannelManagerSettings, ChannelRoomMapping,
)
from app.rate_plans.rates_model import RatePlan, RoomRate
from app.rooms.room import RoomBlock, RoomType

SYNC_DAYS = 500  # the gateway's inventory horizon
LEASE = timedelta(minutes=5)
STANDARD_RATE = "Standard Rate"  # same virtual plan the booking page shows when a hotel has none

_MEAL_TYPES = {"EP": "room_only", "CP": "bed_and_breakfast", "MAP": "half_board", "AP": "full_board"}
_COUNTRY_CODES = {
    "india": "IN", "united arab emirates": "AE", "uae": "AE", "nepal": "NP", "sri lanka": "LK",
    "bhutan": "BT", "maldives": "MV", "bangladesh": "BD", "thailand": "TH", "indonesia": "ID",
    "singapore": "SG", "malaysia": "MY", "united kingdom": "GB", "uk": "GB",
    "united states": "US", "usa": "US",
}


def _country_code(value: Optional[str]) -> Optional[str]:
    value = (value or "").strip()
    if len(value) == 2 and value.lower() != "uk":
        return value.upper()
    return _COUNTRY_CODES.get(value.lower())


def _property_payload(hotel: Hotel) -> dict:
    settings, address, contact = hotel.settings or {}, hotel.address or {}, hotel.contact or {}
    payload = {
        "title": hotel.name[:255],
        "currency": settings.get("currency") or "INR",
        "timezone": settings.get("timezone"),
        "email": contact.get("email"),
        "phone": contact.get("phone"),
        "country": _country_code(address.get("country")),
        "state": address.get("state"),
        "city": address.get("city"),
        "address": address.get("street"),
        "zip_code": address.get("postal_code"),
        "property_type": "hotel",
    }
    return {k: v for k, v in payload.items() if v}


def _plan_override(room: RoomType, plan: RatePlan) -> dict:
    overrides = room.rate_plan_overrides
    return (overrides.get(plan.id) or {}) if isinstance(overrides, dict) else {}


def sellable_plans(room: RoomType, plans: List[RatePlan]) -> List[Optional[RatePlan]]:
    """Plans to list on OTAs for a room; None stands for the virtual standard
    rate. Packages stay direct-only."""
    if not plans:
        return [None]
    return [
        p for p in plans
        if not p.is_package and _plan_override(room, p).get("is_active", True) is not False
    ]


async def _load(session, hotel_id: str):
    rooms = (await session.execute(
        select(RoomType).where(RoomType.hotel_id == hotel_id)
    )).scalars().all()
    plans = (await session.execute(
        select(RatePlan).where(RatePlan.hotel_id == hotel_id, RatePlan.is_active == True)  # noqa: E712
    )).scalars().all()
    mappings = (await session.execute(
        select(ChannelRoomMapping).where(
            ChannelRoomMapping.hotel_id == hotel_id,
            ChannelRoomMapping.channel_name == channex.environment_tag(),
        )
    )).scalars().all()
    return rooms, plans, mappings


async def provision(session, hotel: Hotel, settings: ChannelManagerSettings) -> str:
    """Create whatever is still missing on Channex. Safe to re-run: progress is
    committed after every remote create (which also renews the caller's lease),
    and leftovers from an interrupted run are adopted by title, not duplicated. Returns the property ID."""
    tag = channex.environment_tag()
    if settings.provider != tag or not settings.provider_hotel_id:
        property_id = await channex.create("/properties", "property", _property_payload(hotel))
        settings.provider, settings.provider_hotel_id = tag, property_id
        await session.commit()
    property_id = settings.provider_hotel_id
    hotel_id = hotel.id
    currency = (hotel.settings or {}).get("currency") or "INR"

    rooms, plans, mappings = await _load(session, hotel_id)
    remote_room_ids: Dict[str, str] = {m.local_room_id: m.ota_room_id for m in mappings}
    mapped = {(m.local_room_id, m.local_rate_plan_id) for m in mappings}
    used_rooms = set(remote_room_ids.values())
    used_rates = {m.ota_rate_plan_id for m in mappings}

    todo = [
        (room, plan)
        for room in rooms if room.is_active and room.total_inventory > 0
        for plan in sellable_plans(room, plans)
        if (room.id, plan.id if plan else None) not in mapped
    ]
    if not todo:
        return property_id

    remote_rooms = await channex.list_options("room_types", property_id)
    remote_rates = await channex.list_options("rate_plans", property_id)

    for room, plan in todo:
        base_occupancy = min(room.base_occupancy, room.max_occupancy)
        room_id = remote_room_ids.get(room.id)
        if not room_id:
            room_id = next((r["id"] for r in remote_rooms
                            if r.get("title") == room.name[:255] and r["id"] not in used_rooms), None)
            if not room_id:
                room_id = await channex.create("/room_types", "room_type", {
                    "property_id": property_id,
                    "title": room.name[:255],
                    "count_of_rooms": room.total_inventory,
                    "occ_adults": room.max_occupancy,
                    "occ_children": 0,
                    "occ_infants": 0,
                    "default_occupancy": base_occupancy,
                })
            remote_room_ids[room.id] = room_id
            used_rooms.add(room_id)

        title = f"{room.name} - {plan.name if plan else STANDARD_RATE}"[:255]
        rate_id = next((r["id"] for r in remote_rates
                        if r.get("title") == title and r.get("room_type_id") == room_id
                        and r["id"] not in used_rates), None)
        if not rate_id:
            rate_id = await channex.create("/rate_plans", "rate_plan", {
                "title": title,
                "property_id": property_id,
                "room_type_id": room_id,
                "currency": currency,
                "sell_mode": "per_room",
                "rate_mode": "manual",
                "meal_type": _MEAL_TYPES.get(plan.meal_plan if plan else "EP", "none"),
                # Sold for the base occupancy only, so an OTA guest never gets
                # extra people in without the hotel's extra-person charge.
                "options": [{"occupancy": base_occupancy, "is_primary": True, "rate": 0}],
            })
        used_rates.add(rate_id)
        session.add(ChannelRoomMapping(
            hotel_id=hotel_id, local_room_id=room.id,
            local_rate_plan_id=plan.id if plan else None,
            channel_name=tag, ota_room_id=room_id, ota_rate_plan_id=rate_id,
        ))
        settings.lease_until = datetime.utcnow() + LEASE
        await session.commit()
    return property_id


def compress(values: Dict[date, dict]) -> List[dict]:
    """Collapse consecutive days with equal values into date ranges."""
    ranges: List[Tuple[date, date, dict]] = []
    for day in sorted(values):
        value = values[day]
        if ranges and ranges[-1][2] == value and ranges[-1][1] + timedelta(days=1) == day:
            ranges[-1] = (ranges[-1][0], day, value)
        else:
            ranges.append((day, day, value))
    return [{"date_from": a.isoformat(), "date_to": b.isoformat(), **v} for a, b, v in ranges]


def expand(ranges: List[dict]) -> Dict[date, dict]:
    """Inverse of compress()."""
    values = {}
    for item in ranges or []:
        day, end = date.fromisoformat(item["date_from"]), date.fromisoformat(item["date_to"])
        value = {k: v for k, v in item.items() if k not in ("date_from", "date_to")}
        while day <= end:
            values[day] = value
            day += timedelta(days=1)
    return values


def room_tax_percent(settings: dict, nightly_price: float) -> float:
    """Room tax the booking page would add on top; 0 when prices include it."""
    if settings.get("room_tax_type", "exclusive") == "inclusive":
        return 0.0
    if settings.get("room_tax_calculation_method", "flat") == "flat":
        return float(settings.get("room_tax_rate") or 0)
    for slab in settings.get("room_tax_slabs") or []:
        if float(slab.get("from", 0)) <= nightly_price <= float(slab.get("to", 999999)):
            return float(slab.get("rate", 0))
    return 0.0 if nightly_price < 1000 else 12.0 if nightly_price < 7500 else 18.0


def rate_values(room: RoomType, plan: Optional[RatePlan], day: date, today: date,
                daily_price: Optional[float], tax_settings: Optional[dict] = None) -> dict:
    """Rate + restrictions for one plan on one night, priced like the booking page."""
    price = float(daily_price if daily_price is not None else room.base_price)
    closed = False
    min_stay = 1
    if plan:
        price += float(plan.price_adjustment or 0)
        min_stay = plan.min_los or 1
        closed = bool(
            (plan.valid_from and day < plan.valid_from)
            or (plan.valid_to and day > plan.valid_to)
            or (day - today).days < (plan.advance_purchase_days or 0)
        )
    if price <= 0:  # the gateway rejects zero rates — close the night instead
        return {"stop_sell": True}
    if tax_settings is not None:
        price *= 1 + room_tax_percent(tax_settings, price) / 100
    return {"rate": f"{price:.2f}", "min_stay_arrival": min_stay, "stop_sell": closed}


def hotel_today(hotel: Hotel) -> date:
    try:
        zone = ZoneInfo((hotel.settings or {}).get("timezone") or "Asia/Kolkata")
    except (ZoneInfoNotFoundError, ValueError):
        zone = ZoneInfo("Asia/Kolkata")
    return datetime.now(zone).date()


async def rooms_taken(session, hotel_id: str, first: date, last: date) -> Dict[tuple, int]:
    """(room_type_id, night) → rooms booked or blocked, counted like the calendar."""
    bookings = (await session.execute(
        select(Booking).where(
            Booking.hotel_id == hotel_id, Booking.status != BookingStatus.CANCELLED,
            Booking.check_in <= last, Booking.check_out > first,
        )
    )).scalars().all()
    blocks = (await session.execute(
        select(RoomBlock).where(
            RoomBlock.hotel_id == hotel_id, RoomBlock.start_date <= last, RoomBlock.end_date >= first,
        )
    )).scalars().all()
    taken: Dict[tuple, int] = defaultdict(int)
    for booking in bookings:
        for item in booking.rooms or []:
            if isinstance(item, dict) and item.get("room_type_id"):
                for day in _span(booking.check_in, booking.check_out - timedelta(days=1), first, last):
                    taken[(item["room_type_id"], day)] += 1
    for block in blocks:
        for day in _span(block.start_date, block.end_date, first, last):
            taken[(block.room_type_id, day)] += block.blocked_count
    return taken


def _span(start: date, end: date, first: date, last: date):
    """Days in [start, end], clipped to [first, last]."""
    day, end = max(start, first), min(end, last)
    while day <= end:
        yield day
        day += timedelta(days=1)


async def desired_ari(session, hotel: Hotel, settings: ChannelManagerSettings):
    """What the gateway should hold: (availability by room ID, restrictions by rate ID)."""
    today = hotel_today(hotel)
    days = [today + timedelta(days=i) for i in range(SYNC_DAYS)]
    last = days[-1]
    rooms, plans, mappings = await _load(session, hotel.id)
    rooms_by_id = {r.id: r for r in rooms}
    selling = hotel.is_active and not hotel.is_paused and not settings.sales_paused
    tax_settings = (hotel.settings or {}) if settings.add_tax else None

    taken = await rooms_taken(session, hotel.id, today, last)
    daily_rates = (await session.execute(
        select(RoomRate).where(
            RoomRate.hotel_id == hotel.id, RoomRate.rate_plan_id == None,  # noqa: E711
            RoomRate.date_from <= last, RoomRate.date_to >= today,
        )
    )).scalars().all()
    prices = {
        (r.room_type_id, day): r.price
        for r in daily_rates for day in _span(r.date_from, r.date_to, today, last)
    }

    availability, restrictions = {}, {}
    for m in mappings:
        room = rooms_by_id.get(m.local_room_id)
        sellable = {p.id if p else None: p for p in sellable_plans(room, plans)} if room else {}
        is_open = bool(selling and room and room.is_active)
        availability[m.ota_room_id] = {
            day: {"availability": max(0, room.total_inventory - taken[(room.id, day)]) if is_open else 0}
            for day in days
        }
        if m.local_rate_plan_id in sellable:
            plan = sellable[m.local_rate_plan_id]
            restrictions[m.ota_rate_plan_id] = {
                day: rate_values(room, plan, day, today, prices.get((room.id, day)), tax_settings) for day in days
            }
        else:  # plan deleted, switched off or now a package
            restrictions[m.ota_rate_plan_id] = {day: {"stop_sell": True} for day in days}

    # Rooms deleted in Staybooker keep their gateway twin: hold it at zero.
    known = (await session.execute(
        select(ChannelAriState).where(ChannelAriState.hotel_id == hotel.id)
    )).scalars().all()
    for state in known:
        if state.remote_id in availability or state.remote_id in restrictions:
            continue
        if any("availability" in r for r in state.ranges or []):
            availability[state.remote_id] = {day: {"availability": 0} for day in days}
    return availability, restrictions


async def push_changes(session, hotel: Hotel, settings: ChannelManagerSettings, property_id: str,
                       resend: Optional[List[dict]] = None) -> int:
    """Send only what differs from the values the gateway last accepted (plus
    anything listed in `resend`), in at most two calls. Returns the number of
    date ranges sent."""
    resend = resend or []
    resend_all = any(r.get("all") for r in resend)
    resend_days = {
        (r["room"], day) for r in resend if r.get("room") for day in expand([
            {"date_from": r["date_from"], "date_to": r["date_to"]}])
    }
    availability, restrictions = await desired_ari(session, hotel, settings)
    hotel_id = hotel.id
    states = {s.remote_id: s for s in (await session.execute(
        select(ChannelAriState).where(ChannelAriState.hotel_id == hotel_id)
    )).scalars().all()}

    async def push(path: str, key: str, desired: Dict[str, Dict[date, dict]]) -> int:
        values, changed_ids = [], []
        for remote_id, wanted in desired.items():
            state = states.get(remote_id)
            current = expand(state.ranges) if state else {}
            changed = {
                day: v for day, v in wanted.items()
                if resend_all or current.get(day) != v or (remote_id, day) in resend_days
            }
            if changed:
                changed_ids.append(remote_id)
                values += [{"property_id": property_id, key: remote_id, **r} for r in compress(changed)]
        warnings = await channex.push_values(path, values)
        if warnings:
            raise channex.ChannexError(
                f"{len(warnings)} update(s) were rejected: {warnings[0].get('warning') or warnings[0]}"[:500]
            )
        for remote_id in changed_ids:
            state = states.get(remote_id) or ChannelAriState(remote_id=remote_id, hotel_id=hotel_id)
            state.ranges = compress(desired[remote_id])
            session.add(state)
        await session.commit()
        return len(values)

    # Rates first: a room must never open for sale before its price is right.
    sent = await push("/restrictions", "rate_plan_id", restrictions)
    return sent + await push("/availability", "room_type_id", availability)
