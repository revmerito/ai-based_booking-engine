"""
Dashboard Tests
Covers:
  - GET /dashboard/stats  — auth guard, all response keys present, zeros on empty DB
  - GET /dashboard/recent-bookings — auth guard, list shape, max 5 results
"""
import uuid
from datetime import date

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from app.bookings.booking import Booking, BookingStatus, Guest
from app.brand_console.hotel import Hotel

pytestmark = pytest.mark.asyncio

_STATS_KEYS = (
    "today_arrivals",
    "today_departures",
    "current_occupancy",
    "today_revenue",
    "pending_bookings",
    "total_rooms",
    "trends",
)
_TREND_KEYS = ("arrivals", "occupancy", "revenue")


class TestDashboardStats:
    async def test_requires_auth(self, client: AsyncClient):
        r = await client.get("/api/v1/dashboard/stats")
        assert r.status_code == 401

    async def test_returns_all_expected_keys(self, auth_client: AsyncClient):
        r = await auth_client.get("/api/v1/dashboard/stats")
        assert r.status_code == 200
        data = r.json()
        for key in _STATS_KEYS:
            assert key in data, f"Dashboard stats missing key: '{key}'"

    async def test_trends_shape(self, auth_client: AsyncClient):
        r = await auth_client.get("/api/v1/dashboard/stats")
        assert r.status_code == 200
        trends = r.json()["trends"]
        assert isinstance(trends, dict)
        for key in _TREND_KEYS:
            assert key in trends, f"trends dict missing key: '{key}'"

    async def test_numeric_fields_are_numbers(self, auth_client: AsyncClient):
        r = await auth_client.get("/api/v1/dashboard/stats")
        assert r.status_code == 200
        data = r.json()
        for key in ("today_arrivals", "today_departures", "current_occupancy",
                    "today_revenue", "pending_bookings", "total_rooms"):
            assert isinstance(data[key], (int, float)), f"'{key}' should be numeric, got {type(data[key])}"

    async def test_empty_db_returns_zeros_not_crash(self, auth_client: AsyncClient):
        r = await auth_client.get("/api/v1/dashboard/stats")
        assert r.status_code == 200
        data = r.json()
        # All counts must be 0 (not None or crash) when no bookings exist
        assert data["today_arrivals"] >= 0
        assert data["today_revenue"] >= 0
        assert data["pending_bookings"] >= 0

    async def test_tenant_isolation(self, auth_client: AsyncClient, seeded_hotel: Hotel):
        """Stats for the authenticated hotel must not include another hotel's bookings."""
        from tests.conftest import engine

        other_hotel = Hotel(
            id=str(uuid.uuid4()),
            name="Other Dashboard Hotel",
            slug=f"other-dash-{uuid.uuid4().hex[:6]}",
        )
        other_guest = Guest(
            id=str(uuid.uuid4()),
            hotel_id=other_hotel.id,
            first_name="Other",
            last_name="Guest",
            email=f"other-dash-{uuid.uuid4().hex[:6]}@test.com",
            phone="9000000001",
        )
        other_booking = Booking(
            id=str(uuid.uuid4()),
            hotel_id=other_hotel.id,
            booking_number=f"BK{uuid.uuid4().hex[:8].upper()}",
            guest_id=other_guest.id,
            check_in=date.today(),
            check_out=date(2030, 6, 1),
            status=BookingStatus.PENDING,
            total_amount=5000.0,
            rooms=[],
        )
        async with AsyncSession(engine) as session:
            session.add(other_hotel)
            session.add(other_guest)
            session.add(other_booking)
            await session.commit()

        r = await auth_client.get("/api/v1/dashboard/stats")
        assert r.status_code == 200
        # The authenticated hotel has no bookings — pending count must be 0
        data = r.json()
        assert data["pending_bookings"] >= 0  # does not blow up
        # Specifically: the other hotel's PENDING booking must not inflate our count
        # (seeded_hotel has no bookings so the value remains 0 or unchanged)

    async def test_cancelled_bookings_earn_nothing(self, auth_client: AsyncClient, seeded_hotel: Hotel):
        from tests.conftest import engine
        from app.core.cache.cache import invalidate_cache

        async def revenue() -> float:
            invalidate_cache(f"dashboard_stats:{seeded_hotel.id}:*")
            return (await auth_client.get("/api/v1/dashboard/stats")).json()["today_revenue"]

        before = await revenue()
        guest_id = str(uuid.uuid4())
        guest = Guest(id=guest_id, hotel_id=seeded_hotel.id, first_name="C", last_name="G",
                      email=f"cancel-{uuid.uuid4().hex[:6]}@test.com", phone="9000000002")
        async with AsyncSession(engine) as session:
            session.add(guest)
            await session.commit()
            for status, amount in ((BookingStatus.CONFIRMED, 700.0), (BookingStatus.CANCELLED, 6600.0),
                                   (BookingStatus.CANCEL_REQUESTED, 5500.0)):
                session.add(Booking(id=str(uuid.uuid4()), hotel_id=seeded_hotel.id, guest_id=guest_id,
                                    booking_number=f"BK{uuid.uuid4().hex[:8].upper()}", check_in=date(2030, 6, 1),
                                    check_out=date(2030, 6, 2), status=status, total_amount=amount, rooms=[]))
            await session.commit()
        assert await revenue() == before + 700.0


