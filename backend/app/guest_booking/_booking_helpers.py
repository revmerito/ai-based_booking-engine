"""
Helper functions for public booking creation:
  - generate_booking_number: unique human-readable booking ref
  - _update_guest_loyalty: update counters + mint reward promos on milestones
"""
import logging
import secrets
from datetime import datetime, date as _date

from sqlmodel import select

from app.core.utils.time import utcnow
from app.loyalty.loyalty_model import LoyaltyProgram, GuestLoyalty
from app.rate_plans.promo import PromoCode

logger = logging.getLogger(__name__)

import uuid


def generate_booking_number() -> str:
    """Unique booking reference in format BK{YYYYMMDD}{6-hex}."""
    timestamp = utcnow().strftime("%Y%m%d")
    unique_part = str(uuid.uuid4())[:6].upper()
    return f"BK{timestamp}{unique_part}"


def earned_milestone(milestones: list, completed: int, rewards: int):
    """The reward for this booking, or None (mirrors earnedMilestone in loyalty.go).

    Pays on the exact count. A guest already past every milestone when the hotel
    set them up, who never got a reward, gets the highest one passed, once only.
    """
    counts = {int(m.get("milestone_bookings") or 0): m for m in reversed(milestones)}
    if completed in counts:
        return counts[completed]
    passed = [n for n in counts if 0 < n < completed]
    return counts[max(passed)] if passed and not rewards else None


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
    """
    try:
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
            
        just_hit_milestone = earned_milestone(
            milestones, loyal.total_completed_bookings, loyal.rewards_earned or 0)

        if just_hit_milestone:
            code = f"LOYAL-{secrets.token_hex(4).upper()}-{loyal.total_completed_bookings}"
            r_type = just_hit_milestone.get("reward_type", "percentage")
            # "free_night" takes one night's share off the stay, not the whole bill.
            disc_type = r_type if r_type in ("percentage", "free_night") else "fixed_amount"
            disc_value = just_hit_milestone.get("reward_value", 10.0) if r_type != "free_night" else 1.0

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
    except Exception as exc:
        logger.warning(f"_update_guest_loyalty failed for {guest_email}@{hotel_id}: {exc}")
