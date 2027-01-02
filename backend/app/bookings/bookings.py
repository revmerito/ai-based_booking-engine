"""
Bookings Router
Booking CRUD aur guest management.
Bookings page ke liye.
"""
from typing import List, Optional
from datetime import datetime
from fastapi import APIRouter, HTTPException, status, Query, BackgroundTasks
from sqlmodel import select
import uuid

from fastapi import Request
from app.core.auth.deps import CurrentUser, DbSession
from app.core.cache.cache import cache_response, invalidate_cache
from app.bookings.timeline import BookingTimeline
from app.bookings.booking import (
    Booking, BookingCreate, BookingRead, BookingUpdate,
    Guest, GuestCreate, GuestRead, BookingStatus, BookingSource,
)
from app.bookings.guest_lookup import find_guest
from app.loyalty.points import return_points, retake_points
from app.rate_plans.promo_usage import release_promo, retake_promo
from app.rooms.room import RoomType
from app.calendar import clear_availability_cache
from app.services.email_service import get_email_service
from app.core.cache.redis_client import redis_client as _redis

def _clear_booking_caches(hotel_id: str):
    """Clear all booking-related caches when bookings change."""
    try:
        _redis.delete_pattern(f"dashboard_stats:{hotel_id}:*")
        _redis.delete_pattern(f"dashboard_recent_bookings:{hotel_id}:*")
        _redis.delete_pattern(f"bookings:{hotel_id}:*")
        _redis.delete_pattern(f"reports_dashboard:{hotel_id}:*")
        _redis.delete_pattern(f"reports_occupancy:{hotel_id}:*")
        _redis.delete_pattern(f"analytics_dashboard:{hotel_id}:*")  # every Analytics tab
    except Exception:
        pass

# Keep old name as alias for compatibility with existing callers
_clear_dashboard_cache = _clear_booking_caches

router = APIRouter(prefix="/bookings", tags=["Bookings"])


def generate_booking_number() -> str:
    """Unique booking number generate karta hai"""
    timestamp = datetime.utcnow().strftime("%Y%m%d")
    unique_part = str(uuid.uuid4())[:6].upper()
    return f"BK{timestamp}{unique_part}"


@router.get("", response_model=List[BookingRead])
@cache_response(expire=30, key_prefix="bookings")
async def get_bookings(
    request: Request,
    current_user: CurrentUser,
    session: DbSession,
    status_filter: Optional[BookingStatus] = Query(None, alias="status"),
    source_filter: Optional[BookingSource] = Query(None, alias="source"),
    limit: int = Query(50, le=100),
    offset: int = Query(0, ge=0)
):
    """
    Hotel ki saari bookings get karo.
    Optional status / source filter ke saath.
    """
    query = select(Booking).where(Booking.hotel_id == current_user.hotel_id)

    if status_filter:
        query = query.where(Booking.status == status_filter)

    if source_filter:
        query = query.where(Booking.source == source_filter)
    
    query = query.offset(offset).limit(limit).order_by(Booking.created_at.desc())
    
    result = await session.execute(query)
    bookings = result.scalars().all()
    
    # 1. Collect unique Guest IDs
    guest_ids = [b.guest_id for b in bookings if b.guest_id]
    guests_map = {}
    
    if guest_ids:
        # 2. Batch fetch all guests in one single query
        guest_query = select(Guest).where(Guest.id.in_(guest_ids))
        guest_res = await session.execute(guest_query)
        guests_map = {g.id: g for g in guest_res.scalars().all()}
    
    # 3. Attach guest data
    booking_responses = []
    for booking in bookings:
        guest = guests_map.get(booking.guest_id)
        booking_dict = booking.model_dump()
        booking_dict["guest"] = guest.model_dump() if guest else {}
        booking_responses.append(booking_dict)
    
    return booking_responses


