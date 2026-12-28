"""
Promo-code creation guards.

Regression: POST /promos/ used the `PromoCode` *table* model as its request
body. SQLModel table models skip validation on init, so bad/missing input
(e.g. no `discount_value`, a NOT NULL column) sailed past FastAPI and crashed
with a 500 IntegrityError at commit instead of a clean 422 — and a client
could mass-assign server-owned fields (id/hotel_id/chain_id/current_usage).
These tests pin the corrected behaviour.
"""
import pytest


@pytest.mark.asyncio
async def test_create_promo_valid(auth_client, seeded_user):
    res = await auth_client.post("/api/v1/promos/", json={
        "code": "SAVE10",
        "discount_type": "percentage",
        "discount_value": 10,
    })
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["code"] == "SAVE10"
    # Server-owned fields are set server-side, never trusted from the client.
    assert body["hotel_id"] == seeded_user.hotel_id
    assert body["current_usage"] == 0


@pytest.mark.asyncio
async def test_create_promo_missing_required_is_422_not_500(auth_client):
    # discount_value omitted — previously slipped through to a 500 at commit.
    res = await auth_client.post("/api/v1/promos/", json={"code": "NODISC"})
    assert res.status_code == 422, res.text


@pytest.mark.asyncio
async def test_create_promo_blank_code_is_422(auth_client):
    res = await auth_client.post("/api/v1/promos/", json={
        "code": "",
        "discount_value": 5,
    })
    assert res.status_code == 422, res.text


@pytest.mark.asyncio
async def test_create_promo_ignores_client_owned_fields(auth_client, seeded_user):
    # A client trying to seed usage / cross-tenant ids must not win: those
    # fields aren't on the create schema, so they're dropped, not honoured.
    res = await auth_client.post("/api/v1/promos/", json={
        "code": "MASSASSIGN",
        "discount_value": 15,
        "current_usage": 999,
        "hotel_id": "some-other-hotel",
        "chain_id": "some-chain",
    })
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["current_usage"] == 0
    assert body["hotel_id"] == seeded_user.hotel_id


async def _add(*rows):
    from sqlalchemy.ext.asyncio import AsyncSession
    from app.core.db.database import engine

    async with AsyncSession(engine) as session:
        session.add_all(rows)
        await session.commit()


async def _validate(client, code, hotel_id):
    res = await client.post("/api/v1/promos/validate", json={
        "code": code, "hotel_id": hotel_id, "booking_amount": 1000,
    })
    assert res.status_code == 200, res.text
    return res.json()


@pytest.mark.asyncio
async def test_validate_rejects_another_hotels_code(client, seeded_hotel):
    # Both hotels are outside any chain; a NULL chain must not link them.
    from app.brand_console.hotel import Hotel
    from app.rate_plans.promo import PromoCode

    await _add(Hotel(id="promo-other", name="Other", slug="promo-other"))
    await _add(PromoCode(hotel_id="promo-other", code="OTHERONLY", discount_value=50))
    assert (await _validate(client, "OTHERONLY", seeded_hotel.id))["valid"] is False
    own = await _validate(client, "OTHERONLY", "promo-other")
    assert own["valid"] is True and own["discount"] == 500


@pytest.mark.asyncio
async def test_validate_accepts_code_shared_by_hotel_and_chain(client):
    from app.brand_console.hotel import Hotel
    from app.rate_plans.promo import PromoCode
    from app.superadmin.chains.chain import Chain

    await _add(Chain(id="promo-chain", name="Promo Chain", slug="promo-chain"))
    await _add(Hotel(id="promo-member", name="Member", slug="promo-member", chain_id="promo-chain"))
    await _add(
        PromoCode(hotel_id="promo-member", code="BOTH", discount_value=10),
        PromoCode(chain_id="promo-chain", code="BOTH", discount_value=10),
    )
    assert (await _validate(client, "BOTH", "promo-member"))["valid"] is True
