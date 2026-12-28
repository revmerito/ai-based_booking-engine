"""Keep a promo code's use count in step with cancelled bookings."""
from sqlalchemy import or_, update
from sqlmodel import select

from app.brand_console.hotel import Hotel
from app.rate_plans.promo import PromoCode


async def _change(session, booking, delta: int) -> None:
    # A code that gave no discount was never counted.
    if not booking.promo_code or not (booking.discount_amount or 0) > 0:
        return
    hotel = await session.get(Hotel, booking.hotel_id)
    scope = PromoCode.hotel_id == booking.hotel_id
    if hotel and hotel.chain_id:
        scope = or_(scope, PromoCode.chain_id == hotel.chain_id)
    query = select(PromoCode.id).where(PromoCode.code == booking.promo_code, scope)
    if delta < 0:
        query = query.where(PromoCode.current_usage > 0)
    promo_id = (await session.execute(query.order_by(PromoCode.id).limit(1))).scalar_one_or_none()
    if promo_id:
        await session.execute(
            update(PromoCode).where(PromoCode.id == promo_id)
            .values(current_usage=PromoCode.current_usage + delta)
        )


async def release_promo(session, booking) -> None:
    """Give the use back. Call once, when a booking becomes cancelled."""
    await _change(session, booking, -1)


async def retake_promo(session, booking) -> None:
    """Count the use again. Call when a cancelled booking is made active."""
    await _change(session, booking, 1)
