"""
Abandoned-booking recovery — sweep logic, dedup, opt-in gating, hotelier endpoints.

Senders (_send_recovery_email / _send_recovery_whatsapp) are monkeypatched so no
real email/WhatsApp goes out and the test asserts on sweep bookkeeping.
"""
import uuid
from datetime import datetime, timedelta, date

import httpx
import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.db.database import engine
from app.brand_console.hotel import Hotel
from app.bookings.booking import Booking, BookingStatus, Guest
import app.revenue.recovery as recovery

pytestmark = pytest.mark.asyncio


async def _make_hotel(recovery_enabled: bool) -> Hotel:
    hotel = Hotel(
        id=str(uuid.uuid4()),
        name="Recovery Test Hotel",
        slug=f"rec-{uuid.uuid4().hex[:8]}",
        settings={"recovery_enabled": recovery_enabled},
    )
    async with AsyncSession(engine) as s:
        s.add(hotel)
        await s.commit()
        await s.refresh(hotel)
    return hotel


async def _make_abandoned_booking(hotel_id: str, *, age_minutes: int = 60,
                                   status=BookingStatus.PENDING, paid: float = 0.0,
                                   refund_status: str = "none", email: str = "",
                                   check_in: date | None = None) -> Booking:
    check_in = check_in or date.today() + timedelta(days=30)
    guest = Guest(
        id=str(uuid.uuid4()),
        hotel_id=hotel_id,
        first_name="Asha",
        last_name="Guest",
        email=email or f"asha-{uuid.uuid4().hex[:6]}@example.com",
        phone="+919999999999",
    )
    booking = Booking(
        id=str(uuid.uuid4()),
        hotel_id=hotel_id,
        guest_id=guest.id,
        booking_number=f"BK{uuid.uuid4().hex[:10]}",
        check_in=check_in,
        check_out=check_in + timedelta(days=3),
        refund_status=refund_status,
        status=status,
        total_amount=6000.0,
        paid_amount=paid,
        rooms=[{"room_type_id": "x", "price": 6000, "guests": 2, "children": 1}],
        created_at=datetime.utcnow() - timedelta(minutes=age_minutes),
    )
    async with AsyncSession(engine) as s:
        s.add(guest)
        s.add(booking)
        await s.commit()
        await s.refresh(booking)
    return booking


async def _get_booking(booking_id: str) -> Booking:
    async with AsyncSession(engine) as s:
        return await s.get(Booking, booking_id)


_REAL_EMAIL, _REAL_WHATSAPP = recovery._send_recovery_email, recovery._send_recovery_whatsapp


@pytest.fixture(autouse=True)
def _stub_senders(monkeypatch):
    """Stub the real email/WhatsApp senders so tests never hit the network."""
    sent = {"email": 0, "whatsapp": 0}

    async def fake_email(guest, hotel, booking):
        sent["email"] += 1
        return True

    async def fake_wa(guest, hotel, booking):
        sent["whatsapp"] += 1
        return True

    monkeypatch.setattr(recovery, "_send_recovery_email", fake_email)
    monkeypatch.setattr(recovery, "_send_recovery_whatsapp", fake_wa)
    return sent


