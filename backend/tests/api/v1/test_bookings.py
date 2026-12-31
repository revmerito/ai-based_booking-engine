"""
Booking API tests — auth, creation validation, status flow, guest data.
Requires seeded room and rate plan from conftest fixtures.
"""
import pytest
from datetime import date, timedelta
from httpx import AsyncClient


def _future_dates(nights: int = 2):
    check_in = date.today() + timedelta(days=10)
    check_out = check_in + timedelta(days=nights)
    return check_in.isoformat(), check_out.isoformat()


def _booking_payload(room_type_id: str, rate_plan_id: str, nights: int = 2) -> dict:
    check_in, check_out = _future_dates(nights)
    return {
        "check_in": check_in,
        "check_out": check_out,
        "guest": {
            "first_name": "John",
            "last_name": "Doe",
            "email": "john.doe@test.com",
            "phone": "9876543210",
        },
        "rooms": [
            {
                "room_type_id": room_type_id,
                "room_type_name": "Test Room",
                "rate_plan_id": rate_plan_id,
                "rate_plan_name": "Test Plan",
                "guests": 2,
                "children": 0,
                "price_per_night": 2500.0,
                "total_price": 2500.0 * nights,
            }
        ],
        "total_amount": 2500.0 * nights,
    }


# ---------------------------------------------------------------------------
# Auth boundary
# ---------------------------------------------------------------------------

async def test_list_bookings_requires_auth(client: AsyncClient):
    res = await client.get("/api/v1/bookings")
    assert res.status_code == 401


async def test_create_booking_requires_auth(client: AsyncClient):
    res = await client.post("/api/v1/bookings", json={"check_in": "2025-01-01"})
    assert res.status_code == 401


async def test_get_booking_requires_auth(client: AsyncClient):
    res = await client.get("/api/v1/bookings/some-id")
    assert res.status_code == 401


# ---------------------------------------------------------------------------
# List bookings
# ---------------------------------------------------------------------------

async def test_list_bookings_returns_list(auth_client: AsyncClient):
    res = await auth_client.get("/api/v1/bookings")
    assert res.status_code == 200
    assert isinstance(res.json(), list)


# ---------------------------------------------------------------------------
# Create booking — validation
# ---------------------------------------------------------------------------

async def test_create_booking_missing_guest_rejected(
    auth_client: AsyncClient, seeded_room, seeded_rate_plan
):
    check_in, check_out = _future_dates()
    payload = {
        "check_in": check_in,
        "check_out": check_out,
        "rooms": [
            {
                "room_type_id": seeded_room.id,
                "room_type_name": "Test Room",
                "rate_plan_id": seeded_rate_plan.id,
                "rate_plan_name": "Test Plan",
                "guests": 1,
                "children": 0,
                "price_per_night": 2500.0,
                "total_price": 5000.0,
            }
        ],
        "total_amount": 5000.0,
        # guest field intentionally missing
    }
    res = await auth_client.post("/api/v1/bookings", json=payload)
    assert res.status_code == 422


async def test_create_booking_empty_rooms_no_crash(auth_client: AsyncClient):
    """API accepts manual bookings with no rooms — must not 500."""
    check_in, check_out = _future_dates()
    payload = {
        "check_in": check_in,
        "check_out": check_out,
        "guest": {
            "first_name": "A",
            "last_name": "B",
            "email": "a@b.com",
        },
        "rooms": [],
        "total_amount": 0,
    }
    res = await auth_client.post("/api/v1/bookings", json=payload)
    assert res.status_code != 500


# ---------------------------------------------------------------------------
# Create booking — success
# ---------------------------------------------------------------------------

async def test_create_booking_success(
    auth_client: AsyncClient, seeded_room, seeded_rate_plan
):
    payload = _booking_payload(seeded_room.id, seeded_rate_plan.id)
    res = await auth_client.post("/api/v1/bookings", json=payload)
    assert res.status_code == 201
    body = res.json()
    assert "id" in body
    assert body["status"] in ("pending", "confirmed")
    assert body["guest"]["first_name"] == "John"
    assert body["total_amount"] == pytest.approx(5000.0)


async def test_created_booking_appears_in_list(
    auth_client: AsyncClient, seeded_room, seeded_rate_plan
):
    payload = _booking_payload(seeded_room.id, seeded_rate_plan.id)
    create_res = await auth_client.post("/api/v1/bookings", json=payload)
    assert create_res.status_code == 201
    booking_id = create_res.json()["id"]

    list_res = await auth_client.get("/api/v1/bookings")
    ids = [b["id"] for b in list_res.json()]
    assert booking_id in ids


