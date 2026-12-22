"""Native payment routing preserves provider authentication and retry semantics."""
import unittest
from unittest.mock import AsyncMock, Mock, patch

import httpx
from fastapi import HTTPException
from app.system.public_booking_proxy import forward_go_webhook


class PublicBookingWebhookProxyTests(unittest.IsolatedAsyncioTestCase):
    async def test_disabled_routing_preserves_legacy_handler(self):
        session = AsyncMock()
        self.assertIsNone(await forward_go_webhook(session, "", "order_123", None, b"{}", "sig", "evt"))
        session.execute.assert_not_awaited()

    async def test_unrelated_order_preserves_legacy_handler(self):
        result = Mock()
        result.scalar_one.return_value = False
        session = AsyncMock()
        session.execute.return_value = result
        self.assertIsNone(await forward_go_webhook(session, "http://public-booking-go.railway.internal:8090", "order_123", None, b"{}", "sig", "evt"))

    async def test_exact_signed_body_headers_and_provider_status_are_preserved(self):
        result = Mock()
        result.scalar_one.return_value = True
        session = AsyncMock()
        session.execute.return_value = result
        client = AsyncMock()
        client.post.return_value = httpx.Response(409, json={"detail": "Capture not available yet"})
        raw = b'{ "event": "payment.captured" }'
        with patch("app.system.public_booking_proxy.httpx.AsyncClient") as constructor:
            constructor.return_value.__aenter__.return_value = client
            response = await forward_go_webhook(session, "http://public-booking-go.railway.internal:8090", "order_123", None, raw, "raw-signature", "evt-123")
        self.assertEqual(response.status_code, 409)
        self.assertEqual(client.post.call_args.kwargs["content"], raw)
        self.assertEqual(client.post.call_args.kwargs["headers"]["X-Razorpay-Signature"], "raw-signature")
        self.assertEqual(client.post.call_args.kwargs["headers"]["X-Razorpay-Event-Id"], "evt-123")

    async def test_unavailable_owner_requires_retry_without_legacy_fallback(self):
        result = Mock()
        result.scalar_one.return_value = True
        session = AsyncMock()
        session.execute.return_value = result
        client = AsyncMock()
        client.post.side_effect = httpx.ConnectError("unavailable")
        with patch("app.system.public_booking_proxy.httpx.AsyncClient") as constructor:
            constructor.return_value.__aenter__.return_value = client
            with self.assertRaises(HTTPException) as raised:
                await forward_go_webhook(session, "https://go.example.com", "order_123", None, b"{}", "sig", "evt")
        self.assertEqual(raised.exception.status_code, 503)

    async def test_untrusted_plaintext_target_fails_closed(self):
        session = AsyncMock()
        with self.assertRaises(HTTPException):
            await forward_go_webhook(session, "http://public.example.com", "order_123", None, b"{}", "sig", "evt")
        session.execute.assert_not_awaited()
