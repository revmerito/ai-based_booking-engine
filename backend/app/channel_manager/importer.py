"""
Imports OTA reservations (new, modified, cancelled) into Staybooker bookings.

Each revision is saved in one transaction and acknowledged only after the
commit, so a crash means a retry, never a lost booking. Channex erases guest
contact details once acknowledged — everything needed is stored here first.
"""
import asyncio
import json
import logging
import re
import uuid
from datetime import date, datetime, timedelta
from typing import List, Optional

from pydantic import EmailStr, TypeAdapter, ValidationError
from sqlalchemy.exc import IntegrityError
from sqlmodel import select

from app.bookings.guest_lookup import find_guest
from app.bookings.booking import Booking, BookingSource, BookingStatus, Guest
from app.bookings.links import UserHotelLink
from app.bookings.timeline import BookingTimeline
from app.brand_console.hotel import Hotel
from app.channel_manager import channex, sync
from app.channel_manager.channel_manager_model import (
    ChannelBooking, ChannelLog, ChannelManagerSettings, ChannelOutbox, ChannelRoomMapping,
)
from app.dashboard.notification import Notification
from app.guests.user import User
from app.rate_plans.rates_model import RatePlan
from app.rooms.room import RoomType

logger = logging.getLogger(__name__)

_SOURCES = {
    "booking.com": BookingSource.BOOKING_COM, "agoda": BookingSource.AGODA, "airbnb": BookingSource.AIRBNB,
    "goibibo": BookingSource.GOIBIBO, "makemytrip": BookingSource.MAKEMYTRIP, "make my trip": BookingSource.MAKEMYTRIP,
}
_EMAIL = TypeAdapter(EmailStr)
_KEEP_STATUS = (BookingStatus.CHECKED_IN, BookingStatus.CHECKED_OUT)


def _money(value) -> float:
    try:
        return round(max(0.0, float(value or 0)), 2)
    except (TypeError, ValueError):
        return 0.0


def _text(value, limit: int) -> str:
    return re.sub(r"<[^>]*>", "", str(value or "")).strip()[:limit]


async def _find_or_create_guest(session, hotel_id: str, customer: dict, revision: dict) -> Guest:
    try:
        email = str(_EMAIL.validate_python(_text(customer.get("mail"), 254)))
    except ValidationError:
        email = None
    first_name = _text(customer.get("name"), 100) or "Guest"
    last_name = _text(customer.get("surname"), 100)
    phone = _text(customer.get("phone"), 20) or None
    if email:
        guest = await find_guest(session, hotel_id, email, first_name, last_name, phone)
        if guest:
            return guest
    guest = Guest(
        hotel_id=hotel_id,
        first_name=first_name,
        last_name=last_name,
        # Many OTAs hide the email. example.com is reserved, so mail sent there
        # can never reach a stranger.
        email=email or f"ota-{revision['booking_id']}@example.com",
        phone=phone,
        nationality=_text(customer.get("country"), 50) or None,
    )
    session.add(guest)
    await session.flush()
    return guest


