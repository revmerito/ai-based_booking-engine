"""Staff "Login As": opens exactly one hotel, for a short time, and nothing else."""
import time
import uuid

import jwt
import pytest
from fastapi import HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app.bookings.links import UserHotelLink
from app.brand_console.hotel import Hotel
from app.brand_console.properties import switch_property
from app.core.auth import deps
from app.core.auth.login_as import login_as_key, verify_login_as_token
from app.core.utils.config import get_settings
from app.guests.user import User, UserRole

pytestmark = pytest.mark.asyncio


@pytest.fixture
def db():
    from tests.conftest import engine
    return lambda: AsyncSession(engine, expire_on_commit=False)


@pytest.fixture
async def chain(db):
    """An owner working in hotel `home`, linked to `other`, not to `stranger`."""
    tag = uuid.uuid4().hex[:8]
    hotels = {k: Hotel(id=str(uuid.uuid4()), name=k, slug=f"{k}-{tag}") for k in ("home", "other", "stranger")}
    user = User(id=str(uuid.uuid4()), supabase_id=str(uuid.uuid4()), email=f"pytest-{tag}@staybooker.ai", name="U",
                role=UserRole.OWNER, hotel_id=hotels["home"].id, hashed_password="x")
    async with db() as session:
        session.add_all(hotels.values())
        await session.commit()
        session.add(user)
        await session.commit()
        session.add(UserHotelLink(user_id=user.id, hotel_id=hotels["other"].id))
        await session.commit()
    return user, {k: h.id for k, h in hotels.items()}


def _token(user, hotel_id, key=None, **extra):
    claims = {"sub": user.supabase_id, "hotel_id": hotel_id, "impersonation": True, "exp": int(time.time()) + 600, **extra}
    return jwt.encode({k: v for k, v in claims.items() if v is not None}, key or login_as_key(), algorithm="HS256")


async def test_opens_the_named_hotel_without_moving_the_owner(db, chain):
    user, hotels = chain
    async with db() as session:
        staff = await deps.get_current_user(_token(user, hotels["other"]), session)
        assert staff.id == user.id
        assert staff.hotel_id == hotels["other"] == staff.hotel.id
        staff.name = "Renamed"  # an ordinary save in the same request
        session.add(staff)
        await session.commit()
        with pytest.raises(HTTPException) as err:
            await switch_property(hotels["other"], staff, session)
        assert err.value.status_code == 403
    async with db() as session:
        saved = await session.get(User, user.id)
        assert (saved.name, saved.hotel_id) == ("Renamed", hotels["home"])


async def test_refuses_a_hotel_the_user_does_not_have(db, chain):
    user, hotels = chain
    async with db() as session:
        with pytest.raises(HTTPException) as err:
            await deps.get_current_user(_token(user, hotels["stranger"]), session)
    assert err.value.status_code == 401


async def test_only_a_live_login_as_token_is_accepted(chain):
    user, hotels = chain
    assert verify_login_as_token(_token(user, hotels["home"]))
    assert not verify_login_as_token(_token(user, hotels["home"], exp=int(time.time()) - 5))
    assert not verify_login_as_token(_token(user, hotels["home"], exp=None))
    assert not verify_login_as_token(_token(user, hotels["home"], impersonation=None))
    assert not verify_login_as_token(_token(user, None))
    assert not verify_login_as_token(_token(user, hotels["home"], key=get_settings().SECRET_KEY))


async def test_key_matches_superadmin_go(monkeypatch):
    """Same value is pinned in superadmin-go/internal/admin/login_as_test.go."""
    monkeypatch.setattr(get_settings(), "SECRET_KEY", "pinned-secret")
    assert login_as_key().hex() == "093aa58215543523e778660652cfc9a63c4da8b7f2dee88bbde844f5533adcda"


async def test_console_token_opens_the_hotel(db, super_admin_client, chain):
    user, hotels = chain
    r = await super_admin_client.post(f"/api/v1/superadmin/impersonate/{hotels['other']}")
    assert r.status_code == 200, r.text
    assert r.json()["target_email"] == user.email
    async with db() as session:
        staff = await deps.get_current_user(r.json()["access_token"], session)
        assert staff.hotel_id == hotels["other"]
