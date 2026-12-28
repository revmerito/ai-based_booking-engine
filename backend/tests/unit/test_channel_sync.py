"""Channel manager: provisioning, delta sync and OTA booking import against an in-memory Channex."""
import uuid
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import pytest
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.bookings.booking import Booking, Guest
from app.bookings.timeline import BookingTimeline
from app.brand_console.hotel import Hotel
from app.channel_manager import channex, importer, sync, worker
from app.channel_manager.channel_manager_model import (
    ChannelAriState, ChannelBooking, ChannelLog, ChannelManagerSettings, ChannelOutbox, ChannelRoomMapping,
)
from app.core.db.database import async_session, engine
from app.core.utils.config import get_settings
from app.rate_plans.rates_model import RateRestriction, RoomRate

TODAY = datetime.now(ZoneInfo("Asia/Kolkata")).date()


class FakeChannex:
    def __init__(self):
        self.store = {"properties": [], "room_types": [], "rate_plans": []}
        self.pushed = {}
        self.calls = []
        self.feed = []
        self.acked = []
        self.warnings = []
        self.fail_on = None

    async def request(self, method, path, *, params=None, json=None):
        if self.fail_on == path:
            raise channex.ChannexError("boom")
        name = path.strip("/").split("/")[0]
        if path == "/booking_revisions/feed":
            return {"data": [{"id": r["id"], "attributes": r} for r in self.feed if r["id"] not in self.acked]}
        if path.endswith("/ack"):
            self.acked.append(path.split("/")[2])
            return {}
        if path.endswith("/options"):
            return {"data": [{"attributes": r} for r in self.store[name]]}
        if name in self.store:
            row = {**next(iter(json.values())), "id": str(uuid.uuid4())}
            self.store[name].append(row)
            return {"data": {"id": row["id"]}}
        if name in ("availability", "restrictions"):
            self.pushed[name] = json["values"]
            self.calls.append(name)
            return {"data": [{"id": f"task-{len(self.calls)}", "type": "task"}], "meta": {"warnings": self.warnings}}
        if path == "/auth/one_time_token":
            return {"data": {"token": "tok"}}
        raise AssertionError(path)


@pytest.fixture
async def gateway(monkeypatch, seeded_hotel):
    fake = FakeChannex()

    async def no_email():
        raise RuntimeError("no email in tests")
    monkeypatch.setattr("app.services.email_service.get_email_service", no_email)
    monkeypatch.setattr(get_settings(), "CHANNEX_API_KEY", "test-key")
    monkeypatch.setattr(channex, "request", fake.request)
    yield fake
    async with AsyncSession(engine) as s:
        for model in (ChannelBooking, ChannelOutbox, ChannelAriState, ChannelLog,
                      ChannelRoomMapping, ChannelManagerSettings):
            await s.execute(delete(model).where(model.hotel_id == seeded_hotel.id))
        await s.commit()


def value_on(rows, day, **match):
    return next(r for r in rows if r["date_from"] <= day.isoformat() <= r["date_to"]
                and all(r[k] == v for k, v in match.items()))


async def set_settings(hotel_id, **values):
    async with async_session() as s:
        row = (await s.execute(select(ChannelManagerSettings).where(
            ChannelManagerSettings.hotel_id == hotel_id))).scalar_one()
        for k, v in values.items():
            setattr(row, k, v)
        await s.commit()


async def changed(hotel_id):
    """What the Postgres trigger does when hotel data changes, past the batching gap."""
    async with async_session() as s:
        s.add(ChannelOutbox(hotel_id=hotel_id))
        await s.commit()
    await set_settings(hotel_id, last_synced_at=datetime.utcnow() - timedelta(minutes=1))


async def status(client):
    return (await client.get("/api/v1/channel-manager/status")).json()


