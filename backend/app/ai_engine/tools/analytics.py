"""Figures the hotelier's assistant answers with.

Revenue, occupancy, ADR and RevPAR come from the Analytics page's own calculation,
so the assistant and the page can never give two different numbers.
"""
import json
from collections import defaultdict
from datetime import date, timedelta
from typing import Any, Dict, List

from sqlmodel import and_, func, or_, select

from app.analytics.analytics import _ACTIVE_STATUSES, _build_occupied_per_date, _compute_dashboard
from app.bookings.booking import Booking, BookingStatus, Guest
from app.core.utils.occupancy import occupancy_pct
from app.core.utils.time import midnight_utc
from app.rooms.room import RoomType


def _chart(d: dict) -> str:
    return f"\n[CHART_DATA]\n{json.dumps(d, default=str)}\n[/CHART_DATA]\n"


async def _report(session, hotel_id: str, days: int) -> Dict[str, Any]:
    return await _compute_dashboard(session, hotel_id, max(1, min(int(days or 30), 365)))


def _period(report: dict) -> str:
    chart = report["chart_data"]
    return f"{chart[0]['date']} to {chart[-1]['date']} ({len(chart)} days, same as the Analytics page)"


async def _inventory(session, hotel_id: str) -> int:
    return int((await session.execute(select(func.sum(RoomType.total_inventory)).where(
        RoomType.hotel_id == hotel_id, RoomType.is_active == True,  # noqa: E712
    ))).scalar() or 0)


async def logic_get_kpis(session, hotel_id: str, days: int = 30) -> str:
    r = await _report(session, hotel_id, days)
    before = r["previous"]
    return "\n".join([
        f"**Figures for {_period(r)}:**",
        f"- Revenue of bookings made in the period: ₹{r['revenue_total']:,.0f} (period before: ₹{before['revenue']:,.0f})",
        f"- Bookings made: {r['total_bookings']} (before: {before['bookings']}), rooms: {r['rooms_booked']}",
        f"- Occupancy of the nights in the period: {r['occupancy_rate']}% of {r['total_rooms']} rooms (before: {before['occupancy']}%)",
        f"- ADR: ₹{r['avg_daily_rate']:,.2f}",
        f"- RevPAR: ₹{r['rev_par']:,.2f}",
        f"- Cancelled: {r['cancellations_count']} ({r['cancellation_rate']}%), worth ₹{r['lost_revenue']:,.0f}",
        f"- Website visitors: {r['total_visitors']}, of whom {r['conversion_rate']}% booked",
        "Costs are not recorded, so profit is unknown.",
    ])


async def logic_get_period(session, hotel_id: str, zone, start: date, end: date) -> str:
    """Exact dates, past or future. Same rules as the Analytics page."""
    made_from, made_to = midnight_utc(start, zone), midnight_utc(end + timedelta(days=1), zone)
    rows = (await session.execute(select(Booking).where(
        Booking.hotel_id == hotel_id,
        Booking.status.in_(_ACTIVE_STATUSES),
        or_(
            and_(Booking.check_in <= end, Booking.check_out > start),
            and_(Booking.created_at >= made_from, Booking.created_at < made_to),
        ),
    ))).scalars().all()
    made = [b for b in rows if made_from <= b.created_at < made_to]
    days = (end - start).days + 1
    inventory = await _inventory(session, hotel_id)
    sold = sum(_build_occupied_per_date(rows, start, end).values())
    revenue, stays = 0.0, 0
    for b in rows:
        inside = (min(b.check_out, end + timedelta(days=1)) - max(b.check_in, start)).days
        if inside > 0:
            stays += 1
            revenue += float(b.total_amount) * inside / max((b.check_out - b.check_in).days, 1)
    return "\n".join([
        f"**{start} to {end} ({days} night(s)):**",
        f"- Stays: {stays} booking(s), {sold} room nights sold of {inventory * days}, occupancy {occupancy_pct(sold, inventory * days)}%",
        f"- Revenue of those nights: ₹{revenue:,.0f}",
        f"- ADR: ₹{revenue / sold if sold else 0:,.2f}, RevPAR: ₹{revenue / (inventory * days) if inventory else 0:,.2f}",
        f"- Bookings made on these dates, whenever the stay is: {len(made)}, worth ₹{sum(b.total_amount for b in made):,.0f}",
        "Pending bookings are counted, cancelled ones are not. Nights still to come can still sell.",
    ])


