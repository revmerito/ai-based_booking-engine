"""The assistant's figures, checked by hand and against the Analytics page."""
import uuid
from datetime import timedelta
from types import SimpleNamespace

import pytest
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import select

from app.ai_engine.tools import analytics as figures
from app.analytics.analytics import _compute_dashboard
from app.bookings.booking import Booking, BookingStatus, Guest
from app.brand_console.hotel import Hotel
from app.core.db.database import engine
from app.core.utils.time import hotel_zone, local_date, utcnow
from app.rate_plans.rates_model import RoomRate
from app.rooms.room import RoomBlock, RoomType

pytestmark = pytest.mark.asyncio

ZONE = hotel_zone(None)


@pytest.fixture
async def hotel(monkeypatch):
    """A hotel of its own: 4 rooms at ₹1,000, tools ready to call by name."""
    from agno.db.in_memory import InMemoryDb
    from app.ai_engine import agent as engine_module
    from app.core.cache.redis_client import redis_client

    async def key(*_):
        return "test-key"

    async def nothing(*_):
        return None
    monkeypatch.setattr("app.core.auth.vault.get_hotel_ai_key", key)
    monkeypatch.setattr(engine_module, "_get_agent_session_db", lambda: InMemoryDb())
    monkeypatch.setattr(redis_client, "aget_value", nothing)
    monkeypatch.setattr(redis_client, "get_value", lambda *_: None)

    hid = uuid.uuid4().hex
    async with AsyncSession(engine, expire_on_commit=False) as s:
        row = Hotel(id=hid, name="Figures", slug=f"figures-{hid[:8]}",
                    settings={"room_tax_rate": 10, "room_tax_type": "exclusive"})
        room = RoomType(id=uuid.uuid4().hex, hotel_id=hid, name="Lake", base_price=1000.0, total_inventory=4)
        off = RoomType(id=uuid.uuid4().hex, hotel_id=hid, name="Closed", base_price=9.0, total_inventory=50, is_active=False)
        guest = Guest(id=uuid.uuid4().hex, hotel_id=hid, first_name="Asha", last_name="Rao", email="asha@example.com")
        s.add(row)
        await s.flush()
        s.add_all([room, off, guest])
        await s.commit()
        today = local_date(utcnow(), ZONE)

        async def book(start, nights, total, rooms=1, status=BookingStatus.CONFIRMED, made=0, paid=0):
            b = Booking(
                hotel_id=hid, guest_id=guest.id, booking_number=f"T{uuid.uuid4().hex[:10]}",
                check_in=today + timedelta(days=start), check_out=today + timedelta(days=start + nights),
                rooms=[{"room_type_id": room.id, "room_type_name": "Lake", "price_per_night": total / nights / rooms,
                        "total_price": total / rooms}] * rooms,
                total_amount=total, paid_amount=paid, status=status, created_at=utcnow() - timedelta(days=made))
            s.add(b)
            await s.commit()
            return b

        user = SimpleNamespace(id="u-owner", hotel_id=hid, role="OWNER", hotel=row)
        team = await engine_module.create_agent_executor(s, user)
        tools = {getattr(t, "name", None) or t.__name__: getattr(t, "entrypoint", None) or t for t in team.tools}
        yield SimpleNamespace(id=hid, session=s, room=room, today=today, book=book, tools=tools)


async def test_two_rooms_are_not_paid_twice(hotel):
    # 2 rooms, 2 nights, ₹8,000 in all: ₹2,000 a room night.
    await hotel.book(-2, 2, 8000, rooms=2, made=3)
    answer = await figures.logic_get_period(
        hotel.session, hotel.id, ZONE, hotel.today - timedelta(days=2), hotel.today - timedelta(days=1))
    assert "4 room nights sold of 8, occupancy 50.0%" in answer
    assert "Revenue of those nights: ₹8,000" in answer
    assert "ADR: ₹2,000.00, RevPAR: ₹1,000.00" in answer