@pytest.fixture
async def live(auth_client, gateway, seeded_hotel, seeded_room, seeded_rate_plan):
    """Enabled and synced hotel → (gateway, remote room, remote rate)."""
    assert (await auth_client.post("/api/v1/channel-manager/enable")).json()["state"] == "setting_up"
    await worker.run_once(False)
    assert (await status(auth_client))["state"] == "live"
    room = next(r for r in gateway.store["room_types"] if r["title"] == seeded_room.name)
    # By name: other tests may have left rate plans on the shared hotel.
    rate = next(r for r in gateway.store["rate_plans"]
                if r["room_type_id"] == room["id"] and seeded_rate_plan.name in r["title"])
    yield gateway, room, rate
    async with async_session() as s:
        ids = (await s.execute(select(ChannelBooking.booking_id))).scalars().all()
        guests = (await s.execute(select(Booking.guest_id).where(Booking.id.in_(ids)))).scalars().all()
        await s.execute(delete(BookingTimeline).where(BookingTimeline.booking_id.in_(ids)))
        await s.execute(delete(Booking).where(Booking.id.in_(ids)))
        await s.execute(delete(Guest).where(Guest.id.in_(guests)))
        await s.commit()


def revision(gateway, room, rate, status="new", booking_id="ota-1", nights=(3, 5), rooms=1, **extra):
    start, end = TODAY + timedelta(days=nights[0]), TODAY + timedelta(days=nights[1])
    item = {
        "room_type_id": room and room["id"], "rate_plan_id": rate and rate["id"], "amount": "5000.00",
        "checkin_date": start.isoformat(), "checkout_date": end.isoformat(),
        "occupancy": {"adults": 2, "children": 1, "infants": 0}, "taxes": [], "days": {},
    }
    row = {
        "id": str(uuid.uuid4()), "booking_id": booking_id, "property_id": gateway.store["properties"][0]["id"],
        "status": status, "ota_name": "Booking.com", "ota_reservation_code": "998877",
        "arrival_date": start.isoformat(), "departure_date": end.isoformat(), "currency": "INR",
        "amount": "5000.00", "payment_collect": "property",
        "customer": {"name": "Asha", "surname": "Rao", "mail": "asha@example.com", "phone": "+91 99999"},
        "rooms": [dict(item) for _ in range(rooms)], **extra,
    }
    gateway.feed.append(row)
    return row


async def only_booking():
    async with async_session() as s:
        link = (await s.execute(select(ChannelBooking))).scalar_one()
        return link, await s.get(Booking, link.booking_id)


async def test_enable_mirrors_hotel_and_is_idempotent(auth_client, live, seeded_room):
    gateway, room, rate = live
    assert room["count_of_rooms"] == 5
    assert value_on(gateway.pushed["restrictions"], TODAY, rate_plan_id=rate["id"])["rate"] == "2500.00"
    last_day = (TODAY + timedelta(days=499)).isoformat()
    assert max(r["date_to"] for r in gateway.pushed["availability"]) == last_day
    assert gateway.calls == ["restrictions", "availability"]  # full sync = 2 calls

    before = {k: len(v) for k, v in gateway.store.items()}
    assert (await auth_client.post("/api/v1/channel-manager/enable")).json()["state"] == "live"
    assert (await auth_client.post("/api/v1/channel-manager/sync")).status_code == 200
    await worker.run_once(False)
    assert {k: len(v) for k, v in gateway.store.items()} == before
    mappings = (await auth_client.get("/api/v1/channel-manager/mappings")).json()
    assert any(m["room_name"] == seeded_room.name and m["is_open"] for m in mappings)


async def test_only_changes_are_sent(auth_client, live, seeded_hotel, seeded_room):
    gateway, room, _ = live
    gateway.calls.clear()
    await changed(seeded_hotel.id)
    await worker.run_once(False)
    assert gateway.calls == []  # an event without a real change sends nothing

    check_in, check_out = TODAY + timedelta(days=3), TODAY + timedelta(days=5)
    booking = Booking(
        hotel_id=seeded_hotel.id, guest_id="g", booking_number=uuid.uuid4().hex, status="confirmed",
        check_in=check_in, check_out=check_out, total_amount=1, rooms=[{"room_type_id": seeded_room.id}],
    )
    async with async_session() as s:
        s.add(booking)
        await s.commit()
    try:
        await changed(seeded_hotel.id)
        await worker.run_once(False)
        assert gateway.calls == ["availability"]
        assert gateway.pushed["availability"] == [{
            "property_id": gateway.store["properties"][0]["id"], "room_type_id": room["id"],
            "date_from": check_in.isoformat(), "date_to": (check_out - timedelta(days=1)).isoformat(),
            "availability": 4,
        }]
    finally:
        async with async_session() as s:
            await s.execute(delete(Booking).where(Booking.id == booking.id))
            await s.commit()


