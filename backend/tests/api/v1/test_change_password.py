"""
PATCH /users/me/password.

Login is gated by Supabase Auth, not by our local `hashed_password` column, so
this endpoint must push the new password to Supabase. It previously updated
only the local hash — reporting success while the user still had to sign in
with their OLD password.
"""
import uuid

import pytest
import pytest_asyncio
from httpx import AsyncClient, ASGITransport
from sqlalchemy.ext.asyncio import AsyncSession

from app.brand_console.hotel import Hotel
from app.guests.user import User, UserRole
import app.core.auth.security as security

pytestmark = pytest.mark.asyncio

_CURRENT = "OldPassw0rd!"


@pytest_asyncio.fixture
async def pw_client(seeded_hotel: Hotel):
    """Owner with a known local password hash + a supabase_id."""
    from tests.conftest import engine
    from main import app
    from app.core.auth.deps import get_current_active_user

    user = User(
        id=str(uuid.uuid4()),
        supabase_id=str(uuid.uuid4()),
        email=f"pw-{uuid.uuid4().hex[:6]}@staybooker.ai",
        name="Password Tester",
        role=UserRole.OWNER,
        hotel_id=seeded_hotel.id,
        hashed_password=security.get_password_hash(_CURRENT),
        is_active=True,
    )
    async with AsyncSession(engine) as s:
        s.add(user)
        await s.commit()
        await s.refresh(user)

    app.dependency_overrides[get_current_active_user] = lambda: user
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        yield ac, user
    app.dependency_overrides.pop(get_current_active_user, None)


class _FakeAdmin:
    def __init__(self, calls, fail=False):
        self.calls = calls
        self.fail = fail

    def update_user_by_id(self, supabase_id, payload):
        if self.fail:
            raise RuntimeError("supabase down")
        self.calls.append((supabase_id, payload))
        return {"id": supabase_id}


class _FakeSupabase:
    def __init__(self, calls, fail=False):
        self.auth = type("A", (), {"admin": _FakeAdmin(calls, fail)})()


class TestChangePassword:
    async def test_requires_auth(self, client: AsyncClient):
        r = await client.patch(
            "/api/v1/users/me/password",
            json={"current_password": _CURRENT, "new_password": "NewPassw0rd!"},
        )
        assert r.status_code == 401

    async def test_wrong_current_password_rejected(self, pw_client, monkeypatch):
        ac, _user = pw_client
        calls = []
        monkeypatch.setattr(
            "app.core.db.supabase.get_supabase", lambda: _FakeSupabase(calls)
        )
        r = await ac.patch(
            "/api/v1/users/me/password",
            json={"current_password": "wrong-password", "new_password": "NewPassw0rd!"},
        )
        assert r.status_code == 400
        assert not calls, "must not touch Supabase when the current password is wrong"

    async def test_short_new_password_rejected(self, pw_client, monkeypatch):
        ac, _user = pw_client
        calls = []
        monkeypatch.setattr(
            "app.core.db.supabase.get_supabase", lambda: _FakeSupabase(calls)
        )
        r = await ac.patch(
            "/api/v1/users/me/password",
            json={"current_password": _CURRENT, "new_password": "short"},
        )
        assert r.status_code == 400
        assert not calls

    async def test_success_updates_supabase_and_local_hash(self, pw_client, monkeypatch):
        from tests.conftest import engine

        ac, user = pw_client
        calls = []
        monkeypatch.setattr(
            "app.core.db.supabase.get_supabase", lambda: _FakeSupabase(calls)
        )

        new_password = "BrandNewPassw0rd!"
        r = await ac.patch(
            "/api/v1/users/me/password",
            json={"current_password": _CURRENT, "new_password": new_password},
        )
        assert r.status_code == 200, r.text

        # Supabase — the store that actually gates login — must have been updated.
        assert len(calls) == 1
        supabase_id, payload = calls[0]
        assert supabase_id == user.supabase_id
        assert payload["password"] == new_password

        # Local hash mirrors it so the current-password check keeps working.
        async with AsyncSession(engine) as s:
            fresh = await s.get(User, user.id)
            assert security.verify_password(new_password, fresh.hashed_password)

    async def test_local_hash_untouched_when_supabase_fails(self, pw_client, monkeypatch):
        """The two stores must never diverge — a Supabase failure means the old
        password stays valid everywhere."""
        from tests.conftest import engine

        ac, user = pw_client
        monkeypatch.setattr(
            "app.core.db.supabase.get_supabase", lambda: _FakeSupabase([], fail=True)
        )

        r = await ac.patch(
            "/api/v1/users/me/password",
            json={"current_password": _CURRENT, "new_password": "AnotherPassw0rd!"},
        )
        assert r.status_code == 502

        async with AsyncSession(engine) as s:
            fresh = await s.get(User, user.id)
            assert security.verify_password(_CURRENT, fresh.hashed_password), (
                "local hash must not change when Supabase update fails"
            )
