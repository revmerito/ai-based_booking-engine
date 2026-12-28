"""
Write availability endpoints: create/delete blocks, set rates,
weekend bulk-update, calendar copy, and many changes in one save.
"""
import logging
from datetime import date, timedelta
from typing import List, Optional

from fastapi import APIRouter, HTTPException, status
from pydantic import BaseModel, Field, model_validator
from sqlmodel import select

from app.core.auth.deps import CurrentUser, DbSession
from app.rooms.room import RoomType, RoomBlock, RoomBlockCreate, RoomBlockRead
from app.rate_plans.rates_model import RESTRICTION_FIELDS, RatePlan
from .helpers import _assert_room_type_owned, clear_availability_cache
from .rate_calendar import RateCalendar, rooms_booked, set_blocked, set_prices, set_rules, span
from app.revenue.rate_signals import bump_rate_version

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/availability", tags=["Availability"])

MAX_DAYS = 731  # the booking page sells two years ahead


async def _lock_rooms(session, hotel_id: str, room_ids) -> dict:
    """The caller's own rooms, locked so two saves cannot interleave."""
    rooms = (await session.execute(
        select(RoomType).where(RoomType.hotel_id == hotel_id, RoomType.id.in_(room_ids))
        .order_by(RoomType.id).with_for_update()
    )).scalars().all()
    found = {room.id: room for room in rooms}
    if set(room_ids) - set(found):
        raise HTTPException(status_code=404, detail="Room type not found")
    return found


def _days(start: date, end: date) -> List[date]:
    if end < start:
        raise HTTPException(status_code=422, detail="The end date is before the start date.")
    if (end - start).days >= MAX_DAYS:
        raise HTTPException(status_code=422, detail="Choose a period of two years or less.")
    return list(span(start, end, start, end))


@router.post("/blocks", response_model=RoomBlockRead)
async def create_block(block_data: RoomBlockCreate, current_user: CurrentUser, session: DbSession):
    """Block rooms for a date range (e.g. maintenance, hold)."""
    await _assert_room_type_owned(session, block_data.room_type_id, current_user.hotel_id)
    block = RoomBlock(**block_data.model_dump(), hotel_id=current_user.hotel_id)
    session.add(block)
    await session.commit()
    await session.refresh(block)
    clear_availability_cache(current_user.hotel_id)
    return block


@router.delete("/blocks/{block_id}")
async def delete_block(block_id: str, current_user: CurrentUser, session: DbSession):
    """Remove a room block."""
    logger.debug(f"Attempting to delete block {block_id} for hotel {current_user.hotel_id}")
    result = await session.execute(
        select(RoomBlock).where(
            RoomBlock.id == block_id,
            RoomBlock.hotel_id == current_user.hotel_id,
        )
    )
    block = result.scalar_one_or_none()
    if not block:
        logger.warning(f"Block {block_id} NOT FOUND for hotel {current_user.hotel_id}")
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Block not found")

    try:
        await session.delete(block)
        await session.commit()
        clear_availability_cache(current_user.hotel_id)
    except Exception as e:
        await session.rollback()
        raise HTTPException(status_code=500, detail="Failed to delete block. Please try again.")


class RateUpdate(BaseModel):
    room_type_id: str
    start_date: date
    end_date: date
    price: float


@router.post("/rates")
async def update_daily_rates(rate_data: RateUpdate, current_user: CurrentUser, session: DbSession):
    """
    Set the daily price of a room type over a date range. Replaces prices set for
    single rate plans on those dates.
    """
    days = _days(rate_data.start_date, rate_data.end_date)
    await _lock_rooms(session, current_user.hotel_id, [rate_data.room_type_id])
    await set_prices(session, current_user.hotel_id, rate_data.room_type_id, None, {d: rate_data.price for d in days})
    await session.commit()
    clear_availability_cache(current_user.hotel_id)
    bump_rate_version(current_user.hotel_id, rate_data.room_type_id)
    return {"message": "Rates updated successfully"}


class WeekendUpdateRequest(BaseModel):
    room_type_id: str
    start_date: date
    end_date: date
    price: Optional[float] = None
    blocked_count: Optional[int] = None
    reset_to_default: Optional[bool] = False


@router.post("/weekend-update")
async def update_weekends(data: WeekendUpdateRequest, current_user: CurrentUser, session: DbSession):
    """
    Bulk-update price and/or block count for all Saturdays and Sundays
    in the given range, or reset those overrides back to hotel defaults.
    """
    weekends = [d for d in _days(data.start_date, data.end_date) if d.weekday() in (5, 6)]
    await _lock_rooms(session, current_user.hotel_id, [data.room_type_id])
    target = (session, current_user.hotel_id, data.room_type_id)
    if data.reset_to_default or data.price is not None:
        price = None if data.reset_to_default else data.price
        await set_prices(*target, None, {d: price for d in weekends})
    if data.reset_to_default or data.blocked_count is not None:
        blocked = 0 if data.reset_to_default else data.blocked_count
        await set_blocked(*target, {d: blocked for d in weekends})

    await session.commit()
    clear_availability_cache(current_user.hotel_id)
    bump_rate_version(current_user.hotel_id, data.room_type_id)
    action_text = "reset to defaults" if data.reset_to_default else "applied"
    return {"message": f"Weekend updates {action_text} successfully for {len(weekends)} days."}


class CopyCalendarRequest(BaseModel):
    room_type_id: str
    source_start_date: date
    source_end_date: date
    target_start_date: date
    target_end_date: date
    copy_price: bool
    copy_availability: bool