@router.post("", response_model=BookingRead, status_code=status.HTTP_201_CREATED)
async def create_booking(
    booking_data: BookingCreate,
    current_user: CurrentUser,
    session: DbSession,
    background_tasks: BackgroundTasks
):
    """
    New booking create karo.
    Guest bhi saath mein create hota hai.
    """
    # Create or find guest
    guest_data = booking_data.guest
    
    # Same email with another name or phone is another person.
    guest = await find_guest(
        session, current_user.hotel_id, guest_data.email,
        guest_data.first_name, guest_data.last_name, guest_data.phone,
    )
    
    if not guest:
        guest = Guest(
            **guest_data.model_dump(),
            hotel_id=current_user.hotel_id
        )
        session.add(guest)
        await session.flush()
    
    # Create booking
    # --- CONCURRENCY SAFETY: Lock room inventory during transaction ---
    rooms_list = []
    from app.brand_console.hotel import Hotel
    from app.rate_plans.rates import RatePlan
    hotel = await session.get(Hotel, current_user.hotel_id)

    # Go public reservations use the same globally ordered row locks. Acquire
    # the full set once, before processing rooms, to avoid deadlocks between
    # an admin's input order and a concurrent public multi-room booking.
    requested_room_ids = sorted({r.get("room_type_id") for r in booking_data.rooms if r.get("room_type_id")})
    locked_result = await session.execute(
        select(RoomType).where(
            RoomType.id.in_(requested_room_ids),
            RoomType.hotel_id == current_user.hotel_id,
        ).order_by(RoomType.id).with_for_update()
    )
    locked_room_types = {room.id: room for room in locked_result.scalars().all()}
    for room_req in booking_data.rooms:
        rt_id = room_req.get("room_type_id")
        # Lock this room type for the duration of this transaction.
        # SECURITY (TEN-02): scope to the caller's hotel so a foreign
        # room_type_id can't disclose another tenant's policy config or
        # lock another tenant's inventory row.
        room_type = locked_room_types.get(rt_id)

        if not room_type:
             raise HTTPException(status_code=404, detail=f"Room type {rt_id} not found")
             
        # Freeze the hotel-configured cancellation terms (see cancellation.py).
        from app.guest_booking.cancellation import cancellation_terms
        rp_id = room_req.get("rate_plan_id")
        plan_override = {}
        if room_type and rp_id:
            overrides = getattr(room_type, "rate_plan_overrides", {}) or {}
            plan_override = overrides.get(rp_id) or {} if isinstance(overrides, dict) else {}
        rp = None
        if rp_id:
            # SECURITY (TEN-02): only honour a rate plan owned by this hotel.
            rp = await session.get(RatePlan, rp_id)
            if not rp or rp.hotel_id != current_user.hotel_id:
                rp = None
        room_dict = dict(room_req)
        room_dict.update(cancellation_terms(rp, plan_override, (hotel.settings or {}) if hotel else {}, booking_data.check_in))
        rooms_list.append(room_dict)

    # Get Hotel Settings for Tax rules
    settings = hotel.settings if hotel and hotel.settings else {}
    tax_name = settings.get("tax_name", "GST")
    room_tax_rate = float(settings.get("room_tax_rate", 0.0))
    room_tax_type = settings.get("room_tax_type", "exclusive")
    room_tax_calculation_method = settings.get("room_tax_calculation_method", "flat")
    room_tax_slabs = settings.get("room_tax_slabs", [])
    addon_tax_rate = float(settings.get("addon_tax_rate", 0.0))
    addon_tax_type = settings.get("addon_tax_type", "exclusive")

    def resolve_room_rate_tax(nightly_price: float) -> float:
        if room_tax_calculation_method == "flat":
            return room_tax_rate
        for slab in room_tax_slabs:
            if float(slab.get("from", 0.0)) <= nightly_price <= float(slab.get("to", 999999.0)):
                return float(slab.get("rate", 0.0))
        if nightly_price < 1000:
            return 0.0
        elif nightly_price < 7500:
            return 12.0
        else:
            return 18.0

    # Calculate room subtotal & room tax
    room_subtotal = 0.0
    room_tax_amount = 0.0
    for room in rooms_list:
        price_per_night = room.get("price_per_night")
        total_price = room.get("total_price", 0.0)
        if price_per_night is None:
            nights = (booking_data.check_out - booking_data.check_in).days
            if nights < 1:
                nights = 1
            price_per_night = total_price / nights
        
        r_rate = resolve_room_rate_tax(float(price_per_night))
        r_total = float(total_price)
        if room_tax_type == "inclusive":
            r_sub = r_total / (1 + (r_rate / 100))
            r_tax = r_total - r_sub
        else:
            r_sub = r_total
            r_tax = r_total * (r_rate / 100)
        room_subtotal += r_sub
        room_tax_amount += r_tax

    addon_total = sum(addon.get("price", 0) for addon in booking_data.addons) if booking_data.addons else 0.0
    
    if addon_tax_type == "inclusive":
        addon_subtotal = addon_total / (1 + (addon_tax_rate / 100))
        addon_tax_amount = addon_total - addon_subtotal
    else:
        addon_subtotal = addon_total
        addon_tax_amount = addon_total * (addon_tax_rate / 100)
        
    subtotal_amount = round(room_subtotal + addon_subtotal, 2)
    tax_amount = round(room_tax_amount + addon_tax_amount, 2)
    total_before_discount = subtotal_amount + tax_amount
    
    # Apply Promo Code if valid on backend
    discount_amount = 0.0
    from app.rate_plans.promo import PromoCode
    if booking_data.promo_code:
        promo_query = select(PromoCode).where(
            PromoCode.code == booking_data.promo_code,
            PromoCode.hotel_id == current_user.hotel_id,
            PromoCode.is_active == True
        )
        promo_res = await session.execute(promo_query)
        promo = promo_res.scalar_one_or_none()
        if promo:
            if promo.discount_type == "percentage":
                discount_amount = (total_before_discount * promo.discount_value) / 100
            elif promo.discount_type == "free_night":
                discount_amount = total_before_discount / max(1, (booking_data.check_out - booking_data.check_in).days)
            else:
                discount_amount = promo.discount_value
            discount_amount = min(discount_amount, total_before_discount)
            # Increment usage
            promo.current_usage = (promo.current_usage or 0) + 1
            session.add(promo)
            
    total_amount = round(total_before_discount - discount_amount, 2)
    discount_amount = round(discount_amount, 2)
    
    tax_details = {
        "tax_name": tax_name,
        "room_tax_rate": room_tax_rate,
        "room_tax_type": room_tax_type,
        "room_base_amount": round(room_subtotal, 2),
        "room_tax_amount": round(room_tax_amount, 2),
        "addon_tax_rate": addon_tax_rate,
        "addon_tax_type": addon_tax_type,
        "addon_base_amount": round(addon_subtotal, 2),
        "addon_tax_amount": round(addon_tax_amount, 2)
    }

    addons_list = [dict(addon) for addon in booking_data.addons] if booking_data.addons else []

    booking = Booking(
        hotel_id=current_user.hotel_id,
        guest_id=guest.id,
        booking_number=generate_booking_number(),
        check_in=booking_data.check_in,
        check_out=booking_data.check_out,
        rooms=rooms_list,
        addons=addons_list,
        special_requests=booking_data.special_requests,
        promo_code=booking_data.promo_code,
        total_amount=total_amount,
        subtotal_amount=subtotal_amount,
        tax_amount=tax_amount,
        discount_amount=discount_amount,
        tax_details=tax_details,
        status=BookingStatus.PENDING,
        source=booking_data.source,
    )
    session.add(booking)
    await session.flush() # Get booking ID
    
    from app.core.utils.tasks import log_timeline_task
    # Log to Timeline in background
    background_tasks.add_task(
        log_timeline_task,
        booking_id=booking.id,
        event_type="booking_created",
        old_value=None,
        new_value=BookingStatus.PENDING,
        message=f"New booking created via {booking.source}",
        changed_by=str(current_user.id)
    )
    
    await session.commit()
    clear_availability_cache(current_user.hotel_id)
    _clear_dashboard_cache(current_user.hotel_id)
    await session.refresh(booking)
    await session.refresh(guest)

    from app.system.ws import broadcast_to_hotel
    background_tasks.add_task(
        broadcast_to_hotel, current_user.hotel_id, "booking_created", {
            "booking_number": booking.booking_number,
            "guest_name": f"{guest.first_name} {guest.last_name}",
            "room": booking.rooms[0].get("room_type_name", "Room") if booking.rooms else "Room",
            "check_in": str(booking.check_in),
            "total_amount": booking.total_amount,
            "status": booking.status.value,
        }
    )

    # Enqueue Email Notifications
    email_service = await get_email_service()

    # Resolve Vault secrets before background task — session closes after response
    from app.core.auth.vault import resolve_settings_secrets
    h_settings = await resolve_settings_secrets(
        session, hotel.settings if hotel and hotel.settings else {}
    )

    guest_name = f"{guest.first_name} {guest.last_name}"
    booking_id, booking_number = booking.id, booking.booking_number
    check_in, check_out, booking_total = str(booking.check_in), str(booking.check_out), booking.total_amount
    guest_email = guest.email
    # Hotel's contact email; empty falls back to the platform address.
    hotel_emails = hotel.contact.get("email", "") if hotel and hotel.contact else ""

    async def send_booking_emails():
        from app.bookings.booking_email import queue_booking_email
        if await queue_booking_email(booking_id, "booking_confirmed"):
            return
        if guest_email:
            await email_service.send_guest_booking_confirmation(
                guest_email=guest_email, guest_name=guest_name, booking_number=booking_number,
                check_in=check_in, check_out=check_out, total_amount=booking_total, hotel_settings=h_settings,
            )
        await email_service.send_hotel_booking_notification(
            hotel_emails=hotel_emails, booking_number=booking_number, guest_name=guest_name,
            check_in=check_in, check_out=check_out, total_amount=booking_total, hotel_settings=h_settings,
        )

    background_tasks.add_task(send_booking_emails)

    try:
        import sentry_sdk
        sentry_sdk.add_breadcrumb(
            category="booking",
            message="booking_created",
            level="info",
            data={
                "booking_id": str(booking.id),
                "booking_number": booking.booking_number,
                "hotel_id": str(booking.hotel_id),
                "total_amount": float(booking.total_amount),
                "source": str(booking.source),
                "rooms_count": len(rooms_list),
            },
        )
    except Exception:
        pass

    response = booking.model_dump()
    response["guest"] = guest.model_dump()
    return response



