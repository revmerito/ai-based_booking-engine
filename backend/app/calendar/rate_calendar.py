"""
Per-night prices and stay rules, for a whole room or for one rate plan.

Price of a night: the plan's own price for that night, else the room's daily (or
base) price plus the plan's adjustment. Stay rules resolve field by field: the
plan's value for that night, else the room's, else the plan's default. Saving a
value for the whole room replaces the plans' own values on those nights, so the
last edit always wins.

The Go booking service (public-booking/internal/booking/restrictions.go) applies
the same rules at checkout.
"""
from collections import defaultdict
from datetime import date, timedelta
from typing import Callable, Dict, Iterable, Iterator, List, Optional, Tuple

from sqlmodel import select

from app.bookings.booking import Booking, BookingStatus
from app.rate_plans.rates_model import RESTRICTION_FIELDS, RatePlan, RateRestriction, RoomRate
from app.rooms.room import RoomBlock, RoomType

ONE_DAY = timedelta(days=1)


def span(start: date, end: date, first: date, last: date) -> Iterator[date]:
    """Days in [start, end], clipped to [first, last]."""
    day, end = max(start, first), min(end, last)
    while day <= end:
        yield day
        day += ONE_DAY


def ranges(values: Dict[date, dict]) -> List[Tuple[date, date, dict]]:
    """Collapse consecutive days with equal values into (from, to, value)."""
    out: List[Tuple[date, date, dict]] = []
    for day in sorted(values):
        value = values[day]
        if out and out[-1][2] == value and out[-1][1] + ONE_DAY == day:
            out[-1] = (out[-1][0], day, value)
        else:
            out.append((day, day, value))
    return out


class RateCalendar:
    """Daily prices and stay rules of one hotel between two dates."""

    def __init__(self, rates: Iterable[RoomRate], rules: Iterable[RateRestriction], first: date, last: date):
        self._prices: Dict[tuple, float] = {
            (r.room_type_id, r.rate_plan_id, day): float(r.price)
            for r in rates for day in span(r.date_from, r.date_to, first, last)
        }
        self._rules: Dict[tuple, dict] = {}
        for rule in rules:
            value = {f: getattr(rule, f) for f in RESTRICTION_FIELDS if getattr(rule, f) is not None}
            for day in span(rule.date_from, rule.date_to, first, last):
                self._rules[(rule.room_type_id, rule.rate_plan_id, day)] = value

    @classmethod
    async def load(cls, session, hotel_id: str, first: date, last: date) -> "RateCalendar":
        async def rows(model):
            return (await session.execute(
                select(model).where(model.hotel_id == hotel_id, model.date_from <= last, model.date_to >= first)
                .order_by(model.date_from, model.id)
            )).scalars().all()
        return cls(await rows(RoomRate), await rows(RateRestriction), first, last)

    def room_price(self, room: RoomType, day: date) -> float:
        return self._prices.get((room.id, None, day), float(room.base_price))

    def plan_price(self, room: RoomType, plan: Optional[RatePlan], day: date) -> Optional[float]:
        """The price set for this plan alone, if any."""
        return self._prices.get((room.id, plan.id, day)) if plan else None

    def price(self, room: RoomType, plan: Optional[RatePlan], day: date) -> float:
        own = self.plan_price(room, plan, day)
        if own is not None:
            return own
        return self.room_price(room, day) + float((plan.price_adjustment if plan else 0) or 0)

    def rules(self, room: RoomType, plan: Optional[RatePlan], day: date) -> dict:
        found = {
            **self._rules.get((room.id, None, day), {}),
            **(self._rules.get((room.id, plan.id, day), {}) if plan else {}),
        }
        return {
            "min_stay": found.get("min_stay") or (plan.min_los if plan else None) or 1,
            "max_stay": found.get("max_stay"),
            "closed_to_arrival": bool(found.get("closed_to_arrival")),
            "closed_to_departure": bool(found.get("closed_to_departure")),
            "stop_sell": bool(found.get("stop_sell")),
        }

    def allows(self, room: RoomType, plan: Optional[RatePlan], check_in: date, check_out: date) -> bool:
        """Whether this stay can be sold. Needs the calendar loaded up to check_out."""
        nights = (check_out - check_in).days
        arrival = self.rules(room, plan, check_in)
        return not (
            arrival["closed_to_arrival"]
            or nights < arrival["min_stay"]
            or (arrival["max_stay"] and nights > arrival["max_stay"])
            or self.rules(room, plan, check_out)["closed_to_departure"]
            or any(self.rules(room, plan, day)["stop_sell"]
                   for day in span(check_in, check_out - ONE_DAY, check_in, check_out))
        )


async def rooms_booked(session, hotel_id: str, first: date, last: date, exclude: Optional[str] = None) -> Dict[tuple, int]:
    """(room_type_id, night) → rooms sold, counted like the calendar."""
    bookings = (await session.execute(
        select(Booking).where(
            Booking.hotel_id == hotel_id, Booking.status != BookingStatus.CANCELLED,
            Booking.check_in <= last, Booking.check_out > first,
        )
    )).scalars().all()
    booked: Dict[tuple, int] = defaultdict(int)
    for booking in bookings:
        if booking.id == exclude:
            continue
        for item in booking.rooms or []:
            if isinstance(item, dict) and item.get("room_type_id"):
                for day in span(booking.check_in, booking.check_out - ONE_DAY, first, last):
                    booked[(item["room_type_id"], day)] += 1
    return booked


