"""Tests for the hotel knowledge-base CRUD endpoints (app/ai_engine/knowledge_base.py)."""
import uuid

import pytest
import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from app.brand_console.hotel import Hotel
from app.guests.user import User, UserRole
from app.ai_engine.knowledge_base import HotelKnowledgeChunk

pytestmark = pytest.mark.asyncio

_KB_KEYS = {"id", "title", "content", "source_type", "created_at"}


async def _make_hotel_and_owner():
    """Isolated hotel+owner so tests don't contend over the shared session-scoped seeded_hotel."""
    from tests.conftest import engine

    hotel = Hotel(
        id=str(uuid.uuid4()),
        name="KB Test Hotel",
        slug=f"kb-test-{uuid.uuid4().hex[:8]}",
    )
    owner = User(
        id=str(uuid.uuid4()),
        supabase_id=str(uuid.uuid4()),
        email=f"kb-owner-{uuid.uuid4().hex[:6]}@staybooker.ai",
        name="KB Owner",
        role=UserRole.OWNER,
        hotel_id=hotel.id,
        hashed_password="PYTEST_NO_AUTH",
        is_active=True,
    )
    async with AsyncSession(engine) as session:
        session.add(hotel)
        session.add(owner)
        await session.commit()
        await session.refresh(hotel)
        await session.refresh(owner)
    return hotel, owner


@pytest_asyncio.fixture
async def isolated_owner_client():
    from httpx import ASGITransport
    from main import app
    from app.core.auth.deps import get_current_active_user

    hotel, owner = await _make_hotel_and_owner()
    app.dependency_overrides[get_current_active_user] = lambda: owner
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        yield ac, hotel
    app.dependency_overrides.pop(get_current_active_user, None)


class TestCreateKnowledgeChunk:
    async def test_requires_auth(self, client: AsyncClient):
        res = await client.post(
            "/api/v1/knowledge-base/", json={"title": "Pool hours", "content": "6am-10pm"}
        )
        assert res.status_code == 401

    async def test_returns_expected_keys(self, auth_client: AsyncClient):
        res = await auth_client.post(
            "/api/v1/knowledge-base/",
            json={"title": "Pool hours", "content": "The pool is open 6am-10pm daily."},
        )
        assert res.status_code == 201
        data = res.json()
        for key in _KB_KEYS:
            assert key in data, f"response missing key: '{key}'"
        assert "embedding" not in data, "raw embedding vector must never be returned to the client"

    async def test_rejects_invalid_input(self, auth_client: AsyncClient):
        res = await auth_client.post("/api/v1/knowledge-base/", json={"bad": "data"})
        assert res.status_code == 422

    async def test_ignores_tampered_hotel_id(self, auth_client: AsyncClient, seeded_hotel: Hotel):
        other_hotel_id = str(uuid.uuid4())
        res = await auth_client.post(
            "/api/v1/knowledge-base/",
            json={
                "title": "Spa hours",
                "content": "Spa is open 9am-8pm.",
                "hotel_id": other_hotel_id,  # not a real field on the schema — must be ignored
            },
        )
        assert res.status_code == 201
        chunk_id = res.json()["id"]

        from tests.conftest import engine

        async with AsyncSession(engine) as session:
            chunk = await session.get(HotelKnowledgeChunk, chunk_id)
            assert chunk is not None
            assert chunk.hotel_id == seeded_hotel.id
            assert chunk.hotel_id != other_hotel_id

    async def test_staff_forbidden(self, staff_client: AsyncClient):
        res = await staff_client.post(
            "/api/v1/knowledge-base/", json={"title": "Wifi", "content": "Password is Staybooker1"}
        )
        assert res.status_code == 403


class TestListKnowledgeChunks:
    async def test_requires_auth(self, client: AsyncClient):
        res = await client.get("/api/v1/knowledge-base/")
        assert res.status_code == 401

    async def test_empty_state_no_crash(self, isolated_owner_client):
        ac, _hotel = isolated_owner_client
        res = await ac.get("/api/v1/knowledge-base/")
        assert res.status_code == 200
        assert res.json() == []

    async def test_tenant_isolated(self, isolated_owner_client):
        ac, hotel = isolated_owner_client

        # Seed a chunk for a *different* hotel directly in the DB.
        from tests.conftest import engine

        other_hotel_id = str(uuid.uuid4())
        other_hotel = Hotel(
            id=other_hotel_id, name="Other KB Hotel", slug=f"other-kb-{uuid.uuid4().hex[:6]}"
        )
        other_chunk = HotelKnowledgeChunk(
            hotel_id=other_hotel_id, title="Other hotel's secret policy", content="Confidential."
        )
        async with AsyncSession(engine) as session:
            session.add(other_hotel)
            session.add(other_chunk)
            await session.commit()

        create_res = await ac.post(
            "/api/v1/knowledge-base/",
            json={"title": "Our policy", "content": "Check-in is 2pm."},
        )
        assert create_res.status_code == 201

        list_res = await ac.get("/api/v1/knowledge-base/")
        assert list_res.status_code == 200
        titles = [c["title"] for c in list_res.json()]
        assert "Our policy" in titles
        assert "Other hotel's secret policy" not in titles