async def _build_rooms(session, hotel_id: str, revision: dict, nights: int) -> tuple:
    """Translate gateway rooms to Staybooker rooms. Returns (rooms, problems)."""
    mappings = (await session.execute(
        select(ChannelRoomMapping).where(
            ChannelRoomMapping.hotel_id == hotel_id,
            ChannelRoomMapping.channel_name == channex.environment_tag(),
        )
    )).scalars().all()
    by_rate = {m.ota_rate_plan_id: m for m in mappings}
    by_room = {m.ota_room_id: m for m in mappings}
    rooms, problems = [], []
    for item in revision.get("rooms") or []:
        rate_id = item.get("rate_plan_id")
        parent_id = (item.get("meta") or {}).get("parent_rate_plan_id")
        rate_mapping = by_rate.get(rate_id) or by_rate.get(parent_id)
        mapping = by_room.get(item.get("room_type_id")) or rate_mapping
        room = await session.get(RoomType, mapping.local_room_id) if mapping else None
        plan = None
        if rate_mapping and rate_mapping.local_rate_plan_id:
            plan = await session.get(RatePlan, rate_mapping.local_rate_plan_id)
        if not room:
            problems.append("a room is not matched to a Staybooker room, so availability was not reduced")
        if item.get("checkin_date") not in (None, revision.get("arrival_date")) or \
                item.get("checkout_date") not in (None, revision.get("departure_date")):
            problems.append("rooms have different stay dates")
        occupancy = item.get("occupancy") or {}
        total = _money(item.get("amount"))
        rooms.append({
            "id": str(uuid.uuid4()),
            "room_type_id": room.id if room else "",
            "room_type_name": room.name if room else "Unmatched OTA room",
            "rate_plan_id": plan.id if plan else "",
            "rate_plan_name": plan.name if plan else sync.STANDARD_RATE,
            "guests": int(occupancy.get("adults") or 1),
            "children": int(occupancy.get("children") or 0) + int(occupancy.get("infants") or 0),
            "price_per_night": round(total / nights, 2),
            "total_price": total,
        })
    if not rooms:
        problems.append("the OTA sent no room details")
    return rooms, problems


async def _overbooked_nights(session, hotel_id: str, booking: Booking) -> List[date]:
    last = booking.check_out - timedelta(days=1)
    taken = await sync.rooms_taken(session, hotel_id, booking.check_in, last)
    nights = set()
    for room_id in {r["room_type_id"] for r in booking.rooms if r["room_type_id"]}:
        room = await session.get(RoomType, room_id)
        nights |= {day for (rid, day), count in taken.items() if rid == room_id and count > room.total_inventory}
    return sorted(nights)


async def _notify(session, hotel_id: str, title: str, message: str, kind: str) -> None:
    user_ids = set((await session.execute(
        select(User.id).where(User.hotel_id == hotel_id, User.is_active == True)  # noqa: E712
    )).scalars().all())
    user_ids |= set((await session.execute(
        select(UserHotelLink.user_id).where(
            UserHotelLink.hotel_id == hotel_id, UserHotelLink.is_active == True)  # noqa: E712
    )).scalars().all())
    for user_id in user_ids:
        session.add(Notification(user_id=user_id, title=title, message=message, type=kind))


