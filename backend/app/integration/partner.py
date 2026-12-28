"""
Partner API: read-only rooms and availability for a hotel's own systems.

Authenticated by the API key created in Integration > API Keys. A key only ever
reaches the hotel that created it.
"""
import hashlib
from datetime import date, datetime
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request
from sqlalchemy import update
from sqlmodel import select

from app.brand_console.hotel import Hotel
from app.core.auth.deps import DbSession
from app.core.utils.feature_flags import assert_hotel_not_paused
from app.core.utils.limiter import get_real_ip, limiter
from app.guest_booking.rooms import search_public_rooms
from app.integration.integration import APIKey
from app.rooms.room import RoomType

router = APIRouter(prefix="/partner", tags=["Partner API"])

MAX_NIGHTS = 60


def api_key_hotel(scope: str):
    """Dependency: the hotel that owns a valid key allowed to use `scope`."""

    async def _dep(
        request: Request, session: DbSession,
        x_api_key: Optional[str] = Header(default=None),
    ) -> Hotel:
        denied = HTTPException(status_code=401, detail="Invalid or missing API key")
        if not x_api_key:
            raise denied
        key = (await session.execute(
            select(APIKey).where(APIKey.key_hash == hashlib.sha256(x_api_key.encode()).hexdigest())
        )).scalar_one_or_none()
        now = datetime.utcnow()
        if not key or not key.is_active or (key.expires_at and key.expires_at <= now):
            raise denied
        if scope not in [s.strip() for s in (key.scopes or "").split(",")]:
            raise HTTPException(status_code=403, detail=f"This API key does not have the {scope} permission")
        hotel = await session.get(Hotel, key.hotel_id)
        if not hotel or not hotel.is_active:
            raise denied
        assert_hotel_not_paused(hotel)
        await session.execute(
            update(APIKey).where(APIKey.id == key.id)
            .values(request_count=APIKey.request_count + 1, last_used_at=now, last_ip=get_real_ip(request))
        )
        await session.commit()
        await session.refresh(hotel)
        return hotel

    return _dep


@router.get("/rooms", response_model=List[Dict[str, Any]])
@limiter.limit("60/minute")
async def partner_rooms(
    request: Request, session: DbSession, hotel: Hotel = Depends(api_key_hotel("read:rooms")),
):
    """The hotel's active room types."""
    rooms = (await session.execute(
        select(RoomType).where(RoomType.hotel_id == hotel.id, RoomType.is_active == True)  # noqa: E712
        .order_by(RoomType.name, RoomType.id)
    )).scalars().all()
    return [{
        "id": r.id, "name": r.name, "description": r.description,
        "base_occupancy": r.base_occupancy, "max_occupancy": r.max_occupancy,
        "max_children": r.max_children, "bed_type": r.bed_type, "base_price": r.base_price,
        "photos": [p.get("url") for p in (r.photos or []) if p.get("url")],
    } for r in rooms]


@router.get("/availability", response_model=List[Dict[str, Any]])
@limiter.limit("60/minute")
async def partner_availability(
    request: Request, session: DbSession,
    check_in: date = Query(...), check_out: date = Query(...),
    adults: int = Query(2, ge=1, le=20), children: int = Query(0, ge=0, le=20),
    hotel: Hotel = Depends(api_key_hotel("read:availability")),
):
    """Rooms free for the whole stay, with the same prices guests see."""
    if not 0 < (check_out - check_in).days <= MAX_NIGHTS:
        raise HTTPException(status_code=422, detail=f"check_out must be 1 to {MAX_NIGHTS} nights after check_in")
    # __wrapped__ skips the guest page's own rate limit; this route has its own.
    found = await search_public_rooms.__wrapped__(
        request=request, hotel_identifier=hotel.id, session=session,
        check_in=check_in, check_out=check_out, guests=adults + children,
        adults=adults, children=children, rooms_count=1, promo_code=None,
    )
    currency = (hotel.settings or {}).get("currency") or "INR"
    result = []
    for item in found:
        room = item if isinstance(item, dict) else item.model_dump(mode="json")
        result.append({
            "room_type_id": room["id"], "name": room["name"],
            "available_rooms": room["available_rooms"], "currency": currency,
            "rates": [{
                "rate_plan_id": o["id"], "name": o["name"],
                "price_per_night": o["price_per_night"], "total_price": o["total_price"],
            } for o in room.get("rate_options") or []],
        })
    return result