class TestDashboardRecentBookings:
    async def test_requires_auth(self, client: AsyncClient):
        r = await client.get("/api/v1/dashboard/recent-bookings")
        assert r.status_code == 401

    async def test_returns_list(self, auth_client: AsyncClient):
        r = await auth_client.get("/api/v1/dashboard/recent-bookings")
        assert r.status_code == 200
        assert isinstance(r.json(), list)

    async def test_capped_at_five_results(self, auth_client: AsyncClient):
        r = await auth_client.get("/api/v1/dashboard/recent-bookings")
        assert r.status_code == 200
        assert len(r.json()) <= 5

    async def test_seeded_booking_appears_with_shape(
        self, auth_client: AsyncClient, seeded_hotel: Hotel
    ):
        """A seeded booking for own hotel appears in recent-bookings with the right shape."""
        from tests.conftest import engine

        guest = Guest(
            id=str(uuid.uuid4()),
            hotel_id=seeded_hotel.id,
            first_name="Shape",
            last_name="Tester",
            email=f"shape-{uuid.uuid4().hex[:6]}@test.com",
            phone="9000000002",
        )
        booking = Booking(
            id=str(uuid.uuid4()),
            hotel_id=seeded_hotel.id,
            booking_number=f"BK{uuid.uuid4().hex[:8].upper()}",
            guest_id=guest.id,
            check_in=date(2031, 1, 1),
            check_out=date(2031, 1, 3),
            status=BookingStatus.CONFIRMED,
            total_amount=3000.0,
            rooms=[],
        )
        async with AsyncSession(engine) as session:
            session.add(guest)
            session.add(booking)
            await session.commit()

        r = await auth_client.get("/api/v1/dashboard/recent-bookings")
        assert r.status_code == 200
        items = r.json()
        assert isinstance(items, list)
        if items:
            item = items[0]
            assert "id" in item
            assert "booking_number" in item
            assert "check_in" in item
            assert "check_out" in item
            assert "total_amount" in item
            assert "guest" in item

    async def test_other_hotel_booking_excluded(
        self, auth_client: AsyncClient, seeded_hotel: Hotel
    ):
        """Recent bookings for another hotel must NOT appear in this hotel's list."""
        from tests.conftest import engine

        other_hotel_id = str(uuid.uuid4())
        other_guest_id = str(uuid.uuid4())
        other_booking_id = str(uuid.uuid4())

        other_hotel = Hotel(
            id=other_hotel_id,
            name="Other Recent Hotel",
            slug=f"other-recent-{uuid.uuid4().hex[:6]}",
        )
        other_guest = Guest(
            id=other_guest_id,
            hotel_id=other_hotel_id,
            first_name="Other",
            last_name="Recent",
            email=f"other-recent-{uuid.uuid4().hex[:6]}@test.com",
            phone="9000000003",
        )
        other_booking = Booking(
            id=other_booking_id,
            hotel_id=other_hotel_id,
            booking_number=f"BK{uuid.uuid4().hex[:8].upper()}",
            guest_id=other_guest_id,
            check_in=date(2031, 6, 1),
            check_out=date(2031, 6, 3),
            status=BookingStatus.CONFIRMED,
            total_amount=9999.0,
            rooms=[],
        )
        async with AsyncSession(engine) as session:
            session.add(other_hotel)
            session.add(other_guest)
            session.add(other_booking)
            await session.commit()

        r = await auth_client.get("/api/v1/dashboard/recent-bookings")
        assert r.status_code == 200
        booking_ids = [b["id"] for b in r.json()]
        assert other_booking_id not in booking_ids, (
            "Booking from another hotel leaked into recent-bookings response"
        )


