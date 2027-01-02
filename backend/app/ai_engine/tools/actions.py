from sqlmodel import select
from app.rooms.room import RoomType
from app.rate_plans.promo import PromoCode
from app.loyalty.points import return_points
from app.rate_plans.promo_usage import release_promo
from app.core.db.database import engine
from app.core.utils.time import utcnow
from sqlalchemy.orm import sessionmaker
import logging

logger = logging.getLogger(__name__)

# Roles permitted to perform destructive / money-affecting changes via the
# assistant. STAFF is intentionally excluded (CLAUDE.md RBAC: STAFF cannot modify
# critical data). The agno requires_confirmation gate only enforces hotelier
# approval — it does NOT check role — so each money-affecting tool must verify
# this itself.
_DESTRUCTIVE_ALLOWED_ROLES = {"OWNER", "MANAGER", "SUPER_ADMIN"}
# Back-compat alias (used by cancel logic / tests).
_CANCEL_ALLOWED_ROLES = _DESTRUCTIVE_ALLOWED_ROLES

_PERMISSION_DENIED = (
    "ERROR: You do not have permission to perform this action. "
    "Only an OWNER or MANAGER can — please ask them."
)


def _role_allows_destructive(user) -> bool:
    role = getattr(user.role, "value", str(user.role)).upper()
    return role in _DESTRUCTIVE_ALLOWED_ROLES


async def find_room_type(session, hotel_id: str, name: str):
    """(room, None) for the one room type meant by `name`, else (None, why not).

    Never guesses: "Deluxe" must not change "Deluxe Suite" when both could match.
    """
    wanted = (name or "").strip().lower()
    rooms = (await session.execute(select(RoomType).where(RoomType.hotel_id == hotel_id))).scalars().all()
    exact = [r for r in rooms if r.name.strip().lower() == wanted]
    matches = exact or [r for r in rooms if wanted and wanted in r.name.lower()]
    if len(matches) == 1:
        return matches[0], None
    names = ", ".join(sorted(r.name for r in (matches or rooms))) or "none"
    if matches:
        return None, f"ERROR: '{name}' matches more than one room type ({names}). Ask which one."
    return None, f"ERROR: Room '{name}' not found. Room types: {names}."


def _clear_room_caches(hotel_id: str) -> None:
    from app.ai_engine.guest_agent import invalidate_guest_agent_cache
    from app.calendar import clear_availability_cache
    from app.core.cache.cache import invalidate_cache
    clear_availability_cache(hotel_id)
    invalidate_cache(f"rooms:{hotel_id}:*")
    invalidate_cache(f"room:{hotel_id}:*")
    invalidate_guest_agent_cache(hotel_id)


# Logic functions to be wrapped as @tool in agent.py


