"""
Channel Manager Tests
Covers:
  - GET /channel-manager/status    — auth guard, response shape
  - GET /channel-manager/mappings  — auth guard, returns list
  - GET /channel-manager/logs      — auth guard, returns list
  - POST enable / sync / channels-session — only OWNER can trigger
Provisioning and sync behaviour: tests/unit/test_channel_sync.py
"""
import pytest
from httpx import AsyncClient

pytestmark = pytest.mark.asyncio


class TestChannelStatus:
    async def test_requires_auth(self, client: AsyncClient):
        r = await client.get("/api/v1/channel-manager/status")
        assert r.status_code == 401

    async def test_returns_status_without_gateway_details(self, auth_client: AsyncClient):
        r = await auth_client.get("/api/v1/channel-manager/status")
        assert r.status_code == 200
        # Exact keys: the gateway key and property ID must never reach the client.
        assert set(r.json()) == {
            "available", "state", "syncing", "last_synced_at", "last_error", "sales_paused", "add_tax",
            "tax_is_exclusive", "rooms", "rate_plans", "ota_bookings", "needs_attention",
        }

    @pytest.mark.parametrize("action", ["enable", "sync", "channels-session"])
    async def test_staff_cannot_manage(self, staff_client: AsyncClient, action: str):
        r = await staff_client.post(f"/api/v1/channel-manager/{action}")
        assert r.status_code == 403


class TestChannelMappings:
    async def test_requires_auth(self, client: AsyncClient):
        r = await client.get("/api/v1/channel-manager/mappings")
        assert r.status_code == 401

    async def test_returns_list(self, auth_client: AsyncClient):
        r = await auth_client.get("/api/v1/channel-manager/mappings")
        assert r.status_code == 200
        assert isinstance(r.json(), list)


class TestChannelLogs:
    async def test_requires_auth(self, client: AsyncClient):
        r = await client.get("/api/v1/channel-manager/logs")
        assert r.status_code == 401

    async def test_returns_list(self, auth_client: AsyncClient):
        r = await auth_client.get("/api/v1/channel-manager/logs")
        assert r.status_code == 200
        assert isinstance(r.json(), list)