async def test_same_figures_as_the_analytics_page(hotel):
    await hotel.book(-35, 10, 20000, made=40)  # began before the window
    await hotel.book(-1, 3, 9000, rooms=2, made=2)
    await hotel.book(20, 2, 5000, made=1)
    await hotel.book(-3, 1, 7000, status=BookingStatus.CANCELLED, made=4)
    page = await _compute_dashboard(hotel.session, hotel.id, 30)
    answer = await hotel.tools["get_dashboard_stats"](days=30)
    assert page["revenue_total"] == 14000
    for expected in ("₹14,000", f"{page['occupancy_rate']}% of 4 rooms", f"ADR: ₹{page['avg_daily_rate']:,.2f}",
                     f"RevPAR: ₹{page['rev_par']:,.2f}", "Cancelled: 1"):
        assert expected in answer
    assert "profit is unknown" in answer


async def test_part_of_a_stay_counts_for_its_nights_only(hotel):
    await hotel.book(3, 4, 8000)
    one = (hotel.today + timedelta(days=4)).isoformat()
    assert "Revenue of those nights: ₹2,000" in await hotel.tools["get_period_stats"](start_date=one, end_date=one)
    assert "Error" in await hotel.tools["get_period_stats"](start_date="January", end_date=one)


async def test_forecast_keeps_what_is_booked_and_spreads_history(hotel):
    # One ₹8,000 night in the last 8 weeks: ₹1,000 for that weekday, not ₹8,000.
    await hotel.book(-7, 1, 8000, status=BookingStatus.CHECKED_OUT, made=9)
    await hotel.book(2, 2, 6000)
    answer = await figures.logic_get_revenue_forecast(hotel.session, hotel.id, hotel.today, 7)
    assert "₹6,000 already booked, ₹7,000 expected" in answer


async def test_free_rooms_night_by_night(hotel):
    # Two stays one after the other use one room, not two. A blocked room is not free.
    await hotel.book(5, 1, 1000)
    await hotel.book(6, 1, 1000)
    hotel.session.add(RoomBlock(hotel_id=hotel.id, room_type_id=hotel.room.id, blocked_count=1,
                                start_date=hotel.today + timedelta(days=6), end_date=hotel.today + timedelta(days=6)))
    hotel.session.add(RoomRate(hotel_id=hotel.id, room_type_id=hotel.room.id, price=2500,
                               date_from=hotel.today + timedelta(days=6), date_to=hotel.today + timedelta(days=6)))
    await hotel.session.commit()
    answer = await hotel.tools["check_availability_matrix"](
        (hotel.today + timedelta(days=5)).isoformat(), (hotel.today + timedelta(days=7)).isoformat())
    assert "2 of 4 free for the whole stay, ₹1,000 to ₹2,500" in answer
    assert "up to 3 on other nights" in answer
    assert "Closed" not in answer


async def test_booking_uses_the_price_of_the_date_with_tax_and_never_oversells(hotel):
    day = hotel.today + timedelta(days=9)
    hotel.session.add(RoomRate(hotel_id=hotel.id, room_type_id=hotel.room.id, price=2500, date_from=day, date_to=day))
    await hotel.session.commit()
    make = hotel.tools["create_quick_booking"]
    ask = dict(guest_name="Ravi Shah", guest_email="ravi@example.com", room_type_name="Lake", check_in_str=day.isoformat(), nights=2)
    assert "₹3,850.00 including ₹350.00 tax" in await make(**ask)
    for _ in range(3):
        assert "SUCCESS" in await make(**ask)
    assert "full or closed on" in await make(**ask)
    saved = (await hotel.session.execute(select(Booking).where(Booking.hotel_id == hotel.id))).scalars().all()
    assert len(saved) == 4 and saved[0].subtotal_amount == 3500


async def test_finds_bookings_by_full_name_and_by_dates(hotel):
    b = await hotel.book(4, 2, 3000, paid=500)
    search = hotel.tools["search_bookings"]
    assert b.booking_number in await search("asha rao")
    day = (hotel.today + timedelta(days=5)).isoformat()
    assert "paid ₹500" in await search(start_date=day)
    assert "No bookings" in await search(start_date=(hotel.today + timedelta(days=6)).isoformat())  # check-out day
    assert "₹2,500 of ₹3,000" in await hotel.tools["get_pending_payments"]()