async def logic_get_revenue_trend(session, hotel_id: str, days: int = 30) -> str:
    r = await _report(session, hotel_id, days)
    data = [{"date": p["date"][-5:], "revenue": round(p["revenue"])} for p in r["chart_data"]]
    return f"**Revenue by the day the booking was made, {_period(r)}: ₹{r['revenue_total']:,.0f}**" + _chart({
        "type": "line",
        "title": f"Daily Revenue — Last {len(data)} Days",
        "data": data,
        "xKey": "date",
        "yKeys": [{"key": "revenue", "label": "Revenue (₹)", "color": "#d11026"}],
    })


async def logic_get_occupancy_trend(session, hotel_id: str, days: int = 30) -> str:
    r = await _report(session, hotel_id, days)
    if not r["total_rooms"]:
        return "No room inventory found."
    data = [{"date": p["date"][-5:], "occupancy": p["occupancy"]} for p in r["chart_data"]]
    return f"**Average occupancy, {_period(r)}: {r['occupancy_rate']}%**" + _chart({
        "type": "line",
        "title": f"Daily Occupancy % — Last {len(data)} Days",
        "data": data,
        "xKey": "date",
        "yKeys": [{"key": "occupancy", "label": "Occupancy %", "color": "#10B981"}],
    })


async def logic_get_booking_source_breakdown(session, hotel_id: str, days: int = 30) -> str:
    r = await _report(session, hotel_id, days)
    if not r["channel_mix"]:
        return f"No bookings were made in {_period(r)}."
    data = [{"source": c["channel"], "bookings": c["bookings"], "revenue": round(c["revenue"])} for c in r["channel_mix"]]
    return f"**Where bookings came from, {_period(r)}:**" + _chart({
        "type": "pie",
        "title": f"Booking Sources — Last {days} Days",
        "data": data,
        "xKey": "source",
        "yKeys": [{"key": "bookings", "label": "Bookings", "color": "#d11026"}],
    })


async def logic_get_room_performance(session, hotel_id: str, days: int = 30) -> str:
    r = await _report(session, hotel_id, days)
    if not r["revenue_by_room_type"]:
        return f"No bookings were made in {_period(r)}."
    # Both lists hold one entry per room type; names repeat only if two types share one.
    counts: Dict[str, int] = defaultdict(int)
    for room in r["most_booked_rooms"]:
        counts[room["name"]] += room["count"]
    data = [{"room": x["name"], "bookings": counts[x["name"]], "revenue": round(x["value"])} for x in r["revenue_by_room_type"]]
    return f"**Rooms booked, {_period(r)} (room price before tax and discount):**" + _chart({
        "type": "bar",
        "title": f"Room Performance — Last {days} Days",
        "data": data,
        "xKey": "room",
        "yKeys": [
            {"key": "revenue", "label": "Revenue (₹)", "color": "#d11026"},
            {"key": "bookings", "label": "Bookings", "color": "#10B981"},
        ],
    })


async def logic_get_revenue_forecast(session, hotel_id: str, today: date, forecast_days: int = 30) -> str:
    """Per night: what is already booked, or a usual night of that weekday if that is more."""
    days = max(1, min(int(forecast_days or 30), 180))
    weeks = 8
    history = today - timedelta(weeks=weeks)
    end = today + timedelta(days=days)
    bookings = (await session.execute(select(Booking).where(
        Booking.hotel_id == hotel_id,
        Booking.status.in_(_ACTIVE_STATUSES),
        Booking.check_in < end,
        Booking.check_out > history,
    ))).scalars().all()

    nightly: Dict[date, float] = defaultdict(float)
    for b in bookings:
        nights = max((b.check_out - b.check_in).days, 1)
        for i in range(nights):
            nightly[b.check_in + timedelta(days=i)] += float(b.total_amount) / nights
    # Every night counts, the empty ones too: one sale in 8 Fridays is not a sale each Friday.
    usual = [
        sum(nightly[history + timedelta(days=i)] for i in range(weeks * 7)
            if (history + timedelta(days=i)).weekday() == weekday) / weeks
        for weekday in range(7)
    ]
    data = []
    for i in range(days):
        night = today + timedelta(days=i)
        booked = round(nightly[night])
        data.append({"date": night.strftime("%m/%d"), "booked": booked,
                     "predicted": max(booked, round(usual[night.weekday()]))})
    on_books, expected = sum(d["booked"] for d in data), sum(d["predicted"] for d in data)
    if not expected:
        return f"Nothing is booked for the next {days} nights and there were no stays in the last {weeks} weeks: no forecast is possible."
    return (
        f"**Next {days} nights: ₹{on_books:,} already booked, ₹{expected:,} expected.**\n"
        f"Expected = what is booked, or the average for that weekday over the last {weeks} weeks if higher. "
        "It is a rough estimate and knows nothing of events or seasons."
    ) + _chart({
        "type": "bar",
        "title": f"Revenue Forecast — Next {days} Nights",
        "data": data,
        "xKey": "date",
        "yKeys": [
            {"key": "booked", "label": "Already booked (₹)", "color": "#10B981"},
            {"key": "predicted", "label": "Expected (₹)", "color": "#3B82F6"},
        ],
    })


