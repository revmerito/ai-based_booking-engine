"""
Analytics under hostile or awkward data. Every test here failed before the fix it guards.
"""
import uuid
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.analytics.analytics import _compute_dashboard, _parse_device
from app.analytics.models import AnalyticsEvent, AnalyticsSession
from app.bookings.booking import Booking, BookingSource, BookingStatus, Guest
from app.brand_console.hotel import Hotel
from app.brand_console.lead import Lead
from app.core.utils.time import utcnow
from app.rooms.room import RoomType
from tests.conftest import engine

pytestmark = pytest.mark.asyncio

IST = ZoneInfo("Asia/Kolkata")


def today() -> date:
    return datetime.now(IST).date()


def ist(day: date, hour: int, minute: int = 0) -> datetime:
    """An Indian wall-clock moment as the naive UTC the database stores."""
    local = datetime(day.year, day.month, day.day, hour, minute, tzinfo=IST)
    return local.astimezone(ZoneInfo("UTC")).replace(tzinfo=None)


async def save(*rows):
    async with AsyncSession(engine, expire_on_commit=False) as s:
        for row in rows:
            s.add(row)
            await s.flush()
        await s.commit()


async def compute(hotel_id: str, days: int = 30) -> dict:
    async with AsyncSession(engine) as s:
        return await _compute_dashboard(s, hotel_id, days)


@pytest.fixture
async def hotel() -> Hotel:
    """A fresh hotel each time, with 10 rooms on sale and 5 retired ones."""
    h = Hotel(id=str(uuid.uuid4()), name="Break Hotel", slug=f"break-{uuid.uuid4().hex[:8]}",
              settings={"timezone": "Asia/Kolkata", "currency": "INR"})
    await save(
        h,
        Guest(id=f"g-{h.id}", hotel_id=h.id, first_name="A", last_name="B", email="a@example.com"),
        RoomType(hotel_id=h.id, name="Deluxe", base_price=4000, total_inventory=10, base_occupancy=2, max_occupancy=3),
        RoomType(hotel_id=h.id, name="Retired", base_price=4000, total_inventory=5, base_occupancy=2,
                 max_occupancy=3, is_active=False),
    )
    return h


def booking(hotel: Hotel, check_in: date, nights: int = 1, amount: float = 4000, **kw) -> Booking:
    kw.setdefault("status", BookingStatus.CONFIRMED)
    kw.setdefault("source", BookingSource.BOOKING_ENGINE)
    kw.setdefault("rooms", [{"room_type_id": "r1", "room_type_name": "Deluxe", "total_price": amount}])
    return Booking(hotel_id=hotel.id, guest_id=f"g-{hotel.id}", booking_number=f"BK{uuid.uuid4().hex[:12]}",
                   check_in=check_in, check_out=check_in + timedelta(days=nights), total_amount=amount, **kw)


# ── Totals and charts ────────────────────────────────────────────────────────

async def test_revenue_chart_adds_up_to_the_revenue_card(hotel):
    await save(booking(hotel, today()), booking(hotel, today() + timedelta(days=40), 2, 8000))
    d = await compute(hotel.id)
    assert d["revenue_total"] == 12000
    assert sum(p["revenue"] for p in d["chart_data"]) == 12000


async def test_cancellation_chart_shows_a_cancelled_future_stay(hotel):
    await save(booking(hotel, today() + timedelta(days=40), status=BookingStatus.CANCELLED))
    d = await compute(hotel.id)
    assert d["cancellations_count"] == 1
    assert sum(p["cancellations"] for p in d["chart_data"]) == 1


@pytest.mark.parametrize("days", [1, 7, 30, 365])
async def test_window_is_exactly_the_days_asked_for(hotel, days):
    chart = (await compute(hotel.id, days))["chart_data"]
    assert len(chart) == days
    assert chart[-1]["date"] == today().isoformat()


async def test_week_forecast_has_seven_days(hotel):
    assert len((await compute(hotel.id))["occupancy_forecast"]) == 7


