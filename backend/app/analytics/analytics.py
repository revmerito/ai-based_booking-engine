"""
Analytics API — visitor tracking + hotelier analytics dashboard.

Public tracking endpoints (called by the booking widget, no auth):
    POST /analytics/track/start    -> create a session
    POST /analytics/track/ping     -> heartbeat / time-on-site
    POST /analytics/track/event    -> record a funnel event

Authenticated, hotel-scoped reporting:
    GET  /analytics/dashboard                 -> consolidated KPIs
    GET  /analytics/dashboard/{overview|revenue|traffic|ai|cancellations|kpis}
    GET  /analytics/live/{active|feed}        -> real-time visitors

Everything is tenant-scoped by current_user.hotel_id. Tracking writes are bound
to the hotel that owns the resolved session, never to a client-supplied hotel_id
beyond the initial (existence-checked) session start.
"""
import json
import re
from collections import defaultdict
from datetime import date, datetime, timedelta
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from sqlmodel import and_, func, or_, select

from app.core.auth.deps import CurrentUser, DbSession, require_hotel_role
from app.core.cache.cache import cache_response
from app.core.utils.geo import resolve_geo
from app.core.utils.limiter import limiter
from app.core.utils.occupancy import average_pct, occupancy_pct
from app.core.utils.time import hotel_zone, local_date, midnight_utc, to_local, utc_iso, utcnow
from app.bookings.booking import Booking, BookingStatus, BookingSource
from app.rooms.room import RoomType
from app.brand_console.hotel import Hotel
from app.brand_console.lead import Lead
from app.analytics.models import (
    AnalyticsSession,
    AnalyticsEvent,
    ReportShareLink,
    SessionStartRequest,
    SessionPingRequest,
    EventTrackRequest,
    ShareLinkCreate,
)

router = APIRouter(prefix="/analytics", tags=["Analytics"])

# Bookings that count as "real" for revenue/occupancy. PENDING is included
# because a pending booking already holds inventory (the availability check in
# the booking-create path counts PENDING), so it represents committed activity
# and booked revenue. Only CANCELLED / CANCEL_REQUESTED are excluded.
_ACTIVE_STATUSES = [
    BookingStatus.PENDING,
    BookingStatus.CONFIRMED,
    BookingStatus.CHECKED_IN,
    BookingStatus.CHECKED_OUT,
]
# Channels that pay no commission, so a booking through them saves it.
_COMMISSION_FREE = {"Direct", "AI Agent"}
_OTA_COMMISSION = 0.15
# The steps the booking pages report. Anything else sent to the public tracker is dropped.
_EVENT_TYPES = {"page_view", "room_view", "checkout_started", "booking_complete", "session_end"}
_CRAWLER = re.compile(r"(?<!cu)bot\b|crawler|spider|headless|lighthouse", re.I)  # not CUBOT phones
# A visitor is "live" if their session started within this window and hasn't ended.
_LIVE_WINDOW = timedelta(minutes=5)

# Acquisition-channel grouping for the report's channel mix. Staybooker has no
# automated OTA (channel-manager) sync yet, but a hotelier can already TAG a
# manually-entered booking with an OTA source, so those bucket under "OTA"
# today. When real OTA integration ships, per-channel commission rates plug in
# below and NRevPAR (= RevPAR − commission) drops into the report unchanged.
_OTA_SOURCES = {
    BookingSource.BOOKING_COM, BookingSource.AGODA, BookingSource.AIRBNB,
    BookingSource.GOIBIBO, BookingSource.MAKEMYTRIP,
}
# TODO(OTA): when channel-manager sync is added, populate commission rates here
# (e.g. {BookingSource.BOOKING_COM: 0.15, BookingSource.MAKEMYTRIP: 0.18}) and
# compute net revenue / NRevPAR per channel from them.
_OTA_COMMISSION_RATES: dict = {}  # intentionally empty until OTA integration ships

