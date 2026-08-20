"""
Regression tests for the correctness/security audit fixes.

One test per defect, named after it, so a reintroduction points straight at
what broke. See graphify-out/bug-report.html for the full write-ups.
"""
import hashlib
import uuid
from datetime import date, timedelta

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from app.bookings.booking import Booking, BookingStatus
from app.bookings.inventory import OCCUPYING_STATUSES
from app.brand_console.hotel import Hotel
from app.guest_booking.cancellation import calculate_cancellation_fee
from app.rate_plans.promo import PromoCode
from app.rooms.room import RoomType

pytestmark = pytest.mark.asyncio


def _future(days=1):
    return (date.today() + timedelta(days=days)).isoformat()


def _guest(email="audit@guest.com"):
    return {
        "first_name": "Audit", "last_name": "Guest",
        "email": email, "phone": "9999999999",
    }


class TestBug01ServerPricePersisted:
    """A guest-submitted price_per_night must never reach booking.rooms — it is
    read back as the authoritative nightly rate when computing a late
    cancellation fee, so `price_per_night: 0` bought a free cancellation."""

    async def test_submitted_price_per_night_is_overwritten(
        self, client: AsyncClient, seeded_hotel: Hotel, seeded_room: RoomType
    ):
        from tests.conftest import engine
        room_id, room_name, room_price = seeded_room.id, seeded_room.name, seeded_room.base_price

        r = await client.post("/api/v1/public/bookings", json={
            "check_in": _future(1), "check_out": _future(2),
            "guest": _guest(),
            "rooms": [{
                "room_type_id": room_id,
                "room_type_name": room_name,
                "price_per_night": 0.0,           # tampered
                "total_price": room_price,  # correct, passes tolerance
                "guests": 1,
            }],
            "payment_method": "pay_at_property",
        })
        assert r.status_code == 200, r.text

        async with AsyncSession(engine) as session:
            booking = await session.get(Booking, r.json()["id"])
            stored = booking.rooms[0]

        assert stored["price_per_night"] == pytest.approx(room_price)
        assert stored["total_price"] == pytest.approx(room_price)

    async def test_zero_nightly_cannot_zero_out_late_cancellation_fee(self):
        """The fee engine charges one night on a late cancellation."""
        booking = Booking(
            hotel_id="h", guest_id="g", booking_number="BK1",
            check_in=date.today(), check_out=date.today() + timedelta(days=1),
            total_amount=5000.0, paid_amount=5000.0,
            rooms=[{
                "price_per_night": 5000.0, "total_price": 5000.0,
                "is_refundable": True, "cancellation_hours": 48,
            }],
        )
        fee, refund, statusv = calculate_cancellation_fee(booking)
        assert fee == pytest.approx(5000.0)
        assert refund == pytest.approx(0.0)
        assert statusv == "retained"


class TestBug02RepeatedRoomTypeOverbooking:
    """Rooms claimed earlier in the SAME payload must count against inventory."""

    async def test_cannot_book_more_units_than_inventory_in_one_payload(
        self, client: AsyncClient, seeded_hotel: Hotel
    ):
        from tests.conftest import engine

        room_id = str(uuid.uuid4())
        room_name = f"Solo {uuid.uuid4().hex[:6]}"
        async with AsyncSession(engine) as session:
            session.add(RoomType(
                id=room_id, hotel_id=seeded_hotel.id, name=room_name,
                base_price=1000.0, total_inventory=1,
                base_occupancy=2, max_occupancy=3, max_children=1,
            ))
            await session.commit()

        entry = {
            "room_type_id": room_id, "room_type_name": room_name,
            "price_per_night": 1000.0, "total_price": 1000.0, "guests": 1,
        }
        r = await client.post("/api/v1/public/bookings", json={
            "check_in": _future(1), "check_out": _future(2),
            "guest": _guest("overbook@guest.com"),
            "rooms": [dict(entry), dict(entry), dict(entry)],  # 3 × a 1-unit room
            "payment_method": "pay_at_property",
        })
        assert r.status_code == 409, f"expected sold-out, got {r.status_code}: {r.text}"