async def test_compares_with_the_same_number_of_days_before(hotel):
    first = today() - timedelta(days=13)  # a 7-day range: this week, and days 8 to 14 back
    await save(
        booking(hotel, today()),
        booking(hotel, first, amount=1000, created_at=ist(first, 0, 5)),
        booking(hotel, first, amount=9000, created_at=ist(first - timedelta(days=1), 23, 55), status=BookingStatus.CANCELLED),
        booking(hotel, first - timedelta(days=5), amount=7000, created_at=ist(first - timedelta(days=1), 23, 55)),
        AnalyticsSession(hotel_id=hotel.id, started_at=ist(first, 0, 5)),
        AnalyticsSession(hotel_id=hotel.id, started_at=ist(first - timedelta(days=1), 23, 55)),
    )
    d = await compute(hotel.id, 7)
    assert d["previous"] == {"revenue": 1000, "bookings": 1, "visitors": 1, "occupancy": 1.4}
    assert (d["revenue_total"], d["total_visitors"], d["total_rooms"]) == (4000, 0, 10)
    assert [p["rooms"] for p in d["occupancy_forecast"]] == [1, 0, 0, 0, 0, 0, 0]


async def test_unpaid_hold_that_ran_out_is_not_a_cancellation(hotel):
    await save(
        booking(hotel, today()),
        booking(hotel, today(), amount=9000, status=BookingStatus.CANCELLED, refund_status="expired"),
        booking(hotel, today(), amount=1000, status=BookingStatus.CANCELLED),
    )
    d = await compute(hotel.id)
    assert (d["cancellations_count"], d["lost_revenue"], d["cancellation_rate"]) == (1, 1000, 50)


async def test_older_booking_fills_rooms_without_adding_new_revenue(hotel):
    await save(booking(hotel, today() - timedelta(days=1), created_at=utcnow() - timedelta(days=60)))
    d = await compute(hotel.id, 10)
    assert (d["revenue_total"], d["total_bookings"]) == (0, 0)
    assert d["occupancy_rate"] == 1.0  # 1 room-night of 10 rooms x 10 days; retired rooms don't count
    assert d["rev_par"] == 40.0


async def test_one_day_range_still_knows_yesterday(hotel):
    await save(booking(hotel, today(), created_at=ist(today() - timedelta(days=1), 12)))
    d = await compute(hotel.id, 1)
    assert d["pickup_stats"]["yesterday"] == 1
    assert d["total_bookings"] == 0


async def test_commission_is_not_saved_on_ota_bookings(hotel):
    await save(booking(hotel, today(), amount=1000),
               booking(hotel, today(), amount=9000, source=BookingSource.BOOKING_COM))
    assert (await compute(hotel.id))["commission_saved"] == 150


async def test_two_rooms_in_one_booking_is_one_booking(hotel):
    room = {"room_type_id": "r1", "room_type_name": "Deluxe", "total_price": 2000}
    await save(booking(hotel, today(), rooms=[room, dict(room)]))
    d = await compute(hotel.id)
    assert d["most_booked_rooms"][0]["count"] == 1
    assert d["rooms_booked"] == 2


@pytest.mark.parametrize("rooms", [
    [{"room_type_id": None, "room_type_name": None, "total_price": None}],
    [{"total_price": "not a number"}],
    [None],
    [],
])
async def test_broken_room_data_does_not_take_the_page_down(hotel, rooms):
    await save(booking(hotel, today(), rooms=rooms))
    assert (await compute(hotel.id))["revenue_total"] == 4000


# ── Hotel clock ──────────────────────────────────────────────────────────────

async def test_days_follow_the_hotel_clock_not_utc(hotel):
    yesterday = today() - timedelta(days=1)
    at_1am = ist(yesterday, 1)  # still the day before in UTC
    await save(booking(hotel, yesterday, created_at=at_1am), AnalyticsSession(hotel_id=hotel.id, started_at=at_1am))
    d = await compute(hotel.id)
    point = next(p for p in d["chart_data"] if p["date"] == yesterday.isoformat())
    assert (point["revenue"], point["visitors"]) == (4000, 1)
    assert d["pickup_stats"]["yesterday"] == 1
    assert next(b for b in d["booking_window_data"] if b["window"] == "Same day")["count"] == 1
    assert [c for c in d["traffic_heatmap"] if c["visitors"]] == [
        {"weekday": yesterday.weekday(), "hour": 1, "visitors": 1}]


@pytest.mark.parametrize("zone", ["Not/AZone", "", None, 5, "../etc"])
async def test_bad_timezone_setting_falls_back(zone):
    h = Hotel(name="Z", slug=f"z-{uuid.uuid4().hex[:8]}", settings={"timezone": zone})
    await save(h)
    assert (await compute(h.id))["chart_data"][-1]["date"] == today().isoformat()


