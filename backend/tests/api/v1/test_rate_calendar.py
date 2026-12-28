"""Nightly prices and stay rules per rate plan: POST /availability/bulk, GET /availability/rate-calendar."""
import uuid
from datetime import date, timedelta

import pytest
from sqlalchemy import delete, select

from app.calendar.rate_calendar import RateCalendar
from app.core.db.database import async_session
from app.rate_plans.rates_model import RatePlan, RateRestriction, RoomRate
from app.rooms.room import RoomBlock, RoomType

pytestmark = pytest.mark.asyncio
START = date.today() + timedelta(days=100)


def day(n):
    return START + timedelta(days=n)


@pytest.fixture
async def room(seeded_hotel):
    row = RoomType(id=str(uuid.uuid4()), hotel_id=seeded_hotel.id, name="Twin", base_price=100, total_inventory=8,
                   base_occupancy=2, max_occupancy=2)
    plans = [RatePlan(id=str(uuid.uuid4()), hotel_id=seeded_hotel.id, name=name, price_adjustment=extra, min_los=los)
             for name, extra, los in (("Best Available", 0, 1), ("Breakfast", 20, 2))]
    async with async_session() as s:
        s.add_all([row, *plans])
        await s.commit()
    yield row, plans[0], plans[1]
    async with async_session() as s:
        for model in (RoomRate, RateRestriction, RoomBlock):
            await s.execute(delete(model).where(model.room_type_id == row.id))
        await s.execute(delete(RatePlan).where(RatePlan.id.in_([p.id for p in plans])))
        await s.execute(delete(RoomType).where(RoomType.id == row.id))
        await s.commit()


@pytest.fixture
def save(auth_client, room):
    async def _save(*changes, status=200):
        r = await auth_client.post("/api/v1/availability/bulk", json={"changes": [
            {"room_type_id": room[0].id, **c, "date_from": day(c["date_from"]).isoformat(),
             "date_to": day(c["date_to"]).isoformat()} for c in changes]})
        assert r.status_code == status, r.text
        return r.json()
    return _save


@pytest.fixture
def shown(auth_client, room):
    async def _shown(plan):
        r = await auth_client.get("/api/v1/availability/rate-calendar", params={
            "start_date": day(0).isoformat(), "end_date": day(20).isoformat()})
        row = next(x for x in r.json() if x["id"] == room[0].id)
        return next(p for p in row["rate_plans"] if p["id"] == plan.id)["days"]
    return _shown


async def test_plan_price_leaves_other_plans_alone(room, save, shown):
    _, bar, breakfast = room
    await save({"rate_plan_id": bar.id, "date_from": 2, "date_to": 4, "price": 333})
    await save({"rate_plan_id": bar.id, "date_from": 3, "date_to": 3, "price": 456.23})
    assert [d["price"] for d in (await shown(bar))[1:6]] == [100, 333, 456.23, 333, 100]
    assert {d["price"] for d in await shown(breakfast)} == {120}


async def test_room_price_replaces_plan_prices_on_those_days_only(room, save, shown, auth_client):
    row, bar, breakfast = room
    await save({"rate_plan_id": bar.id, "date_from": 0, "date_to": 4, "price": 333})
    r = await auth_client.post("/api/v1/availability/rates", json={
        "room_type_id": row.id, "start_date": day(1).isoformat(), "end_date": day(2).isoformat(), "price": 200})
    assert r.status_code == 200
    assert [d["price"] for d in (await shown(bar))[:6]] == [333, 200, 200, 333, 333, 100]
    assert [d["price"] for d in (await shown(breakfast))[:4]] == [120, 220, 220, 120]
    await save({"date_from": 0, "date_to": 4, "price": None})
    assert {d["price"] for d in await shown(bar)} == {100}
    async with async_session() as s:
        assert (await s.execute(select(RoomRate).where(RoomRate.room_type_id == row.id))).first() is None


async def test_rules_merge_field_by_field(room, save, shown):
    _, bar, breakfast = room
    await save({"rate_plan_id": bar.id, "date_from": 0, "date_to": 5, "min_stay": 3})
    await save({"rate_plan_id": bar.id, "date_from": 2, "date_to": 3, "stop_sell": True})
    days = await shown(bar)
    assert [(d["min_stay"], d["stop_sell"]) for d in days[1:5]] == [(3, False), (3, True), (3, True), (3, False)]
    assert (await shown(breakfast))[2]["min_stay"] == 2  # the plan's own default
    await save({"date_from": 2, "date_to": 2, "stop_sell": False})  # whole room: last edit wins
    assert [d["stop_sell"] for d in (await shown(bar))[1:5]] == [False, False, True, False]
    assert (await shown(bar))[2]["min_stay"] == 3