async def test_get_booking_by_id(
    auth_client: AsyncClient, seeded_room, seeded_rate_plan
):
    payload = _booking_payload(seeded_room.id, seeded_rate_plan.id)
    create_res = await auth_client.post("/api/v1/bookings", json=payload)
    booking_id = create_res.json()["id"]

    get_res = await auth_client.get(f"/api/v1/bookings/{booking_id}")
    assert get_res.status_code == 200
    assert get_res.json()["id"] == booking_id


async def test_get_nonexistent_booking(auth_client: AsyncClient):
    res = await auth_client.get("/api/v1/bookings/00000000-does-not-exist")
    assert res.status_code == 404


# ---------------------------------------------------------------------------
# Status flow
# ---------------------------------------------------------------------------

async def test_confirm_booking(
    auth_client: AsyncClient, seeded_room, seeded_rate_plan
):
    payload = _booking_payload(seeded_room.id, seeded_rate_plan.id)
    create_res = await auth_client.post("/api/v1/bookings", json=payload)
    booking_id = create_res.json()["id"]

    update_res = await auth_client.patch(
        f"/api/v1/bookings/{booking_id}",
        json={"status": "confirmed"},
    )
    assert update_res.status_code == 200
    assert update_res.json()["status"] == "confirmed"


async def test_cancel_booking(
    auth_client: AsyncClient, seeded_room, seeded_rate_plan
):
    payload = _booking_payload(seeded_room.id, seeded_rate_plan.id)
    create_res = await auth_client.post("/api/v1/bookings", json=payload)
    booking_id = create_res.json()["id"]

    cancel_res = await auth_client.patch(
        f"/api/v1/bookings/{booking_id}",
        json={"status": "cancelled"},
    )
    assert cancel_res.status_code == 200
    assert cancel_res.json()["status"] == "cancelled"


# ---------------------------------------------------------------------------
# Guest data integrity
# ---------------------------------------------------------------------------

async def test_booking_stores_guest_email(
    auth_client: AsyncClient, seeded_room, seeded_rate_plan
):
    payload = _booking_payload(seeded_room.id, seeded_rate_plan.id)
    payload["guest"]["email"] = "unique_guest@test.com"
    res = await auth_client.post("/api/v1/bookings", json=payload)
    assert res.status_code == 201
    assert res.json()["guest"]["email"] == "unique_guest@test.com"


# ---------------------------------------------------------------------------
# Booking source attribution (regression guard for the source-chain fix)
# ---------------------------------------------------------------------------

async def test_create_booking_persists_source(
    auth_client: AsyncClient, seeded_room, seeded_rate_plan
):
    """A source sent by the client must be stored, not silently dropped."""
    payload = _booking_payload(seeded_room.id, seeded_rate_plan.id)
    payload["source"] = "phone"
    res = await auth_client.post("/api/v1/bookings", json=payload)
    assert res.status_code == 201
    assert res.json()["source"] == "phone"


async def test_create_booking_default_source_is_manual(
    auth_client: AsyncClient, seeded_room, seeded_rate_plan
):
    """Omitting source falls back to 'manual' for hotelier-created bookings."""
    payload = _booking_payload(seeded_room.id, seeded_rate_plan.id)
    payload.pop("source", None)
    res = await auth_client.post("/api/v1/bookings", json=payload)
    assert res.status_code == 201
    assert res.json()["source"] == "manual"


async def test_bookings_source_filter(
    auth_client: AsyncClient, seeded_room, seeded_rate_plan
):
    """GET /bookings?source=X returns only bookings from that source."""
    payload = _booking_payload(seeded_room.id, seeded_rate_plan.id)
    payload["source"] = "ai_agent"
    create_res = await auth_client.post("/api/v1/bookings", json=payload)
    assert create_res.status_code == 201
    ai_booking_id = create_res.json()["id"]

    # ai_agent filter must include it
    matched = await auth_client.get("/api/v1/bookings?source=ai_agent")
    assert matched.status_code == 200
    assert ai_booking_id in [b["id"] for b in matched.json()]

    # an unrelated source filter must exclude it
    others = await auth_client.get("/api/v1/bookings?source=walk_in")
    assert others.status_code == 200
    assert ai_booking_id not in [b["id"] for b in others.json()]


# ---------------------------------------------------------------------------
# Changing the dates of a booking
# ---------------------------------------------------------------------------