# ISO-3166-1 alpha-2 lookup for countries whose first two letters don't match
# (e.g. "United States" → "us", not "un"). Falls back to k[:2].lower() for any
# country not listed here — covers the long tail without a third-party dep.
_COUNTRY_ISO2 = {
    "Afghanistan": "af", "Albania": "al", "Algeria": "dz", "Argentina": "ar",
    "Australia": "au", "Austria": "at", "Bangladesh": "bd", "Belgium": "be",
    "Brazil": "br", "Canada": "ca", "Chile": "cl", "China": "cn",
    "Colombia": "co", "Czech Republic": "cz", "Denmark": "dk", "Egypt": "eg",
    "Finland": "fi", "France": "fr", "Germany": "de", "Greece": "gr",
    "Hong Kong": "hk", "Hungary": "hu", "India": "in", "Indonesia": "id",
    "Iran": "ir", "Iraq": "iq", "Ireland": "ie", "Israel": "il",
    "Italy": "it", "Japan": "jp", "Jordan": "jo", "Kenya": "ke",
    "Malaysia": "my", "Mexico": "mx", "Morocco": "ma", "Myanmar": "mm",
    "Nepal": "np", "Netherlands": "nl", "New Zealand": "nz", "Nigeria": "ng",
    "Norway": "no", "Pakistan": "pk", "Peru": "pe", "Philippines": "ph",
    "Poland": "pl", "Portugal": "pt", "Romania": "ro", "Russia": "ru",
    "Saudi Arabia": "sa", "Singapore": "sg", "South Africa": "za",
    "South Korea": "kr", "Spain": "es", "Sri Lanka": "lk", "Sweden": "se",
    "Switzerland": "ch", "Taiwan": "tw", "Thailand": "th", "Turkey": "tr",
    "Ukraine": "ua", "United Arab Emirates": "ae", "United Kingdom": "gb",
    "United States": "us", "Vietnam": "vn",
}


def _channel_category(source) -> str:
    """Bucket a BookingSource into a report channel. Direct is the default so an
    unset/unknown source never disappears from the mix."""
    if source == BookingSource.AI_AGENT:
        return "AI Agent"
    if source in _OTA_SOURCES:
        return "OTA"
    if source in (BookingSource.TRAVEL_AGENT, BookingSource.CORPORATE):
        return "Offline / Agent"
    return "Direct"


def _parse_device(user_agent: Optional[str]) -> tuple[str, str]:
    """Cheap UA sniff — good enough for device/browser breakdowns without a
    heavyweight parser dependency."""
    ua = (user_agent or "").lower()
    # Tablets first: iPads also say "Mobile", and Android tablets are the ones that don't.
    if "ipad" in ua or "tablet" in ua or ("android" in ua and "mobile" not in ua):
        device = "tablet"
    elif any(t in ua for t in ("mobile", "iphone", "android", "ipod")):
        device = "mobile"
    else:
        device = "desktop"
    if "edg" in ua:
        browser = "Edge"
    elif "chrome" in ua or "crios" in ua:
        browser = "Chrome"
    elif "firefox" in ua or "fxios" in ua:
        browser = "Firefox"
    elif "safari" in ua:
        browser = "Safari"
    else:
        browser = "Other"
    return device, browser


def _build_occupied_per_date(bookings, start_date: date, end_date: date) -> dict:
    """Single-pass occupancy aggregation (rooms occupied per calendar day)."""
    occupied: dict[date, int] = defaultdict(int)
    for b in bookings:
        cur = max(b.check_in, start_date)
        stop = min(b.check_out, end_date + timedelta(days=1))
        rooms_count = len(b.rooms) if b.rooms else 1
        while cur < stop:
            occupied[cur] += rooms_count
            cur += timedelta(days=1)
    return occupied


def _money(value) -> float:
    """Room lines are free-form JSON: a missing or broken price counts as 0."""
    try:
        return float(value or 0)
    except (TypeError, ValueError):
        return 0.0


# ─────────────────────────────── Public tracking ────────────────────────────


@router.post("/track/start")
@limiter.limit("60/minute")
async def track_start(
    request: Request,
    data: SessionStartRequest,
    session: DbSession,
    hotel_id: str = Query(..., min_length=1, max_length=64),
):
    """Start a visitor session for a hotel. Public — called by the widget."""
    hotel = await session.get(Hotel, hotel_id)
    if not hotel:
        # 404 (not 401/500) — the widget may be embedded with a stale id.
        raise HTTPException(status_code=404, detail="Hotel not found")

    if _CRAWLER.search(data.user_agent or ""):
        return {"session_id": None}  # the tracker stays silent without a session

    device, browser = _parse_device(data.user_agent)
    geo = resolve_geo(request)
    obj = AnalyticsSession(
        hotel_id=hotel_id,
        user_agent=data.user_agent,
        device_type=device,
        browser=browser,
        city=geo["city"],
        region=geo["region"],
        country=geo["country"],
        referrer=data.referrer,
    )
    session.add(obj)
    # Record the initial page_view event if a page_url was supplied.
    await session.flush()
    if data.page_url:
        session.add(AnalyticsEvent(
            session_id=obj.id, event_type="page_view", page_url=data.page_url,
        ))
    await session.commit()
    return {"session_id": obj.id}


