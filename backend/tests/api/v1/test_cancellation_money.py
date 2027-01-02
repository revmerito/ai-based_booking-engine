"""Cancelling must cost neither the hotel nor the guest (mirrors business_loss_test.go)."""
import uuid
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.bookings.booking import Booking, BookingStatus, Guest
from app.guest_booking._booking_helpers import earned_milestone
from app.guest_booking.cancellation import calculate_cancellation_fee, room_shares
from app.loyalty.loyalty_model import GuestLoyalty, LoyaltyProgram
from app.superadmin.platform import sessions
from tests.conftest import engine

SETTINGS = {"timezone": "Asia/Kolkata", "check_in_time": "14:00", "currency": "INR"}
LATE = datetime(2026, 12, 24, 9, 0, tzinfo=timezone.utc)
EARLY = datetime(2026, 12, 20, 9, 0, tzinfo=timezone.utc)
FLEXIBLE = {"price_per_night": 1000.0, "total_price": 1000.0, "is_refundable": True, "cancellation_hours": 24}
FIXED = {"price_per_night": 3000.0, "total_price": 3000.0, "is_refundable": False}


@pytest.mark.parametrize("rooms,total,paid,now,expected", [
    ([FLEXIBLE, FIXED], 4720, 4720, EARLY, (3540.0, 1180.0, "pending")),
    ([FIXED, FLEXIBLE], 4720, 4720, EARLY, (3540.0, 1180.0, "pending")),
    ([FLEXIBLE, FIXED], 4720, 4720, LATE, (4540.0, 180.0, "pending")),
    ([FIXED, FIXED], 7080, 7080, EARLY, (7080, 0.0, "retained")),
    ([FIXED], 3000, 3500, EARLY, (3000, 0.0, "retained")),
    ([FIXED], 3540, 0, EARLY, (3540, 0.0, "retained")),
    ([FLEXIBLE], 0, 0, LATE, (0.0, 0.0, "retained")),
    ([FLEXIBLE], 0, 0, EARLY, (0.0, 0.0, "none")),
])
def test_each_room_is_charged_by_its_own_terms(rooms, total, paid, now, expected):
    booking = SimpleNamespace(rooms=rooms, check_in=date(2026, 12, 25), total_amount=total,
                              paid_amount=paid, created_at=datetime(2026, 12, 1))
    assert calculate_cancellation_fee(booking, SETTINGS, now=now) == expected


def test_room_shares_add_up():
    assert round(sum(room_shares([FLEXIBLE] * 3, 100.0)), 2) == 100.0


@pytest.mark.parametrize("completed,rewards,want", [
    (2, 0, None), (3, 0, 3), (5, 1, 5), (5, 2, 5), (8, 0, 5), (9, 1, None), (4, 0, 3), (4, 1, None),
])
def test_milestone_is_not_missed_or_paid_twice(completed, rewards, want):
    hit = earned_milestone([{"milestone_bookings": 3}, {"milestone_bookings": 5}], completed, rewards)
    assert (hit or {}).get("milestone_bookings") == want


@pytest.mark.asyncio
async def test_revoking_one_login_leaves_the_others(monkeypatch):
    header = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9."
    one, two = sessions.token_fingerprint(header + "a"), sessions.token_fingerprint(header + "b")
    assert one != two and header[:10] not in one

    async def stored(key):
        return "1" if key == f"{sessions.REVOKED_PREFIX}{one}" else None

    monkeypatch.setattr(sessions.redis_client, "aget_value", stored)
    assert await sessions.is_token_revoked(one) is True
    assert await sessions.is_token_revoked(two) is False


@pytest.mark.asyncio
async def test_points_follow_a_cancelled_booking(auth_client, seeded_hotel, seeded_room):
    hotel_id, room_id = seeded_hotel.id, seeded_room.id
    email = f"pts-{uuid.uuid4().hex[:6]}@test.com"
    wallet_id, program_id = str(uuid.uuid4()), str(uuid.uuid4())
    async with AsyncSession(engine) as session:
        session.add(LoyaltyProgram(id=program_id, hotel_id=hotel_id, is_active=True, points_enabled=True, point_value=0.5))
        session.add(GuestLoyalty(id=wallet_id, hotel_id=hotel_id, guest_email=email.title(), points_balance=400))
        await session.commit()

    async def add(refundable):
        async with AsyncSession(engine) as session:
            guest = Guest(hotel_id=hotel_id, first_name="A", last_name="B", email=email, phone="9999999999")
            session.add(guest)
            await session.flush()
            start = date.today() + timedelta(days=200)
            booking = Booking(
                hotel_id=hotel_id, guest_id=guest.id, booking_number=f"BK{uuid.uuid4().hex[:10]}",
                check_in=start, check_out=start + timedelta(days=1), status=BookingStatus.CONFIRMED,
                total_amount=800, loyalty_points_redeemed=200, tax_details={"tax_name": "GST"},
                rooms=[{"room_type_id": room_id, "price_per_night": 1000.0, "total_price": 1000.0,
                        "is_refundable": refundable}])
            session.add(booking)
            booking_id = booking.id
            await session.commit()
            return booking_id

    async def balance(new=None):
        async with AsyncSession(engine) as session:
            wallet = await session.get(GuestLoyalty, wallet_id)
            if new is None:
                return wallet.points_balance
            wallet.points_balance = new
            await session.commit()

    async def patch(booking_id, status, code=200):
        res = await auth_client.patch(f"/api/v1/bookings/{booking_id}", json={"status": status})
        assert res.status_code == code, res.text

    try:
        booking_id = await add(True)
        for status, expected in (("cancelled", 800), ("cancelled", 800), ("confirmed", 400), ("cancelled", 800)):
            await patch(booking_id, status)
            assert await balance() == expected, status
        # Already spent on another stay: reopening must not give the discount free.
        await balance(100)
        await patch(booking_id, "confirmed", 409)
        assert await balance() == 100
        async with AsyncSession(engine) as session:
            booking = await session.get(Booking, booking_id)
            assert booking.status == BookingStatus.CANCELLED and booking.tax_details["tax_name"] == "GST"
        # The terms charge this guest, so the points stay used.
        await patch(await add(False), "cancelled")
        assert await balance() == 100
    finally:
        async with AsyncSession(engine) as session:
            # The database is shared with tests that expect a hotel without guests.
            await session.delete(await session.get(LoyaltyProgram, program_id))
            await session.delete(await session.get(GuestLoyalty, wallet_id))
            await session.commit()