async def test_one_save_is_one_call_with_plan_prices_and_rules(auth_client, live, seeded_hotel, seeded_room, seeded_rate_plan):
    gateway, _, rate = live
    gateway.calls.clear()
    day = [(TODAY + timedelta(days=n)).isoformat() for n in range(40, 50)]
    target = {"room_type_id": seeded_room.id, "rate_plan_id": seeded_rate_plan.id}
    r = await auth_client.post("/api/v1/availability/bulk", json={"changes": [
        {**target, "date_from": day[0], "date_to": day[2], "price": 456.23},
        {**target, "date_from": day[4], "date_to": day[4], "min_stay": 3, "max_stay": 4, "closed_to_arrival": True},
        {**target, "date_from": day[6], "date_to": day[6], "stop_sell": True, "closed_to_departure": True},
    ]})
    assert r.status_code == 200, r.text
    try:
        await changed(seeded_hotel.id)
        await worker.run_once(False)
        assert gateway.calls == ["restrictions"]
        sent = [{k: v for k, v in row.items() if k != "property_id"} for row in gateway.pushed["restrictions"]]
        open_day = {"rate_plan_id": rate["id"], "rate": "2500.00", "min_stay_arrival": 1, "max_stay": 0,
                    "closed_to_arrival": False, "closed_to_departure": False, "stop_sell": False}
        assert sent == [
            {**open_day, "date_from": day[0], "date_to": day[2], "rate": "456.23"},
            {**open_day, "date_from": day[4], "date_to": day[4], "min_stay_arrival": 3, "max_stay": 4, "closed_to_arrival": True},
            {**open_day, "date_from": day[6], "date_to": day[6], "stop_sell": True, "closed_to_departure": True},
        ]
        log = (await auth_client.get("/api/v1/channel-manager/logs")).json()[0]
        assert log["references"] == [{"label": "Rates and restrictions", "id": "task-1"}]
    finally:
        async with async_session() as s:
            for model in (RoomRate, RateRestriction):
                await s.execute(delete(model).where(model.hotel_id == seeded_hotel.id))
            await s.commit()


async def test_failed_setup_resumes_without_duplicates(auth_client, gateway, seeded_hotel, seeded_room, seeded_rate_plan):
    gateway.fail_on = "/rate_plans"
    await auth_client.post("/api/v1/channel-manager/enable")
    await worker.run_once(False)
    failed = await status(auth_client)
    assert (failed["state"], failed["last_error"]) == ("error", "boom")
    assert seeded_hotel.id not in await worker.due_hotels()  # backs off
    gateway.fail_on = None
    await auth_client.post("/api/v1/channel-manager/sync")  # "retry now"
    await worker.run_once(False)
    assert (await status(auth_client))["state"] == "live"
    assert len(gateway.store["properties"]) == 1
    assert len([r for r in gateway.store["room_types"] if r["title"] == seeded_room.name]) == 1


async def test_deleted_room_is_closed(auth_client, live, seeded_hotel, seeded_room):
    gateway, room, _ = live
    assert (await auth_client.delete(f"/api/v1/rooms/{seeded_room.id}")).status_code == 204
    await changed(seeded_hotel.id)
    await worker.run_once(False)
    rows = [r for r in gateway.pushed["availability"] if r["room_type_id"] == room["id"]]
    assert [r["availability"] for r in rows] == [0]