@router.post("/track/ping")
@limiter.limit("120/minute")
async def track_ping(
    request: Request,
    data: SessionPingRequest,
    session: DbSession,
):
    """Heartbeat — accumulates time-on-site. Unknown sessions are ignored (not
    an error) so a stale browser tab can't generate 4xx noise."""
    obj = await session.get(AnalyticsSession, data.session_id)
    if not obj:
        return {"status": "ignored"}
    inc = max(0, min(int(data.time_spent_seconds or 0), 3600))  # clamp per-ping
    obj.time_spent_seconds = (obj.time_spent_seconds or 0) + inc
    # Every ping is a sign of life — advance ended_at so the live-visitor query
    # (started recently AND ended_at IS NULL) and time-on-site stay accurate.
    obj.ended_at = utcnow()
    session.add(obj)
    await session.commit()
    return {"status": "ok"}


async def _claim_booking(session, visit: AnalyticsSession, metadata_json: Optional[str]) -> None:
    """Mark the visit as converted, if it names a real booking of this hotel that
    no other visit has claimed. The endpoint is public, so its word isn't enough."""
    try:
        ref = json.loads(metadata_json or "null")["booking"]
    except (ValueError, TypeError, KeyError):
        return
    if not isinstance(ref, str) or visit.has_booked:
        return
    booking_id = (await session.execute(
        select(Booking.id).where(Booking.hotel_id == visit.hotel_id, Booking.booking_number == ref)
    )).scalar_one_or_none()
    if not booking_id:
        return
    claimed = (await session.execute(
        select(AnalyticsSession.id).where(
            AnalyticsSession.hotel_id == visit.hotel_id, AnalyticsSession.booking_id == booking_id,
        ).limit(1)
    )).first()
    if not claimed:
        visit.has_booked = True
        visit.booking_id = booking_id
        session.add(visit)


@router.post("/track/event")
@limiter.limit("120/minute")
async def track_event(
    request: Request,
    data: EventTrackRequest,
    session: DbSession,
):
    """Record a funnel event against an existing session."""
    obj = await session.get(AnalyticsSession, data.session_id)
    if not obj or data.event_type not in _EVENT_TYPES:
        return {"status": "ignored"}

    session.add(AnalyticsEvent(
        session_id=obj.id,
        event_type=data.event_type,
        page_url=data.page_url,
        room_type_id=data.room_type_id,
        time_spent_seconds=max(0, min(data.time_spent_seconds or 0, 3600)),
        metadata_json=data.metadata_json,
    ))
    if data.event_type == "booking_complete":
        await _claim_booking(session, obj, data.metadata_json)
    # A page-unload beacon closes the session so time-on-site and the live count
    # settle the moment the visitor actually leaves.
    elif data.event_type == "session_end":
        obj.ended_at = utcnow()
        session.add(obj)
    await session.commit()
    return {"status": "ok"}


# ─────────────────────────── Dashboard computation ──────────────────────────