class TestRecoverySweep:
    async def test_nudges_enabled_hotel(self, _stub_senders):
        hotel = await _make_hotel(recovery_enabled=True)
        booking = await _make_abandoned_booking(hotel.id)

        result = await recovery.run_abandoned_recovery(hotel_id=hotel.id)
        assert result["nudged"] == 1
        assert _stub_senders["email"] == 1

        refreshed = await _get_booking(booking.id)
        assert refreshed.recovery_sent_at is not None

    async def test_does_not_double_send(self, _stub_senders):
        hotel = await _make_hotel(recovery_enabled=True)
        await _make_abandoned_booking(hotel.id)

        first = await recovery.run_abandoned_recovery(hotel_id=hotel.id)
        assert first["nudged"] == 1
        second = await recovery.run_abandoned_recovery(hotel_id=hotel.id)
        assert second["nudged"] == 0  # already stamped, skipped

    async def test_disabled_hotel_skipped(self, _stub_senders):
        hotel = await _make_hotel(recovery_enabled=False)
        await _make_abandoned_booking(hotel.id)

        result = await recovery.run_abandoned_recovery(hotel_id=hotel.id)
        assert result["nudged"] == 0
        assert result["skipped_disabled"] == 1

    async def test_force_overrides_disabled(self, _stub_senders):
        hotel = await _make_hotel(recovery_enabled=False)
        await _make_abandoned_booking(hotel.id)

        result = await recovery.run_abandoned_recovery(hotel_id=hotel.id, force=True)
        assert result["nudged"] == 1

    async def test_too_recent_not_swept(self, _stub_senders):
        hotel = await _make_hotel(recovery_enabled=True)
        await _make_abandoned_booking(hotel.id, age_minutes=5)  # inside grace window

        result = await recovery.run_abandoned_recovery(hotel_id=hotel.id)
        assert result["nudged"] == 0

    async def test_paid_booking_not_swept(self, _stub_senders):
        hotel = await _make_hotel(recovery_enabled=True)
        await _make_abandoned_booking(hotel.id, paid=6000.0)

        result = await recovery.run_abandoned_recovery(hotel_id=hotel.id)
        assert result["nudged"] == 0

    async def test_confirmed_booking_not_swept(self, _stub_senders):
        hotel = await _make_hotel(recovery_enabled=True)
        await _make_abandoned_booking(hotel.id, status=BookingStatus.CONFIRMED)

        result = await recovery.run_abandoned_recovery(hotel_id=hotel.id)
        assert result["nudged"] == 0


    async def test_released_hold_is_swept(self, _stub_senders):
        """The booking service cancels an unpaid hold as 'expired' before the sweep runs."""
        hotel = await _make_hotel(recovery_enabled=True)
        await _make_abandoned_booking(hotel.id, status=BookingStatus.CANCELLED, refund_status="expired")
        await _make_abandoned_booking(hotel.id, status=BookingStatus.CANCELLED)  # guest cancelled
        assert (await recovery.run_abandoned_recovery(hotel_id=hotel.id))["nudged"] == 1

    async def test_guest_who_booked_or_retried_is_not_spammed(self, _stub_senders):
        hotel = await _make_hotel(recovery_enabled=True)
        await _make_abandoned_booking(hotel.id, email="Done@example.com", age_minutes=90)
        await _make_abandoned_booking(hotel.id, email="done@example.com", status=BookingStatus.CONFIRMED)
        await _make_abandoned_booking(hotel.id, email="twice@example.com", age_minutes=90)
        await _make_abandoned_booking(hotel.id, email="twice@example.com", age_minutes=60)
        await _make_abandoned_booking(hotel.id, check_in=date.today() - timedelta(days=2))
        assert (await recovery.run_abandoned_recovery(hotel_id=hotel.id))["nudged"] == 1
        assert _stub_senders["email"] == 1
        assert (await recovery.run_abandoned_recovery(hotel_id=hotel.id))["nudged"] == 0


class TestRecoverySenders:
    async def test_email_uses_hotel_mail_and_links_to_the_same_search(self, monkeypatch):
        from app.services.email_service import EmailService
        sent = []

        async def fake_dispatch(self, settings, to, subject, html, cc_emails=None):
            sent.append((to, html))
            return len(sent) == 1

        monkeypatch.setattr(EmailService, "_dispatch_hotel_email", fake_dispatch)
        hotel = await _make_hotel(recovery_enabled=True)
        booking = await _make_abandoned_booking(hotel.id)
        guest = Guest(hotel_id=hotel.id, first_name="<b>A</b>", last_name="G", email="a@example.com", phone="1")

        assert await _REAL_EMAIL(guest, hotel, booking) is True
        assert sent[0][0] == ["a@example.com"]
        assert f"app.staybooker.ai/book/{hotel.slug}/rooms?check_in={booking.check_in}" in sent[0][1]
        assert "adults=2" in sent[0][1] and "children=1" in sent[0][1]
        assert "<b>A</b>" not in sent[0][1]
        assert await _REAL_EMAIL(guest, hotel, booking) is False  # provider refused it

    @pytest.mark.parametrize("status,expected", [(200, True), (400, False)])
    async def test_whatsapp_only_counts_accepted_messages(self, monkeypatch, status, expected):
        class FakeClient:
            def __init__(self, **_): pass
            async def __aenter__(self): return self
            async def __aexit__(self, *_): return False
            async def post(self, *_, **__): return httpx.Response(status)

        monkeypatch.setattr(recovery.httpx, "AsyncClient", FakeClient)
        hotel = await _make_hotel(recovery_enabled=True)
        booking = await _make_abandoned_booking(hotel.id)
        hotel.settings = {"whatsapp_api_key": "k", "whatsapp_phone_number_id": "1"}
        guest = Guest(hotel_id=hotel.id, first_name="A", last_name="G", email="a@example.com", phone="+91 99999 99999")
        assert await _REAL_WHATSAPP(guest, hotel, booking) is expected


class TestRecoveryEndpoints:
    async def test_run_now_requires_auth(self, client):
        r = await client.post("/api/v1/revenue/recovery/run")
        assert r.status_code == 401

    async def test_abandoned_list_requires_auth(self, client):
        r = await client.get("/api/v1/revenue/recovery/abandoned")
        assert r.status_code == 401

    async def test_run_now_authed(self, auth_client, _stub_senders):
        r = await auth_client.post("/api/v1/revenue/recovery/run")
        assert r.status_code == 200
        assert "nudged" in r.json()
