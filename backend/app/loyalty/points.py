"""Keep a guest's points in step with cancelled bookings.

Mirrors returnPoints in public-booking/internal/booking/cancellation.go. A
booking stores the money value of its points; tax_details["points_returned"]
records how many points a cancellation gave back.
"""
from fastapi import HTTPException, status
from sqlalchemy import func, or_, update
from sqlmodel import select

from app.bookings.booking import Guest
from app.brand_console.hotel import Hotel
from app.loyalty.loyalty_model import GuestLoyalty, LoyaltyProgram


async def _wallet(session, booking):
    """(wallet id, chain id) for the booking's guest."""
    hotel = await session.get(Hotel, booking.hotel_id)
    guest = await session.get(Guest, booking.guest_id)
    chain_id = hotel.chain_id if hotel else None
    if not guest:
        return None, chain_id
    scope = GuestLoyalty.chain_id == chain_id if chain_id else GuestLoyalty.hotel_id == booking.hotel_id
    wallet_id = (await session.execute(
        select(GuestLoyalty.id)
        .where(func.lower(GuestLoyalty.guest_email) == (guest.email or "").lower(), scope)
        .order_by(GuestLoyalty.id).limit(1)
    )).scalar_one_or_none()
    return wallet_id, chain_id


async def return_points(session, booking) -> None:
    """Give the points back. Call when a booking becomes cancelled, after its
    fee is set: points follow the money, so they stay used when the terms
    charge the guest."""
    value = float(booking.loyalty_points_redeemed or 0)
    details = booking.tax_details or {}
    if value <= 0 or details.get("points_returned"):
        return
    if (booking.cancellation_fee or 0) > 0 or booking.refund_status == "retained":
        return
    wallet_id, chain_id = await _wallet(session, booking)
    if not wallet_id:
        return
    scope = LoyaltyProgram.hotel_id == booking.hotel_id
    if chain_id:
        scope = or_(scope, LoyaltyProgram.chain_id == chain_id)
    rate = (await session.execute(
        select(LoyaltyProgram.point_value).where(LoyaltyProgram.point_value > 0, scope)
        .order_by(LoyaltyProgram.is_active.desc(), LoyaltyProgram.hotel_id.is_(None), LoyaltyProgram.id).limit(1)
    )).scalar_one_or_none()
    if not rate:
        return
    points = value / float(rate)
    await session.execute(
        update(GuestLoyalty).where(GuestLoyalty.id == wallet_id)
        .values(points_balance=GuestLoyalty.points_balance + points)
    )
    booking.tax_details = {**details, "points_returned": points}


async def retake_points(session, booking) -> None:
    """Use the returned points again. Call when a cancelled booking is made
    active; refuses if the guest has already spent them elsewhere."""
    details = dict(booking.tax_details or {})
    points = details.pop("points_returned", None)
    if not points:
        return
    wallet_id, _ = await _wallet(session, booking)
    taken = await session.execute(
        update(GuestLoyalty)
        .where(GuestLoyalty.id == wallet_id, GuestLoyalty.points_balance >= points - 0.001)
        .values(points_balance=GuestLoyalty.points_balance - points)
    )
    if taken.rowcount != 1:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="The guest has already used the loyalty points from this booking elsewhere. Please make a new booking.",
        )
    booking.tax_details = details