async def _compute_dashboard(session, hotel_id: str, days: int) -> dict:
    """All dashboard metrics in one place; sub-endpoints return slices of this.

    Every day here is a day on the hotel's own clock, and the window is exactly
    ``days`` days ending today. Two kinds of number:
      * activity (bookings, revenue, ADR, channels, cancellations): bookings
        *placed* in the window, whenever the stay is;
      * occupancy and RevPAR: the nights that fall inside the window.
    """
    hotel = await session.get(Hotel, hotel_id)
    settings = (hotel.settings if hotel else None) or {}
    zone = hotel_zone(settings)
    end_date = local_date(utcnow(), zone)
    start_date = end_date - timedelta(days=days - 1)
    yesterday = end_date - timedelta(days=1)
    start_dt = midnight_utc(start_date, zone)
    prev_end = start_date - timedelta(days=1)  # the same number of days just before, to compare with
    prev_start = start_date - timedelta(days=days)
    prev_dt = midnight_utc(prev_start, zone)

    # --- Visitor sessions (only the columns used: a busy hotel has thousands) ---
    sessions = (await session.execute(
        select(
            AnalyticsSession.id, AnalyticsSession.started_at, AnalyticsSession.device_type,
            AnalyticsSession.country, AnalyticsSession.city, AnalyticsSession.has_booked,
        ).where(
            AnalyticsSession.hotel_id == hotel_id,
            AnalyticsSession.started_at >= start_dt,
        )
    )).all()
    total_visitors = len(sessions)
    converted_sessions = sum(1 for s in sessions if s.has_booked)
    conversion_rate = round((converted_sessions / total_visitors) * 100, 2) if total_visitors else 0.0

    device_counts: dict[str, int] = defaultdict(int)
    geo_counts: dict[str, int] = defaultdict(int)
    city_counts: dict[str, int] = defaultdict(int)
    sessions_by_date: dict[date, int] = defaultdict(int)
    heat_counts: dict[tuple[int, int], int] = defaultdict(int)
    for s in sessions:
        seen = to_local(s.started_at, zone)
        device_counts[s.device_type or "unknown"] += 1
        geo_counts[s.country or "Unknown"] += 1
        city_counts[s.city or s.country or "Unknown"] += 1
        sessions_by_date[seen.date()] += 1
        heat_counts[(seen.weekday(), seen.hour)] += 1

    # --- Funnel ---
    # Visitors per stage, not events: someone who opens three rooms is one visitor
    # at "Room Views". Whoever reached a later stage passed the earlier ones too
    # (a link straight to checkout skips the room page), so it only ever narrows.
    stage_rows = (await session.execute(
        select(AnalyticsEvent.event_type, AnalyticsEvent.session_id)
        .join(AnalyticsSession, AnalyticsSession.id == AnalyticsEvent.session_id)
        .where(
            AnalyticsSession.hotel_id == hotel_id,
            AnalyticsSession.started_at >= start_dt,
            AnalyticsEvent.event_type.in_(["room_view", "checkout_started"]),
        ).distinct()
    )).all()
    booked = {s.id for s in sessions if s.has_booked}
    checkout = booked | {sid for kind, sid in stage_rows if kind == "checkout_started"}
    viewed = checkout | {sid for kind, sid in stage_rows if kind == "room_view"}
    funnel_data = [
        {"stage": "Visitors", "count": total_visitors},
        {"stage": "Room Views", "count": len(viewed)},
        {"stage": "Checkout", "count": len(checkout)},
        {"stage": "Booked", "count": len(booked)},
    ]

    funnel_dropoffs = []
    for i in range(1, len(funnel_data)):
        prev = funnel_data[i-1]["count"]
        curr = funnel_data[i]["count"]
        drop = prev - curr
        drop_pct = round((drop / prev) * 100, 1) if prev else 0.0
        funnel_dropoffs.append({
            "stage": f"{funnel_data[i-1]['stage']} to {funnel_data[i]['stage']}",
            "drop_percentage": drop_pct
        })

    prev_visitors = (await session.execute(
        select(func.count()).select_from(AnalyticsSession).where(
            AnalyticsSession.hotel_id == hotel_id,
            AnalyticsSession.started_at >= prev_dt,
            AnalyticsSession.started_at < start_dt,
        )
    )).scalar() or 0

    # --- Bookings: placed or staying in either window, or staying in the coming week ---
    rows = (await session.execute(
        select(Booking).where(
            Booking.hotel_id == hotel_id,
            Booking.status.in_([*_ACTIVE_STATUSES, BookingStatus.CANCELLED]),
            or_(
                and_(Booking.check_out > prev_start, Booking.check_in < end_date + timedelta(days=7)),
                Booking.created_at >= prev_dt,
            ),
        )
    )).scalars().all()
    active = [b for b in rows if b.status != BookingStatus.CANCELLED]
    booked_on = {b.id: local_date(b.created_at, zone) for b in rows}
    bookings = [b for b in active if booked_on[b.id] >= start_date]
    # A hold that ran out before payment was never a booking the guest cancelled.
    cancelled = [
        b for b in rows
        if b.status == BookingStatus.CANCELLED and b.refund_status != "expired" and booked_on[b.id] >= start_date
    ]

    prev_bookings = [b for b in active if prev_start <= booked_on[b.id] <= prev_end]

    cancellations_count = len(cancelled)
    lost_revenue = float(sum(b.total_amount for b in cancelled))
    cancellation_fees_collected = float(sum(b.cancellation_fee for b in cancelled))
    cancellations_by_date: dict[date, int] = defaultdict(int)
    for b in cancelled:  # no cancelled-on column: the last change is the cancellation
        on = local_date(b.updated_at, zone)
        cancellations_by_date[min(max(on, booked_on[b.id]), end_date)] += 1

    revenue_total = float(sum(b.total_amount for b in bookings))
    ai_bookings = [b for b in bookings if b.source == BookingSource.AI_AGENT]
    ai_assisted_bookings = len(ai_bookings)
    ai_revenue = float(sum(b.total_amount for b in ai_bookings))

    inventory = (await session.execute(
        select(func.sum(RoomType.total_inventory)).where(
            RoomType.hotel_id == hotel_id, RoomType.is_active == True,  # noqa: E712
        )
    )).scalar() or 0

    occupied_map = _build_occupied_per_date(active, start_date, end_date)
    # Average rate over every night these bookings sold, stayed yet or not.
    nights_sold = sum(
        max((b.check_out - b.check_in).days, 1) * (len(b.rooms) if b.rooms else 1) for b in bookings
    )
    stayed_revenue = 0.0  # the part of the revenue that belongs to nights in the window
    for b in active:
        nights = max((b.check_out - b.check_in).days, 1)
        in_window = (min(b.check_out, end_date + timedelta(days=1)) - max(b.check_in, start_date)).days
        stayed_revenue += float(b.total_amount) * min(max(in_window, 0), nights) / nights
    avg_daily_rate = round(revenue_total / nights_sold, 2) if nights_sold else 0.0

    # --- Report headline counts + RevPAR + channel mix ---
    total_bookings = len(bookings)
    rooms_booked = sum((len(b.rooms) if b.rooms else 1) for b in bookings)

    # RevPAR = room revenue / total *available* room-nights (ADR × occupancy as a
    # single capacity figure). Available, not just sold, nights — so it reflects
    # how well the whole property is monetised. This is GROSS RevPAR; NRevPAR
    # (net of OTA commission) arrives with OTA integration — see _OTA_* above.
    available_room_nights = inventory * days
    rev_par = round(stayed_revenue / available_room_nights, 2) if available_room_nights else 0.0

    # Cancellation rate: cancelled / (active + cancelled) for the period.
    total_for_rate = total_bookings + cancellations_count
    cancellation_rate = round(cancellations_count / total_for_rate * 100, 1) if total_for_rate else 0.0

    # Channel mix — where bookings & revenue come from (Direct / AI / OTA / ...).
    channel_acc: dict[str, dict] = {}
    for b in bookings:
        cat = _channel_category(b.source)
        slot = channel_acc.setdefault(cat, {"channel": cat, "bookings": 0, "revenue": 0.0})
        slot["bookings"] += 1
        slot["revenue"] += float(b.total_amount)
    channel_mix = sorted(channel_acc.values(), key=lambda x: x["revenue"], reverse=True)

    # --- Per-room-type stats from booking JSON rooms array ---
    revenue_by_date: dict[date, float] = defaultdict(float)
    room_revenue: dict[str, float] = defaultdict(float)
    room_booking_counts: dict[str, dict] = {}
    promo_counts: dict[str, int] = defaultdict(int)
    booking_window_buckets: dict[str, int] = {
        "Same day": 0, "1-3 days": 0, "4-7 days": 0,
        "1-2 weeks": 0, "2-4 weeks": 0, "1-3 months": 0, "3+ months": 0,
    }
    for b in bookings:
        revenue_by_date[booked_on[b.id]] += float(b.total_amount)
        if b.promo_code:
            promo_counts[b.promo_code] += 1
        lead_days = (b.check_in - booked_on[b.id]).days
        if lead_days <= 0:
            booking_window_buckets["Same day"] += 1
        elif lead_days <= 3:
            booking_window_buckets["1-3 days"] += 1
        elif lead_days <= 7:
            booking_window_buckets["4-7 days"] += 1
        elif lead_days <= 14:
            booking_window_buckets["1-2 weeks"] += 1
        elif lead_days <= 30:
            booking_window_buckets["2-4 weeks"] += 1
        elif lead_days <= 90:
            booking_window_buckets["1-3 months"] += 1
        else:
            booking_window_buckets["3+ months"] += 1
        counted = set()  # two rooms of a type in one booking are one booking
        for room in (b.rooms or []):
            if not isinstance(room, dict):
                continue
            rt_id = room.get("room_type_id") or "unknown"
            room_revenue[rt_id] += _money(room.get("total_price"))
            slot = room_booking_counts.setdefault(
                rt_id, {"id": rt_id, "name": room.get("room_type_name") or "Unknown Room", "count": 0})
            if rt_id not in counted:
                counted.add(rt_id)
                slot["count"] += 1

    revenue_by_room_type = sorted(
        [{"name": room_booking_counts[rt]["name"], "value": round(rev, 2)} for rt, rev in room_revenue.items()],
        key=lambda x: x["value"], reverse=True,
    )
    most_booked_rooms = sorted(room_booking_counts.values(), key=lambda x: x["count"], reverse=True)[:10]
    promo_stats = sorted(
        [{"code": k, "bookings": v} for k, v in promo_counts.items()],
        key=lambda x: x["bookings"], reverse=True,
    )
    booking_window_data = [{"window": k, "count": v} for k, v in booking_window_buckets.items()]

    # --- Chart data: per-day revenue, occupancy, visitors, cancellations ---
    chart_data = []
    for i in range(days):
        d = start_date + timedelta(days=i)
        occ_rooms = occupied_map.get(d, 0)
        occ_pct = occupancy_pct(occ_rooms, inventory)
        chart_data.append({
            "date": d.isoformat(),
            "revenue": round(revenue_by_date.get(d, 0.0), 2),
            "occupancy": occ_pct,
            "visitors": sessions_by_date.get(d, 0),
            "cancellations": cancellations_by_date.get(d, 0),
        })
    occupancy_rate = average_pct(point["occupancy"] for point in chart_data)

    prev_occupied = _build_occupied_per_date(active, prev_start, prev_end)
    prev_occupancy = average_pct(
        occupancy_pct(prev_occupied.get(prev_start + timedelta(days=i), 0), inventory) for i in range(days)
    )

    # --- 7-day occupancy forecast: upcoming booked nights ---
    today = end_date
    forecast_occupied = _build_occupied_per_date(active, today, today + timedelta(days=6))
    occ_forecast = [
        {
            "date": (today + timedelta(days=i)).isoformat(),
            "rooms": forecast_occupied.get(today + timedelta(days=i), 0),
            "occupancy": occupancy_pct(forecast_occupied.get(today + timedelta(days=i), 0), inventory),
        }
        for i in range(7)
    ]

    # --- Leads / AI resolution (date-filtered) ---
    leads = (await session.execute(
        select(Lead).where(
            Lead.hotel_id == hotel_id,
            Lead.created_at >= start_dt,
        )
    )).scalars().all()
    total_leads = len(leads)
    converted_leads = sum(1 for l in leads if l.status == "converted")
    # Staff mark leads as converted by hand; a booking made through the AI is one too.
    converted_leads = min(total_leads, max(converted_leads, ai_assisted_bookings))
    ai_resolution_rate = round((converted_leads / total_leads) * 100, 2) if total_leads else 0.0
    room_pref_counts: dict[str, int] = defaultdict(int)
    for l in leads:
        if l.room_type_preference:
            room_pref_counts[l.room_type_preference] += 1
    popular_questions = sorted(
        [{"text": k, "value": v} for k, v in room_pref_counts.items()],
        key=lambda x: x["value"], reverse=True,
    )[:10]

    # --- Traffic heatmap: always exactly 7 days × 24 hours = 168 cells ---
    traffic_heatmap = [
        {"weekday": dow, "hour": hour, "visitors": heat_counts.get((dow, hour), 0)}
        for dow in range(7)
        for hour in range(24)
    ]

    # --- Pickup Stats ---
    today_bookings = sum(1 for b in active if booked_on[b.id] == end_date)
    yesterday_bookings = sum(1 for b in active if booked_on[b.id] == yesterday)
    pickup_stats = {
        "today": today_bookings,
        "yesterday": yesterday_bookings,
        "trend": "up" if today_bookings >= yesterday_bookings else "down"
    }

    return {
        "currency": settings.get("currency") or "INR",
        "total_rooms": int(inventory),
        "previous": {
            "revenue": float(sum(b.total_amount for b in prev_bookings)),
            "bookings": len(prev_bookings),
            "visitors": int(prev_visitors),
            "occupancy": prev_occupancy,
        },
        "total_visitors": total_visitors,
        "conversion_rate": conversion_rate,
        "revenue_total": revenue_total,
        "total_bookings": total_bookings,
        "rooms_booked": rooms_booked,
        "rev_par": rev_par,
        "channel_mix": channel_mix,
        "chart_data": chart_data,
        "funnel_data": funnel_data,
        "device_stats": [{"type": k, "count": v} for k, v in device_counts.items()],
        "occupancy_rate": occupancy_rate,
        "avg_daily_rate": avg_daily_rate,
        "ai_assisted_bookings": ai_assisted_bookings,
        "ai_revenue": ai_revenue,
        "occupancy_forecast": occ_forecast,
        "geo_stats": [
            {
                "country": k,
                "code": "" if k == "Unknown" else _COUNTRY_ISO2.get(k, k[:2].lower()),
                "visitors": v,
                "percentage": round((v / max(total_visitors, 1)) * 100),
            }
            for k, v in sorted(geo_counts.items(), key=lambda x: -x[1])
        ],
        "city_stats": sorted(
            ({"city": k, "visitors": v, "percentage": round((v / max(total_visitors, 1)) * 100)} for k, v in city_counts.items()),
            key=lambda x: x["visitors"], reverse=True,
        )[:20],
        "traffic_heatmap": traffic_heatmap,
        "ai_resolution_rate": ai_resolution_rate,
        "total_leads": total_leads,
        "cancellations_count": cancellations_count,
        "cancellation_rate": cancellation_rate,
        "lost_revenue": lost_revenue,
        "cancellation_fees_collected": cancellation_fees_collected,
        "commission_saved": round(_OTA_COMMISSION * sum(
            c["revenue"] for c in channel_mix if c["channel"] in _COMMISSION_FREE), 2),
        "revenue_by_room_type": revenue_by_room_type,
        "most_booked_rooms": most_booked_rooms,
        "promo_stats": promo_stats,
        "booking_window_data": booking_window_data,
        "popular_questions": popular_questions,
        "funnel_dropoffs": funnel_dropoffs,
        "pickup_stats": pickup_stats,
    }


