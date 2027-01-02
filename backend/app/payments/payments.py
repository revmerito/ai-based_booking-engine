"""
Payments Router
"""
from typing import List, Optional
from fastapi import Depends, APIRouter, HTTPException, status, Request, Query
from sqlmodel import func, select
from sqlalchemy.orm import selectinload
from pydantic import BaseModel
import logging

from app.core.auth.deps import CurrentUser, DbSession, require_hotel_role
from app.payments.payment import Payment, PaymentCreate, PaymentRead, PaymentStatus
from app.bookings.booking import Booking, BookingStatus, Guest
from app.bookings.bookings import _clear_booking_caches
from app.brand_console.hotel import Hotel
from app.core.utils.time import utcnow
from app.loyalty.points import return_points
from app.rate_plans.promo_usage import release_promo

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/payments", tags=["Payments"])

@router.get("", response_model=List[PaymentRead])
async def get_payments(
    current_user: CurrentUser,
    session: DbSession,
    limit: int = Query(200, ge=1, le=500),
    offset: int = Query(0, ge=0),
):
    """
    Payments for the hotel, newest first.

    Bounded: this used to select every payment row the hotel had ever taken,
    so the query and the JSON response both grew without limit as a property
    aged. Existing callers that pass nothing keep working — they just get the
    most recent page instead of the entire table.
    """
    # Optimised query - prefetch booking and guest in a single roundtrip to resolve N+1 issue
    query = (
        select(Payment)
        .where(Payment.hotel_id == current_user.hotel_id)
        .options(selectinload(Payment.booking).selectinload(Booking.guest))
        .order_by(Payment.created_at.desc())
        .limit(limit)
        .offset(offset)
    )
    result = await session.execute(query)
    payments = result.scalars().all()
    
    # Enrich with booking and guest info
    enriched_payments = []
    for payment in payments:
        p_dict = payment.model_dump()
        booking = payment.booking
        
        if booking:
            p_dict["booking_number"] = booking.booking_number
            guest = booking.guest
            if guest:
                p_dict["guest_name"] = f"{guest.first_name} {guest.last_name}"
            else:
                p_dict["guest_name"] = "Unknown Guest"
        else:
            p_dict["booking_number"] = "N/A"
            p_dict["guest_name"] = "Unknown Guest"
            
        enriched_payments.append(p_dict)
        
    return enriched_payments

@router.get("/summary")
async def get_payment_summary(current_user: CurrentUser, session: DbSession):
    """Money received, money still due on live bookings, and money refunded."""
    async def total(*statuses) -> float:
        return float((await session.execute(select(func.sum(Payment.amount)).where(
            Payment.hotel_id == current_user.hotel_id, Payment.status.in_(statuses),
        ))).scalar() or 0)

    due, bookings = (await session.execute(
        select(func.sum(Booking.total_amount - Booking.paid_amount), func.count(Booking.id)).where(
            Booking.hotel_id == current_user.hotel_id,
            Booking.status.in_([BookingStatus.CONFIRMED, BookingStatus.CHECKED_IN, BookingStatus.CHECKED_OUT]),
            Booking.paid_amount < Booking.total_amount,
        )
    )).one()
    return {
        "received": await total(PaymentStatus.COMPLETED),
        "due": round(float(due or 0), 2),
        "due_bookings": bookings,
        "refunded": await total(PaymentStatus.REFUNDED, PaymentStatus.PARTIAL_REFUND),
    }


