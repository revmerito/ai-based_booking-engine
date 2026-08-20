"""
Helper functions for public booking creation:
  - generate_booking_number: unique human-readable booking ref
  - _update_guest_loyalty: update counters + mint reward promos on milestones
"""
import logging
import secrets
from datetime import datetime, date as _date

from sqlmodel import select, or_

from app.core.utils.time import utcnow
from app.bookings.booking import Guest
from app.brand_console.hotel import Hotel
from app.loyalty.loyalty_model import LoyaltyProgram, GuestLoyalty
from app.rate_plans.promo import PromoCode

logger = logging.getLogger(__name__)

import uuid


def generate_booking_number() -> str:
    """Unique booking reference in format BK{YYYYMMDD}{6-hex}."""
    timestamp = utcnow().strftime("%Y%m%d")
    unique_part = str(uuid.uuid4())[:6].upper()
    return f"BK{timestamp}{unique_part}"


async def _update_guest_loyalty(
    session,
    hotel_id: str,
    guest_email: str,
    total_amount: float,
    rooms_count: int,
) -> None:
    """
    Called every time a booking moves to CONFIRMED status.
    Updates GuestLoyalty counters and — when a milestone is hit — creates
    a single-use PromoCode so the loyalty-check endpoint can hand it to the guest.
    Runs inside the calling session; caller is responsible for commit.

    Errors are swallowed so loyalty tracking never breaks a booking confirmation.
    The body runs inside a SAVEPOINT: a DB error here rolls back only the
    loyalty writes. Without it the failure left the outer transaction unusable
    and the caller's next commit() died with PendingRollbackError, hiding the
    real cause behind this function's warning.
    """
    try:
        async with session.begin_nested():
            await _apply_guest_loyalty(session, hotel_id, guest_email, total_amount, rooms_count)
    except Exception as exc:
        logger.warning(f"_update_guest_loyalty failed for {guest_email}@{hotel_id}: {exc}")


async def _apply_guest_loyalty(
    session,
    hotel_id: str,
    guest_email: str,
    total_amount: float,
    rooms_count: int,
) -> None:
    """Loyalty counter/milestone writes. Wrapped in a savepoint by the caller."""
    prog_res = await session.execute(
        select(LoyaltyProgram).where(
            LoyaltyProgram.hotel_id == hotel_id,
            LoyaltyProgram.is_active == True,
        )
    )
    program = prog_res.scalar_one_or_none()
    if not program:
        return

    loyal_res = await session.execute(
        select(GuestLoyalty).where(
            GuestLoyalty.guest_email == guest_email,
            GuestLoyalty.hotel_id == hotel_id,
        )
    )
    loyal = loyal_res.scalar_one_or_none()
    if not loyal:
        loyal = GuestLoyalty(hotel_id=hotel_id, guest_email=guest_email)
        session.add(loyal)

    loyal.total_completed_bookings += 1
    loyal.total_rooms_booked += rooms_count
    loyal.total_spend = float(loyal.total_spend) + total_amount
    loyal.last_booking_at = datetime.utcnow()
    loyal.updated_at = datetime.utcnow()

    # Award points if the hotel's points wallet is enabled.
    if getattr(program, "points_enabled", False) and (program.points_per_currency or 0) > 0:
        loyal.points_balance = float(loyal.points_balance) + total_amount * program.points_per_currency

    session.add(loyal)

    milestones = program.milestones if program and program.milestones else []
    if not milestones and program and program.milestone_bookings and program.milestone_bookings > 0:
        milestones = [{
            "milestone_bookings": program.milestone_bookings,
            "reward_type": program.reward_type,
            "reward_value": program.reward_value,
            "reward_description": program.reward_description
        }]
        
    # Award the highest milestone this booking newly reaches. Exact equality
    # silently skipped any guest who was already past a threshold when the
    # hotelier configured it, and a milestone dict missing the key compared
    # against 0 and could never fire.
    previous_count = loyal.total_completed_bookings - 1
    just_hit_milestone = None
    for m in milestones:
        threshold = m.get("milestone_bookings")
        if not threshold or threshold <= 0:
            continue
        if previous_count < threshold <= loyal.total_completed_bookings:
            if (
                just_hit_milestone is None
                or threshold > just_hit_milestone.get("milestone_bookings", 0)
            ):
                just_hit_milestone = m

    if just_hit_milestone:
        code = f"LOYAL-{secrets.token_hex(4).upper()}-{loyal.total_completed_bookings}"
        r_type = just_hit_milestone.get("reward_type", "percentage")
        disc_type = "percentage" if r_type == "percentage" else "fixed_amount"
        disc_value = just_hit_milestone.get("reward_value", 10.0) if r_type != "free_night" else 100.0
        if r_type == "free_night":
            disc_type = "percentage"

        reward_desc = just_hit_milestone.get("reward_description") or program.program_name
        session.add(PromoCode(
            hotel_id=hotel_id,
            code=code,
            description=f"Loyalty reward for {guest_email} — {reward_desc}",
            discount_type=disc_type,
            discount_value=disc_value,
            max_usage=1,
            current_usage=0,
            is_active=True,
            end_date=_date.fromordinal(_date.today().toordinal() + 180),
        ))
        loyal.rewards_earned += 1
        session.add(loyal)
        logger.info(
            f"Loyalty milestone reached: hotel={hotel_id} guest={guest_email} "
            f"bookings={loyal.total_completed_bookings} coupon={code}"
        )