# ============== Guest Endpoints ==============

@router.get("/guests", response_model=List[GuestRead], tags=["Guests"])
async def get_guests(
    current_user: CurrentUser,
    session: DbSession,
    limit: int = Query(100, le=500),
    offset: int = Query(0, ge=0),
):
    """Hotel ke guests get karo (paginated).

    DB-02: previously returned the entire guest table for the hotel with no
    limit — an OOM/timeout risk for properties with large guest histories.
    """
    result = await session.execute(
        select(Guest)
        .where(Guest.hotel_id == current_user.hotel_id)
        .order_by(Guest.id)
        .limit(limit)
        .offset(offset)
    )
    return result.scalars().all()


@router.get("/guests/stats", response_model=dict, tags=["Guests"])
async def get_guest_stats(current_user: CurrentUser, session: DbSession):
    """
    Guest statistics calculation.
    Repeat guests = Guests with > 1 total bookings.
    """
    from sqlalchemy import func
    
    # Count bookings per guest for this hotel
    # Subquery to count bookings by guest
    # Using raw SQL or complex query building for simplicity:
    # Select guest_id, count(*) from bookings where hotel_id = X group by guest_id having count(*) > 1
    
    # Optimized approach:
    query = select(Booking.guest_id).where(Booking.hotel_id == current_user.hotel_id).group_by(Booking.guest_id).having(func.count(Booking.id) > 1)
    result = await session.execute(query)
    repeat_guests_count = len(result.all())
    
    return {
        "repeat_guests": repeat_guests_count,
        "total_guests": 0 # Frontend can calculate total from list, or we add here
    }