async def save_revision(session, hotel: Hotel, revision: dict) -> Optional[dict]:
    """Create or update the booking for one revision. Returns the dashboard
    event, or None when this revision was already saved."""
    hotel_id = hotel.id
    link = (await session.execute(
        select(ChannelBooking).where(ChannelBooking.id == revision["booking_id"]).with_for_update()
    )).scalar_one_or_none()
    if link and link.hotel_id != hotel_id:
        raise ValueError("booking belongs to another hotel")
    if link and link.revision_id == revision["id"]:
        return None

    ota_name = _text(revision.get("ota_name"), 100) or "OTA"
    reference = _text(revision.get("ota_reservation_code"), 255) or revision["booking_id"]
    cancelled = revision.get("status") == "cancelled"
    booking = await session.get(Booking, link.booking_id) if link else None
    old_status = booking.status if booking else None
    problems: List[str] = []

    # Keep the stay details on cancellation; the final revision may carry none.
    old_stay = (booking.rooms, booking.check_in, booking.check_out) if booking else None
    if not (booking and cancelled):
        check_in = date.fromisoformat(revision["arrival_date"])
        check_out = date.fromisoformat(revision["departure_date"])
        nights = max(1, (check_out - check_in).days)
        rooms, problems = await _build_rooms(session, hotel_id, revision, nights)
        total = _money(revision.get("amount"))
        tax = min(total, _money(sum(
            _money(t.get("total_price"))
            for r in revision.get("rooms") or [] for t in r.get("taxes") or []
            if t.get("is_inclusive") and "tax" in str(t.get("type") or "").lower()
        )))
        currency = (hotel.settings or {}).get("currency") or "INR"
        if revision.get("currency") and revision["currency"] != currency:
            problems.append(f"the amount is in {_text(revision['currency'], 3)}, not {currency}")
        if not booking:
            guest = await _find_or_create_guest(session, hotel_id, revision.get("customer") or {}, revision)
            booking = Booking(
                hotel_id=hotel_id, guest_id=guest.id,
                booking_number=f"BK{datetime.utcnow():%Y%m%d}{uuid.uuid4().hex[:6].upper()}",
                check_in=check_in, check_out=check_out, total_amount=total,
                status=BookingStatus.CONFIRMED,
                source=_SOURCES.get(ota_name.lower(), BookingSource.ONLINE),
            )
            session.add(booking)
        booking.check_in, booking.check_out, booking.rooms = check_in, check_out, rooms
        booking.total_amount, booking.tax_amount = total, tax
        booking.subtotal_amount = round(total - tax, 2)
        booking.tax_details = {"tax_name": "Included by OTA", "room_tax_amount": tax}
        if revision.get("payment_collect") == "ota":
            booking.paid_amount = total
        notes = _text(revision.get("notes"), 2000)
        booking.special_requests = f"{ota_name} booking {reference}" + (f"\n{notes}" if notes else "")

    if cancelled:
        problems = []  # nothing left to house
        if old_status in _KEEP_STATUS:
            problems.append("the OTA cancelled it after the guest checked in")
        else:
            booking.status = BookingStatus.CANCELLED
    elif old_status == BookingStatus.CANCELLED:
        booking.status = BookingStatus.CONFIRMED
        problems.append("it was cancelled in Staybooker but is still active on the OTA")
    booking.updated_at = datetime.utcnow()
    await session.flush()

    if booking.status != BookingStatus.CANCELLED:
        overbooked = await _overbooked_nights(session, hotel_id, booking)
        if overbooked:
            problems.append("OVERBOOKED on " + ", ".join(d.strftime("%d %b") for d in overbooked[:5]))

    if not link:
        link = ChannelBooking(
            id=revision["booking_id"], hotel_id=hotel_id, booking_id=booking.id,
            revision_id=revision["id"], ota_name=ota_name, ota_reference=reference,
        )
    link.revision_id = revision["id"]
    link.updated_at = datetime.utcnow()
    link.commission = _money(revision.get("ota_commission")) or link.commission
    attention = "; ".join(dict.fromkeys(problems))
    link.attention = (attention[0].upper() + attention[1:])[:1000] if attention else None
    session.add(link)

    # The gateway adjusts its own availability when an OTA booking arrives, so
    # what we last sent no longer holds for these nights: send them again.
    for rooms, start, end in filter(None, (old_stay, (booking.rooms, booking.check_in, booking.check_out))):
        local_ids = {r.get("room_type_id") for r in rooms or [] if isinstance(r, dict)}
        remote_ids = set((await session.execute(
            select(ChannelRoomMapping.ota_room_id).where(
                ChannelRoomMapping.hotel_id == hotel_id,
                ChannelRoomMapping.local_room_id.in_(local_ids),
                ChannelRoomMapping.channel_name == channex.environment_tag(),
            )
        )).scalars().all())
        for remote_id in remote_ids:
            session.add(ChannelOutbox(hotel_id=hotel_id, resend={
                "room": remote_id, "date_from": start.isoformat(),
                "date_to": max(start, end - timedelta(days=1)).isoformat(),
            }))

    verb = "cancelled" if cancelled else "updated" if old_status else "received"
    guest = await session.get(Guest, booking.guest_id)
    guest_name = f"{guest.first_name} {guest.last_name}".strip() if guest else "Guest"
    message = f"{ota_name} booking {verb}: {guest_name}, {booking.check_in:%d %b} - {booking.check_out:%d %b}"
    session.add(BookingTimeline(
        booking_id=booking.id, event_type="ota_" + verb, message=message, changed_by="channel_manager",
        old_value=old_status.value if old_status else None, new_value=booking.status.value,
    ))
    session.add(ChannelLog(
        hotel_id=hotel_id, type="error" if problems else "success", action="booking_import",
        message=message + (f". Needs attention: {link.attention}" if problems else ""),
        details=json.dumps([{"label": "Booking", "id": link.id}, {"label": "Booking revision", "id": link.revision_id}]),
    ))
    await _notify(
        session, hotel_id, f"{ota_name} booking {verb}",
        message + (f". Needs attention: {link.attention}" if problems else ""),
        "warning" if problems else "info" if cancelled else "success",
    )
    await session.commit()
    return {
        "type": {"cancelled": "booking_cancelled", "updated": "booking_updated", "received": "booking_created"}[verb],
        "guest_name": guest_name, "booking": booking,
    }


