"""Find the guest record a new booking belongs to."""
import re
from typing import Optional

from sqlalchemy import func
from sqlmodel import select

from app.bookings.booking import Guest


def _name(first: Optional[str], last: Optional[str]) -> str:
    return " ".join(f"{first or ''} {last or ''}".lower().split())


def _digits(phone: Optional[str]) -> str:
    return re.sub(r"\D", "", phone or "")


async def find_guest(
    session, hotel_id: str, email: str,
    first_name: Optional[str], last_name: Optional[str], phone: Optional[str] = None,
) -> Optional[Guest]:
    """The hotel's guest with this email, name and phone, or None.

    One email is often used for several people (family, office, travel agent),
    so email alone must not decide the name the front desk sees. An existing
    record is never overwritten: the public form does not prove who is typing.
    Loyalty is counted by email, so it is not affected.
    """
    matches = (await session.execute(
        select(Guest)
        .where(Guest.hotel_id == hotel_id, func.lower(Guest.email) == email.strip().lower())
        .order_by(Guest.created_at, Guest.id)
    )).scalars().all()
    for guest in matches:
        if _name(guest.first_name, guest.last_name) != _name(first_name, last_name):
            continue
        if _digits(phone) and _digits(phone) != _digits(guest.phone):
            continue
        return guest
    return None
