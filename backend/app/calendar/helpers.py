"""
Shared helpers for availability: ownership guard and cache invalidation.
"""
import logging

from fastapi import HTTPException
from sqlmodel import select

from app.core.cache.redis_client import redis_client
from app.rooms.room import RoomType

logger = logging.getLogger(__name__)


async def _assert_room_type_owned(session, room_type_id: str, hotel_id: str) -> None:
    """TEN-05: ensure a room_type_id belongs to the caller's hotel before
    writing blocks/rates against it (prevents dangling cross-tenant refs)."""
    rt = (await session.execute(
        select(RoomType.id).where(
            RoomType.id == room_type_id,
            RoomType.hotel_id == hotel_id,
        )
    )).scalar_one_or_none()
    if not rt:
        raise HTTPException(status_code=404, detail="Room type not found")


def clear_availability_cache(hotel_id: str) -> None:
    """Bust all availability + dependent caches for a hotel after an inventory change."""
    try:
        redis_client.delete_pattern(f"availability:{hotel_id}:*")
        redis_client.delete_pattern(f"public:rooms:{hotel_id}:*")
        redis_client.delete_pattern(f"public:calendar:{hotel_id}:*")
        redis_client.delete_pattern(f"analytics_dashboard:{hotel_id}:*")
        redis_client.delete_pattern(f"dashboard_stats:{hotel_id}:*")
        redis_client.delete_pattern(f"dashboard_recent_bookings:{hotel_id}:*")
        redis_client.delete_pattern(f"bookings:{hotel_id}:*")
    except Exception as e:
        logger.error(f"Failed clearing availability cache for hotel {hotel_id}: {e}")
