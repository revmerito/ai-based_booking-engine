"""
Hotels, logins, chains and plan features are controlled only from the Super
Admin console. Each test here is a way around it that must stay closed.
"""
import uuid

import pytest
from fastapi import HTTPException
from httpx import AsyncClient
from sqlalchemy import func
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import select

from app.bookings.links import UserHotelLink
from app.brand_console.hotel import Hotel
from app.core.auth import deps
from app.guests.user import User, UserRole

pytestmark = pytest.mark.asyncio


@pytest.fixture
def db():
    from tests.conftest import engine
    return lambda: AsyncSession(engine, expire_on_commit=False)


@pytest.fixture
def login(monkeypatch, db):
    """Run the real login check for a Supabase token with these claims."""
    async def _login(supabase_id: str, email: str):
        async def verify(_token):
            return {"sub": supabase_id, "email": email, "user_metadata": {"hotel_name": "Sneaky Inn"}}
        monkeypatch.setattr(deps, "verify_supabase_token", verify)
        async with db() as session:
            return await deps.get_current_user(f"token-{uuid.uuid4()}", session)
    return _login


async def _count(db, model) -> int:
    async with db() as session:
        return (await session.execute(select(func.count()).select_from(model))).scalar_one()


async def _user(db, hotel_id=None, **extra) -> User:
    uid = str(uuid.uuid4())
    user = User(id=uid, supabase_id=uid, email=f"pytest-{uid[:8]}@staybooker.ai", name="U",
                role=UserRole.OWNER, hotel_id=hotel_id, hashed_password="x", **extra)
    async with db() as session:
        session.add(user)
        await session.commit()
    return user


async def test_unknown_signup_gets_no_user_and_no_hotel(login, db):
    before = await _count(db, Hotel), await _count(db, User)
    with pytest.raises(HTTPException) as err:
        await login(str(uuid.uuid4()), "stranger@example.com")
    assert err.value.status_code == 403
    assert (await _count(db, Hotel), await _count(db, User)) == before


async def test_signup_trigger_row_without_hotel_is_refused(login, db):
    """The database trigger inserts an OWNER row for every Supabase signup."""
    user = await _user(db)
    before = await _count(db, Hotel)
    with pytest.raises(HTTPException) as err:
        await login(user.supabase_id, user.email)
    assert err.value.status_code == 403
    assert await _count(db, Hotel) == before


async def test_provisioned_owner_can_log_in(login, db, seeded_hotel: Hotel):
    user = await _user(db, hotel_id=seeded_hotel.id)
    assert (await login(user.supabase_id, user.email)).id == user.id


async def test_owner_without_current_hotel_uses_active_link_only(login, db, seeded_hotel: Hotel):
    user = await _user(db)
    async with db() as session:
        session.add(UserHotelLink(user_id=user.id, hotel_id=seeded_hotel.id, role="OWNER", is_active=False))
        await session.commit()
    with pytest.raises(HTTPException):
        await login(user.supabase_id, user.email)
    async with db() as session:
        link = (await session.execute(select(UserHotelLink).where(UserHotelLink.user_id == user.id))).scalar_one()
        link.is_active = True
        session.add(link)
        await session.commit()
    assert (await login(user.supabase_id, user.email)).hotel_id == seeded_hotel.id


async def test_owner_cannot_create_a_hotel(auth_client: AsyncClient, db):
    before = await _count(db, Hotel)
    assert (await auth_client.post("/api/v1/properties", json={"name": "X", "slug": "x-inn"})).status_code == 405
    assert (await auth_client.post("/api/v1/auth/onboarding", json={"name": "X", "hotel_name": "X"})).status_code == 404
    assert await _count(db, Hotel) == before


async def test_owner_cannot_create_a_super_admin(auth_client: AsyncClient, db, monkeypatch):
    def no_supabase():
        raise AssertionError("must be refused before any login is created")
    monkeypatch.setattr("app.core.db.supabase.get_supabase", no_supabase)
    email = f"pytest-{uuid.uuid4().hex[:8]}@staybooker.ai"
    r = await auth_client.post("/api/v1/users", json={
        "name": "Boss", "email": email, "password": "Welcome@123", "role": "SUPER_ADMIN"})
    assert r.status_code == 400
    async with db() as session:
        assert (await session.execute(select(User).where(User.email == email))).first() is None


async def test_owner_cannot_change_chain_plan_or_locks(auth_client: AsyncClient, db, seeded_hotel: Hotel):
    async with db() as session:
        before = await session.get(Hotel, seeded_hotel.id)
    r = await auth_client.patch("/api/v1/hotels/me", json={
        "description": "allowed", "chain_id": "someone-elses-chain",
        "feature_google_ads": not before.feature_google_ads, "feature_ai_agent": not before.feature_ai_agent,
        "ai_max_tokens": 999999,
        "settings": {"locked_modules": ["pytest"], "role_permissions": {"STAFF": ["*"]}},
    })
    assert r.status_code == 200
    async with db() as session:
        after = await session.get(Hotel, seeded_hotel.id)
    assert after.description == "allowed"
    for field in ("chain_id", "feature_google_ads", "feature_ai_agent", "ai_max_tokens"):
        assert getattr(after, field) == getattr(before, field), field
    for key in ("locked_modules", "role_permissions"):
        assert after.settings.get(key) == before.settings.get(key), key