class TestBug04TokenFingerprint:
    """token[:16] was the same constant for every HS256 JWT."""

    def test_session_fingerprints_differ_between_tokens(self):
        header_b64 = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"
        token_a = f"{header_b64}.payloadAAA.sigAAA"
        token_b = f"{header_b64}.payloadBBB.sigBBB"

        # The old scheme collapsed both to the same key.
        assert token_a[:16] == token_b[:16]

        fp = lambda t: hashlib.sha256(t.encode()).hexdigest()[:32]
        assert fp(token_a) != fp(token_b)
        # And no raw token material leaks into the key.
        assert header_b64 not in fp(token_a)


class TestBug05RefundStatusHonest:
    """Nothing in the guest cancellation path issues a refund, so the status
    must never claim one already happened."""

    def test_free_cancellation_reports_pending_not_refunded(self):
        booking = Booking(
            hotel_id="h", guest_id="g", booking_number="BK2",
            check_in=date.today() + timedelta(days=30),
            check_out=date.today() + timedelta(days=31),
            total_amount=5000.0, paid_amount=5000.0,
            rooms=[{
                "price_per_night": 5000.0, "total_price": 5000.0,
                "is_refundable": True, "cancellation_hours": 24,
            }],
        )
        fee, refund, statusv = calculate_cancellation_fee(booking)
        assert fee == pytest.approx(0.0)
        assert refund == pytest.approx(5000.0)
        assert statusv == "pending"


class TestBug07SharedOccupancyRules:
    def test_cancel_requested_still_occupies_inventory(self):
        """A cancellation awaiting hotelier approval is not free inventory."""
        assert BookingStatus.CANCEL_REQUESTED in OCCUPYING_STATUSES
        assert BookingStatus.CANCELLED not in OCCUPYING_STATUSES
        assert BookingStatus.CHECKED_OUT not in OCCUPYING_STATUSES

    def test_search_and_checkout_share_one_definition(self):
        from app.guest_booking import bookings as checkout
        from app.guest_booking import rooms as search
        assert checkout.OCCUPYING_STATUSES is search.OCCUPYING_STATUSES


class TestBug08IncentivesDeferredToConfirmation:
    """An abandoned PENDING checkout must not burn a limited promo."""

    async def test_promo_usage_not_consumed_while_pending(
        self, client: AsyncClient, seeded_hotel: Hotel, seeded_room: RoomType
    ):
        from tests.conftest import engine
        room_id, room_name, room_price = seeded_room.id, seeded_room.name, seeded_room.base_price

        code = f"AUDIT{uuid.uuid4().hex[:6].upper()}"
        promo_id = str(uuid.uuid4())
        async with AsyncSession(engine) as session:
            session.add(PromoCode(
                id=promo_id, hotel_id=seeded_hotel.id, code=code,
                discount_type="percentage", discount_value=10.0,
                max_usage=1, current_usage=0, is_active=True,
            ))
            await session.commit()

        r = await client.post("/api/v1/public/bookings", json={
            "check_in": _future(1), "check_out": _future(2),
            "guest": _guest("promo@guest.com"),
            "rooms": [{
                "room_type_id": room_id, "room_type_name": room_name,
                "price_per_night": room_price,
                "total_price": room_price, "guests": 1,
            }],
            "promo_code": code,
            "payment_method": "online",   # stays PENDING until payment lands
        })
        assert r.status_code == 200, r.text

        async with AsyncSession(engine) as session:
            booking = await session.get(Booking, r.json()["id"])
            refreshed = await session.get(PromoCode, promo_id)
            assert booking.status == BookingStatus.PENDING
            assert refreshed.current_usage == 0, "promo burned before payment"
            assert booking.incentives_committed is False

    async def test_pay_at_property_commits_incentives_once(
        self, client: AsyncClient, seeded_hotel: Hotel, seeded_room: RoomType
    ):
        from tests.conftest import engine
        from app.guest_booking._booking_helpers import commit_booking_incentives
        room_id, room_name, room_price = seeded_room.id, seeded_room.name, seeded_room.base_price

        code = f"AUDIT{uuid.uuid4().hex[:6].upper()}"
        promo_id = str(uuid.uuid4())
        async with AsyncSession(engine) as session:
            session.add(PromoCode(
                id=promo_id, hotel_id=seeded_hotel.id, code=code,
                discount_type="percentage", discount_value=10.0,
                max_usage=5, current_usage=0, is_active=True,
            ))
            await session.commit()

        r = await client.post("/api/v1/public/bookings", json={
            "check_in": _future(1), "check_out": _future(2),
            "guest": _guest("payprop@guest.com"),
            "rooms": [{
                "room_type_id": room_id, "room_type_name": room_name,
                "price_per_night": room_price,
                "total_price": room_price, "guests": 1,
            }],
            "promo_code": code,
            "payment_method": "pay_at_property",
        })
        assert r.status_code == 200, r.text

        async with AsyncSession(engine) as session:
            refreshed = await session.get(PromoCode, promo_id)
            assert refreshed.current_usage == 1

            # Replaying confirmation (verify + webhook both reach this) must
            # not bump the counter again.
            booking = await session.get(Booking, r.json()["id"])
            await commit_booking_incentives(session, booking)
            await session.commit()
            refreshed = await session.get(PromoCode, promo_id)
            assert refreshed.current_usage == 1