async def logic_cancel_booking(session, user, booking_number: str) -> str:
    """Cancel a single booking — destructive, role-gated, status-guarded, audited.

    Lives here (not as a closure in agent.py) so it can be unit-tested directly.

    The hotelier's explicit go-ahead is enforced one layer up by agno's
    human-in-the-loop gate (`@tool(requires_confirmation=True)`), which pauses the
    run and will not invoke this function until the hotelier clicks "Proceed". By
    the time we get here, consent has already been given — so this function just
    performs the cancellation, with these server-side safety layers that the LLM
    cannot talk its way past:

      - RBAC: only OWNER / MANAGER / SUPER_ADMIN may cancel.
      - Status guard: a CHECKED_IN / CHECKED_OUT stay can't be cancelled here.
      - Tenant isolation: the booking must belong to the caller's hotel.
      - Audit: writes a BookingTimeline row attributing the change to the AI agent.
    """
    # Imported here to avoid a heavy import at module load for the tool layer.
    from app.bookings.booking import Booking, BookingStatus
    from app.bookings.timeline import BookingTimeline

    role = getattr(user.role, "value", str(user.role)).upper()
    if role not in _CANCEL_ALLOWED_ROLES:
        return (
            "ERROR: You do not have permission to cancel bookings. "
            "Only an OWNER or MANAGER can do this — please ask them."
        )

    try:
        result = await session.execute(
            select(Booking).where(
                Booking.hotel_id == user.hotel_id,
                Booking.booking_number == booking_number,
            )
        )
        booking = result.scalar_one_or_none()

        if not booking:
            return f"ERROR: Booking {booking_number} not found in this hotel."

        if booking.status == BookingStatus.CANCELLED:
            return f"Booking {booking_number} is already cancelled (no action taken)."

        if booking.status in (BookingStatus.CHECKED_IN, BookingStatus.CHECKED_OUT):
            return (
                f"ERROR: Booking {booking_number} is '{booking.status.value}'. "
                "A checked-in or checked-out booking cannot be cancelled from the "
                "assistant — handle it at the front desk."
            )

        old_status = booking.status
        booking.status = BookingStatus.CANCELLED
        booking.updated_at = utcnow()
        await release_promo(session, booking)
        await return_points(session, booking)
        session.add(booking)
        session.add(BookingTimeline(
            booking_id=booking.id,
            event_type="booking_cancelled",
            old_value=old_status.value,
            new_value=BookingStatus.CANCELLED.value,
            message=f"Cancelled via AI assistant on hotelier confirmation (user {user.id}).",
            changed_by="ai_agent",
        ))
        await session.commit()
        await session.refresh(booking)
        from app.bookings.bookings import _clear_booking_caches
        from app.calendar import clear_availability_cache
        clear_availability_cache(user.hotel_id)
        _clear_booking_caches(user.hotel_id)

        logger.info(f"Booking {booking_number} cancelled via AI assistant by user {user.id}")
        return f"SUCCESS: Booking {booking_number} has been cancelled."
    except Exception as e:
        await session.rollback()
        logger.error(f"logic_cancel_booking {booking_number}: {e}", exc_info=True)
        return (
            f"ERROR cancelling {booking_number}: database error — {type(e).__name__}. "
            "Please try again one at a time."
        )


async def logic_update_room_price(session, user, room_name: str, new_price: float) -> str:
    """Updates the base price of a room type. Money-affecting → OWNER/MANAGER only."""
    # RBAC: requires_confirmation gates approval, not role — enforce role here too.
    if not _role_allows_destructive(user):
        return _PERMISSION_DENIED
    # SECURITY: Input validation
    if not new_price > 0:  # also refuses NaN
        return "ERROR: Price must be more than zero."
    if new_price > 1000000:
        return "ERROR: Price seems unreasonably high. Maximum allowed is 10,00,000."
    
    room, problem = await find_room_type(session, user.hotel_id, room_name)
    if not room:
        return problem
    
    old_price = room.base_price
    room.base_price = new_price
    session.add(room)
    await session.commit()
    await session.refresh(room)
    _clear_room_caches(user.hotel_id)

    logger.info(f"Room price updated: {room.name} from {old_price} to {new_price} by hotel {user.hotel_id}")
    return f"SUCCESS: Updated {room.name} price from {old_price} to {new_price}."


async def logic_create_promo_code(session, user, code: str, discount_percent: int) -> str:
    """Creates a new promo code. Money-affecting → OWNER/MANAGER only."""
    # RBAC: requires_confirmation gates approval, not role — enforce role here too.
    if not _role_allows_destructive(user):
        return _PERMISSION_DENIED
    # SECURITY: Input validation
    if not code or len(code) < 3:
        return "ERROR: Promo code must be at least 3 characters."
    if len(code) > 20:
        return "ERROR: Promo code cannot exceed 20 characters."
    if not code.isalnum():
        return "ERROR: Promo code must be alphanumeric only."
    if discount_percent < 1 or discount_percent > 100:
        return "ERROR: Discount must be between 1% and 100%."
    
    # Check if exists
    query = select(PromoCode).where(
        PromoCode.hotel_id == user.hotel_id,
        PromoCode.code == code.upper()
    )
    result = await session.execute(query)
    existing = result.scalars().first()
    
    if existing:
        return f"Promo code '{code}' already exists."
    
    new_promo = PromoCode(
        hotel_id=user.hotel_id,
        code=code.upper(),
        discount_value=discount_percent,
        is_active=True
    )
    session.add(new_promo)
    await session.commit()
    
    logger.info(f"Promo code created: {code.upper()} with {discount_percent}% discount for hotel {user.hotel_id}")
    return f"SUCCESS: Created promo code '{code.upper()}' with {discount_percent}% discount."



