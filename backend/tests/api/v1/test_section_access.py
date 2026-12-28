"""Super Admin switches must hold on the API, not only in the sidebar."""
import re
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.core.auth.section_access import DEFAULT_ROLE_SECTIONS, section_denied
from app.core.auth.sensitive_fields import mask_hotel_for_hotelier
from app.core.utils.feature_flags import assert_hotel_not_paused


def hotel(perms=None, **extra):
    return SimpleNamespace(settings={"role_permissions": perms} if perms else {}, **extra)


@pytest.mark.parametrize("role,method,path,denied", [
    ("STAFF", "GET", "/api/v1/payments", True),
    ("STAFF", "POST", "/api/v1/promos/", True),
    ("STAFF", "GET", "/api/v1/analytics/dashboard/kpis", True),
    ("STAFF", "GET", "/api/v1/rooms", False),
    ("STAFF", "POST", "/api/v1/bookings", False),
    ("STAFF", "GET", "/api/v1/bookings/guests", False),
    ("STAFF", "POST", "/api/v1/availability/blocks", False),
    ("STAFF", "GET", "/api/v1/hotels/me", False),
    ("MANAGER", "PATCH", "/api/v1/hotels/me", False),
    ("MANAGER", "GET", "/api/v1/payments", False),
    ("MANAGER", "GET", "/api/v1/channel-manager/status", True),
    ("MANAGER", "GET", "/api/v1/agent/usage", False),
    ("MANAGER", "POST", "/api/v1/agent/chat", True),
    ("OWNER", "GET", "/api/v1/channel-manager/status", False),
    ("SUPER_ADMIN", "GET", "/api/v1/payments", False),
])
def test_default_sections(role, method, path, denied):
    assert section_denied(hotel(), role, path, method) is denied


def test_saved_ticks_win_over_defaults():
    h = hotel({"MANAGER": ["/bookings", "/channel-settings"], "OWNER": []})
    assert section_denied(h, "MANAGER", "/api/v1/payments", "GET")
    assert not section_denied(h, "MANAGER", "/api/v1/channel-manager/status", "GET")
    assert section_denied(h, "MANAGER", "/api/v1/rooms/1", "PATCH")
    assert not section_denied(h, "OWNER", "/api/v1/payments", "GET")
    # A role that was never saved keeps its defaults.
    assert not section_denied(h, "STAFF", "/api/v1/bookings", "POST")


def test_defaults_match_the_dashboard():
    root = Path(__file__).resolve().parents[4]
    source = (root / "frontend/src/core/lib/rolePermissions.ts").read_text(encoding="utf-8")
    for role, sections in DEFAULT_ROLE_SECTIONS.items():
        block = re.search(role + r": \[(.*?)\]", source, re.S).group(1)
        assert tuple(re.findall(r"'([^']+)'", block)) == sections


async def test_request_is_refused(client, seeded_hotel):
    """Through the real dependency, not the test override."""
    from app.core.auth.deps import get_current_user
    from app.guests.user import User, UserRole
    from main import app
    staff = User(id="staff-x", email="s@test.com", name="S", role=UserRole.STAFF, hotel_id=seeded_hotel.id, hashed_password="x", is_active=True)
    app.dependency_overrides[get_current_user] = lambda: SimpleNamespace(
        id=staff.id, email=staff.email, role=staff.role, is_active=True, hotel_id=staff.hotel_id, hotel=seeded_hotel)
    try:
        headers = {"Authorization": "Bearer t"}
        assert (await client.get("/api/v1/payments", headers=headers)).status_code == 403
        assert (await client.get("/api/v1/rooms", headers=headers)).status_code == 200
    finally:
        app.dependency_overrides.pop(get_current_user, None)


def test_booking_engine_switch_closes_public_booking():
    assert_hotel_not_paused(hotel(is_paused=False, feature_new_booking=True))
    with pytest.raises(HTTPException):
        assert_hotel_not_paused(hotel(is_paused=False, feature_new_booking=False))


async def test_logo_needs_the_feature(auth_client, seeded_hotel):
    res = await auth_client.patch("/api/v1/hotels/me", json={"logo_url": "https://x.test/l.png", "description": "Saved"})
    assert res.status_code == 200
    assert res.json()["description"] == "Saved"
    assert res.json()["logo_url"] != "https://x.test/l.png"


def test_vault_key_counts_as_set():
    assert mask_hotel_for_hotelier(SimpleNamespace(settings={}, ai_api_key=None, ai_api_key_vault_id="v"))["has_ai_key"] is True