async def test_every_reading_tool_answers(hotel):
    await hotel.book(0, 2, 4000)
    await hotel.book(-3, 1, 4000, status=BookingStatus.PENDING, made=5)
    for name in ("get_today", "get_room_inventory", "get_revenue_trend", "get_occupancy_trend", "get_room_performance",
                 "get_booking_source_breakdown", "get_smart_alerts", "get_vip_guests", "get_at_risk_bookings",
                 "get_upsell_opportunities", "get_pending_approvals"):
        answer = await hotel.tools[name]()
        assert isinstance(answer, str) and answer and "Error" not in answer, name
    assert "Asha Rao" in await hotel.tools["get_today"]()
    assert "nothing paid" in await hotel.tools["get_smart_alerts"]()


async def test_a_thinking_model_has_room_to_answer(monkeypatch, hotel):
    """DeepSeek counts its thinking as output, so the hotel's small limit cut answers off."""
    from app.ai_engine import agent as engine_module
    row = await hotel.session.get(Hotel, hotel.id)
    user = SimpleNamespace(id="u-owner", hotel_id=hotel.id, role="OWNER", hotel=SimpleNamespace(
        settings=row.settings, address=None, ai_provider="deepseek", ai_model="deepseek-flash", ai_max_tokens=500))
    team = await engine_module.create_agent_executor(hotel.session, user)
    assert team.model.provider == "DeepSeek"
    assert team.model.max_tokens == 8192
    assert team.model.get_request_params()["extra_body"]["thinking"] == {"type": "enabled"}


async def test_prices_and_sales_for_dates(hotel):
    """Saved like the Availability page saves them, and used by the next answers."""
    change = hotel.tools["update_calendar"]
    monday = hotel.today + timedelta(days=(7 - hotel.today.weekday()) % 7 + 7)
    first, last = monday.isoformat(), (monday + timedelta(days=6)).isoformat()
    assert "SUCCESS" in await change("Lake", first, last, price=3000, weekdays=[4, 5])
    saturday = (monday + timedelta(days=5)).isoformat()
    free = hotel.tools["check_availability_matrix"]
    assert "₹3,000 a night" in await free(saturday, saturday)
    assert "₹1,000 a night" in await free(first, first)
    assert "SUCCESS" in await change("Lake", saturday, saturday, stop_sell=True)
    assert "0 of 4 free" in await free(saturday, saturday)
    for wrong in (dict(price=-5), dict(), dict(min_stay=0)):
        assert "Nothing was changed" in await change("Lake", first, last, **wrong)
    assert "ERROR" in await change("Lake", "tomorrow", last, price=10)


async def test_staff_cannot_change_prices(hotel):
    from app.ai_engine.tools.actions import logic_update_calendar
    staff = SimpleNamespace(id="u-staff", hotel_id=hotel.id, role="STAFF")
    day = hotel.today.isoformat()
    assert "permission" in await logic_update_calendar(staff, "Lake", day, day, price=1)


async def test_booking_steps_and_moving(hotel, monkeypatch):
    from app.core.utils import tasks

    async def quiet(*_, **__):
        return None
    monkeypatch.setattr(tasks, "log_timeline_task", quiet)
    b = await hotel.book(3, 2, 4000, status=BookingStatus.PENDING)
    change = hotel.tools["update_booking"]
    assert "cannot be changed to checked_out" in await change(b.booking_number, status="checked_out")
    assert "ERROR" in await change(b.booking_number, status="cancelled")
    assert "is now confirmed" in await change(b.booking_number, status="confirmed")
    moved = await change(b.booking_number, check_in=(hotel.today + timedelta(days=10)).isoformat(),
                         check_out=(hotel.today + timedelta(days=13)).isoformat())
    assert "₹6,000" in moved  # three nights at its own rate
    from app.ai_engine.tools.actions import logic_update_booking
    other = SimpleNamespace(id="x", hotel_id="another-hotel", role="OWNER")
    assert "not found" in await logic_update_booking(other, b.booking_number, "checked_in")