_background: set = set()  # keeps running tasks from being garbage-collected


async def _announce(session_factory, hotel: Hotel, event: dict) -> None:
    """Best effort: refresh dashboards and email the hotel. Runs in the
    background so a slow mail server never delays closing sold rooms on OTAs."""
    from app.calendar import clear_availability_cache
    from app.system.ws import broadcast_to_hotel

    booking = event["booking"]
    try:
        clear_availability_cache(hotel.id)
        await broadcast_to_hotel(hotel.id, event["type"], {
            "booking_id": booking.id, "booking_number": booking.booking_number,
            "guest_name": event["guest_name"], "check_in": str(booking.check_in),
            "room": booking.rooms[0]["room_type_name"] if booking.rooms else "Room",
            "total_amount": booking.total_amount, "status": booking.status.value,
        })
        if event["type"] == "booking_created":
            from app.core.auth.vault import resolve_settings_secrets
            from app.services.email_service import get_email_service
            async with session_factory() as session:
                hotel_settings = await resolve_settings_secrets(session, hotel.settings or {})
            await (await get_email_service()).send_hotel_booking_notification(
                hotel_emails=(hotel.contact or {}).get("email", ""),
                booking_number=booking.booking_number, guest_name=event["guest_name"],
                check_in=str(booking.check_in), check_out=str(booking.check_out),
                total_amount=booking.total_amount,
                hotel_settings=hotel_settings,
            )
    except Exception:
        logger.exception("Announcing OTA booking %s failed", booking.id)


async def pull_bookings(session_factory) -> int:
    """Import every waiting revision for every hotel. Returns how many were saved."""
    saved, blocked = 0, set()
    for revision in await channex.unacknowledged_revisions():
        booking_id = revision.get("booking_id")
        if booking_id in blocked:  # keep a booking's revisions in order
            continue
        async with session_factory() as session:
            try:
                hotel_id = (await session.execute(
                    select(ChannelManagerSettings.hotel_id).where(
                        ChannelManagerSettings.provider == channex.environment_tag(),
                        ChannelManagerSettings.provider_hotel_id == revision.get("property_id"),
                    )
                )).scalar_one_or_none()
                hotel = await session.get(Hotel, hotel_id) if hotel_id else None
                if not hotel:
                    # Another environment sharing this gateway account may own it.
                    logger.debug("Skipping OTA booking for unknown property %s", revision.get("property_id"))
                    continue
                event = await save_revision(session, hotel, revision)
                await channex.acknowledge(revision["id"])
                if event:
                    saved += 1
                    task = asyncio.create_task(_announce(session_factory, hotel, event))
                    _background.add(task)
                    task.add_done_callback(_background.discard)
            except IntegrityError:
                # Another worker is saving the same booking; it will acknowledge.
                await session.rollback()
                blocked.add(booking_id)
            except channex.ChannexError as e:
                logger.warning("OTA booking acknowledge failed, will retry: %s", e)
                blocked.add(booking_id)
            except Exception:
                # One malformed booking must not hold back the others.
                await session.rollback()
                logger.exception("OTA booking import failed for revision %s", revision.get("id"))
                blocked.add(booking_id)
    return saved