@router.get("/dashboard")
@limiter.limit("60/minute")
@cache_response(expire=120, key_prefix="analytics_dashboard")
async def analytics_dashboard(
    request: Request,
    current_user: CurrentUser,
    session: DbSession,
    days: int = Query(default=30, ge=1, le=365),
):
    return await _compute_dashboard(session, current_user.hotel_id, days)


@router.get("/dashboard/overview")
@limiter.limit("60/minute")
@cache_response(expire=120, key_prefix="analytics_dashboard")
async def analytics_overview(
    request: Request, current_user: CurrentUser, session: DbSession,
    days: int = Query(default=30, ge=1, le=365),
):
    return await _compute_dashboard(session, current_user.hotel_id, days)


@router.get("/dashboard/revenue")
@limiter.limit("60/minute")
@cache_response(expire=120, key_prefix="analytics_dashboard")
async def analytics_revenue(
    request: Request, current_user: CurrentUser, session: DbSession,
    days: int = Query(default=30, ge=1, le=365),
):
    return await _compute_dashboard(session, current_user.hotel_id, days)


@router.get("/dashboard/traffic")
@limiter.limit("60/minute")
@cache_response(expire=120, key_prefix="analytics_dashboard")
async def analytics_traffic(
    request: Request, current_user: CurrentUser, session: DbSession,
    days: int = Query(default=30, ge=1, le=365),
):
    return await _compute_dashboard(session, current_user.hotel_id, days)


