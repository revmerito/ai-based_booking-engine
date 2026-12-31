"""A dashboard tab may only read and change the hotel it shows."""
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.core.auth.deps import OTHER_HOTEL_OPEN, check_tab_hotel


def _request(path, method="GET", hotel=None):
    return SimpleNamespace(headers={"x-hotel-id": hotel} if hotel else {}, method=method, url=SimpleNamespace(path=path))


USER = SimpleNamespace(hotel_id="open")


@pytest.mark.parametrize("path,method", [
    ("/api/v1/rooms", "GET"), ("/api/v1/rooms", "POST"), ("/api/v1/hotels/me", "PATCH"),
    ("/api/v1/agent/chat/confirm", "POST"),
])
def test_a_tab_showing_another_hotel_is_refused(path, method):
    with pytest.raises(HTTPException) as err:
        check_tab_hotel(_request(path, method, "stale"), USER)
    assert (err.value.status_code, err.value.detail) == (409, OTHER_HOTEL_OPEN)
    check_tab_hotel(_request(path, method, "open"), USER)
    check_tab_hotel(_request(path, method), USER)  # other clients send no header


@pytest.mark.parametrize("path,method", [
    ("/api/v1/hotels/me", "GET"), ("/api/v1/properties", "GET"), ("/api/v1/properties/switch/x", "POST"),
])
def test_a_tab_can_always_find_out_and_switch(path, method):
    check_tab_hotel(_request(path, method, "stale"), USER)


@pytest.mark.asyncio
async def test_refused_over_http_and_allowed_by_cors(client):
    from app.core.auth.deps import get_current_user
    from main import app
    app.dependency_overrides[get_current_user] = lambda: SimpleNamespace(id="u", is_active=True, hotel=None, hotel_id="open", role="OWNER")
    try:
        headers = {"Authorization": "Bearer x", "X-Hotel-Id": "someone-else"}
        assert (await client.get("/api/v1/rooms", headers=headers)).status_code == 409
        assert (await client.get("/api/v1/notifications", headers=headers)).status_code == 409
    finally:
        app.dependency_overrides.pop(get_current_user, None)
    preflight = await client.options("/api/v1/rooms", headers={
        "Origin": "https://app.staybooker.ai", "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "authorization,x-hotel-id"})
    assert "x-hotel-id" in preflight.headers["access-control-allow-headers"].lower()