@router.post("", response_model=PaymentRead, dependencies=[Depends(require_hotel_role("OWNER", "MANAGER"))])
async def create_payment(
    payment_data: PaymentCreate,
    current_user: CurrentUser,
    session: DbSession
):
    """Record a new payment"""
    # Verify booking exists and belongs to hotel
    result = await session.execute(
        select(Booking).where(
            Booking.id == payment_data.booking_id,
            Booking.hotel_id == current_user.hotel_id
        ).with_for_update()  # two people at the desk must not both take the balance
    )
    booking = result.scalar_one_or_none()
    
    if not booking:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Booking not found"
        )
        
    if payment_data.status == PaymentStatus.COMPLETED:
        due = round(booking.total_amount - (booking.paid_amount or 0), 2)
        if booking.status == BookingStatus.CANCELLED:
            raise HTTPException(status_code=400, detail="This booking is cancelled")
        if payment_data.amount <= 0:
            raise HTTPException(status_code=400, detail="Enter an amount above zero")
        if payment_data.amount > due + 0.005:
            raise HTTPException(status_code=400, detail=f"Only {due:,.2f} is due on this booking")
        # Only money actually received counts as paid.
        booking.paid_amount = round((booking.paid_amount or 0) + payment_data.amount, 2)
        session.add(booking)

    payment = Payment(
        **payment_data.model_dump(),
        hotel_id=current_user.hotel_id
    )
    session.add(payment)
    await session.commit()
    await session.refresh(payment)
    await session.refresh(booking)
    _clear_booking_caches(current_user.hotel_id)

    # Get guest info for response
    guest_result = await session.execute(select(Guest).where(Guest.id == booking.guest_id))
    guest = guest_result.scalar_one_or_none()

    response = payment.model_dump()
    response["booking_number"] = booking.booking_number
    response["guest_name"] = f"{guest.first_name} {guest.last_name}"
    return response


class RefundRequest(BaseModel):
    booking_id: str
    amount: Optional[float] = None  # None = full refund
    reason: str = "requested_by_customer"


@router.post("/refund", dependencies=[Depends(require_hotel_role("OWNER", "MANAGER"))])
async def create_razorpay_refund(
    data: RefundRequest,
    current_user: CurrentUser,
    session: DbSession,
):
    """
    Initiate a Razorpay refund for a confirmed booking.
    Only hoteliers for their own hotel can refund.
    """
    import razorpay
    from app.core.utils.config import get_settings

    # Verify booking belongs to this hotel
    booking = await session.get(Booking, data.booking_id)
    if not booking or booking.hotel_id != current_user.hotel_id:
        raise HTTPException(status_code=404, detail="Booking not found")

    # Find the completed payment record
    stmt = select(Payment).where(
        Payment.booking_id == data.booking_id,
        Payment.hotel_id == current_user.hotel_id,
        Payment.status == "completed",
        Payment.payment_method == "razorpay",  # cash and UPI taken at the desk are not Razorpay's to refund
        Payment.transaction_id.is_not(None),
    ).order_by(Payment.created_at.desc())
    result = await session.execute(stmt)
    payment = result.scalars().first()

    if not payment or not payment.transaction_id:
        raise HTTPException(status_code=404, detail="No completed payment found for this booking")

    hotel = await session.get(Hotel, booking.hotel_id)
    h_settings = hotel.settings if hotel and hotel.settings else {}

    # Strict per-hotel keys (no platform-global fallback).
    key_id = h_settings.get("razorpay_key_id")
    key_secret = h_settings.get("razorpay_key_secret")

    if not key_id or not key_secret:
        raise HTTPException(status_code=503, detail="Razorpay not configured for this property")

    # Patch Razorpay User-Agent (same as in public/payments.py)
    def _patched_update_user_agent_header(self, options):
        user_agent = "{}{}".format('Razorpay-Python/', self._get_version())
        if 'headers' in options:
            options['headers']['User-Agent'] = user_agent
        else:
            options['headers'] = {'User-Agent': user_agent}
        return options

    razorpay.Client._update_user_agent_header = _patched_update_user_agent_header
    client = razorpay.Client(auth=(key_id, key_secret))

    refund_amount = int((data.amount or payment.amount) * 100)  # paise

    try:
        refund = client.payment.refund(payment.transaction_id, {
            "amount": refund_amount,
            "notes": {"reason": data.reason, "booking_id": data.booking_id}
        })

        # Update payment and booking status
        payment.status = "refunded"
        if booking.status != BookingStatus.CANCELLED:
            await release_promo(session, booking)
            await return_points(session, booking)
        booking.status = BookingStatus.CANCELLED
        booking.updated_at = utcnow()
        session.add(payment)
        session.add(booking)
        await session.commit()

        # Clear availability cache
        try:
            from app.calendar import clear_availability_cache
            clear_availability_cache(booking.hotel_id)
        except Exception:
            pass

        logger.info(f"Refund initiated for booking {data.booking_id}: {refund.get('id')}")
        return {
            "status": "success",
            "refund_id": refund.get("id"),
            "amount": data.amount or booking.total_amount
        }
    except Exception as e:
        logger.error(f"Refund failed for booking {data.booking_id}: {e}")
        raise HTTPException(status_code=500, detail=f"Refund failed: {str(e)}")



