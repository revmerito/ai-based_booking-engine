"""Settings and Integration controls: what is saved must reach the guest side."""
import uuid

import pytest
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import select

from app.bookings.links import UserHotelLink
from app.brand_console.hotel import Hotel
from app.guests.user import User, UserRole
from app.integration.integration import IntegrationSettings
from tests.conftest import engine

pytestmark = pytest.mark.asyncio


async def test_branding_colour_reaches_the_booking_page(auth_client, seeded_user):
    await auth_client.get("/api/v1/integration/settings")
    res = await auth_client.patch("/api/v1/hotels/me", json={"primary_color": "#123abc"})
    assert res.status_code == 200, res.text
    async with AsyncSession(engine) as session:
        widget = (await session.execute(select(IntegrationSettings).where(
            IntegrationSettings.hotel_id == seeded_user.hotel_id))).scalar_one()
        assert widget.widget_primary_color == "#123abc"
    bad = await auth_client.patch("/api/v1/hotels/me", json={"primary_color": "red;}"})
    assert bad.status_code == 422


async def test_name_and_link_are_checked(auth_client):
    before = (await auth_client.get("/api/v1/hotels/me")).json()["slug"]
    for body in ({"name": "  "}, {"slug": "chain"}, {"slug": "my hotel"}, {"slug": "-a"}):
        assert (await auth_client.patch("/api/v1/hotels/me", json=body)).status_code == 400, body
    assert (await auth_client.patch("/api/v1/hotels/me", json={"slug": ""})).json()["slug"] == before


@pytest.mark.parametrize("deal", [
    {"discount_value": 101}, {"discount_value": 0}, {"discount_value": -5},
    {"discount_value": 5, "discount_type": "free_night"},
    {"discount_value": 5, "start_date": "2030-02-02", "end_date": "2030-02-01"},
])
async def test_impossible_deals_are_refused(auth_client, deal):
    assert (await auth_client.post("/api/v1/promos/", json={"code": "BAD", **deal})).status_code == 422


async def _member(hotel_id, role=UserRole.STAFF) -> str:
    uid = str(uuid.uuid4())
    async with AsyncSession(engine) as session:
        session.add(User(id=uid, supabase_id=str(uuid.uuid4()), email=f"m-{uid[:8]}@test.example",
                         name="Member", role=role, hotel_id=hotel_id, hashed_password=""))
        await session.commit()
    return uid


async def test_owner_changes_role_and_access(auth_client, seeded_user):
    uid = await _member(seeded_user.hotel_id)
    url = f"/api/v1/users/{uid}"
    assert (await auth_client.patch(url, json={"role": "MANAGER"})).json()["role"] == "MANAGER"
    assert (await auth_client.patch(url, json={"is_active": False})).json()["is_active"] is False
    assert (await auth_client.patch(url, json={"is_active": True})).json()["is_active"] is True
    for role in ("OWNER", "SUPER_ADMIN"):
        assert (await auth_client.patch(url, json={"role": role})).status_code == 400


async def test_team_changes_stay_inside_the_hotel(auth_client, seeded_user):
    other_id = str(uuid.uuid4())
    async with AsyncSession(engine) as session:
        session.add(Hotel(id=other_id, name="Other", slug=f"other-{other_id[:8]}"))
        await session.commit()
    stop = {"is_active": False}
    outsider = await _member(other_id)
    assert (await auth_client.patch(f"/api/v1/users/{outsider}", json=stop)).status_code == 404
    owner = await _member(seeded_user.hotel_id, UserRole.OWNER)
    assert (await auth_client.patch(f"/api/v1/users/{owner}", json=stop)).status_code == 403
    assert (await auth_client.patch(f"/api/v1/users/{seeded_user.id}", json=stop)).status_code == 400
    shared = await _member(seeded_user.hotel_id)
    async with AsyncSession(engine) as session:
        session.add(UserHotelLink(user_id=shared, hotel_id=other_id, role="STAFF"))
        await session.commit()
    assert (await auth_client.patch(f"/api/v1/users/{shared}", json=stop)).status_code == 409


async def test_google_feed_follows_the_hotel_switch(auth_client, seeded_user):
    async with AsyncSession(engine) as session:
        hotel = await session.get(Hotel, seeded_user.hotel_id)
        hotel.feature_google_ads = True
        session.add(hotel)
        await session.commit()
    feed = "/api/v1/google/feed/hotels.xml"
    await auth_client.get("/api/v1/integration/settings")
    assert seeded_user.hotel_id not in (await auth_client.get(feed)).text
    await auth_client.put("/api/v1/integration/settings", json={"google_hotel_ads_enabled": True})
    assert seeded_user.hotel_id in (await auth_client.get(feed)).text