async def test_times_sent_to_the_browser_say_they_are_utc(auth_client, seeded_hotel):
    await save(AnalyticsSession(hotel_id=seeded_hotel.id))
    feed = (await auth_client.get("/api/v1/analytics/live/feed")).json()
    assert feed[0]["started_at"].endswith("Z")
    link = (await auth_client.post("/api/v1/analytics/share", json={"days": 7})).json()
    assert link["created_at"].endswith("Z") and link["expires_at"].endswith("Z")
    report = (await auth_client.get(f"/api/v1/public/report/{link['token']}")).json()
    assert report["generated_at"].endswith("Z")


# ── Visitors and funnel ──────────────────────────────────────────────────────

async def test_funnel_never_grows(hotel):
    """A guest who lands straight on checkout has passed the earlier steps."""
    direct = AnalyticsSession(id=f"s-{uuid.uuid4()}", hotel_id=hotel.id, has_booked=True)
    looker = AnalyticsSession(id=f"s-{uuid.uuid4()}", hotel_id=hotel.id)
    await save(direct, looker, AnalyticsEvent(session_id=looker.id, event_type="checkout_started"))
    d = await compute(hotel.id)
    assert [s["count"] for s in d["funnel_data"]] == [2, 2, 2, 1]
    assert all(s["drop_percentage"] >= 0 for s in d["funnel_dropoffs"])


async def test_busy_hotel_does_not_hit_the_query_parameter_limit(hotel):
    """PostgreSQL accepts 32,767 parameters: one per visit broke the page above that."""
    async with AsyncSession(engine) as s:
        now = utcnow()
        for start in range(0, 33_000, 1_000):  # visits arrive one by one, never in one giant save
            s.add_all([AnalyticsSession(id=f"{hotel.id}-{i}", hotel_id=hotel.id, started_at=now)
                       for i in range(start, start + 1_000)])
            await s.flush()
        await s.commit()
    assert (await compute(hotel.id))["total_visitors"] == 33_000


async def test_unknown_country_has_no_flag(hotel):
    await save(AnalyticsSession(hotel_id=hotel.id), AnalyticsSession(hotel_id=hotel.id, country="IN"))
    codes = {g["country"]: g["code"] for g in (await compute(hotel.id))["geo_stats"]}
    assert codes == {"Unknown": "", "IN": "in"}


async def test_ai_booking_counts_as_a_converted_chat(hotel):
    await save(Lead(hotel_id=hotel.id, guest_name="A", guest_phone="1"),
               Lead(hotel_id=hotel.id, guest_name="B", guest_phone="2"),
               booking(hotel, today(), source=BookingSource.AI_AGENT))
    assert (await compute(hotel.id))["ai_resolution_rate"] == 50.0


@pytest.mark.parametrize("ua,device,browser", [
    ("Mozilla/5.0 (iPad; CPU OS 12_2 like Mac OS X) AppleWebKit/605 Version/12.1 Mobile/15E148 Safari/604", "tablet", "Safari"),
    ("Mozilla/5.0 (Linux; Android 13; SM-X700) AppleWebKit/537 Chrome/120 Safari/537", "tablet", "Chrome"),
    ("Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537 Chrome/120 Mobile Safari/537", "mobile", "Chrome"),
    ("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) CriOS/120 Mobile/15E148 Safari/604", "mobile", "Chrome"),
    (None, "desktop", "Other"),
])
async def test_device_detection(ua, device, browser):
    assert _parse_device(ua) == (device, browser)


# ── Public tracking abuse ────────────────────────────────────────────────────

async def start(client, hotel, **body) -> str | None:
    r = await client.post(f"/api/v1/analytics/track/start?hotel_id={hotel.id}", json=body)
    assert r.status_code == 200
    return r.json()["session_id"]


async def complete(client, session_id, ref):
    body = {"session_id": session_id, "event_type": "booking_complete"}
    if ref is not None:
        body["metadata_json"] = ref
    r = await client.post("/api/v1/analytics/track/event", json=body)
    assert r.status_code == 200


async def booked(session_id: str) -> bool:
    async with AsyncSession(engine) as s:
        return (await s.get(AnalyticsSession, session_id)).has_booked


