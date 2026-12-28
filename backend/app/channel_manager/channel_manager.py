"""
Channel manager endpoints. Hoteliers do everything from the Staybooker
dashboard; the gateway account, key and IDs stay on the server. The client can
never supply a gateway property ID — one platform key can reach every hotel, so
accepting an ID would let one hotel open another's channels.

Requests only record what should happen; worker.py talks to the gateway.
"""
import asyncio
import json
import logging
import secrets
from datetime import datetime, timedelta
from typing import List, Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Response
from sqlalchemy import delete, func
from sqlalchemy.exc import IntegrityError
from sqlmodel import select

from app.bookings.booking import Booking, Guest
from app.bookings.links import UserHotelLink
from app.brand_console.hotel import Hotel
from app.channel_manager import channex, sync, worker
from app.channel_manager.channel_manager_model import (
    ChannelAriState, ChannelBooking, ChannelLog, ChannelLogRead, ChannelManagerSettings,
    ChannelOutbox, ChannelRoomMapping, ChannelsSessionCreate, ChannelStatusRead,
    ChannelsRead, ConnectedChannelRead, MappingRead, OtaBookingRead, PreferencesUpdate, PropertyStatusRead,
)
from app.core.auth.deps import CurrentUser, DbSession, require_hotel_role
from app.core.utils.config import get_settings as get_app_settings
from app.rate_plans.rates_model import RatePlan
from app.rooms.room import RoomType

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/channel-manager", tags=["Channel Manager"])

OWNER_ONLY = [Depends(require_hotel_role("OWNER"))]
FULL_SYNC_GAP = timedelta(hours=24)  # the gateway's limit for resending everything


async def _get_settings(session, hotel_id: str) -> Optional[ChannelManagerSettings]:
    return (await session.execute(
        select(ChannelManagerSettings).where(ChannelManagerSettings.hotel_id == hotel_id)
    )).scalar_one_or_none()


def _is_connected(settings) -> bool:
    """Only trust rows our own provisioning created for the current gateway."""
    return bool(settings and settings.is_connected and settings.provider == channex.environment_tag())


async def _require_connected(session, hotel_id: str) -> ChannelManagerSettings:
    settings = await _get_settings(session, hotel_id)
    if not _is_connected(settings):
        raise HTTPException(409, "Channel manager is not enabled")
    return settings


def _state(settings) -> str:
    if not _is_connected(settings):
        return "off"
    if settings.last_error:
        return "error"
    if not settings.last_synced_at:
        return "setting_up"
    return "paused" if settings.sales_paused else "live"


async def _status(session, hotel_id: str) -> ChannelStatusRead:
    settings = await _get_settings(session, hotel_id)
    connected = _is_connected(settings)
    hotel = await session.get(Hotel, hotel_id)

    async def count(query) -> int:
        return (await session.execute(query)).scalar_one()

    mapping_filter = (
        ChannelRoomMapping.hotel_id == hotel_id, ChannelRoomMapping.channel_name == channex.environment_tag(),
    )
    pending = connected and await count(
        select(func.count()).select_from(ChannelOutbox).where(ChannelOutbox.hotel_id == hotel_id))
    return ChannelStatusRead(
        available=channex.is_configured(),
        state=_state(settings),
        syncing=bool(connected and (pending or not settings.last_synced_at)),
        last_synced_at=settings.last_synced_at if connected else None,
        last_error=settings.last_error if connected else None,
        sales_paused=bool(connected and settings.sales_paused),
        add_tax=bool(connected and settings.add_tax),
        tax_is_exclusive=((hotel.settings or {}).get("room_tax_type", "exclusive") != "inclusive"),
        rooms=await count(select(func.count(func.distinct(ChannelRoomMapping.local_room_id))).where(*mapping_filter)),
        rate_plans=await count(select(func.count(ChannelRoomMapping.id)).where(*mapping_filter)),
        ota_bookings=await count(select(func.count(ChannelBooking.id)).where(
            ChannelBooking.hotel_id == hotel_id,
            ChannelBooking.created_at >= datetime.utcnow() - timedelta(days=30))),
        needs_attention=await count(select(func.count(ChannelBooking.id)).where(
            ChannelBooking.hotel_id == hotel_id, ChannelBooking.attention != None)),  # noqa: E711
    )


@router.get("/status", response_model=ChannelStatusRead)
async def get_status(current_user: CurrentUser, session: DbSession):
    return await _status(session, current_user.hotel_id)


