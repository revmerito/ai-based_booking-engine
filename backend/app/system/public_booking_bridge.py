"""Deliver committed Go booking events to each Python PMS WebSocket worker.

Public reservation, pricing and payment execution stays in Go. This subscriber
only refreshes the authenticated dashboard; both services share PostgreSQL and
Redis. Each worker subscribes independently, so staff on every worker receive
updates. Messages contain no credentials and the channel must use private Redis.
"""
import asyncio
import json
import logging

from redis.asyncio import Redis

from app.system.ws import broadcast_to_hotel

logger = logging.getLogger(__name__)
CHANNEL = "staybooker:public-booking:events"
EVENT_TYPES = {
    "booking_created": "booking_created",
    "booking_confirmed": "booking_updated",
    "booking_cancelled": "booking_cancelled",
    "booking_expired": "booking_cancelled",
    "cancellation_requested": "booking_updated",
    "late_payment_review": "booking_updated",
}


async def deliver_public_booking_event(raw: str) -> None:
    """Validate the internal envelope before routing to a hotel's staff."""
    if len(raw) > 16_384:
        raise ValueError("Public booking event exceeds the size limit")
    event = json.loads(raw)
    if not isinstance(event, dict):
        raise ValueError("Invalid public booking event")
    hotel_id = event.get("hotel_id")
    event_type = EVENT_TYPES.get(event.get("type"))
    data = event.get("data")
    if (
        not isinstance(hotel_id, str)
        or not hotel_id
        or len(hotel_id) > 64
        or event_type is None
        or not isinstance(data, dict)
        or data.get("hotel_id") != hotel_id
    ):
        raise ValueError("Invalid public booking event envelope")
    await broadcast_to_hotel(hotel_id, event_type, data)


async def run_public_booking_bridge(redis_url: str) -> None:
    """Reconnect until cancelled; subscription lifetime follows app lifespan."""
    client = Redis.from_url(
        redis_url, decode_responses=True,
        socket_connect_timeout=5, health_check_interval=30,
    )
    try:
        while True:
            try:
                async with client.pubsub() as channel:
                    await channel.subscribe(CHANNEL)
                    async for message in channel.listen():
                        if message.get("type") != "message":
                            continue
                        try:
                            await deliver_public_booking_event(message["data"])
                        except (ValueError, TypeError, KeyError):
                            logger.warning("Rejected malformed Go booking event")
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("Public booking event bridge disconnected; retrying")
                await asyncio.sleep(2)
    finally:
        await client.aclose()