class TestDeleteKnowledgeChunk:
    async def test_requires_auth(self, client: AsyncClient):
        res = await client.delete(f"/api/v1/knowledge-base/{uuid.uuid4()}")
        assert res.status_code == 401

    async def test_staff_forbidden(self, staff_client: AsyncClient):
        res = await staff_client.delete(f"/api/v1/knowledge-base/{uuid.uuid4()}")
        assert res.status_code == 403

    async def test_nonexistent_returns_404(self, auth_client: AsyncClient):
        res = await auth_client.delete(f"/api/v1/knowledge-base/{uuid.uuid4()}")
        assert res.status_code == 404

    async def test_tenant_isolated_delete_returns_404(self, isolated_owner_client):
        ac, hotel = isolated_owner_client

        other_hotel_id = str(uuid.uuid4())
        from tests.conftest import engine

        other_hotel = Hotel(
            id=other_hotel_id, name="Other KB Hotel 2", slug=f"other-kb2-{uuid.uuid4().hex[:6]}"
        )
        other_chunk = HotelKnowledgeChunk(
            hotel_id=other_hotel_id, title="Not yours", content="Should not be deletable by hotel A."
        )
        async with AsyncSession(engine) as session:
            session.add(other_hotel)
            session.add(other_chunk)
            await session.commit()
            await session.refresh(other_chunk)

        res = await ac.delete(f"/api/v1/knowledge-base/{other_chunk.id}")
        assert res.status_code == 404

        async with AsyncSession(engine) as session:
            still_there = await session.get(HotelKnowledgeChunk, other_chunk.id)
            assert still_there is not None, "cross-tenant delete must not actually delete the row"

    async def test_owner_can_delete_own_chunk(self, isolated_owner_client):
        ac, hotel = isolated_owner_client
        create_res = await ac.post(
            "/api/v1/knowledge-base/",
            json={"title": "To delete", "content": "This will be removed."},
        )
        chunk_id = create_res.json()["id"]

        del_res = await ac.delete(f"/api/v1/knowledge-base/{chunk_id}")
        assert del_res.status_code == 204

        list_res = await ac.get("/api/v1/knowledge-base/")
        assert chunk_id not in [c["id"] for c in list_res.json()]


class TestAnswersAndQuestions:
    async def test_answering_a_guests_question(self, isolated_owner_client):
        from app.ai_engine.knowledge_base import note_question, taught_answers
        from tests.conftest import engine
        ac, hotel = isolated_owner_client
        async with AsyncSession(engine) as session:
            for asked in ("Is there <b>parking</b>?", "is there parking?", "Call me on 98765 43210", "me@x.com?", "ok"):
                await note_question(session, hotel.id, asked)
            assert await taught_answers(session, hotel.id) == []
        [question] = (await ac.get("/api/v1/knowledge-base/")).json()
        assert question["title"] == "Is there parking?" and question["source_type"] == "question"

        url = f"/api/v1/knowledge-base/{question['id']}"
        assert (await ac.put(url, json={"title": "Parking", "content": " "})).status_code == 422
        answer = (await ac.put(url, json={"title": "Parking", "content": "Free for 40 cars"})).json()
        assert answer["source_type"] == "custom" and answer["id"] == question["id"]
        async with AsyncSession(engine) as session:
            assert await taught_answers(session, hotel.id) == [{"title": "Parking", "content": "Free for 40 cars"}]

    async def test_strangers_cannot_flood_it(self, isolated_owner_client):
        from app.ai_engine.knowledge_base import note_question
        from tests.conftest import engine
        ac, hotel = isolated_owner_client
        async with AsyncSession(engine) as session:
            for i in range(55):
                await note_question(session, hotel.id, f"Question number {i}?")
        assert len((await ac.get("/api/v1/knowledge-base/")).json()) == 50
        assert (await ac.post("/api/v1/knowledge-base/", json={"title": "a", "content": "b"})).status_code == 201

    async def test_another_hotels_entry_cannot_be_changed(self, isolated_owner_client):
        from tests.conftest import engine
        ac, _ = isolated_owner_client
        other, _ = await _make_hotel_and_owner()
        async with AsyncSession(engine, expire_on_commit=False) as session:
            chunk = HotelKnowledgeChunk(hotel_id=other.id, title="Theirs", content="x")
            session.add(chunk)
            await session.commit()
        res = await ac.put(f"/api/v1/knowledge-base/{chunk.id}", json={"title": "Mine", "content": "y"})
        assert res.status_code == 404