async def test_report_takes_its_figures_from_the_hotel(hotel, monkeypatch):
    from app.ai_engine import agent as engine_module
    printed = []
    monkeypatch.setattr(engine_module, "pdf_report", lambda *a: printed.append(a) or "https://link")
    await hotel.book(3, 1, 4321)
    day = (hotel.today + timedelta(days=3)).isoformat()
    assert await hotel.tools["generate_pdf_report"](day, day) == "https://link"
    assert "₹4,321" in printed[0][1]


async def test_report_pdf_is_written(monkeypatch):
    from datetime import date
    from app.ai_engine.tools.reporting import pdf_report
    from app.core.db import supabase
    saved = {}

    class Bucket:
        def upload(self, path, file, file_options): saved[path] = file
        def get_public_url(self, path): return f"https://files/{path}"
    monkeypatch.setattr(supabase, "get_supabase", lambda: SimpleNamespace(storage=SimpleNamespace(from_=lambda _: Bucket())))
    link = pdf_report("होटल Lake", "**Period:**\n- Revenue: ₹4,321", date(2027, 1, 31))
    assert link.startswith("https://files/report_2027-01-31_")
    assert next(iter(saved.values())).startswith(b"%PDF")


async def test_guests_hear_the_price_and_rooms_of_their_dates(hotel):
    from app.ai_engine.guest_agent import create_guest_agent_graph
    from app.rate_plans.rates_model import RoomRate as Rate
    first = hotel.today + timedelta(days=5)
    for _ in range(3):
        await hotel.book(5, 1, 1000, status=BookingStatus.CHECKED_IN)
    hotel.session.add(Rate(hotel_id=hotel.id, room_type_id=hotel.room.id, price=2000,
                           date_from=first, date_to=first))
    await hotel.session.commit()
    guest = await create_guest_agent_graph(hotel.session, hotel.id, "deepseek", "k", "deepseek-flash")
    tools = {t.__name__: t for t in guest.tools}
    dates = (first.isoformat(), (first + timedelta(days=2)).isoformat())
    assert "Lake: 1 room(s) available | 1,500 INR/night, 3,000 INR for the stay" in await tools["check_availability"](*dates)
    ask = dict(check_in=dates[0], check_out=dates[1], adults="2", children="0",
               first_name="Ravi", last_name="Shah", phone="9876543210")
    assert '"totalRoomPrice": 3000' in await tools["prepare_booking"](room_type_name="lake", **ask)
    assert "which room" in await tools["prepare_booking"](room_type_name="Penthouse", **ask)
    await hotel.book(5, 1, 1000)
    assert "No rooms" in await tools["check_availability"](*dates)
    assert "full" in await tools["prepare_booking"](room_type_name="Lake", **ask)
    assert guest.model.get_request_params()["extra_body"]["thinking"] == {"type": "disabled"}


async def test_memory_belongs_to_one_login_in_one_hotel(hotel):
    from app.ai_engine import agent as engine_module
    user = SimpleNamespace(id="u-owner", hotel_id=hotel.id, role="OWNER", hotel=None)
    team = await engine_module.create_agent_executor(hotel.session, user)
    assert team.enable_agentic_memory and team.user_id == f"u-owner:{hotel.id}"
    assert not team.memory_manager.clear_memories


async def test_confirmation_says_exactly_what_will_change():
    from app.ai_assistant.agent import _describe_pending_action as say
    text = say("update_calendar", {"room_name": "Lake", "start_date": "2027-01-01", "end_date": "2027-01-31",
                                   "price": 3000, "stop_sell": False, "weekdays": [4, 5]})
    assert "₹3000" in text and "open for sale" in text and "only Fri, Sat" in text
    assert "checked in" in say("update_booking", {"booking_number": "BK1", "status": "checked_in"})