async def logic_get_smart_alerts(session, hotel_id: str, today: date) -> str:
    alerts: List[str] = []
    open_bookings = (await session.execute(select(Booking).where(
        Booking.hotel_id == hotel_id,
        Booking.status.in_([BookingStatus.PENDING, BookingStatus.CONFIRMED, BookingStatus.CHECKED_IN]),
    ))).scalars().all()

    # 1. Occupancy of the next 7 nights
    inventory = await _inventory(session, hotel_id)
    if inventory:
        occupied = _build_occupied_per_date(open_bookings, today, today + timedelta(days=6))
        week = {today + timedelta(days=i): occupancy_pct(occupied.get(today + timedelta(days=i), 0), inventory) for i in range(7)}
        listed = lambda nights: ", ".join(f"{d:%a %d %b} {week[d]}%" for d in nights)  # noqa: E731
        low, high = [d for d in week if week[d] < 40], [d for d in week if week[d] >= 85]
        if low:
            alerts.append(f"🔴 **Low occupancy** (under 40%) on {len(low)} of the next 7 nights: {listed(low)}.")
        if high:
            alerts.append(f"🟢 **High demand** (85% or more) on {len(high)} of the next 7 nights: {listed(high)}.")

    # 2. Waiting for the hotel
    pending = [b for b in open_bookings if b.status == BookingStatus.PENDING]
    if pending:
        late = sum(1 for b in pending if b.check_in < today)
        alerts.append(f"⏳ **{len(pending)} pending booking(s)** wait for confirmation"
                      + (f", {late} of them with a check-in date already past." if late else "."))

    # 3. Money to collect
    unpaid = [b for b in open_bookings if b.status != BookingStatus.PENDING and (b.paid_amount or 0) < b.total_amount]
    if unpaid:
        due = sum(b.total_amount - (b.paid_amount or 0) for b in unpaid)
        alerts.append(f"💰 **₹{due:,.0f} still to collect** on {len(unpaid)} confirmed or in-house booking(s).")
    arriving = [b for b in unpaid if b.check_in == today and b.status == BookingStatus.CONFIRMED and not b.paid_amount]
    if arriving:
        alerts.append(f"🚨 **{len(arriving)} booking(s) arriving today** with nothing paid.")

    # 4. Never checked in or out
    stuck = [b for b in open_bookings if b.status != BookingStatus.PENDING and b.check_out < today]
    if stuck:
        alerts.append(f"📌 **{len(stuck)} booking(s) past check-out** are not marked checked out: "
                      + ", ".join(b.booking_number for b in stuck[:10]) + ".")

    if not alerts:
        return "✅ No alerts right now."
    return "### 🔔 Smart Alerts\n\n" + "\n\n".join(alerts)


async def logic_get_vip_guests(session, hotel_id: str, limit: int = 10) -> str:
    rows = (await session.execute(select(Booking, Guest).join(Guest, Booking.guest_id == Guest.id).where(
        Booking.hotel_id == hotel_id,
        Booking.status.in_([BookingStatus.CONFIRMED, BookingStatus.CHECKED_IN, BookingStatus.CHECKED_OUT]),
    ))).all()

    guests: Dict[str, Dict[str, Any]] = {}
    for booking, guest in rows:
        g = guests.setdefault(guest.id, {
            "name": f"{guest.first_name} {guest.last_name}".strip() or "Unknown",
            "bookings": 0, "spent": 0.0, "latest": booking.check_in,
        })
        g["bookings"] += 1
        g["spent"] += float(booking.total_amount)
        g["latest"] = max(g["latest"], booking.check_in)
    if not guests:
        return "No guest history found."

    top = sorted(guests.values(), key=lambda g: -g["spent"])[:max(1, min(int(limit or 10), 50))]
    lines = [f"### 🏆 Top {len(top)} guests by value of their bookings (cancelled ones left out)\n"]
    for i, g in enumerate(top, 1):
        tier = " 💎 VIP" if g["spent"] >= 50000 else (" ⭐ Loyal" if g["bookings"] >= 3 else "")
        lines.append(f"{i}. **{g['name']}**{tier}: ₹{g['spent']:,.0f}, {g['bookings']} booking(s), latest check-in {g['latest']}")
    return "\n".join(lines) + _chart({
        "type": "bar",
        "title": f"Top {min(len(top), 8)} Guests by Total Spend",
        "data": [{"guest": g["name"], "spent": round(g["spent"])} for g in top[:8]],
        "xKey": "guest",
        "yKeys": [{"key": "spent", "label": "Total Spent (₹)", "color": "#EC4899"}],
    })


