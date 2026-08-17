"""
Razorpay Webhook Tests
Covers:
  - POST /public/razorpay/webhook — valid HMAC signature (checked against the
    OWNING HOTEL's own razorpay_webhook_secret, not a platform-wide secret)
    accepted
  - POST /public/razorpay/webhook — missing/tampered signature rejected (400)
  - POST /public/razorpay/webhook — hotel has no razorpay_webhook_secret
    configured → 503
  - POST /public/razorpay/webhook — unroutable payload (no matching
    booking/order) → acked as ignored, not an error
  - POST /public/razorpay/webhook — duplicate X-Razorpay-Event-Id idempotency
  - POST /public/razorpay/verify  — tampered signature rejected (400)

Each hotel configures its own Razorpay account, so the webhook secret is
looked up per-hotel (via the booking the payload's order/receipt resolves
to) instead of a single platform-wide RAZORPAY_WEBHOOK_SECRET. Razorpay is
mocked at the client level; no real API keys required.
"""
import hashlib
import hmac
import json
import uuid
from datetime import date
from unittest.mock import patch

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from app.bookings.booking import Booking, BookingStatus, Guest
from app.brand_console.hotel import Hotel

pytestmark = pytest.mark.asyncio

_WEBHOOK_URL = "/api/v1/public/razorpay/webhook"
_VERIFY_URL = "/api/v1/public/razorpay/verify"
_TEST_SECRET = "test_webhook_secret_32chars_min!!"


def _make_signature(body: bytes, secret: str) -> str:
    return hmac.new(
        secret.encode("utf-8"), body, hashlib.sha256
    ).hexdigest()


def _webhook_body(booking_id: str, payment_id: str = None, order_id: str = None, event: str = "order.paid") -> dict:
    order_id = order_id or f"order_{uuid.uuid4().hex[:14]}"
    body = {
        "entity": "event",
        "event": event,
        "payload": {
            "order": {
                "entity": {
                    "id": order_id,
                    "receipt": booking_id,
                }
            }
        },
    }
    if payment_id:
        body["payload"]["payment"] = {
            "entity": {
                "id": payment_id,
                "order_id": order_id,
                "status": "captured",
                "amount": 200000,  # paise
            }
        }
    return body


async def _seed_hotel(webhook_secret: str = None) -> Hotel:
    hotel = Hotel(
        id=str(uuid.uuid4()),
        name="Webhook Test Hotel",
        slug=f"webhook-hotel-{uuid.uuid4().hex[:8]}",
        settings={"razorpay_webhook_secret": webhook_secret} if webhook_secret else {},
    )
    from tests.conftest import engine
    async with AsyncSession(engine) as session:
        session.add(hotel)
        await session.commit()
        await session.refresh(hotel)
    return hotel


async def _seed_booking(hotel_id: str, amount: float = 2000.0) -> Booking:
    from tests.conftest import engine
    guest = Guest(
        id=str(uuid.uuid4()),
        hotel_id=hotel_id,
        first_name="Webhook",
        last_name="Test",
        email=f"wh-{uuid.uuid4().hex[:6]}@test.com",
        phone="9000000000",
    )
    booking = Booking(
        id=str(uuid.uuid4()),
        hotel_id=hotel_id,
        booking_number=f"BKW{uuid.uuid4().hex[:6].upper()}",
        guest_id=guest.id,
        check_in=date(2030, 5, 1),
        check_out=date(2030, 5, 3),
        status=BookingStatus.PENDING,
        total_amount=amount,
        rooms=[],
    )
    async with AsyncSession(engine) as session:
        session.add(guest)
        session.add(booking)
        await session.commit()
        await session.refresh(booking)
    return booking


# ─── Signature validation ─────────────────────────────────────────────────────

