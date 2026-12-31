"""Website forms: who gets the email, and what the visitor is told."""
from unittest.mock import AsyncMock

import pytest

from app.core.utils.limiter import limiter
from app.services.email_service import EmailService

pytestmark = pytest.mark.asyncio

DEMO = {"name": "Asha <b>", "email": "asha@example.com", "hotel": "Sea View", "rooms": "6-25 units", "website": ""}
DELETION = {"name": "Asha", "email": "asha@example.com", "details": "my account", "consent": "yes"}


@pytest.fixture
def send(monkeypatch):
    limiter.reset()
    mock = AsyncMock(return_value=True)
    monkeypatch.setattr(EmailService, "_send_email", mock)
    yield mock
    limiter.reset()


async def test_demo_request_is_emailed_to_the_sales_team(client, send):
    r = await client.post("/api/v1/contact/demo-request", json=DEMO)
    assert r.status_code == 200
    to, _, html, _ = send.call_args.args
    assert to == ["hello@revmerito.com"]
    assert send.call_args.kwargs["reply_to"] == "asha@example.com"
    assert "Sea View" in html and "Asha &lt;b&gt;" in html


async def test_deletion_request_goes_to_support_and_needs_consent(client, send):
    assert (await client.post("/api/v1/contact/deletion-request", json=DELETION)).status_code == 200
    assert send.call_args.args[0] == ["support@staybooker.ai"]
    without = {k: v for k, v in DELETION.items() if k != "consent"}
    assert (await client.post("/api/v1/contact/deletion-request", json=without)).status_code == 422


async def test_visitor_is_told_when_the_email_did_not_go(client, send):
    send.return_value = False
    assert (await client.post("/api/v1/contact/demo-request", json=DEMO)).status_code == 502


async def test_bots_and_floods_send_nothing(client, send):
    assert (await client.post("/api/v1/contact/demo-request", json={**DEMO, "website": "spam"})).status_code == 200
    send.assert_not_called()
    codes = [(await client.post("/api/v1/contact/demo-request", json=DEMO)).status_code for _ in range(5)]
    assert codes == [200] * 4 + [429]