async def commit_booking_incentives(session, booking) -> None:
    """Apply a booking's promo usage and loyalty-point spend. Call on CONFIRM.

    Promo `current_usage` and the guest's `points_balance` used to be mutated
    while the booking was still PENDING, so an abandoned checkout permanently
    burned a limited promo and the guest's points with nothing to release them.
    They are now applied here, at the moment payment lands.

    Idempotent via `booking.incentives_committed`, because both confirmation
    paths (/razorpay/verify and the Razorpay webhook) can reach it.
    Runs inside the caller's transaction; the caller commits.
    """
    if getattr(booking, "incentives_committed", False):
        return

    # Mark first: even if a sub-step below finds nothing to do, this booking's
    # incentives are considered settled and must not be re-applied later.
    booking.incentives_committed = True
    session.add(booking)

    try:
        if booking.promo_code:
            # Same hotel/chain scoping the checkout used to resolve the code,
            # so we can never bump a different property's counter.
            hotel = await session.get(Hotel, booking.hotel_id)
            chain_id = hotel.chain_id if hotel else None
            promo = (await session.execute(
                select(PromoCode).where(
                    PromoCode.code == booking.promo_code,
                    or_(
                        PromoCode.hotel_id == booking.hotel_id,
                        PromoCode.chain_id == chain_id,
                    ),
                ).with_for_update()
            )).scalar_one_or_none()
            if promo:
                promo.current_usage = (promo.current_usage or 0) + 1
                session.add(promo)

        points = float(getattr(booking, "loyalty_points_redeemed", 0) or 0)
        if points > 0:
            guest = await session.get(Guest, booking.guest_id)
            if guest:
                loyal = (await session.execute(
                    select(GuestLoyalty).where(
                        GuestLoyalty.guest_email == guest.email,
                        GuestLoyalty.hotel_id == booking.hotel_id,
                    ).with_for_update()
                )).scalar_one_or_none()
                if loyal:
                    # Clamp: the balance may have moved since checkout began.
                    spend = min(float(loyal.points_balance or 0), points)
                    loyal.points_balance = float(loyal.points_balance or 0) - spend
                    session.add(loyal)
    except Exception as exc:
        # Never block a confirmed payment on incentive bookkeeping.
        logger.warning(
            f"commit_booking_incentives failed for booking {booking.id}: {exc}"
        )