@router.get("/dashboard/ai")
@limiter.limit("60/minute")
@cache_response(expire=120, key_prefix="analytics_dashboard")
async def analytics_ai(
    request: Request, current_user: CurrentUser, session: DbSession,
    days: int = Query(default=30, ge=1, le=365),
):
    return await _compute_dashboard(session, current_user.hotel_id, days)


@router.get("/dashboard/cancellations")
@limiter.limit("60/minute")
@cache_response(expire=120, key_prefix="analytics_dashboard")
async def analytics_cancellations(
    request: Request, current_user: CurrentUser, session: DbSession,
    days: int = Query(default=30, ge=1, le=365),
):
    return await _compute_dashboard(session, current_user.hotel_id, days)


@router.get("/dashboard/kpis")
@limiter.limit("60/minute")
@cache_response(expire=120, key_prefix="analytics_dashboard")
async def analytics_kpis(
    request: Request, current_user: CurrentUser, session: DbSession,
    days: int = Query(default=30, ge=1, le=365),
):
    d = await _compute_dashboard(session, current_user.hotel_id, days)
    return {
        "total_visitors": d["total_visitors"],
        "revenue_total": d["revenue_total"],
        "occupancy_rate": d["occupancy_rate"],
        "conversion_rate": d["conversion_rate"],
        "ai_assisted_bookings": d["ai_assisted_bookings"],
        "avg_daily_rate": d["avg_daily_rate"],
        "rev_par": d["rev_par"],
        "total_bookings": d["total_bookings"],
    }


