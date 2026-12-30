"""Moving a booking to other nights: free rooms, price and cancellation terms."""
from collections import Counter, defaultdict
from datetime import date

from fastapi import HTTPException
from sqlmodel import select

from app.bookings.booking import Booking
from app.brand_console.hotel import Hotel
from app.calendar.rate_calendar import ONE_DAY, rooms_booked, span
from app.channel_manager.channel_manager_model import ChannelBooking
from app.guest_booking.cancellation import cancellation_terms
from app.rooms.room import RoomBlock, RoomType

MAX_NIGHTS = 365


async def lock_booking_rooms(session, booking: Booking) -> dict:
    """The booking's room types, locked in the order every reservation uses."""
    ids = {r.get("room_type_id") for r in booking.rooms or [] if isinstance(r, dict)} - {None}
    rooms = (await session.execute(
        select(RoomType).where(RoomType.hotel_id == booking.hotel_id, RoomType.id.in_(ids))
        .order_by(RoomType.id).with_for_update()
    )).scalars().all()
    return {room.id: room for room in rooms}


async def assert_rooms_free(session, booking: Booking, rooms: dict, check_in: date, check_out: date) -> None:
    """Refuse nights on which the booking's rooms are sold or blocked."""
    last = check_out - ONE_DAY
    wanted = Counter(r.get("room_type_id") for r in booking.rooms or [] if isinstance(r, dict))
    taken = await rooms_booked(session, booking.hotel_id, check_in, last, exclude=booking.id)
    blocked = defaultdict(int)
    for block in (await session.execute(select(RoomBlock).where(
        RoomBlock.hotel_id == booking.hotel_id, RoomBlock.start_date <= last, RoomBlock.end_date >= check_in,
    ))).scalars().all():
        for day in span(block.start_date, block.end_date, check_in, last):
            blocked[(block.room_type_id, day)] += block.blocked_count
    for room_id, room in rooms.items():
        for day in span(check_in, last, check_in, last):
            free = max(0, room.total_inventory - taken[(room_id, day)] - blocked[(room_id, day)])
            if wanted[room_id] > free:
                raise HTTPException(status_code=409, detail=(
                    f"{room.name}: {free} free on {day:%d %b %Y}, this booking needs {wanted[room_id]}. Nothing was changed."
                ))


async def move_stay(session, booking: Booking, rooms: dict, check_in: date, check_out: date) -> None:
    """Move the booking. More or fewer nights are charged at its own nightly rate."""
    nights = (check_out - check_in).days
    if nights < 1:
        raise HTTPException(status_code=422, detail="Check-out must be after check-in.")
    if nights > MAX_NIGHTS:
        raise HTTPException(status_code=422, detail="Choose a stay of one year or less.")
    if (await session.execute(select(ChannelBooking.booking_id).where(ChannelBooking.booking_id == booking.id))).first():
        raise HTTPException(status_code=409, detail="This booking came from a travel site. Change its dates there; they will update here.")
    await assert_rooms_free(session, booking, rooms, check_in, check_out)

    old_nights = max(1, (booking.check_out - booking.check_in).days)
    ratio = nights / old_nights
    hotel = await session.get(Hotel, booking.hotel_id)
    settings = (hotel.settings or {}) if hotel else {}
    old_rooms = [dict(r) for r in booking.rooms or []]
    new_rooms = []
    for room in old_rooms:
        if nights != old_nights and room.get("total_price") is not None:
            room = {**room, "total_price": round(float(room["total_price"]) * ratio, 2)}
        if "cancellation_hours" in room:  # same terms, worded for the new arrival date
            room = {**room, **cancellation_terms(None, room, settings, check_in)}
        new_rooms.append(room)

    if nights != old_nights:
        # Add-ons, discount and redeemed points stay as they were agreed.
        tax = dict(booking.tax_details or {})
        base = float(tax.get("room_base_amount", sum(float(r.get("total_price") or 0) for r in old_rooms)))
        room_tax = float(tax.get("room_tax_amount", 0 if booking.addons else booking.tax_amount or 0))
        base_change, tax_change = round(base * (ratio - 1), 2), round(room_tax * (ratio - 1), 2)
        if tax:
            tax.update(room_base_amount=round(base + base_change, 2), room_tax_amount=round(room_tax + tax_change, 2))
            booking.tax_details = tax
        if booking.subtotal_amount:
            booking.subtotal_amount = round(booking.subtotal_amount + base_change, 2)
            booking.tax_amount = round((booking.tax_amount or 0) + tax_change, 2)
        booking.total_amount = max(0.0, round(booking.total_amount + base_change + tax_change, 2))

    booking.rooms = new_rooms
    booking.check_in, booking.check_out = check_in, check_out