@router.post("/copy")
async def copy_calendar(data: CopyCalendarRequest, current_user: CurrentUser, session: DbSession):
    """
    Copy pricing and/or availability settings from a source date range to a target
    date range, mapping day-by-day sequentially.
    """
    source_days = _days(data.source_start_date, data.source_end_date)
    room_type = (await _lock_rooms(session, current_user.hotel_id, [data.room_type_id]))[data.room_type_id]
    shift = data.target_start_date - data.source_start_date
    target = (session, current_user.hotel_id, data.room_type_id)

    if data.copy_price:
        calendar = await RateCalendar.load(session, current_user.hotel_id, source_days[0], source_days[-1])
        plans = (await session.execute(
            select(RatePlan).where(RatePlan.hotel_id == current_user.hotel_id)
        )).scalars().all()
        await set_prices(*target, None, {d + shift: calendar.room_price(room_type, d) for d in source_days})
        for plan in plans:
            own = {d + shift: calendar.plan_price(room_type, plan, d) for d in source_days}
            await set_prices(*target, plan.id, {d: price for d, price in own.items() if price is not None})

    if data.copy_availability:
        blocks = (await session.execute(
            select(RoomBlock).where(
                RoomBlock.hotel_id == current_user.hotel_id,
                RoomBlock.room_type_id == data.room_type_id,
                RoomBlock.start_date <= data.source_end_date,
                RoomBlock.end_date >= data.source_start_date,
            )
        )).scalars().all()
        blocked = {d + shift: 0 for d in source_days}
        for block in blocks:
            for d in span(block.start_date, block.end_date, source_days[0], source_days[-1]):
                blocked[d + shift] += block.blocked_count
        await set_blocked(*target, blocked)

    await session.commit()
    clear_availability_cache(current_user.hotel_id)
    bump_rate_version(current_user.hotel_id, data.room_type_id)
    return {"message": f"Calendar settings copied successfully for {len(source_days)} days."}


class CalendarChange(BaseModel):
    """One change. A field left out stays as it is; null removes what was set."""
    room_type_id: str
    rate_plan_id: Optional[str] = None  # empty = every rate plan of the room
    date_from: date
    date_to: date
    weekdays: Optional[List[int]] = None  # 0 = Monday; empty = every day
    price: Optional[float] = Field(default=None, gt=0, le=10_000_000)
    rooms_to_sell: Optional[int] = Field(default=None, ge=0)
    min_stay: Optional[int] = Field(default=None, ge=1, le=365)
    max_stay: Optional[int] = Field(default=None, ge=1, le=365)
    closed_to_arrival: Optional[bool] = None
    closed_to_departure: Optional[bool] = None
    stop_sell: Optional[bool] = None

    @model_validator(mode="after")
    def check(self):
        if not self.model_fields_set & {"price", "rooms_to_sell", *RESTRICTION_FIELDS}:
            raise ValueError("Nothing to change")
        if self.rate_plan_id and "rooms_to_sell" in self.model_fields_set:
            raise ValueError("Rooms to sell applies to the whole room, not to one rate plan")
        if self.min_stay and self.max_stay and self.max_stay < self.min_stay:
            raise ValueError("Maximum stay is shorter than minimum stay")
        return self


class BulkChange(BaseModel):
    changes: List[CalendarChange] = Field(min_length=1, max_length=50)


@router.post("/bulk")
async def bulk_update(data: BulkChange, current_user: CurrentUser, session: DbSession):
    """
    Save many calendar changes together: all or none, applied in order. The
    channel manager sends everything saved together to the OTAs in one update.
    """
    hotel_id = current_user.hotel_id
    rooms = await _lock_rooms(session, hotel_id, {c.room_type_id for c in data.changes})
    plan_ids = {c.rate_plan_id for c in data.changes if c.rate_plan_id}
    known = (await session.execute(
        select(RatePlan.id).where(RatePlan.hotel_id == hotel_id, RatePlan.id.in_(plan_ids))
    )).scalars().all()
    if plan_ids - set(known):
        raise HTTPException(status_code=404, detail="Rate plan not found")

    for change in data.changes:
        days = [d for d in _days(change.date_from, change.date_to)
                if not change.weekdays or d.weekday() in change.weekdays]
        if not days:
            raise HTTPException(status_code=422, detail="None of the chosen weekdays fall in the chosen dates.")
        fields, room = change.model_fields_set, rooms[change.room_type_id]
        if "price" in fields:
            await set_prices(session, hotel_id, room.id, change.rate_plan_id, {d: change.price for d in days})
        await set_rules(session, hotel_id, room.id, change.rate_plan_id, days,
                        {f: getattr(change, f) for f in RESTRICTION_FIELDS if f in fields})
        if "rooms_to_sell" in fields:
            blocked = {d: 0 for d in days}
            if change.rooms_to_sell is not None:
                booked = await rooms_booked(session, hotel_id, days[0], days[-1])
                for d in days:
                    blocked[d] = room.total_inventory - booked[(room.id, d)] - change.rooms_to_sell
                    if blocked[d] < 0:
                        free = max(0, room.total_inventory - booked[(room.id, d)])
                        raise HTTPException(
                            status_code=422, detail=f"{room.name} has only {free} rooms left on {d:%d %b %Y}.")
            await set_blocked(session, hotel_id, room.id, blocked)

    await session.commit()
    clear_availability_cache(hotel_id)
    for room_id in rooms:
        bump_rate_version(hotel_id, room_id)
    return {"message": "Calendar updated"}
