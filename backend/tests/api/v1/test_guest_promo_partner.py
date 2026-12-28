"""Guest identity, promo code use, partner API keys and AI error wording."""
import uuid
from datetime import date, datetime, timedelta
from types import SimpleNamespace

import pytest
from agno.run.base import RunStatus
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from app.ai_engine.answers import AgentRunFailed, answer_text
from app.integration.integration import APIKey
from app.rate_plans.promo import PromoCode
from tests.conftest import engine

pytestmark = pytest.mark.asyncio


def _payload(room, plan, first="Asha", phone="9999999999", promo=None, email="family@test.com"):
    start = date.today() + timedelta(days=40)
    return {
        "check_in": start.isoformat(), "check_out": (start + timedelta(days=1)).isoformat(),
        "guest": {"first_name": first, "last_name": "Rao", "email": email, "phone": phone},
        "rooms": [{"room_type_id": room.id, "room_type_name": room.name, "rate_plan_id": plan.id,
                   "rate_plan_name": plan.name, "guests": 2, "price_per_night": 2500.0, "total_price": 2500.0}],
        "promo_code": promo,
    }


async def _book(client, *args, **kwargs):
    res = await client.post("/api/v1/bookings", json=_payload(*args, **kwargs))
    assert res.status_code == 201, res.text
    return res.json()


async def test_booking_keeps_the_name_that_was_typed(auth_client: AsyncClient, seeded_room, seeded_rate_plan):
    email = f"fam-{uuid.uuid4().hex[:6]}@test.com"
    asha = await _book(auth_client, seeded_room, seeded_rate_plan, email=email)
    ravi = await _book(auth_client, seeded_room, seeded_rate_plan, first="Ravi", email=email)
    again = await _book(auth_client, seeded_room, seeded_rate_plan, first=" asha", phone="99999 99999", email=email.upper())
    assert ravi["guest"]["first_name"] == "Ravi"
    assert asha["guest"]["first_name"] == "Asha"
    assert again["guest"]["id"] == asha["guest"]["id"] != ravi["guest"]["id"]


async def test_cancel_gives_the_promo_use_back(auth_client: AsyncClient, seeded_hotel, seeded_room, seeded_rate_plan):
    promo = PromoCode(id=str(uuid.uuid4()), hotel_id=seeded_hotel.id, code=f"T{uuid.uuid4().hex[:6].upper()}",
                      discount_value=10, max_usage=1)
    promo_id, code = promo.id, promo.code
    async with AsyncSession(engine) as session:
        session.add(promo)
        await session.commit()

    async def used():
        async with AsyncSession(engine) as session:
            return (await session.get(PromoCode, promo_id)).current_usage

    booking = await _book(auth_client, seeded_room, seeded_rate_plan, promo=code)
    assert await used() == 1
    url = f"/api/v1/bookings/{booking['id']}"
    for status, expected in (("cancelled", 0), ("cancelled", 0), ("confirmed", 1), ("cancelled", 0)):
        res = await auth_client.patch(url, json={"status": status})
        assert res.status_code == 200, res.text
        assert await used() == expected, status


async def test_partner_api_key(auth_client: AsyncClient, client: AsyncClient, seeded_room, seeded_rate_plan):
    created = (await auth_client.post("/api/v1/integration/api-keys", json={"name": "Site"})).json()
    headers = {"X-API-Key": created["secret_key"]}
    start = date.today() + timedelta(days=90)
    stay = {"check_in": start.isoformat(), "check_out": (start + timedelta(days=2)).isoformat()}

    rooms = await client.get("/api/v1/partner/rooms", headers=headers)
    assert rooms.status_code == 200
    assert seeded_room.id in [r["id"] for r in rooms.json()]
    free = await client.get("/api/v1/partner/availability", headers=headers, params=stay)
    assert free.status_code == 200, free.text
    room = next(r for r in free.json() if r["room_type_id"] == seeded_room.id)
    assert room["available_rooms"] == 5 and room["rates"][0]["total_price"] == 5000
    bad = await client.get("/api/v1/partner/availability", headers=headers,
                           params={"check_in": stay["check_out"], "check_out": stay["check_in"]})
    assert bad.status_code == 422

    listed = (await auth_client.get("/api/v1/integration/api-keys")).json()
    mine = next(k for k in listed if k["id"] == created["id"])
    assert mine["request_count"] == 3 and mine["last_used_at"]

    assert (await client.get("/api/v1/partner/rooms")).status_code == 401
    assert (await client.get("/api/v1/partner/rooms", headers={"X-API-Key": "sk_live_wrong"})).status_code == 401
    await auth_client.put(f"/api/v1/integration/api-keys/{created['id']}/toggle")
    assert (await client.get("/api/v1/partner/rooms", headers=headers)).status_code == 401
    await auth_client.put(f"/api/v1/integration/api-keys/{created['id']}/toggle")
    async with AsyncSession(engine) as session:
        key = await session.get(APIKey, created["id"])
        key.scopes = "read:rooms"
        await session.commit()
    assert (await client.get("/api/v1/partner/availability", headers=headers, params=stay)).status_code == 403
    async with AsyncSession(engine) as session:
        key = await session.get(APIKey, created["id"])
        key.expires_at = datetime.utcnow() - timedelta(minutes=1)
        await session.commit()
    assert (await client.get("/api/v1/partner/rooms", headers=headers)).status_code == 401


async def test_ai_provider_error_never_reaches_the_guest():
    assert answer_text(SimpleNamespace(status=RunStatus.completed, content="Hello")) == "Hello"
    with pytest.raises(AgentRunFailed):
        answer_text(SimpleNamespace(status=RunStatus.error, content="Your api key: ****7d41 is invalid"))


async def test_average_rate_counts_upcoming_stays(auth_client: AsyncClient, seeded_room, seeded_rate_plan):
    await _book(auth_client, seeded_room, seeded_rate_plan, email="adr@test.com")
    body = (await auth_client.get("/api/v1/analytics/dashboard", params={"days": 30})).json()
    kpis = body.get("kpis", body)
    assert kpis["revenue_total"] > 0
    assert kpis["avg_daily_rate"] > 0