async def logic_get_at_risk_bookings(session, hotel_id: str, today: date) -> str:
    rows = (await session.execute(select(Booking, Guest).join(Guest, Booking.guest_id == Guest.id).where(
        Booking.hotel_id == hotel_id,
        Booking.status.in_([BookingStatus.PENDING, BookingStatus.CONFIRMED]),
    ).order_by(Booking.check_in))).all()

    alerts: List[str] = []
    later = 0
    for b, g in rows:
        days_left = (b.check_in - today).days
        who = f"**{g.first_name} {g.last_name}** (`{b.booking_number}`)"
        when = "today" if days_left == 0 else f"in {days_left} day(s)" if days_left > 0 else f"was {b.check_in}"
        if b.status == BookingStatus.PENDING and days_left <= 3:
            alerts.append(f"🔴 {who}: check-in {when}, still pending.")
        elif b.status == BookingStatus.PENDING:
            later += 1
        elif days_left < 0:
            alerts.append(f"📌 {who}: check-in {when}, never marked checked in.")
        elif days_left <= 2 and not b.paid_amount:
            alerts.append(f"🟡 {who}: check-in {when}, ₹{b.total_amount:,.0f} unpaid.")
    if later:
        alerts.append(f"⏳ {later} pending booking(s) with check-in more than 3 days away.")
    if not alerts:
        return "✅ No at-risk bookings found."
    return "### ⚠️ At-Risk Bookings\n\n" + "\n\n".join(alerts)


async def logic_get_upsell_opportunities(session, hotel_id: str, today: date, availability: List[dict]) -> str:
    """`availability`: the Availability page's rows from today on, to offer only free rooms."""
    rows = (await session.execute(select(Booking, Guest).join(Guest, Booking.guest_id == Guest.id).where(
        Booking.hotel_id == hotel_id,
        Booking.status.in_([BookingStatus.CONFIRMED, BookingStatus.CHECKED_IN]),
        Booking.check_in <= today + timedelta(days=7),
        Booking.check_out > today,
    ).order_by(Booking.check_in))).all()
    if not rows:
        return "No current guests or arrivals in the next 7 days to upsell."
    active = set((await session.execute(select(RoomType.id).where(
        RoomType.hotel_id == hotel_id, RoomType.is_active == True,  # noqa: E712
    ))).scalars().all())

    lines: List[str] = []
    for b, g in rows:
        room = next((r for r in b.rooms or [] if isinstance(r, dict)), None)
        if not room:
            continue
        first = max(b.check_in, today).isoformat()
        now = float(room.get("price_per_night") or 0)
        best = None
        for other in availability:
            nights = [d for d in other["availability"] if first <= d["date"] < b.check_out.isoformat()]
            if other["id"] not in active or not nights or min(d["availableRooms"] for d in nights) < 1:
                continue
            extra = sum(d["price"] - now for d in nights)
            if other["id"] != room.get("room_type_id") and extra > 0 and (best is None or extra < best[1]):
                best = (other["name"], extra, len(nights))
        if best:
            lines.append(f"- **{g.first_name} {g.last_name}** (`{b.booking_number}`), {b.check_in} to {b.check_out}, in "
                         f"{room.get('room_type_name') or 'a room'} at ₹{now:,.0f}: offer **{best[0]}**, "
                         f"₹{best[1]:,.0f} more for {best[2]} night(s), before tax")
    if not lines:
        return "No better room is free for the current guests or the arrivals of the next 7 days."
    return f"### 💡 Upgrades that are free for the stay ({len(lines)})\n\n" + "\n".join(lines)
