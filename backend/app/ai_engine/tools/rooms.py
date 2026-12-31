"""Free rooms and prices per night, the same for the hotelier's and the guests' assistant."""
from datetime import date
from types import SimpleNamespace
from typing import Any, Dict, List

from sqlmodel import select

from app.rooms.room import RoomType


async def rooms_on_sale(session, hotel_id: str, start: date, end: date) -> List[Dict[str, Any]]:
    """The Availability page's own figures, for active rooms. A night closed for sale has no free room."""
    from app.calendar.rate_calendar import RateCalendar
    from app.calendar.read import get_availability

    active = (await session.execute(select(RoomType).where(
        RoomType.hotel_id == hotel_id, RoomType.is_active == True  # noqa: E712
    ))).scalars().all()
    by_id = {room.id: room for room in active}
    calendar = await RateCalendar.load(session, hotel_id, start, end)
    rooms = [r for r in await get_availability(SimpleNamespace(hotel_id=hotel_id), session, start, end) if r["id"] in by_id]
    for room in rooms:
        for night in room["availability"]:
            if calendar.rules(by_id[room["id"]], None, date.fromisoformat(night["date"]))["stop_sell"]:
                night["availableRooms"] = 0
    return rooms