async def test_rejected_values_are_an_error_and_retried(auth_client, live, seeded_hotel, seeded_room):
    gateway, room, _ = live
    async with async_session() as s:
        s.add(ChannelOutbox(hotel_id=seeded_hotel.id, resend={
            "room": room["id"], "date_from": TODAY.isoformat(), "date_to": TODAY.isoformat()}))
        await s.commit()
    await set_settings(seeded_hotel.id, last_synced_at=datetime.utcnow() - timedelta(minutes=1))
    gateway.warnings = [{"warning": {"availability": ["invalid"]}}]
    await worker.run_once(False)
    assert (await status(auth_client))["state"] == "error"
    gateway.warnings = []
    gateway.calls.clear()
    await set_settings(seeded_hotel.id, retry_at=None)
    await worker.run_once(False)
    assert gateway.calls == ["availability"]
    assert (await status(auth_client))["state"] == "live"


async def test_a_hotel_held_by_another_process_is_skipped(live, seeded_hotel):
    await changed(seeded_hotel.id)
    await set_settings(seeded_hotel.id, lease_until=datetime.utcnow() + timedelta(minutes=1))
    assert await worker.sync_hotel(seeded_hotel.id) is False


async def test_pause_and_tax_preferences(auth_client, live, seeded_hotel):
    gateway, room, rate = live
    await auth_client.patch("/api/v1/channel-manager/preferences", json={"sales_paused": True, "add_tax": True})
    await changed(seeded_hotel.id)
    await worker.run_once(False)
    assert (await status(auth_client))["state"] == "paused"
    assert {r["availability"] for r in gateway.pushed["availability"]} == {0}
    async with async_session() as s:
        hotel_settings = (await s.get(Hotel, seeded_hotel.id)).settings or {}
    percent = sync.room_tax_percent(hotel_settings, 2500)
    rates = [r for r in gateway.pushed["restrictions"] if r["rate_plan_id"] == rate["id"]] if percent else []
    assert all(r["rate"] == f"{2500 * (1 + percent / 100):.2f}" for r in rates)


@pytest.mark.parametrize("settings,price,expected", [
    ({"room_tax_type": "inclusive", "room_tax_rate": 12}, 2000, 0),
    ({"room_tax_rate": 12}, 2000, 12),
    ({"room_tax_calculation_method": "slab"}, 999, 0),
    ({"room_tax_calculation_method": "slab"}, 7500, 18),
    ({"room_tax_calculation_method": "slab", "room_tax_slabs": [{"from": 0, "to": 5000, "rate": 5}]}, 2000, 5),
])
def test_room_tax_percent(settings, price, expected):
    assert sync.room_tax_percent(settings, price) == expected


async def test_booking_lifecycle_new_modified_cancelled(auth_client, live, seeded_hotel, seeded_room):
    gateway, room, rate = live
    first = revision(gateway, room, rate)
    await worker.run_once(True)
    link, booking = await only_booking()
    assert gateway.acked == [first["id"]]
    assert (booking.status.value, booking.source.value, booking.total_amount) == ("confirmed", "booking_com", 5000)
    assert booking.rooms[0]["room_type_id"] == seeded_room.id and booking.rooms[0]["price_per_night"] == 2500
    assert link.attention is None

    # The nights are re-sent even if our own number did not change.
    await set_settings(seeded_hotel.id, last_synced_at=datetime.utcnow() - timedelta(minutes=1))
    await worker.run_once(False)
    assert [r["availability"] for r in gateway.pushed["availability"]] == [4]

    # Redelivery after a lost ack must not create a second booking.
    gateway.acked.clear()
    await worker.run_once(True)
    assert (await only_booking())[1].id == booking.id

    revision(gateway, room, rate, status="modified", nights=(3, 6), amount="7500.00")
    revision(gateway, room, rate, status="cancelled", rooms=0)
    assert await importer.pull_bookings(async_session) == 2
    _, booking = await only_booking()
    assert booking.status.value == "cancelled"
    assert booking.check_out == TODAY + timedelta(days=6) and len(booking.rooms) == 1

    await set_settings(seeded_hotel.id, last_synced_at=datetime.utcnow() - timedelta(minutes=1))
    await worker.run_once(False)
    assert {r["availability"] for r in gateway.pushed["availability"]} == {5}
    rows = (await auth_client.get("/api/v1/channel-manager/bookings")).json()
    assert (rows[0]["guest_name"], rows[0]["status"]) == ("Asha Rao", "cancelled")


