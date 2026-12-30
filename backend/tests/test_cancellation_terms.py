"""Hotel-configured cancellation terms and fees (mirrors the Go engine)."""
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace

from app.guest_booking.cancellation import (
    calculate_cancellation_fee,
    cancellation_terms,
    free_cancellation_open,
)

SETTINGS = {"timezone": "Asia/Kolkata", "check_in_time": "14:00", "currency": "INR"}
# 2026-12-25 14:00 IST = 08:30 UTC; a 24h deadline is 2026-12-24 08:30 UTC.
LATE = datetime(2026, 12, 24, 9, 0, tzinfo=timezone.utc)
EARLY = datetime(2026, 12, 20, 9, 0, tzinfo=timezone.utc)


def _booking(room, paid=0.0, total=3000.0, created=None):
    return SimpleNamespace(rooms=[room], check_in=date(2026, 12, 25), total_amount=total,
                           paid_amount=paid, created_at=created or datetime(2026, 12, 1))


def _room(**kw):
    base = {"is_refundable": True, "cancellation_hours": 24, "price_per_night": 1000.0}
    base.update(kw)
    return base


def test_charge_types_after_deadline():
    cases = {
        ("none", None): 0.0,
        ("first_night", None): 1000.0,
        ("percent", 50): 1500.0,
        ("full_stay", None): 3000.0,
        ("fixed", 500): 500.0,
        ("fixed", 9999): 3000.0,  # never more than the booking
    }
    for (kind, value), want in cases.items():
        room = _room(late_cancel_charge_type=kind, late_cancel_charge_value=value)
        fee, _, _ = calculate_cancellation_fee(_booking(room), SETTINGS, now=LATE)
        assert fee == want, (kind, value, fee)


def test_free_before_deadline_and_when_no_deadline_set():
    room = _room(late_cancel_charge_type="full_stay")
    assert calculate_cancellation_fee(_booking(room, paid=3000), SETTINGS, now=EARLY) == (0.0, 3000.0, "pending")
    no_deadline = _room(cancellation_hours=None, late_cancel_charge_type="full_stay")
    assert calculate_cancellation_fee(_booking(no_deadline), SETTINGS, now=LATE)[0] == 0.0


def test_legacy_booking_keeps_first_night_terms():
    fee, refund, status = calculate_cancellation_fee(_booking(_room(), paid=3000), SETTINGS, now=LATE)
    assert (fee, refund, status) == (1000.0, 2000.0, "pending")


def test_non_refundable_keeps_full_amount():
    fee, refund, status = calculate_cancellation_fee(_booking(_room(is_refundable=False), paid=3000), SETTINGS, now=EARLY)
    assert (fee, refund, status) == (3000.0, 0.0, "retained")


def test_grace_period_from_settings():
    room = _room(late_cancel_charge_type="full_stay")
    made = (LATE - timedelta(minutes=5)).replace(tzinfo=None)
    assert calculate_cancellation_fee(_booking(room, created=made), SETTINGS, now=LATE)[0] == 3000.0
    grace = {**SETTINGS, "free_cancellation_grace_minutes": 30}
    assert calculate_cancellation_fee(_booking(room, created=made), grace, now=LATE) == (0.0, 0.0, "none")
    old = (LATE - timedelta(minutes=45)).replace(tzinfo=None)
    assert calculate_cancellation_fee(_booking(room, created=old), grace, now=LATE)[0] == 3000.0


def test_policy_text_is_built_from_settings():
    plan = SimpleNamespace(is_refundable=True, cancellation_hours=48,
                           late_cancel_charge_type="percent", late_cancel_charge_value=50)
    t = cancellation_terms(plan, {}, SETTINGS, date(2026, 12, 25), now=EARLY)
    assert t["cancellation_policy"] == "Free cancellation up to 48 hours before check-in; after that 50% of the booking is charged"
    t = cancellation_terms(plan, {}, SETTINGS, date(2026, 12, 25), now=LATE)
    assert t["cancellation_policy"] == "Free-cancellation deadline has passed: cancelling will cost 50% of the booking"
    t = cancellation_terms(None, {}, SETTINGS, date(2026, 12, 25), now=EARLY)
    assert t["cancellation_policy"] == "Free cancellation until check-in" and t["cancellation_hours"] is None
    t = cancellation_terms(plan, {"late_cancel_charge_type": "fixed", "late_cancel_charge_value": 700},
                           {**SETTINGS, "free_cancellation_grace_minutes": 15}, date(2026, 12, 25), now=EARLY)
    assert t["cancellation_policy"].endswith("after that INR 700 is charged · Free cancellation within 15 minutes of booking")


def test_free_cancellation_open():
    day = date(2026, 12, 25)
    for override, now, want in [
        ({"cancellation_hours": 48}, EARLY, True),
        ({"cancellation_hours": 48}, LATE, False),
        ({"cancellation_hours": 48, "late_cancel_charge_type": "none"}, LATE, True),
        ({}, LATE, True),
        ({"is_refundable": False}, EARLY, False),
    ]:
        terms = cancellation_terms(None, override, SETTINGS, day, now=now)
        assert free_cancellation_open(terms, SETTINGS, day, now=now) is want, (override, now)


def test_meal_plan_saved_as_code():
    import pytest
    from app.rate_plans.rates_model import RatePlanCreate
    assert RatePlanCreate(name="x", meal_plan="Room Only").meal_plan == "EP"
    assert RatePlanCreate(name="x", meal_plan="cp").meal_plan == "CP"
    with pytest.raises(ValueError):
        RatePlanCreate(name="x", meal_plan="brunch")