async def test_weekdays_and_rooms_to_sell(room, save, shown, auth_client):
    row, bar, _ = room
    await save({"rate_plan_id": bar.id, "date_from": 0, "date_to": 13, "weekdays": [4, 5], "price": 150},
               {"date_from": 3, "date_to": 6, "rooms_to_sell": 3})
    assert all((d["price"] == 150) == (day(i).weekday() in (4, 5)) for i, d in enumerate((await shown(bar))[:14]))
    r = await auth_client.get("/api/v1/availability", params={
        "start_date": day(2).isoformat(), "end_date": day(7).isoformat()})
    grid = next(x for x in r.json() if x["id"] == row.id)["availability"]
    assert [d["availableRooms"] for d in grid] == [8, 3, 3, 3, 3, 8]


async def test_nothing_is_saved_if_one_change_fails(room, save, shown):
    _, bar, _ = room
    await save({"rate_plan_id": bar.id, "date_from": 0, "date_to": 0, "price": 1},
               {"date_from": 0, "date_to": 0, "rooms_to_sell": 9}, status=422)
    assert (await shown(bar))[0]["price"] == 100


@pytest.mark.parametrize("change", [
    {}, {"price": 0}, {"min_stay": 5, "max_stay": 2}, {"date_to": -1, "price": 5}, {"min_stay": 0},
])
async def test_bad_changes_are_rejected(room, save, change):
    await save({"date_from": 0, "date_to": 0, **change}, status=422)


async def test_other_hotels_rooms_and_plans_are_refused(auth_client, client, room, save):
    await save({"rate_plan_id": "someone-elses-plan", "date_from": 0, "date_to": 0, "price": 5}, status=404)
    await save({"room_type_id": "someone-elses-room", "date_from": 0, "date_to": 0, "price": 5}, status=404)


async def test_requires_auth(client):
    assert (await client.post("/api/v1/availability/bulk", json={"changes": []})).status_code == 401


async def test_copy_takes_plan_prices_along(auth_client, room, save, shown):
    row, bar, _ = room
    await save({"rate_plan_id": bar.id, "date_from": 1, "date_to": 1, "price": 333})
    r = await auth_client.post("/api/v1/availability/copy", json={
        "room_type_id": row.id, "source_start_date": day(0).isoformat(), "source_end_date": day(2).isoformat(),
        "target_start_date": day(10).isoformat(), "target_end_date": day(12).isoformat(),
        "copy_price": True, "copy_availability": False})
    assert r.status_code == 200
    assert [d["price"] for d in (await shown(bar))[10:13]] == [100, 333, 100]


async def test_deleting_a_plan_removes_its_prices(auth_client, room, save):
    row, bar, _ = room
    await save({"rate_plan_id": bar.id, "date_from": 0, "date_to": 0, "price": 333, "stop_sell": True})
    assert (await auth_client.delete(f"/api/v1/rates/plans/{bar.id}")).status_code == 200
    async with async_session() as s:
        for model in (RoomRate, RateRestriction):
            assert (await s.execute(select(model).where(model.room_type_id == row.id))).first() is None


async def test_booking_page_follows_plan_prices_and_rules(client, seeded_hotel, room, save):
    row, bar, breakfast = room

    async def offers(first, last):
        r = await client.get(f"/api/v1/public/hotels/{seeded_hotel.slug}/rooms", params={
            "check_in": day(first).isoformat(), "check_out": day(last).isoformat(), "guests": 2, "adults": 2})
        assert r.status_code == 200, r.text
        found = next((x for x in r.json() if x["id"] == row.id), {"rate_options": []})
        return {o["id"]: o["total_price"] for o in found["rate_options"]}

    await save({"rate_plan_id": bar.id, "date_from": 1, "date_to": 1, "price": 333},
               {"rate_plan_id": breakfast.id, "date_from": 3, "date_to": 3, "closed_to_departure": True})
    first = await offers(0, 2)
    assert (first[bar.id], first[breakfast.id]) == (433, 240)
    assert breakfast.id not in await offers(1, 3)  # leaves on a closed day
    assert breakfast.id not in await offers(0, 1)  # shorter than its minimum stay


@pytest.mark.parametrize("nights,rules,allowed", [
    ((0, 1), {"min_stay": 2}, False), ((0, 5), {"max_stay": 4}, False), ((0, 4), {"max_stay": 4}, True),
    ((0, 2), {"closed_to_arrival": True}, False), ((-1, 2), {"closed_to_arrival": True}, True),
    ((-2, 0), {"closed_to_departure": True}, False), ((-1, 1), {"stop_sell": True}, False),
    ((-2, 0), {"stop_sell": True}, True),
])
async def test_stay_rules(nights, rules, allowed):
    room = RoomType(id="r", hotel_id="h", name="Twin", base_price=100)
    rule = RateRestriction(hotel_id="h", room_type_id="r", date_from=START, date_to=START, **rules)
    calendar = RateCalendar([], [rule], day(-5), day(5))
    assert calendar.allows(room, None, day(nights[0]), day(nights[1])) is allowed