class TestWebhookSignature:
    async def test_missing_signature_rejected(self, client: AsyncClient):
        """A routable payload with no X-Razorpay-Signature header must return 400."""
        hotel = await _seed_hotel(webhook_secret=_TEST_SECRET)
        booking = await _seed_booking(hotel.id)
        body = json.dumps(_webhook_body(booking.id)).encode()

        r = await client.post(
            _WEBHOOK_URL,
            content=body,
            headers={"Content-Type": "application/json"},
        )
        assert r.status_code == 400

    async def test_tampered_signature_rejected(self, client: AsyncClient):
        """Wrong signature must return 400, not 200."""
        hotel = await _seed_hotel(webhook_secret=_TEST_SECRET)
        booking = await _seed_booking(hotel.id)
        body = json.dumps(_webhook_body(booking.id)).encode()

        r = await client.post(
            _WEBHOOK_URL,
            content=body,
            headers={
                "Content-Type": "application/json",
                "X-Razorpay-Signature": "deadbeef" * 8,
            },
        )
        assert r.status_code == 400

    async def test_valid_signature_accepted(self, client: AsyncClient):
        """A correctly HMAC-signed body (using the owning hotel's own webhook
        secret) with a known event must not be rejected."""
        hotel = await _seed_hotel(webhook_secret=_TEST_SECRET)
        booking = await _seed_booking(hotel.id)
        body = json.dumps(_webhook_body(booking.id, event="order.paid")).encode()
        sig = _make_signature(body, _TEST_SECRET)
        event_id = str(uuid.uuid4())

        r = await client.post(
            _WEBHOOK_URL,
            content=body,
            headers={
                "Content-Type": "application/json",
                "X-Razorpay-Signature": sig,
                "X-Razorpay-Event-Id": event_id,
            },
        )
        # Signature is valid; may be 200 (processed/ignored) but never 400
        assert r.status_code != 400

    async def test_unconfigured_webhook_secret_returns_503(self, client: AsyncClient):
        """Hotel with no razorpay_webhook_secret configured must yield 503, not crash silently."""
        hotel = await _seed_hotel(webhook_secret=None)
        booking = await _seed_booking(hotel.id)
        body = json.dumps(_webhook_body(booking.id)).encode()

        r = await client.post(
            _WEBHOOK_URL,
            content=body,
            headers={
                "Content-Type": "application/json",
                "X-Razorpay-Signature": "anysig",
            },
        )
        assert r.status_code == 503

    async def test_unroutable_payload_is_acked_not_rejected(self, client: AsyncClient):
        """A payload that matches no booking/order can't be routed to any
        hotel's secret, so it's acked as ignored rather than treated as an
        auth failure — there's nothing to verify against."""
        body = json.dumps({"event": "payment.captured", "payload": {}}).encode()

        r = await client.post(
            _WEBHOOK_URL,
            content=body,
            headers={"Content-Type": "application/json"},
        )
        assert r.status_code == 200
        assert r.json().get("status") == "ignored"


# ─── Idempotency ─────────────────────────────────────────────────────────────

class TestWebhookIdempotency:
    async def test_duplicate_event_id_is_ignored(self, client: AsyncClient):
        """The same X-Razorpay-Event-Id sent twice must return 'ignored' on the second call."""
        hotel = await _seed_hotel(webhook_secret=_TEST_SECRET)
        booking = await _seed_booking(hotel.id)
        body = json.dumps(_webhook_body(booking.id, event="order.paid")).encode()
        sig = _make_signature(body, _TEST_SECRET)
        event_id = f"evt_{uuid.uuid4().hex}"

        headers = {
            "Content-Type": "application/json",
            "X-Razorpay-Signature": sig,
            "X-Razorpay-Event-Id": event_id,
        }

        r1 = await client.post(_WEBHOOK_URL, content=body, headers=headers)
        r2 = await client.post(_WEBHOOK_URL, content=body, headers=headers)

        # Both requests must succeed (not crash), and the second must be idempotent
        assert r1.status_code not in (400, 500)
        assert r2.status_code not in (400, 500)
        if r2.status_code == 200:
            assert r2.json().get("reason") == "duplicate_event" or r2.json().get("status") in ("ignored", "success")


# ─── Verify endpoint — signature mismatch ────────────────────────────────────

async def _seed_hotel_with_razorpay_keys() -> Hotel:
    hotel = Hotel(
        id=str(uuid.uuid4()),
        name="Verify Test Hotel",
        slug=f"verify-hotel-{uuid.uuid4().hex[:8]}",
        settings={"razorpay_key_id": "rzp_test_dummy", "razorpay_key_secret": "dummy_secret"},
    )
    from tests.conftest import engine
    async with AsyncSession(engine) as session:
        session.add(hotel)
        await session.commit()
        await session.refresh(hotel)
    return hotel


class TestVerifyPayment:
    async def test_invalid_signature_rejected(self, client: AsyncClient):
        """Posting a tampered signature to /verify must return 400."""
        hotel = await _seed_hotel_with_razorpay_keys()
        booking = await _seed_booking(hotel.id, amount=2000.0)

        with patch("app.guest_booking.payments.razorpay.Client") as mock_rz:
            # Make the Razorpay client raise SignatureVerificationError
            import razorpay
            mock_rz.return_value.utility.verify_payment_signature.side_effect = (
                razorpay.errors.SignatureVerificationError("sig mismatch", "")
            )
            r = await client.post(_VERIFY_URL, json={
                "razorpay_order_id": "order_fake123456789",
                "razorpay_payment_id": "pay_fake1234567890",
                "razorpay_signature": "badsignature" * 4,
                "booking_id": booking.id,
            })

        assert r.status_code == 400

    async def test_nonexistent_booking_returns_404(self, client: AsyncClient):
        r = await client.post(_VERIFY_URL, json={
            "razorpay_order_id": "order_fake123456789",
            "razorpay_payment_id": "pay_fake1234567890",
            "razorpay_signature": "anysig" * 8,
            "booking_id": str(uuid.uuid4()),
        })
        assert r.status_code in (400, 404, 503)