@pytest.mark.parametrize("ref", [None, "", "not json", "[]", '"x"', "{}", '{"booking": null}',
                                 '{"booking": {"a": 1}}', '{"booking": "BKFAKE"}'])
async def test_conversion_needs_a_real_booking(client, hotel, ref):
    sid = await start(client, hotel)
    await complete(client, sid, ref)
    assert not await booked(sid)


async def test_conversion_counts_a_real_booking_once(client, hotel, seeded_hotel):
    b = booking(hotel, today())
    await save(b)
    ref = f'{{"booking": "{b.booking_number}"}}'
    first, second = await start(client, hotel), await start(client, hotel)
    other_hotel = await start(client, seeded_hotel)
    for sid in (other_hotel, first, second, first):
        await complete(client, sid, ref)
    assert [await booked(s) for s in (first, second, other_hotel)] == [True, False, False]


async def test_crawlers_are_not_visitors(client, hotel):
    for ua in ("Mozilla/5.0 (compatible; Googlebot/2.1)", "Mozilla/5.0 HeadlessChrome/120", "AhrefsBot/7.0"):
        assert await start(client, hotel, user_agent=ua) is None
    assert await start(client, hotel, user_agent="Mozilla/5.0 (Linux; Android 11; CUBOT X30) Mobile") is not None
    assert (await compute(hotel.id))["total_visitors"] == 1


async def test_oversized_and_null_byte_input_is_cleaned(client, hotel):
    sid = await start(client, hotel, user_agent="x" * 100_000, referrer="a\x00b", page_url="p" * 100_000)
    r = await client.post("/api/v1/analytics/track/event", json={
        "session_id": sid, "event_type": "room_view", "room_type_id": "r\x00" * 5000,
        "time_spent_seconds": 10 ** 12, "metadata_json": "m" * 100_000})
    assert r.status_code == 200
    r = await client.post("/api/v1/analytics/track/ping", json={"session_id": sid, "time_spent_seconds": -10 ** 12})
    assert r.status_code == 200
    from sqlmodel import select
    async with AsyncSession(engine) as s:
        visit = await s.get(AnalyticsSession, sid)
        events = (await s.execute(select(AnalyticsEvent).where(AnalyticsEvent.session_id == sid))).scalars().all()
    assert len(visit.user_agent) <= 512 and visit.referrer == "ab" and visit.time_spent_seconds == 0
    view = next(e for e in events if e.event_type == "room_view")
    assert "\x00" not in view.room_type_id and view.time_spent_seconds <= 3600
    assert all(len(e.page_url or "") <= 2048 and len(e.metadata_json or "") <= 2048 for e in events)


async def test_made_up_event_types_are_not_stored(client, hotel):
    sid = await start(client, hotel)
    r = await client.post("/api/v1/analytics/track/event", json={"session_id": sid, "event_type": "junk"})
    assert r.json()["status"] == "ignored"


# ── Fresh numbers after a change ─────────────────────────────────────────────

async def test_every_tab_refreshes_when_bookings_change(auth_client, seeded_hotel):
    """Guest bookings, payments and channel imports clear caches through this helper."""
    from app.calendar import clear_availability_cache
    tabs = ["", "/overview", "/revenue", "/traffic", "/ai", "/cancellations", "/kpis"]

    async def totals():
        return [(await auth_client.get(f"/api/v1/analytics/dashboard{t}?days=77")).json()["total_bookings"] for t in tabs]

    before = await totals()
    await save(Guest(id=f"g-{seeded_hotel.id}", hotel_id=seeded_hotel.id, first_name="A", last_name="B", email="a@example.com"),
               booking(seeded_hotel, today()))
    clear_availability_cache(seeded_hotel.id)
    assert await totals() == [n + 1 for n in before]


async def test_lead_status_must_be_a_known_one(auth_client, seeded_hotel):
    lead = Lead(hotel_id=seeded_hotel.id, guest_name="A", guest_phone="1")
    await save(lead)
    url = f"/api/v1/leads/{lead.id}"
    assert (await auth_client.patch(url, params={"status": "x" * 500})).status_code == 422
    assert (await auth_client.patch(url, params={"status": "converted"})).status_code == 200
    async with AsyncSession(engine) as s:  # the hotel is shared with tests that expect no leads
        await s.delete(await s.get(Lead, lead.id))
        await s.commit()