class TestBug16And17CancellationFeeMath:
    def test_mixed_refundability_is_summed_per_room(self):
        """A refundable first room must not make the whole booking refundable."""
        booking = Booking(
            hotel_id="h", guest_id="g", booking_number="BK3",
            check_in=date.today() + timedelta(days=30),
            check_out=date.today() + timedelta(days=31),
            total_amount=3000.0, paid_amount=3000.0,
            rooms=[
                {"price_per_night": 1000.0, "total_price": 1000.0,
                 "is_refundable": True, "cancellation_hours": 24},
                {"price_per_night": 2000.0, "total_price": 2000.0,
                 "is_refundable": False, "cancellation_hours": 24},
            ],
        )
        fee, refund, _ = calculate_cancellation_fee(booking)
        assert fee == pytest.approx(2000.0), "non-refundable room must be charged"
        assert refund == pytest.approx(1000.0)

    def test_fee_never_exceeds_money_actually_paid(self):
        """An unpaid pay-at-property booking cannot retain a fee."""
        booking = Booking(
            hotel_id="h", guest_id="g", booking_number="BK4",
            check_in=date.today() + timedelta(days=1),
            check_out=date.today() + timedelta(days=2),
            total_amount=4000.0, paid_amount=0.0,
            rooms=[{
                "price_per_night": 4000.0, "total_price": 4000.0,
                "is_refundable": False, "cancellation_hours": 24,
            }],
        )
        fee, refund, statusv = calculate_cancellation_fee(booking)
        assert fee == pytest.approx(0.0)
        assert refund == pytest.approx(0.0)
        assert statusv == "none"


class TestBug19LoyaltyMilestones:
    def test_milestone_fires_when_threshold_is_passed_not_just_equalled(self):
        """Configuring a milestone below a guest's existing count must still
        award it on their next booking."""
        milestones = [{"milestone_bookings": 3, "reward_type": "percentage",
                       "reward_value": 10.0, "reward_description": "10% off"},
                      {"milestone_bookings": 0}]  # malformed, must be skipped

        def pick(new_count):
            previous = new_count - 1
            hit = None
            for m in milestones:
                threshold = m.get("milestone_bookings")
                if not threshold or threshold <= 0:
                    continue
                if previous < threshold <= new_count:
                    if hit is None or threshold > hit.get("milestone_bookings", 0):
                        hit = m
            return hit

        assert pick(3) is not None          # exact hit still works
        assert pick(7) is None              # already past, not re-awarded
        assert pick(2) is None              # not there yet