@router.get("/{booking_id}", response_model=BookingRead)
async def get_booking(booking_id: str, current_user: CurrentUser, session: DbSession):
    """Single booking get karo"""
    result = await session.execute(
        select(Booking).where(
            Booking.id == booking_id,
            Booking.hotel_id == current_user.hotel_id
        )
    )
    booking = result.scalar_one_or_none()
    
    if not booking:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Booking not found"
        )
    
    guest_result = await session.execute(select(Guest).where(Guest.id == booking.guest_id))
    guest = guest_result.scalar_one_or_none()
    
    response = booking.model_dump()
    response["guest"] = guest.model_dump() if guest else {}
    return response


@router.patch("/{booking_id}", response_model=BookingRead)
async def update_booking(
    booking_id: str,
    booking_update: BookingUpdate,
    current_user: CurrentUser,
    session: DbSession,
    background_tasks: BackgroundTasks
):
    """Booking status/details update karo"""
    result = await session.execute(
        select(Booking).where(
            Booking.id == booking_id,
            Booking.hotel_id == current_user.hotel_id
        )
    )
    booking = result.scalar_one_or_none()
    
    if not booking:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Booking not found"
        )
    
    update_data = booking_update.model_dump(exclude_unset=True)
    new_check_in = update_data.pop("check_in", None) or booking.check_in
    new_check_out = update_data.pop("check_out", None) or booking.check_out
    wanted_status = update_data.get("status") or booking.status
    moving = (new_check_in, new_check_out) != (booking.check_in, booking.check_out)
    reopening = booking.status == BookingStatus.CANCELLED and wanted_status != BookingStatus.CANCELLED
    old_dates = f"{booking.check_in} to {booking.check_out}"
    if moving or reopening:
        from app.bookings.stay_dates import assert_rooms_free, lock_booking_rooms, move_stay
        # Rooms first, then the booking: the order the booking service uses.
        locked_rooms = await lock_booking_rooms(session, booking)
        await session.refresh(booking, with_for_update=True)
        if moving:
            if wanted_status == BookingStatus.CANCELLED:
                raise HTTPException(status_code=409, detail="A cancelled booking's dates cannot be changed.")
            await move_stay(session, booking, locked_rooms, new_check_in, new_check_out)
        else:
            await assert_rooms_free(session, booking, locked_rooms, booking.check_in, booking.check_out)

    old_status = booking.status
    for field, value in update_data.items():
        setattr(booking, field, value)
    
    new_status = booking.status
    
    if new_status == BookingStatus.CANCELLED and old_status != BookingStatus.CANCELLED:
        if old_status == BookingStatus.CANCEL_REQUESTED:
            # Keep pre-calculated values from guest request time
            pass
        else:
            from app.guest_booking.cancellation import calculate_cancellation_fee
            from app.brand_console.hotel import Hotel
            _hotel = await session.get(Hotel, booking.hotel_id)
            fee, refund, ref_status = calculate_cancellation_fee(
                booking, (_hotel.settings or {}) if _hotel else {})
            booking.cancellation_fee = fee
            booking.refund_amount = refund
            booking.refund_status = ref_status
    elif old_status == BookingStatus.CANCEL_REQUESTED and new_status != BookingStatus.CANCEL_REQUESTED:
        # Request was rejected, reset cancellation details
        booking.cancellation_fee = 0.0
        booking.refund_amount = 0.0
        booking.refund_status = "none"

    if new_status == BookingStatus.CANCELLED and old_status != BookingStatus.CANCELLED:
        await release_promo(session, booking)
        await return_points(session, booking)
    elif old_status == BookingStatus.CANCELLED and new_status != BookingStatus.CANCELLED:
        await retake_promo(session, booking)
        await retake_points(session, booking)

    if moving:
        from app.core.utils.tasks import log_timeline_task
        new_dates = f"{booking.check_in} to {booking.check_out}"
        background_tasks.add_task(
            log_timeline_task, booking_id=booking.id, event_type="dates_changed",
            old_value=old_dates, new_value=new_dates,
            message=f"Stay moved from {old_dates} to {new_dates}", changed_by=str(current_user.id),
        )

    # Log to timeline in background if status changed
    if old_status != new_status:
        from app.core.utils.tasks import log_timeline_task
        background_tasks.add_task(
            log_timeline_task,
            booking_id=booking.id,
            event_type="status_change",
            old_value=old_status,
            new_value=new_status,
            message=f"Booking status updated from {old_status} to {new_status}",
            changed_by=str(current_user.id)
        )
        # Loyalty for a finished stay is awarded by the booking service (loyalty.go).
        
    booking.updated_at = datetime.utcnow()
    session.add(booking)
    await session.commit()
    clear_availability_cache(current_user.hotel_id)
    _clear_dashboard_cache(current_user.hotel_id)
    await session.refresh(booking)

    from app.system.ws import broadcast_to_hotel
    event_type = "booking_cancelled" if new_status == BookingStatus.CANCELLED else "booking_updated"
    background_tasks.add_task(
        broadcast_to_hotel, current_user.hotel_id, event_type, {
            "booking_id": booking.id,
            "booking_number": booking.booking_number,
            "status": booking.status.value,
            "old_status": old_status.value if old_status != new_status else booking.status.value,
        }
    )

    if new_status == BookingStatus.CANCELLED and old_status != BookingStatus.CANCELLED:
        # The guest must hear about it also when the hotel cancels.
        from app.bookings.booking_email import queue_booking_email
        background_tasks.add_task(queue_booking_email, booking.id, "booking_cancelled")

    guest_result = await session.execute(select(Guest).where(Guest.id == booking.guest_id))
    guest = guest_result.scalar_one_or_none()

    response = booking.model_dump()
    response["guest"] = guest.model_dump() if guest else {}
    return response





