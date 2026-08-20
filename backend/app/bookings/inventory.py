"""
Single source of truth for "does this booking occupy a room?".

Public search (guest_booking/rooms.py) and checkout (guest_booking/bookings.py)
used to answer this question differently: search counted every booking that
wasn't CANCELLED, checkout counted only CONFIRMED/PENDING/CHECKED_IN. That
disagreement cut both ways — search hid rooms checkout would happily sell, and a
CANCEL_REQUESTED booking (still live until a hotelier approves the cancellation)
was resold out from under the guest. The two paths also compared block dates
with different operators, shifting availability by a day.

Both paths now import from here so they cannot drift apart again.
"""
from datetime import date

from app.bookings.booking import BookingStatus

# A booking in one of these states is holding a room and must be counted
# against inventory. CANCEL_REQUESTED belongs here: the guest has asked to
# cancel but a hotelier can still deny it, so the room is not free yet.
OCCUPYING_STATUSES = (
    BookingStatus.PENDING,
    BookingStatus.CONFIRMED,
    BookingStatus.CHECKED_IN,
    BookingStatus.CANCEL_REQUESTED,
)


def stay_overlaps(
    b_check_in: date, b_check_out: date, check_in: date, check_out: date
) -> bool:
    """True when two stays share at least one night.

    Half-open on check_out: a booking leaving on the morning of `check_in`
    frees that night, so it does not overlap.
    """
    return b_check_in < check_out and b_check_out > check_in


def block_overlaps(
    start_date: date, end_date: date, check_in: date, check_out: date
) -> bool:
    """True when a RoomBlock covers at least one night of the stay.

    RoomBlock.end_date is inclusive (the block covers that night), while
    check_out is exclusive, hence the asymmetric comparison.
    """
    return start_date < check_out and end_date >= check_in


def block_covers_day(start_date: date, end_date: date, day: date) -> bool:
    """True when a RoomBlock covers this specific night (end_date inclusive)."""
    return start_date <= day <= end_date


def booking_covers_day(b_check_in: date, b_check_out: date, day: date) -> bool:
    """True when a booking occupies this specific night (check_out exclusive)."""
    return b_check_in <= day < b_check_out