@router.get("/properties", response_model=List[PropertyStatusRead])
async def get_properties(current_user: CurrentUser, session: DbSession):
    """Channel manager state of every hotel the user can open."""
    hotels = (await session.execute(
        select(Hotel).join(UserHotelLink, UserHotelLink.hotel_id == Hotel.id)
        .where(UserHotelLink.user_id == current_user.id, UserHotelLink.is_active == True)  # noqa: E712
        .order_by(Hotel.name)
    )).scalars().all()
    ids = [h.id for h in hotels]
    settings = {s.hotel_id: s for s in (await session.execute(
        select(ChannelManagerSettings).where(ChannelManagerSettings.hotel_id.in_(ids))
    )).scalars().all()}
    attention = dict((await session.execute(
        select(ChannelBooking.hotel_id, func.count(ChannelBooking.id))
        .where(ChannelBooking.hotel_id.in_(ids), ChannelBooking.attention != None)  # noqa: E711
        .group_by(ChannelBooking.hotel_id)
    )).all())
    return [
        PropertyStatusRead(
            hotel_id=h.id, name=h.name, is_current=h.id == current_user.hotel_id,
            state=_state(settings.get(h.id)),
            last_synced_at=settings[h.id].last_synced_at if _is_connected(settings.get(h.id)) else None,
            needs_attention=attention.get(h.id, 0),
        )
        for h in hotels
    ]


@router.post("/enable", response_model=ChannelStatusRead, dependencies=OWNER_ONLY)
async def enable(current_user: CurrentUser, session: DbSession):
    """Turn the channel manager on; the worker then mirrors rooms, rates and calendar."""
    if not channex.is_configured():
        raise HTTPException(409, "The channel manager is not available yet. Please contact Staybooker support.")
    hotel_id = current_user.hotel_id
    settings = await _get_settings(session, hotel_id)
    if _is_connected(settings):
        return await _status(session, hotel_id)
    settings = settings or ChannelManagerSettings(hotel_id=hotel_id)
    if settings.provider != channex.environment_tag():
        # Never set up on this gateway: IDs typed in by hand or issued by
        # another gateway must not be reused.
        settings.provider, settings.provider_hotel_id = channex.environment_tag(), None
        settings.last_synced_at = settings.last_error = settings.retry_at = None
        await session.execute(delete(ChannelAriState).where(ChannelAriState.hotel_id == hotel_id))
        await session.execute(delete(ChannelOutbox).where(ChannelOutbox.hotel_id == hotel_id))
    settings.is_connected, settings.last_full_sync_at = True, datetime.utcnow()
    session.add(settings)
    try:
        await session.commit()
    except IntegrityError:  # a parallel request created it first
        await session.rollback()
    worker.wake()
    return await _status(session, hotel_id)


@router.post("/sync", response_model=ChannelStatusRead, dependencies=OWNER_ONLY)
async def sync_now(current_user: CurrentUser, session: DbSession):
    """Sync without waiting. Resends everything, but at most once a day."""
    settings = await _require_connected(session, current_user.hotel_id)
    now = datetime.utcnow()
    full = not settings.last_full_sync_at or settings.last_full_sync_at < now - FULL_SYNC_GAP
    if full:
        settings.last_full_sync_at = now
    settings.retry_at = None
    session.add(ChannelOutbox(hotel_id=current_user.hotel_id, resend={"all": True} if full else None))
    await session.commit()
    worker.wake(pull=True)
    return await _status(session, current_user.hotel_id)


@router.patch("/preferences", response_model=ChannelStatusRead, dependencies=OWNER_ONLY)
async def update_preferences(body: PreferencesUpdate, current_user: CurrentUser, session: DbSession):
    settings = await _require_connected(session, current_user.hotel_id)
    for field, value in body.model_dump(exclude_none=True).items():
        setattr(settings, field, value)
    session.add(ChannelOutbox(hotel_id=current_user.hotel_id))
    await session.commit()
    worker.wake()
    return await _status(session, current_user.hotel_id)


@router.get("/channels", response_model=ChannelsRead)
async def get_channels(current_user: CurrentUser, session: DbSession):
    """OTAs connected to this hotel, and popular ones it can add."""
    settings = await _get_settings(session, current_user.hotel_id)
    if not _is_connected(settings) or not settings.provider_hotel_id:
        return ChannelsRead(connected=[], popular=[])
    try:
        channels, popular = await asyncio.gather(
            channex.list_channels(settings.provider_hotel_id), channex.popular_channels())
    except channex.ChannexError as e:
        raise HTTPException(502, str(e))
    return ChannelsRead(popular=popular, connected=[
        ConnectedChannelRead(
            id=c["id"], name=c.get("title") or c.get("channel") or "Channel",
            channel=c.get("channel") or "", is_active=bool(c.get("is_active")),
        )
        for c in channels
    ])


