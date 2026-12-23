"""Hotel-configured free-cancellation grace period (mirrors the Go engine)."""
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace

from app.guest_booking.cancellation import calculate_cancellation_fee


def _booking(minutes_ago: float, paid: float = 0.0):
    # Same-day check-in: the 24h free-cancel deadline has already passed.
    return SimpleNamespace(
        rooms=[{"is_refundable": True, "cancellation_hours": 24, "price_per_night": 4000.0}],
        check_in=date.today(),
        total_amount=4000.0,
        paid_amount=paid,
        created_at=datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(minutes=minutes_ago),
    )


def test_no_grace_configured_keeps_late_fee():
    fee, refund, status = calculate_cancellation_fee(_booking(1))
    assert fee == 4000.0 and refund == 0.0


def test_inside_grace_is_free():
    assert calculate_cancellation_fee(_booking(1), grace_minutes=30) == (0.0, 0.0, "none")
    assert calculate_cancellation_fee(_booking(1, paid=4000.0), grace_minutes=30) == (0.0, 4000.0, "refunded")


def test_after_grace_late_fee_applies():
    fee, _, _ = calculate_cancellation_fee(_booking(45), grace_minutes=30)
    assert fee == 4000.0
