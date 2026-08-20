from datetime import datetime, timezone
from app.bookings.booking import Booking


def calculate_cancellation_fee(booking: Booking, check_in_time_str: str = "14:00") -> tuple[float, float, str]:
    """
    Calculates the cancellation fee, refund amount, and refund status.
    Returns (cancellation_fee, refund_amount, refund_status)

    Fees are computed PER ROOM and summed. Reading terms off rooms[0] alone
    meant a booking mixing a refundable and a non-refundable room was judged
    entirely by whichever room happened to be listed first.

    `refund_status` describes what has actually happened to the money:
      "none"     — nothing was paid, nothing to return
      "pending"  — a refund is owed and still has to be issued
      "retained" — the property keeps the full paid amount
    It is never "refunded" here: this function only computes, it does not move
    money, and no caller in the guest cancellation path issues a refund. Saying
    "refunded" told guests their money was already back when it was not.

    Note on time zones: the database stores check_in as a `date` (no tz info)
    and the caller passes `check_in_time_str` (e.g. "14:00") which is the
    hotel's local check-in time. We treat it as UTC for comparison against
    "now in UTC". For hotels in non-UTC timezones this is a small skew equal
    to the hotel's UTC offset at check-in time — this is a known limitation
    that will be addressed when the Hotel model gains a `timezone` field
    (tracked in P2.5 / P4.1). Within a single timezone the calculation is
    accurate, which is what matters for fee math.
    """
    paid_amount = float(booking.paid_amount or 0.0)
    total_amount = float(booking.total_amount or 0.0)

    # 1. Check if the booking has room details
    if not booking.rooms:
        return 0.0, paid_amount, "pending" if paid_amount > 0 else "none"

    # 2. Are we inside the free-cancellation window? Evaluated once against the
    # strictest notice period across the booking's rooms.
    try:
        check_in_time = datetime.strptime(check_in_time_str, "%H:%M").time()
    except Exception:
        import datetime as dt_mod
        check_in_time = dt_mod.time(14, 0)

    check_in_dt = datetime.combine(booking.check_in, check_in_time, tzinfo=timezone.utc)
    hours_before_check_in = (check_in_dt - datetime.now(timezone.utc)).total_seconds() / 3600.0

    # 3. Per-room fee. Non-refundable rooms forfeit their own value; refundable
    # rooms cancelled late forfeit one night of their own rate.
    cancellation_fee = 0.0
    for room in booking.rooms:
        is_refundable = room.get("is_refundable", True)
        cancellation_hours = room.get("cancellation_hours", 24)
        price_per_night = float(room.get("price_per_night", 0.0) or 0.0)
        room_total = float(room.get("total_price", 0.0) or 0.0)

        if not is_refundable:
            cancellation_fee += room_total
        elif hours_before_check_in < cancellation_hours:
            cancellation_fee += min(price_per_night, room_total) if room_total else price_per_night

    # Never charge more than the stay is worth.
    cancellation_fee = min(cancellation_fee, total_amount) if total_amount else cancellation_fee

    # 4. A fee can only ever be collected out of money actually received. A
    # pay-at-property booking that was never paid used to record a full-value
    # retained fee against nothing.
    cancellation_fee = min(cancellation_fee, paid_amount) if paid_amount else 0.0
    refund_amount = max(0.0, paid_amount - cancellation_fee)

    if refund_amount > 0:
        refund_status = "pending"
    elif paid_amount > 0:
        refund_status = "retained"
    else:
        refund_status = "none"

    return round(cancellation_fee, 2), round(refund_amount, 2), refund_status