async def logic_update_calendar(user, room_name: str, start_date: str, end_date: str, weekdays=None, **changes) -> str:
    """Prices and stay rules for dates, saved the way the Availability page saves them."""
    from fastapi import HTTPException
    from pydantic import ValidationError
    from sqlalchemy.ext.asyncio import AsyncSession
    from app.calendar.write import BulkChange, bulk_update

    if not _role_allows_destructive(user):
        return _PERMISSION_DENIED
    changes = {field: value for field, value in changes.items() if value is not None}
    # Its own session: a refusal part way is dropped whole and leaves the chat's session alone.
    async with AsyncSession(engine, expire_on_commit=False) as own:
        room, problem = await find_room_type(own, user.hotel_id, room_name)
        if not room:
            return problem
        try:
            await bulk_update(BulkChange(changes=[{
                "room_type_id": room.id, "date_from": start_date, "date_to": end_date,
                "weekdays": weekdays or None, **changes}]), user, own)
        except ValidationError as e:
            return "ERROR: " + "; ".join(x["msg"] for x in e.errors()) + ". Nothing was changed."
        except HTTPException as e:
            return f"ERROR: {e.detail} Nothing was changed."
    done = ", ".join(f"{field.replace('_', ' ')} = {value}" for field, value in changes.items())
    return f"SUCCESS: {room.name}, {start_date} to {end_date}{' on the chosen weekdays' if weekdays else ''}: {done}."


async def logic_update_booking(user, booking_number: str, status: str = "", check_in: str = "", check_out: str = "") -> str:
    """Confirm, check in, check out or move one booking, the way the Bookings page does it."""
    from fastapi import BackgroundTasks, HTTPException
    from pydantic import ValidationError
    from sqlalchemy.ext.asyncio import AsyncSession
    from app.bookings.booking import Booking, BookingStatus, BookingUpdate
    from app.bookings.bookings import update_booking

    # Which step may follow which. Cancelling has its own tool.
    allowed = {"confirmed": {"pending"}, "checked_in": {"pending", "confirmed"}, "checked_out": {"checked_in"}}
    if status and status not in allowed:
        return "ERROR: The status can be confirmed, checked_in or checked_out."
    wanted = {k: v for k, v in {"status": status, "check_in": check_in, "check_out": check_out}.items() if v}
    if not wanted:
        return "ERROR: Say what to change: the status or the dates."
    after = BackgroundTasks()
    async with AsyncSession(engine, expire_on_commit=False) as own:
        booking = (await own.execute(select(Booking).where(
            Booking.hotel_id == user.hotel_id, Booking.booking_number == booking_number))).scalar_one_or_none()
        if not booking:
            return f"ERROR: Booking {booking_number} not found in this hotel."
        now = booking.status.value
        if status and now not in allowed[status]:
            return f"ERROR: Booking {booking_number} is {now}, so it cannot be changed to {status}."
        if not status and booking.status not in (BookingStatus.PENDING, BookingStatus.CONFIRMED, BookingStatus.CHECKED_IN):
            return f"ERROR: Booking {booking_number} is {now}. Its dates cannot be changed."
        try:
            saved = await update_booking(booking.id, BookingUpdate(**wanted), user, own, after)
        except ValidationError as e:
            return "ERROR: " + "; ".join(x["msg"] for x in e.errors()) + ". Nothing was changed."
        except HTTPException as e:
            return f"ERROR: {e.detail} Nothing was changed."
    await after()  # history entry and the live update of open dashboards
    return (f"SUCCESS: Booking {booking_number} is now {saved['status'].value}, {saved['check_in']} to {saved['check_out']}, "
            f"₹{saved['total_amount']:,.0f}.")
