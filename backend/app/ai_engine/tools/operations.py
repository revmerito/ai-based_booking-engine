from typing import List, Dict, Any
from sqlmodel import select
from app.bookings.booking import Booking, BookingStatus, Guest

async def logic_get_pending_bookings(session, user_id) -> List[Dict[str, Any]]:
    """
    Logic to fetch bookings waiting for confirmation (Status = PENDING).
    """
    query = select(Booking, Guest).join(Guest).where(
        Booking.hotel_id == user_id,
        Booking.status == BookingStatus.PENDING
    )
    result = await session.execute(query)
    rows = result.all()
    
    pending = []
    for booking, guest in rows:
        pending.append({
            "booking_number": booking.booking_number,
            "guest_name": f"{guest.first_name} {guest.last_name}",
            "dates": f"{booking.check_in} to {booking.check_out}",
            "room_count": len(booking.rooms),
            "amount": booking.total_amount,
            "source": booking.source
        })
    return pending