# ── Writing ──────────────────────────────────────────────────────────────────

async def _rewrite(session, rows: list, start: str, end: str, read: Callable, days: List[date],
                   change: Callable[[date, dict], Optional[dict]], create: Callable) -> None:
    """Apply `change` to each day covered by `rows`, then store the result as the
    fewest non-overlapping rows. A change returning None/{} removes that day."""
    values: Dict[date, dict] = {}
    for row in rows:
        for day in span(getattr(row, start), getattr(row, end), date.min, date.max):
            values[day] = read(row, values.get(day))
    for day in days:
        value = change(day, values.pop(day, {}))
        if value:
            values[day] = value
    for row in rows:
        await session.delete(row)
    await session.flush()
    for first, last, value in ranges(values):
        session.add(create(first, last, value))
    await session.flush()


async def _dated_rows(session, model, hotel_id: str, room_id: str, plan_id: Optional[str], days: List[date]) -> list:
    return list((await session.execute(
        select(model).where(
            model.hotel_id == hotel_id, model.room_type_id == room_id, model.rate_plan_id == plan_id,
            model.date_from <= max(days), model.date_to >= min(days),
        ).order_by(model.date_from, model.id)
    )).scalars().all())


async def _plans_with(session, model, hotel_id: str, room_id: str, days: List[date]) -> List[str]:
    """Rate plans holding their own values on some of these days."""
    return list((await session.execute(
        select(model.rate_plan_id).distinct().where(
            model.hotel_id == hotel_id, model.room_type_id == room_id, model.rate_plan_id != None,  # noqa: E711
            model.date_from <= max(days), model.date_to >= min(days),
        )
    )).scalars().all())


async def set_prices(session, hotel_id: str, room_id: str, plan_id: Optional[str],
                     prices: Dict[date, Optional[float]]) -> None:
    """Set (or with None, remove) nightly prices of a room, or of one of its plans."""
    days = list(prices)
    if not days:
        return
    targets = [plan_id]
    if plan_id is None:
        targets += await _plans_with(session, RoomRate, hotel_id, room_id, days)
    for target in targets:
        def change(day, _old, target=target):
            price = prices[day] if target == plan_id else None
            return None if price is None else {"price": price}
        await _rewrite(
            session, await _dated_rows(session, RoomRate, hotel_id, room_id, target, days), "date_from", "date_to",
            lambda row, _seen: {"price": row.price}, days, change,
            lambda first, last, value, target=target: RoomRate(
                hotel_id=hotel_id, room_type_id=room_id, rate_plan_id=target, date_from=first, date_to=last, **value),
        )


async def set_rules(session, hotel_id: str, room_id: str, plan_id: Optional[str],
                    days: List[date], rules: dict) -> None:
    """Change the given stay rules (None removes one), keeping the others."""
    if not days or not rules:
        return
    targets = [plan_id]
    if plan_id is None:
        targets += await _plans_with(session, RateRestriction, hotel_id, room_id, days)
    for target in targets:
        def change(_day, old, target=target):
            kept = {k: v for k, v in old.items() if k not in rules}
            if target == plan_id:
                kept.update({k: v for k, v in rules.items() if v is not None})
            return kept
        await _rewrite(
            session, await _dated_rows(session, RateRestriction, hotel_id, room_id, target, days),
            "date_from", "date_to",
            lambda row, _seen: {f: getattr(row, f) for f in RESTRICTION_FIELDS if getattr(row, f) is not None},
            days, change,
            lambda first, last, value, target=target: RateRestriction(
                hotel_id=hotel_id, room_type_id=room_id, rate_plan_id=target, date_from=first, date_to=last, **value),
        )


async def set_blocked(session, hotel_id: str, room_id: str, blocked: Dict[date, int]) -> None:
    """Set how many rooms are held back from sale each night."""
    if not blocked:
        return
    days = list(blocked)
    rows = list((await session.execute(
        select(RoomBlock).where(
            RoomBlock.hotel_id == hotel_id, RoomBlock.room_type_id == room_id,
            RoomBlock.start_date <= max(days), RoomBlock.end_date >= min(days),
        ).order_by(RoomBlock.start_date, RoomBlock.id)
    )).scalars().all())

    def read(row, seen):  # overlapping blocks add up
        seen = seen or {"blocked_count": 0, "reason": None}
        return {"blocked_count": seen["blocked_count"] + row.blocked_count, "reason": seen["reason"] or row.reason}

    await _rewrite(
        session, rows, "start_date", "end_date", read, days,
        lambda day, old: {"reason": old.get("reason"), "blocked_count": blocked[day]} if blocked[day] > 0 else None,
        lambda first, last, value: RoomBlock(
            hotel_id=hotel_id, room_type_id=room_id, start_date=first, end_date=last, **value),
    )