async def test_unmatched_and_overbooked_need_attention(auth_client, live):
    gateway, room, rate = live
    revision(gateway, None, None, booking_id="unmatched")
    revision(gateway, room, rate, booking_id="too-many", rooms=6)
    await worker.run_once(True)
    rows = {r["id"]: r for r in (await auth_client.get("/api/v1/channel-manager/bookings")).json()}
    assert "not matched" in rows["unmatched"]["attention"]
    assert "OVERBOOKED" in rows["too-many"]["attention"].upper()
    assert (await status(auth_client))["needs_attention"] == 2
    assert (await auth_client.post("/api/v1/channel-manager/bookings/unmatched/resolve")).status_code == 204
    assert (await status(auth_client))["needs_attention"] == 1


async def test_bad_or_foreign_revisions_are_not_acknowledged(live):
    gateway, room, rate = live
    revision(gateway, room, rate, booking_id="bad", arrival_date="nonsense")
    revision(gateway, room, rate, booking_id="foreign", property_id="unknown-hotel")
    good = revision(gateway, room, rate, booking_id="good")
    await worker.run_once(True)
    assert gateway.acked == [good["id"]]


async def test_another_hotels_booking_cannot_be_resolved(auth_client, live):
    async with async_session() as s:
        s.add(ChannelBooking(id="other", hotel_id="other-hotel", booking_id="x", revision_id="r",
                             ota_name="Agoda", ota_reference="1", attention="!"))
        await s.commit()
    try:
        assert (await auth_client.post("/api/v1/channel-manager/bookings/other/resolve")).status_code == 404
    finally:
        async with async_session() as s:
            await s.execute(delete(ChannelBooking).where(ChannelBooking.id == "other"))
            await s.commit()


async def test_legacy_typed_property_id_is_never_trusted(auth_client, gateway, seeded_hotel):
    async with async_session() as s:
        s.add(ChannelManagerSettings(hotel_id=seeded_hotel.id, provider="channex",
                                     provider_hotel_id="someone-elses-property", is_connected=True))
        await s.commit()
    assert (await status(auth_client))["state"] == "off"
    assert await worker.due_hotels() == []
    assert (await auth_client.post("/api/v1/channel-manager/channels-session")).status_code == 409
    await auth_client.post("/api/v1/channel-manager/enable")
    await worker.run_once(False)
    assert len(gateway.store["properties"]) == 1


async def test_channel_screen_is_scoped_to_the_hotel(auth_client, live):
    gateway, _, _ = live
    res = await auth_client.post("/api/v1/channel-manager/channels-session", json={"channel": "BDC"})
    assert f"property_id={gateway.store['properties'][0]['id']}" in res.json()["url"]
    assert "available_channels=BDC" in res.json()["url"]
    bad = await auth_client.post("/api/v1/channel-manager/channels-session", json={"channel": "x&y"})
    assert bad.status_code == 422


async def test_webhook_needs_the_secret(client, gateway, monkeypatch):
    url = "/api/v1/channel-manager/webhook"
    monkeypatch.setattr(get_settings(), "CHANNEX_WEBHOOK_SECRET", None)
    assert (await client.post(url, headers={"X-Channel-Secret": ""})).status_code == 401
    monkeypatch.setattr(get_settings(), "CHANNEX_WEBHOOK_SECRET", "s3cret")
    assert (await client.post(url, headers={"X-Channel-Secret": "nope"})).status_code == 401
    assert (await client.post(url, headers={"X-Channel-Secret": "s3cret"})).status_code == 200


async def test_staff_cannot_enable(staff_client, gateway):
    assert (await staff_client.post("/api/v1/channel-manager/enable")).status_code == 403