@router.post("/channels-session", dependencies=OWNER_ONLY)
async def channels_session(
    current_user: CurrentUser, session: DbSession, body: Optional[ChannelsSessionCreate] = None,
):
    """Single-use URL for the embedded OTA connection screen."""
    settings = await _require_connected(session, current_user.hotel_id)
    if not settings.last_synced_at:
        # An OTA must never see rooms before their real prices and availability.
        raise HTTPException(409, "Your rooms are still being set up. Please try again in a minute.")
    try:
        # Internal ID, not the name or email: no personal data leaves Staybooker.
        url = await channex.channels_iframe_url(
            settings.provider_hotel_id, current_user.id, body.channel if body else None)
    except channex.ChannexError as e:
        raise HTTPException(502, str(e))
    return {"url": url}


@router.get("/bookings", response_model=List[OtaBookingRead])
async def get_ota_bookings(current_user: CurrentUser, session: DbSession):
    """Latest OTA reservations, the ones needing attention first."""
    rows = (await session.execute(
        select(ChannelBooking, Booking, Guest)
        .join(Booking, Booking.id == ChannelBooking.booking_id)
        .outerjoin(Guest, Guest.id == Booking.guest_id)
        .where(ChannelBooking.hotel_id == current_user.hotel_id)
        .order_by((ChannelBooking.attention == None).asc(), ChannelBooking.updated_at.desc())  # noqa: E711
        .limit(50)
    )).all()
    return [
        OtaBookingRead(
            id=link.id, booking_number=booking.booking_number, ota_name=link.ota_name,
            ota_reference=link.ota_reference,
            guest_name=f"{guest.first_name} {guest.last_name}".strip() if guest else "Guest",
            room_names=[r.get("room_type_name") or "Room" for r in booking.rooms or []],
            check_in=booking.check_in, check_out=booking.check_out, total_amount=booking.total_amount,
            status=booking.status.value, attention=link.attention, created_at=link.created_at,
        )
        for link, booking, guest in rows
    ]


@router.post("/bookings/{channel_booking_id}/resolve", status_code=204,
             dependencies=[Depends(require_hotel_role("OWNER", "MANAGER"))])
async def resolve_booking(channel_booking_id: str, current_user: CurrentUser, session: DbSession):
    """Staff dealt with the problem shown on this booking."""
    link = await session.get(ChannelBooking, channel_booking_id)
    if not link or link.hotel_id != current_user.hotel_id:
        raise HTTPException(404, "Booking not found")
    link.attention = None
    await session.commit()
    return Response(status_code=204)


@router.post("/webhook", include_in_schema=False)
async def booking_webhook(x_channel_secret: str = Header(default="")):
    """Gateway push: "a booking is waiting". The body is ignored; the booking
    itself is always read from the gateway's authenticated feed."""
    expected = get_app_settings().CHANNEX_WEBHOOK_SECRET
    if not expected or not secrets.compare_digest(x_channel_secret.encode(), expected.encode()):
        raise HTTPException(401, "Invalid signature")
    worker.wake(pull=True)
    return {"ok": True}


@router.get("/mappings", response_model=List[MappingRead])
async def get_mappings(current_user: CurrentUser, session: DbSession):
    """Rooms and rates currently listed on the gateway."""
    rows = (await session.execute(
        select(ChannelRoomMapping, RoomType, RatePlan.name)
        .join(RoomType, RoomType.id == ChannelRoomMapping.local_room_id)
        .outerjoin(RatePlan, RatePlan.id == ChannelRoomMapping.local_rate_plan_id)
        .where(
            ChannelRoomMapping.hotel_id == current_user.hotel_id,
            ChannelRoomMapping.channel_name == channex.environment_tag(),
        )
        .order_by(RoomType.name)
    )).all()
    plans = (await session.execute(
        select(RatePlan).where(RatePlan.hotel_id == current_user.hotel_id, RatePlan.is_active == True)  # noqa: E712
    )).scalars().all()
    return [
        MappingRead(
            id=m.id, room_name=room.name,
            rate_plan_name=plan_name or ("Deleted plan" if m.local_rate_plan_id else sync.STANDARD_RATE),
            is_open=m.local_rate_plan_id in {p.id if p else None for p in sync.sellable_plans(room, plans)}
            and room.is_active,
        )
        for m, room, plan_name in rows
    ]


@router.get("/logs", response_model=List[ChannelLogRead])
async def get_logs(current_user: CurrentUser, session: DbSession):
    """Get recent sync logs"""
    logs = (await session.execute(
        select(ChannelLog).where(ChannelLog.hotel_id == current_user.hotel_id)
        .order_by(ChannelLog.timestamp.desc()).limit(50)
    )).scalars().all()
    return [
        ChannelLogRead(
            **log.model_dump(exclude={"hotel_id", "details"}),
            references=json.loads(log.details) if (log.details or "").startswith("[") else [],
        ) for log in logs
    ]
