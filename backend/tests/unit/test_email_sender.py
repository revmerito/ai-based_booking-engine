"""Hotel mail always leaves from the platform's verified address."""
from unittest.mock import AsyncMock

from app.services.email_service import EmailService


async def test_old_mail_server_settings_are_ignored(monkeypatch):
    service = EmailService()
    senders = []
    monkeypatch.setattr(service, "_get_sender", lambda **kwargs: senders.append(kwargs))
    monkeypatch.setattr(service, "_send_email", AsyncMock(return_value=True))
    settings = {
        "smtp_host": "smtp.example.com", "smtp_password": "x", "brevo_api_key": "old",
        "email_sender_name": "Sea View", "email_reply_to": "stay@example.com",
    }
    assert await service.send_hotel_email(settings, "guest@example.com", "Hi", "<p>Hi</p>")
    assert senders == [{"custom_name": "Sea View"}]
    assert service._send_email.await_args.kwargs["reply_to"] == "stay@example.com"
