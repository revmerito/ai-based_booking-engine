"""
Super Admin — hotel integration config (AI provider/key, SMTP, Brevo) and bulk actions.

These paths had no coverage, which is why two contract bugs sat unnoticed:
  1. the Properties tab called POST /superadmin/hotels/bulk, a route that did not exist
  2. the AI Provider dropdown offered providers no agent factory could actually build
"""
import uuid

import pytest
import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from app.brand_console.hotel import Hotel

pytestmark = pytest.mark.asyncio


@pytest_asyncio.fixture
async def bulk_hotels() -> list[Hotel]:
    """Two throwaway hotels for bulk-action tests."""
    from tests.conftest import engine

    hotels = [
        Hotel(
            id=str(uuid.uuid4()),
            name=f"Bulk Hotel {i}",
            slug=f"bulk-hotel-{uuid.uuid4().hex[:8]}",
            is_active=True,
            is_paused=False,
        )
        for i in range(2)
    ]
    async with AsyncSession(engine) as s:
        for h in hotels:
            s.add(h)
        await s.commit()
        for h in hotels:
            await s.refresh(h)
    return hotels


# ─── Integration config save (AI key + SMTP) ─────────────────────────────────

class TestSaveIntegrationSettings:
    """Mirrors the exact payload HotelWorkspace.handleSaveIntegrations() sends."""

    async def test_ai_config_and_smtp_persist(
        self, super_admin_client: AsyncClient, seeded_hotel: Hotel
    ):
        from tests.conftest import engine

        payload = {
            "ai_provider": "openrouter",
            "ai_api_key": "sk-or-v1-testkey0987654321",
            "ai_model": "openai/gpt-4o-mini",
            "ai_base_url": None,
            "ai_max_tokens": None,
            "settings": {
                "whatsapp_api_key": "__KEEP__",
                "brevo_api_key": "__KEEP__",
                "smtp_host": "smtp.gmail.com",
                "smtp_port": 587,
                "smtp_username": "hotel@myhotel.com",
                "smtp_password": "smtp-secret-123",
                "smtp_from_email": "bookings@myhotel.com",
            },
        }
        r = await super_admin_client.patch(
            f"/api/v1/superadmin/hotels/{seeded_hotel.id}", json=payload
        )
        assert r.status_code == 200, r.text

        body = r.json()
        assert body["ai_api_key_set"] is True
        # The raw secret must never come back to the client.
        assert "ai_api_key" not in body
        assert "smtp_password" not in body.get("settings", {})

        async with AsyncSession(engine) as s:
            h = await s.get(Hotel, seeded_hotel.id)
            assert h.ai_provider == "openrouter"
            assert h.ai_model == "openai/gpt-4o-mini"
            assert h.ai_api_key or h.ai_api_key_vault_id, "AI key did not persist"

            st = h.settings or {}
            assert st.get("smtp_from_email") == "bookings@myhotel.com"
            assert st.get("smtp_host") == "smtp.gmail.com"
            assert st.get("smtp_password") or st.get("smtp_password_vault_id")

    async def test_blank_secret_does_not_wipe_stored_value(
        self, super_admin_client: AsyncClient, seeded_hotel: Hotel
    ):
        """A re-save with the KEEP sentinel must not clear an existing key."""
        from tests.conftest import engine

        await super_admin_client.patch(
            f"/api/v1/superadmin/hotels/{seeded_hotel.id}",
            json={"ai_api_key": "gsk_originalkey123456"},
        )
        # Now re-save as the UI does when the admin leaves the field blank.
        r = await super_admin_client.patch(
            f"/api/v1/superadmin/hotels/{seeded_hotel.id}",
            json={"ai_api_key": "__KEEP__", "ai_model": "llama-3.1-8b-instant"},
        )
        assert r.status_code == 200

        async with AsyncSession(engine) as s:
            h = await s.get(Hotel, seeded_hotel.id)
            assert h.ai_api_key or h.ai_api_key_vault_id, "KEEP sentinel wiped the stored key"
            assert h.ai_model == "llama-3.1-8b-instant"

    async def test_requires_auth(self, client: AsyncClient, seeded_hotel: Hotel):
        r = await client.patch(
            f"/api/v1/superadmin/hotels/{seeded_hotel.id}", json={"ai_provider": "groq"}
        )
        assert r.status_code == 401

    async def test_regular_owner_forbidden(self, auth_client: AsyncClient, seeded_hotel: Hotel):
        r = await auth_client.patch(
            f"/api/v1/superadmin/hotels/{seeded_hotel.id}", json={"ai_provider": "groq"}
        )
        assert r.status_code == 403