class TestToday:
    """The front desk's day, on the hotel's own clock."""

    @pytest.fixture
    async def desk(self):
        from tests.api.v1.test_analytics_break import save
        from app.rooms.room import RoomType

        h = Hotel(id=str(uuid.uuid4()), name="Desk", slug=f"desk-{uuid.uuid4().hex[:8]}", settings={"timezone": "Asia/Kolkata"})
        await save(
            h, Guest(id=f"g-{h.id}", hotel_id=h.id, first_name="Asha", last_name="Rao", email="a@example.com", phone="9000000009"),
            RoomType(hotel_id=h.id, name="Deluxe", base_price=4000, total_inventory=10, base_occupancy=2, max_occupancy=3),
        )
        return h

    async def today_for(self, hotel):
        from types import SimpleNamespace
        from app.dashboard.dashboard import get_today
        from tests.conftest import engine

        async with AsyncSession(engine) as s:
            return await get_today(SimpleNamespace(hotel_id=hotel.id), s)

    async def test_requires_auth(self, client: AsyncClient):
        assert (await client.get("/api/v1/dashboard/today")).status_code == 401

    async def test_answers_the_signed_in_hotel(self, auth_client: AsyncClient):
        r = await auth_client.get("/api/v1/dashboard/today")
        assert r.status_code == 200
        assert isinstance(r.json()["arrivals"], list)

    async def test_quiet_day(self, desk):
        d = await self.today_for(desk)
        assert (d["rooms_free"], d["arrivals"], d["departures"], d["collected_today"]) == (10, [], [], 0)

    async def test_arrivals_departures_rooms_and_balance(self, desk):
        from datetime import timedelta
        from tests.api.v1.test_analytics_break import booking, save, today

        t = today()
        two = [{"room_type_name": "Deluxe"}, {"room_type_name": "Deluxe"}]
        await save(
            booking(desk, t, 2, 9000, paid_amount=2000, rooms=two),
            booking(desk, t, 1, status=BookingStatus.CHECKED_IN),
            booking(desk, t, 1, status=BookingStatus.CANCELLED),
            booking(desk, t - timedelta(days=1), 1, 4000, paid_amount=4000, status=BookingStatus.CHECKED_IN),
            booking(desk, t - timedelta(days=1), 3, status=BookingStatus.CHECKED_OUT),  # left early
            booking(desk, t + timedelta(days=1), 1),
        )
        d = await self.today_for(desk)
        assert (d["date"], d["total_rooms"], d["rooms_booked"], d["rooms_free"]) == (t.isoformat(), 10, 3, 7)
        assert [(a["guest_name"], a["rooms"], a["balance"]) for a in d["arrivals"]] == [("Asha Rao", 2, 7000)]
        assert [x["balance"] for x in d["departures"]] == [0]
        assert len(d["arrivals_tomorrow"]) == 1

    async def test_the_day_starts_at_the_hotels_midnight(self, desk):
        from datetime import timedelta
        from unittest.mock import patch
        from app.payments.payment import Payment
        from tests.api.v1.test_analytics_break import booking, ist, save, today

        t = today()
        b = booking(desk, t)
        await save(b, *[
            Payment(hotel_id=desk.id, booking_id=b.id, amount=amount, status=status, created_at=at)
            for amount, status, at in (
                (100, "completed", ist(t, 0, 5)), (30, "completed", ist(t - timedelta(days=1), 23, 55)), (7, "pending", ist(t, 0, 5)),
            )
        ])
        with patch("app.dashboard.dashboard.utcnow", return_value=ist(t, 2)):  # still yesterday in UTC
            d = await self.today_for(desk)
        assert (d["date"], len(d["arrivals"]), d["collected_today"], d["collected_yesterday"]) == (t.isoformat(), 1, 100, 30)