class TestChangeDates:
    @pytest.fixture
    async def desk(self, auth_client: AsyncClient, seeded_hotel):
        """A room type with one room, so a second stay on the same night cannot fit."""
        from sqlalchemy.ext.asyncio import AsyncSession
        from app.rooms.room import RoomType
        from tests.conftest import engine

        async with AsyncSession(engine, expire_on_commit=False) as s:
            room = RoomType(hotel_id=seeded_hotel.id, name="Single", base_price=2500, total_inventory=1,
                            base_occupancy=2, max_occupancy=3)
            s.add(room)
            await s.commit()
        return room.id

    async def _book(self, client, room_id, start=0, nights=2, **extra):
        first = date.today() + timedelta(days=400 + start)
        payload = _booking_payload(room_id, "plan", nights) | {
            "check_in": first.isoformat(), "check_out": (first + timedelta(days=nights)).isoformat(), **extra}
        res = await client.post("/api/v1/bookings", json=payload)
        assert res.status_code == 201, res.text
        return res.json(), first

    async def _move(self, client, booking, first, nights, **extra):
        return await client.patch(f"/api/v1/bookings/{booking['id']}", json={
            "check_in": first.isoformat(), "check_out": (first + timedelta(days=nights)).isoformat(), **extra})

    async def test_new_dates_are_saved_at_the_same_price(self, auth_client, desk):
        b, first = await self._book(auth_client, desk)
        res = await self._move(auth_client, b, first + timedelta(days=1), 2)  # overlaps its own old night
        assert res.status_code == 200, res.text
        saved = (await auth_client.get(f"/api/v1/bookings/{b['id']}")).json()
        assert saved["check_in"] == (first + timedelta(days=1)).isoformat()
        assert saved["total_amount"] == b["total_amount"] == 5000

    async def test_more_nights_cost_more_and_addons_do_not(self, auth_client, desk):
        b, first = await self._book(auth_client, desk, addons=[{"name": "Cake", "price": 700}])
        saved = (await self._move(auth_client, b, first, 3)).json()
        assert (b["total_amount"], saved["total_amount"], saved["subtotal_amount"]) == (5700, 8200, 8200)
        assert saved["rooms"][0]["total_price"] == 7500
        back = (await self._move(auth_client, b, first, 1)).json()
        assert back["total_amount"] == 3200

    async def test_sold_night_is_refused_and_nothing_changes(self, auth_client, desk):
        b, first = await self._book(auth_client, desk)
        await self._book(auth_client, desk, start=2)
        res = await self._move(auth_client, b, first, 3)
        assert res.status_code == 409
        assert "0 free" in res.json()["detail"]
        assert (await auth_client.get(f"/api/v1/bookings/{b['id']}")).json()["check_out"] == b["check_out"]

    async def test_check_out_must_follow_check_in(self, auth_client, desk):
        b, first = await self._book(auth_client, desk)
        assert (await self._move(auth_client, b, first, 0)).status_code == 422

    async def test_cancelled_booking(self, auth_client, desk):
        b, first = await self._book(auth_client, desk)
        assert (await auth_client.patch(f"/api/v1/bookings/{b['id']}", json={"status": "cancelled"})).status_code == 200
        assert (await self._move(auth_client, b, first, 3)).status_code == 409
        # The room was sold to someone else meanwhile: it cannot be reopened.
        await self._book(auth_client, desk)
        assert (await auth_client.patch(f"/api/v1/bookings/{b['id']}", json={"status": "confirmed"})).status_code == 409

    async def test_travel_site_booking_is_changed_on_the_travel_site(self, auth_client, desk):
        from sqlalchemy.ext.asyncio import AsyncSession
        from app.channel_manager.channel_manager_model import ChannelBooking
        from tests.conftest import engine

        b, first = await self._book(auth_client, desk)
        async with AsyncSession(engine) as s:
            s.add(ChannelBooking(booking_id=b["id"], hotel_id=b["hotel_id"], id=b["id"], revision_id="r", ota_name="OTA", ota_reference="x"))
            await s.commit()
        assert (await self._move(auth_client, b, first, 3)).status_code == 409


async def test_booking_list_is_served_from_the_cache(auth_client: AsyncClient, seeded_room, seeded_rate_plan):
    """Dates in the list once made every cache write fail."""
    from unittest.mock import AsyncMock, patch
    await auth_client.post("/api/v1/bookings", json=_booking_payload(seeded_room.id, seeded_rate_plan.id))
    store = {}
    with patch("app.core.cache.cache.redis_client") as redis:
        redis.aget_value = AsyncMock(side_effect=store.get)
        redis.set_value_soon.side_effect = lambda key, value, expire=None: store.update({key: value})
        fresh = await auth_client.get("/api/v1/bookings")
        assert len(store) == 1
        assert (await auth_client.get("/api/v1/bookings")).json() == fresh.json()