# ───────────────────────────────── Live ─────────────────────────────────────


@router.get("/live/active")
@limiter.limit("120/minute")
async def live_active_visitors(
    request: Request, current_user: CurrentUser, session: DbSession,
):
    """Count of visitors seen within the live window (last activity, GA-style).

    ``ended_at`` is refreshed on every ping, so COALESCE(ended_at, started_at)
    is the visitor's last-seen time. A long session that keeps pinging stays
    "live"; one that went quiet >5 min ago drops off — both of which the old
    ``ended_at IS NULL`` check got wrong."""
    cutoff = utcnow() - _LIVE_WINDOW
    last_seen = func.coalesce(AnalyticsSession.ended_at, AnalyticsSession.started_at)
    count = (await session.execute(
        select(func.count()).select_from(AnalyticsSession).where(
            AnalyticsSession.hotel_id == current_user.hotel_id,
            last_seen >= cutoff,
        )
    )).scalar() or 0
    return {"active_visitors": int(count)}


@router.get("/live/feed")
@limiter.limit("120/minute")
async def live_feed(
    request: Request, current_user: CurrentUser, session: DbSession,
    limit: int = Query(default=20, ge=1, le=100),
):
    """Most recent visitor sessions for this hotel (newest first)."""
    rows = (await session.execute(
        select(AnalyticsSession)
        .where(AnalyticsSession.hotel_id == current_user.hotel_id)
        .order_by(AnalyticsSession.started_at.desc())
        .limit(limit)
    )).scalars().all()
    return [
        {
            "session_id": s.id,
            "device_type": s.device_type,
            "browser": s.browser,
            "country": s.country,
            "city": s.city,
            "referrer": s.referrer,
            "has_booked": s.has_booked,
            "started_at": utc_iso(s.started_at),
            "time_spent_seconds": s.time_spent_seconds,
        }
        for s in rows
    ]


