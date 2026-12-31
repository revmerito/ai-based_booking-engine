from sqlmodel import select

from app.bookings.booking import Booking, BookingStatus, Guest


async def logic_get_pending_payments(session, hotel_id: str) -> str:
    """Confirmed, in-house and past stays that are not fully paid."""
    rows = (await session.execute(select(Booking, Guest).join(Guest, Booking.guest_id == Guest.id).where(
        Booking.hotel_id == hotel_id,
        Booking.status.in_([BookingStatus.CONFIRMED, BookingStatus.CHECKED_IN, BookingStatus.CHECKED_OUT]),
        Booking.paid_amount < Booking.total_amount,
    ).order_by(Booking.check_in))).all()
    if not rows:
        return "Every confirmed booking is fully paid."
    total = sum(b.total_amount - (b.paid_amount or 0) for b, _ in rows)
    lines = [
        f"- {b.booking_number}: {g.first_name} {g.last_name}, check-in {b.check_in}, {b.status.value}, "
        f"due ₹{b.total_amount - (b.paid_amount or 0):,.0f} of ₹{b.total_amount:,.0f}" for b, g in rows[:50]]
    if len(rows) > 50:
        lines.append(f"- and {len(rows) - 50} more")
    return f"**₹{total:,.0f} to collect on {len(rows)} booking(s)** (pending ones not counted):\n" + "\n".join(lines)