# ─── Bulk hotel actions ──────────────────────────────────────────────────────

class TestBulkHotelAction:
    async def test_requires_auth(self, client: AsyncClient):
        r = await client.post(
            "/api/v1/superadmin/hotels/bulk",
            json={"hotel_ids": [str(uuid.uuid4())], "action": "disable"},
        )
        assert r.status_code == 401

    async def test_regular_owner_forbidden(self, auth_client: AsyncClient):
        r = await auth_client.post(
            "/api/v1/superadmin/hotels/bulk",
            json={"hotel_ids": [str(uuid.uuid4())], "action": "disable"},
        )
        assert r.status_code == 403

    async def test_disable_then_enable(
        self, super_admin_client: AsyncClient, bulk_hotels: list[Hotel]
    ):
        from tests.conftest import engine

        ids = [h.id for h in bulk_hotels]

        r = await super_admin_client.post(
            "/api/v1/superadmin/hotels/bulk", json={"hotel_ids": ids, "action": "disable"}
        )
        assert r.status_code == 200, r.text
        body = r.json()
        # Keys the frontend reads in its onSuccess handler.
        assert body["processed"] == 2
        assert body["failed"] == 0

        async with AsyncSession(engine) as s:
            for hid in ids:
                assert (await s.get(Hotel, hid)).is_active is False

        r = await super_admin_client.post(
            "/api/v1/superadmin/hotels/bulk", json={"hotel_ids": ids, "action": "enable"}
        )
        assert r.status_code == 200
        async with AsyncSession(engine) as s:
            for hid in ids:
                assert (await s.get(Hotel, hid)).is_active is True

    async def test_pause_then_unpause(
        self, super_admin_client: AsyncClient, bulk_hotels: list[Hotel]
    ):
        from tests.conftest import engine

        ids = [h.id for h in bulk_hotels]

        r = await super_admin_client.post(
            "/api/v1/superadmin/hotels/bulk", json={"hotel_ids": ids, "action": "pause"}
        )
        assert r.status_code == 200
        async with AsyncSession(engine) as s:
            for hid in ids:
                assert (await s.get(Hotel, hid)).is_paused is True

        r = await super_admin_client.post(
            "/api/v1/superadmin/hotels/bulk", json={"hotel_ids": ids, "action": "unpause"}
        )
        assert r.status_code == 200
        async with AsyncSession(engine) as s:
            for hid in ids:
                h = await s.get(Hotel, hid)
                assert h.is_paused is False
                assert h.pause_reason is None

    async def test_unknown_action_rejected(self, super_admin_client: AsyncClient):
        r = await super_admin_client.post(
            "/api/v1/superadmin/hotels/bulk",
            json={"hotel_ids": [str(uuid.uuid4())], "action": "delete"},
        )
        assert r.status_code == 422

    async def test_empty_hotel_ids_rejected(self, super_admin_client: AsyncClient):
        r = await super_admin_client.post(
            "/api/v1/superadmin/hotels/bulk", json={"hotel_ids": [], "action": "disable"}
        )
        assert r.status_code == 422

    async def test_batch_size_is_bounded(self, super_admin_client: AsyncClient):
        r = await super_admin_client.post(
            "/api/v1/superadmin/hotels/bulk",
            json={"hotel_ids": [str(uuid.uuid4()) for _ in range(101)], "action": "disable"},
        )
        assert r.status_code == 422

    async def test_unknown_hotel_counts_as_failed_not_500(
        self, super_admin_client: AsyncClient, bulk_hotels: list[Hotel]
    ):
        r = await super_admin_client.post(
            "/api/v1/superadmin/hotels/bulk",
            json={"hotel_ids": [bulk_hotels[0].id, str(uuid.uuid4())], "action": "disable"},
        )
        assert r.status_code == 200
        body = r.json()
        assert body["processed"] == 1
        assert body["failed"] == 1
