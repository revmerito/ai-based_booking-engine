"""A hotel's broken mail server must not cost its guests their emails."""
from unittest.mock import AsyncMock

import pytest

from app.services.email_service import EmailService

SETTINGS = {
    "smtp_host": "smtp.example.com", "smtp_password": "x", "smtp_port": 587,
    "smtp_username": "hotel@example.com",
}


@pytest.fixture
def service(monkeypatch):
    svc = EmailService()
    monkeypatch.setattr(svc, "_get_sender", lambda **_: object())
    monkeypatch.setattr(svc, "_send_email", AsyncMock(return_value=True))
    return svc


async def test_platform_sends_when_hotel_server_fails(service, monkeypatch):
    monkeypatch.setattr(service, "_send_via_smtp", AsyncMock(return_value=False))
    assert await service.send_hotel_email(SETTINGS, "guest@example.com", "Hi", "<p>Hi</p>")
    assert service._send_email.await_args.kwargs["reply_to"] == "hotel@example.com"


async def test_platform_not_used_when_hotel_server_works(service, monkeypatch):
    monkeypatch.setattr(service, "_send_via_smtp", AsyncMock(return_value=True))
    assert await service.send_hotel_email(SETTINGS, "guest@example.com", "Hi", "<p>Hi</p>")
    service._send_email.assert_not_awaited()


async def test_hotel_test_email_does_not_hide_a_broken_server(service, monkeypatch):
    monkeypatch.setattr(service, "_send_via_smtp", AsyncMock(return_value=False))
    sent = await service._dispatch_hotel_email(
        SETTINGS, ["me@example.com"], "Test", "<p>Hi</p>", platform_fallback=False)
    assert sent is False
    service._send_email.assert_not_awaited()


async def test_empty_port_means_587(service, monkeypatch):
    smtp = AsyncMock(return_value=True)
    monkeypatch.setattr(service, "_send_via_smtp", smtp)
    assert await service.send_hotel_email({**SETTINGS, "smtp_port": None}, "g@example.com", "Hi", "<p>Hi</p>")
    assert smtp.await_args.kwargs["smtp_port"] == 587


async def test_unencrypted_port_is_refused(monkeypatch):
    send = AsyncMock()
    monkeypatch.setattr("app.services.email_service.aiosmtplib.send", send)
    assert not await EmailService()._send_via_smtp(
        ["g@example.com"], "Hi", "<p>Hi</p>", "smtp.example.com", 25, "u", "p", "h@example.com")
    send.assert_not_awaited()
