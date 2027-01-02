"""Cancellation terms and fees.

Every rule here comes from the hotel's own dashboard configuration:
- rate plan (or the room's per-plan override): refundable?, free-cancellation
  hours, and what is charged after that deadline (late_cancel_charge_type /
  late_cancel_charge_value);
- hotel settings: timezone, check-in time, free_cancellation_grace_minutes.

Nothing configured means no charge. Mirrors public-booking/internal/booking
(cancelterms.go + pricing.go) — keep the two identical.
"""
from datetime import date, datetime, timezone
from typing import Any, Optional
from zoneinfo import ZoneInfo

CHARGE_TYPES = ("none", "first_night", "percent", "full_stay", "fixed")


def _num(value: Any) -> Optional[float]:
    if isinstance(value, bool) or value is None:
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _fmt(n: float) -> str:
    return str(int(n)) if float(n).is_integer() else f"{n:g}"


def _check_in_dt(check_in: date, settings: dict) -> Optional[datetime]:
    try:
        # Same fallbacks as the Go engine and HotelSettings defaults.
        zone = ZoneInfo(settings.get("timezone") or "Asia/Kolkata")
        hh, mm = (settings.get("check_in_time") or "14:00").split(":")[:2]
        return datetime(check_in.year, check_in.month, check_in.day, int(hh), int(mm), tzinfo=zone)
    except Exception:
        return None


def charge_text(kind: Optional[str], value: Optional[float], currency: str) -> str:
    if kind == "none":
        return ""
    if kind == "percent":
        return f"{_fmt(value or 0)}% of the booking"
    if kind == "full_stay":
        return "the full stay"
    if kind == "fixed":
        return f"{currency} {_fmt(value or 0)}"
    return "the first night"


def cancellation_terms(plan: Any, override: dict, settings: dict, check_in: date,
                       now: Optional[datetime] = None) -> dict:
    """Freeze the hotel-configured terms for one booked room (and the text the
    guest sees). `plan` is a RatePlan or None (room without rate plans)."""
    override = override or {}

    def pick(key):
        if key in override:  # a null override is a deliberate "not set"
            return override[key]
        return getattr(plan, key, None) if plan is not None else None

    refundable = pick("is_refundable")
    refundable = True if refundable is None else bool(refundable)
    hours = _num(pick("cancellation_hours"))
    kind = pick("late_cancel_charge_type") or None
    value = _num(pick("late_cancel_charge_value"))

    currency = settings.get("currency") or ""
    charge = charge_text(kind, value, currency)
    deadline_passed = False
    if hours is not None:
        ci = _check_in_dt(check_in, settings)
        if ci is not None:
            deadline_passed = (ci - (now or datetime.now(timezone.utc))).total_seconds() / 3600 < hours

    if not refundable:
        text = "Non-refundable"
    elif hours is None or not charge:
        text = "Free cancellation until check-in"
    elif deadline_passed:
        text = f"Free-cancellation deadline has passed: cancelling will cost {charge}"
    else:
        text = f"Free cancellation up to {_fmt(hours)} hours before check-in; after that {charge} is charged"
    grace = _num(settings.get("free_cancellation_grace_minutes")) or 0
    if grace > 0:
        text += f" · Free cancellation within {_fmt(grace)} minutes of booking"

    return {
        "cancellation_policy": text,
        "is_refundable": refundable,
        "cancellation_hours": hours,
        "late_cancel_charge_type": kind,
        "late_cancel_charge_value": value,
    }


def free_cancellation_open(terms: dict, settings: dict, check_in: date,
                           now: Optional[datetime] = None) -> bool:
    """Can a guest booking this rate now still cancel free? Depends on the
    clock, so it is search-only and never frozen into a booking."""
    if not terms["is_refundable"]:
        return False
    hours = terms["cancellation_hours"]
    if hours is None or terms["late_cancel_charge_type"] == "none":
        return True
    ci = _check_in_dt(check_in, settings)
    return ci is None or (ci - (now or datetime.now(timezone.utc))).total_seconds() / 3600 >= hours


def late_charge(room: dict, total: float) -> float:
    kind = room.get("late_cancel_charge_type")
    value = _num(room.get("late_cancel_charge_value")) or 0.0
    if kind == "none":
        fee = 0.0
    elif kind == "percent":
        fee = total * max(0.0, min(value, 100.0)) / 100.0
    elif kind == "full_stay":
        fee = total
    elif kind == "fixed":
        fee = max(0.0, value)
    else:
        # "first_night" — and bookings made before charge types existed, whose
        # booked terms were "first night after the deadline".
        fee = _num(room.get("price_per_night")) or 0.0
    return round(max(0.0, min(fee, total)), 2)


def calculate_cancellation_fee(booking, settings: Optional[dict] = None,
                               now: Optional[datetime] = None) -> tuple[float, float, str]:
    """Returns (cancellation_fee, refund_amount, refund_status) from the
    booking's frozen terms and the hotel's settings."""
    settings = settings or {}
    now = now or datetime.now(timezone.utc)
    paid = booking.paid_amount or 0.0
    total = booking.total_amount or 0.0

    def free():
        return 0.0, paid, "pending" if paid > 0 else "none"

    if not booking.rooms:
        return free()

    grace = _num(settings.get("free_cancellation_grace_minutes")) or 0
    created = getattr(booking, "created_at", None)
    if grace > 0 and created is not None:
        if created.tzinfo is None:
            created = created.replace(tzinfo=timezone.utc)
        if (now - created).total_seconds() <= grace * 60:
            return free()

    ci = _check_in_dt(booking.check_in, settings)
    fee, charged, kept = 0.0, False, 0
    for room, share in zip(booking.rooms, room_shares(booking.rooms, total)):
        if not room.get("is_refundable", True):
            fee += share
            charged = True
            kept += 1
            continue
        hours = _num(room.get("cancellation_hours"))
        if hours is None or ci is None or (ci - now).total_seconds() / 3600 >= hours:
            continue
        fee += late_charge(room, share)
        # Also true for a bill of 0 (paid fully with points): the terms still
        # charge this cancellation even though no money is left to keep.
        charged = charged or late_charge(room, share + 1000) > 0
    if kept == len(booking.rooms):
        return total, 0.0, "retained"

    fee = round(fee, 2)
    refund = round(max(0.0, paid - fee), 2)
    return fee, refund, "pending" if refund > 0 else ("retained" if charged else "none")


def room_shares(rooms: list, total: float) -> list[float]:
    """Split the booking total (tax, add-ons and discounts included) over its
    rooms by room price, so each room is charged by its own terms. The shares
    always add up to the total."""
    prices = [_num(r.get("total_price")) or 0.0 for r in rooms]
    if min(prices) <= 0:
        prices = [1.0] * len(rooms)
    shares, running, given = [], 0.0, 0.0
    for i, price in enumerate(prices):
        running += price / sum(prices)
        up_to = total if i == len(prices) - 1 else round(total * running, 2)
        shares.append(round(up_to - given, 2))
        given = up_to
    return shares
