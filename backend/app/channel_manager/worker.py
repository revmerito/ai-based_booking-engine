"""
Channel manager worker: one per API process, started from main.py.

  * drains channel_outbox and sends each changed hotel's differences
  * imports OTA bookings — instantly when the webhook fires, else every minute

A per-hotel lease in the database keeps several processes from syncing the same
hotel at once, so any number of workers/replicas can run.
"""
import asyncio
import json
import logging
import time
from datetime import datetime, timedelta

from sqlalchemy import delete, or_, update
from sqlmodel import select

from app.brand_console.hotel import Hotel
from app.channel_manager import channex, importer, sync
from app.channel_manager.channel_manager_model import (
    ChannelLog, ChannelManagerSettings, ChannelOutbox,
)
from app.core.db.database import async_session
from app.core.utils.config import get_settings

logger = logging.getLogger(__name__)

TICK_SECONDS = 5
PULL_SECONDS = 60
# The gateway allows 10 updates a minute per property; edits made meanwhile are
# batched into the next one.
MIN_GAP = timedelta(seconds=8)
ROLL_FORWARD = timedelta(hours=24)  # opens the new last day, closes advance-purchase nights
MAX_BACKOFF = timedelta(minutes=15)

_wake = asyncio.Event()
_pull_requested = False


def wake(pull: bool = False) -> None:
    """Run the worker now instead of at its next tick."""
    global _pull_requested
    _pull_requested = _pull_requested or pull
    _wake.set()


async def sync_hotel(hotel_id: str) -> bool:
    """Bring one hotel's gateway data up to date. Returns False if another
    process holds the hotel or it is not due."""
    async with async_session() as session:
        now = datetime.utcnow()
        claimed = await session.execute(
            update(ChannelManagerSettings)
            .where(
                ChannelManagerSettings.hotel_id == hotel_id,
                ChannelManagerSettings.is_connected == True,  # noqa: E712
                ChannelManagerSettings.provider == channex.environment_tag(),
                or_(ChannelManagerSettings.lease_until == None,  # noqa: E711
                    ChannelManagerSettings.lease_until < now),
            )
            .values(lease_until=now + sync.LEASE)
            .execution_options(synchronize_session=False)
        )
        await session.commit()
        if claimed.rowcount != 1:
            return False

        # Exactly the events seen now: a change committed after this point keeps
        # its own row and triggers another pass.
        events = (await session.execute(
            select(ChannelOutbox.id, ChannelOutbox.resend).where(ChannelOutbox.hotel_id == hotel_id)
        )).all()
        settings = (await session.execute(
            select(ChannelManagerSettings).where(ChannelManagerSettings.hotel_id == hotel_id)
        )).scalar_one()
        first_time = settings.last_synced_at is None
        references: list = []  # what the gateway calls the updates we sent
        try:
            hotel = await session.get(Hotel, hotel_id)
            property_id = await sync.provision(session, hotel, settings)
            sent = await sync.push_changes(
                session, hotel, settings, property_id, [e.resend for e in events if e.resend], references)
        except Exception as e:
            await session.rollback()
            known = isinstance(e, channex.ChannexError)
            if not known:
                logger.exception("Channel sync failed for hotel %s", hotel_id)
            message = str(e) if known else "Unexpected sync error. Staybooker will retry automatically."
            await session.refresh(settings)
            settings.failures += 1
            settings.retry_at = datetime.utcnow() + min(
                timedelta(seconds=15 * 2 ** min(settings.failures, 10)), MAX_BACKOFF)
            if settings.last_error != message:  # log a lasting problem once
                session.add(ChannelLog(hotel_id=hotel_id, type="error", action="sync", message=message[:1000],
                                       details=json.dumps(references) if references else None))
            settings.last_error = message[:1000]
            settings.lease_until = None
            await session.commit()
            return True

        ids = [e.id for e in events]
        for i in range(0, len(ids), 500):
            await session.execute(delete(ChannelOutbox).where(ChannelOutbox.id.in_(ids[i:i + 500])))
        if first_time or settings.last_error or sent:
            session.add(ChannelLog(
                hotel_id=hotel_id, type="success", action="sync",
                message="Channel manager is live" if first_time else
                        f"{sent} update{'s' if sent > 1 else ''} sent to your channels" if sent else "Sync is working again",
                details=json.dumps(references) if references else None,
            ))
        settings.last_synced_at = datetime.utcnow()
        settings.last_error, settings.failures = None, 0
        settings.retry_at = settings.lease_until = None
        await session.commit()
        return True


async def due_hotels() -> list:
    now = datetime.utcnow()
    changed = select(ChannelOutbox.hotel_id).distinct()
    async with async_session() as session:
        return (await session.execute(
            select(ChannelManagerSettings.hotel_id).where(
                ChannelManagerSettings.is_connected == True,  # noqa: E712
                ChannelManagerSettings.provider == channex.environment_tag(),
                or_(ChannelManagerSettings.retry_at == None, ChannelManagerSettings.retry_at <= now),  # noqa: E711
                or_(
                    ChannelManagerSettings.last_synced_at == None,  # noqa: E711
                    ChannelManagerSettings.last_synced_at < now - ROLL_FORWARD,
                    (ChannelManagerSettings.last_synced_at < now - MIN_GAP)
                    & ChannelManagerSettings.hotel_id.in_(changed),
                ),
            )
        )).scalars().all()


async def run_once(pull: bool) -> None:
    if pull:
        await importer.pull_bookings(async_session)
    hotels = await due_hotels()
    # Few at a time: many hotels must not exhaust the database pool.
    limit = asyncio.Semaphore(3)

    async def one(hotel_id: str) -> None:
        async with limit:
            await sync_hotel(hotel_id)

    for result in await asyncio.gather(*(one(h) for h in hotels), return_exceptions=True):
        if isinstance(result, Exception):
            logger.error("Channel sync crashed", exc_info=result)


async def run_channel_worker() -> None:
    global _pull_requested
    settings = get_settings()
    if settings.CHANNEX_WEBHOOK_SECRET:
        try:
            await channex.ensure_webhook(
                f"{settings.API_URL.rstrip('/')}/api/v1/channel-manager/webhook", settings.CHANNEX_WEBHOOK_SECRET)
        except channex.ChannexError as e:
            logger.warning("Channel webhook registration failed, using the feed only: %s", e)
    last_pull = float("-inf")
    while True:
        _wake.clear()
        pull = _pull_requested or time.monotonic() - last_pull >= PULL_SECONDS
        _pull_requested = False
        if pull:
            last_pull = time.monotonic()
        try:
            await run_once(pull)
        except asyncio.CancelledError:
            raise
        except channex.ChannexError as e:
            logger.warning("Channel worker: %s", e)
        except Exception:
            logger.exception("Channel worker tick failed")
        try:
            await asyncio.wait_for(_wake.wait(), TICK_SECONDS)
        except asyncio.TimeoutError:
            pass