# ──────────────────────── Shareable report links ────────────────────────────
# Hotelier mints a public, no-login link to the analytics report (PowerBI-style
# "publish to web"). Management is OWNER/MANAGER only; the public read side lives
# in app/analytics/public_report.py and is the only place these tokens resolve.


def _serialize_link(link: ReportShareLink) -> dict:
    return {
        "id": link.id,
        "token": link.token,
        "label": link.label,
        "days": link.days,
        "created_at": utc_iso(link.created_at),
        "expires_at": utc_iso(link.expires_at),
        "is_revoked": link.is_revoked,
        "is_active": (not link.is_revoked) and (link.expires_at is None or link.expires_at > utcnow()),
        "view_count": link.view_count,
        "last_viewed_at": utc_iso(link.last_viewed_at),
    }


@router.post("/share", dependencies=[Depends(require_hotel_role("OWNER", "MANAGER"))])
@limiter.limit("20/minute")
async def create_share_link(
    request: Request,
    data: ShareLinkCreate,
    current_user: CurrentUser,
    session: DbSession,
):
    """Mint a public share link for this hotel's report. OWNER/MANAGER only."""
    days = max(1, min(int(data.days or 30), 365))
    expires_at = None
    if data.expires_in_days is not None:
        ttl = max(1, min(int(data.expires_in_days), 365))
        expires_at = utcnow() + timedelta(days=ttl)

    link = ReportShareLink(
        hotel_id=current_user.hotel_id,
        label=(data.label or None),
        days=days,
        created_by=current_user.id,
        expires_at=expires_at,
    )
    session.add(link)
    await session.commit()
    await session.refresh(link)
    return _serialize_link(link)


@router.get("/share")
@limiter.limit("60/minute")
async def list_share_links(
    request: Request,
    current_user: CurrentUser,
    session: DbSession,
    limit: int = Query(default=50, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
):
    """List this hotel's share links (newest first). Tenant-scoped."""
    rows = (await session.execute(
        select(ReportShareLink)
        .where(ReportShareLink.hotel_id == current_user.hotel_id)
        .order_by(ReportShareLink.created_at.desc())
        .limit(limit).offset(offset)
    )).scalars().all()
    return [_serialize_link(r) for r in rows]


@router.delete("/share/{link_id}", dependencies=[Depends(require_hotel_role("OWNER", "MANAGER"))])
@limiter.limit("30/minute")
async def revoke_share_link(
    request: Request,
    link_id: str,
    current_user: CurrentUser,
    session: DbSession,
):
    """Revoke a share link. Idempotent. Tenant-scoped — a hotel can only revoke
    its own links (IDOR guard)."""
    link = await session.get(ReportShareLink, link_id)
    if not link or link.hotel_id != current_user.hotel_id:
        raise HTTPException(status_code=404, detail="Share link not found")
    link.is_revoked = True
    session.add(link)
    await session.commit()
    return {"status": "revoked", "id": link.id}
