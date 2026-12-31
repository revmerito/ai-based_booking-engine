"""
Dashboard Router
Dashboard stats aur reports ke liye.
Optimized for performance: Parallel Queries + Redis Caching
"""
from datetime import timedelta
from fastapi import APIRouter
from sqlmodel import select, func

from app.core.auth.deps import CurrentUser, DbSession
from app.bookings.booking import Booking, BookingStatus, Guest
from app.brand_console.hotel import Hotel
from app.rooms.room import RoomType
from app.core.cache.cache import cache_response
from app.core.utils.time import hotel_zone, local_date, midnight_utc, utcnow
from app.payments.payment import Payment, PaymentStatus

router = APIRouter(prefix="/dashboard", tags=["Dashboard"])

# A cancelled booking earns nothing. Same rule as Analytics.
_NOT_EARNING = [BookingStatus.CANCELLED, BookingStatus.CANCEL_REQUESTED]


async def _hotel_day(session, hotel_id: str):
    """Today on the hotel's own clock, and its timezone."""
    hotel = await session.get(Hotel, hotel_id)
    zone = hotel_zone(hotel.settings if hotel else None)
    return local_date(utcnow(), zone), zone


def _stay_row(booking: Booking, guest: Guest) -> dict:
    rooms = [r.get("room_type_name") or "Room" for r in booking.rooms or [] if isinstance(r, dict)]
    return {
        "id": booking.id,
        "booking_number": booking.booking_number,
        "guest_name": f"{guest.first_name} {guest.last_name}".strip(),
        "phone": guest.phone,
        "rooms": len(rooms) or 1,
        "room_names": sorted(set(rooms)),
        "check_in": booking.check_in.isoformat(),
        "check_out": booking.check_out.isoformat(),
        "status": booking.status,
        "total": booking.total_amount,
        "balance": round(max(booking.total_amount - (booking.paid_amount or 0), 0), 2),
    }


@router.get("/today")
async def get_today(current_user: CurrentUser, session: DbSession):
    """The front desk's day: who arrives, who leaves, free rooms and money to collect."""
    today, zone = await _hotel_day(session, current_user.hotel_id)
    tomorrow = today + timedelta(days=1)
    rows = (await session.execute(
        select(Booking, Guest).join(Guest, Booking.guest_id == Guest.id).where(
            Booking.hotel_id == current_user.hotel_id,
            Booking.check_in <= tomorrow,
            Booking.check_out >= today,
            Booking.status.notin_(_NOT_EARNING),
        ).order_by(Booking.created_at)
    )).all()

    total_rooms = (await session.execute(select(func.sum(RoomType.total_inventory)).where(
        RoomType.hotel_id == current_user.hotel_id, RoomType.is_active == True  # noqa: E712
    ))).scalar() or 0
    # A guest who checked out early has given the room back.
    booked = sum(
        len(b.rooms or []) or 1 for b, _ in rows
        if b.check_in <= today < b.check_out and b.status != BookingStatus.CHECKED_OUT
    )

    midnight = midnight_utc(today, zone)
    collected_yesterday, collected_today = (await session.execute(select(
        func.sum(Payment.amount).filter(Payment.created_at < midnight),
        func.sum(Payment.amount).filter(Payment.created_at >= midnight),
    ).where(
        Payment.hotel_id == current_user.hotel_id,
        Payment.status == PaymentStatus.COMPLETED,
        Payment.created_at >= midnight_utc(today - timedelta(days=1), zone),
        Payment.created_at < midnight_utc(tomorrow, zone),
    ))).one()

    waiting = (BookingStatus.PENDING, BookingStatus.CONFIRMED)
    return {
        "date": today.isoformat(),
        "total_rooms": int(total_rooms),
        "rooms_booked": booked,
        "rooms_free": max(int(total_rooms) - booked, 0),
        "arrivals": [_stay_row(b, g) for b, g in rows if b.check_in == today and b.status in waiting],
        "departures": [_stay_row(b, g) for b, g in rows if b.check_out == today and b.status != BookingStatus.CHECKED_OUT],
        "arrivals_tomorrow": [_stay_row(b, g) for b, g in rows if b.check_in == tomorrow],
        "collected_today": float(collected_today or 0),
        "collected_yesterday": float(collected_yesterday or 0),
    }


@router.get("/stats")
@cache_response(expire=300, key_prefix="dashboard_stats")
async def get_dashboard_stats(current_user: CurrentUser, session: DbSession):
    """
    Dashboard ke liye summary stats.
    Parallel execution optimized + Redis cache (5 min TTL).
    """

    today, zone = await _hotel_day(session, current_user.hotel_id)
    yesterday = today - timedelta(days=1)
    start_of_day = midnight_utc(today, zone)
    start_of_yest = midnight_utc(yesterday, zone)

    # Optimized: Combined query for most metrics using conditional aggregation
    stats_query = select(
        func.count(Booking.id).filter(
            Booking.check_in == today,
            Booking.status.in_([BookingStatus.CONFIRMED, BookingStatus.PENDING])
        ).label('arrivals_today'),

        func.count(Booking.id).filter(
            Booking.check_out == today,
            Booking.status == BookingStatus.CHECKED_IN
        ).label('departures_today'),

        func.count(Booking.id).filter(
            Booking.status == BookingStatus.CHECKED_IN
        ).label('occupancy_today'),

        func.sum(Booking.total_amount).filter(
            Booking.created_at >= start_of_day,
            Booking.status.notin_(_NOT_EARNING)
        ).label('revenue_today'),

        func.count(Booking.id).filter(
            Booking.check_in == yesterday,
            Booking.status.in_([BookingStatus.CONFIRMED, BookingStatus.PENDING])
        ).label('arrivals_yest'),

        func.count(Booking.id).filter(
            Booking.status == BookingStatus.CHECKED_IN,
            Booking.updated_at < start_of_day
        ).label('occupancy_yest'),

        func.sum(Booking.total_amount).filter(
            Booking.created_at >= start_of_yest,
            Booking.created_at < start_of_day,
            Booking.status.notin_(_NOT_EARNING)
        ).label('revenue_yest'),

        func.count(Booking.id).filter(
            Booking.status == BookingStatus.PENDING
        ).label('pending_bookings')
    ).where(Booking.hotel_id == current_user.hotel_id)

    stats_res = await session.execute(stats_query)
    stats = stats_res.one()

    arrivals_today = stats.arrivals_today or 0
    departures_today = stats.departures_today or 0
    occupancy_today = stats.occupancy_today or 0
    revenue_today = float(stats.revenue_today or 0)
    arrivals_yest = stats.arrivals_yest or 0
    occupancy_yest = stats.occupancy_yest or 0
    revenue_yest = float(stats.revenue_yest or 0)
    pending_bookings = stats.pending_bookings or 0

    total_rooms_res = await session.execute(select(func.sum(RoomType.total_inventory)).where(
        RoomType.hotel_id == current_user.hotel_id, RoomType.is_active == True
    ))
    total_rooms = total_rooms_res.scalar() or 0

    def calc_trend(curr, prev):
        if prev == 0: return 100 if curr > 0 else 0
        return round(((curr - prev) / prev) * 100, 1)

    data = {
        "today_arrivals": arrivals_today,
        "today_departures": departures_today,
        "current_occupancy": occupancy_today,
        "today_revenue": revenue_today,
        "pending_bookings": pending_bookings,
        "total_rooms": total_rooms,
        "trends": {
            "arrivals": calc_trend(arrivals_today, arrivals_yest),
            "occupancy": calc_trend(occupancy_today, occupancy_yest),
            "revenue": calc_trend(revenue_today, revenue_yest)
        }
    }

    return data


@router.get("/recent-bookings")
@cache_response(expire=60, key_prefix="dashboard_recent_bookings")
async def get_recent_bookings(current_user: CurrentUser, session: DbSession):
    """Recent 5 bookings for dashboard — Redis cache (1 min TTL)"""
    result = await session.execute(
        select(Booking, Guest)
        .join(Guest, Booking.guest_id == Guest.id)
        .where(Booking.hotel_id == current_user.hotel_id)
        .order_by(Booking.created_at.desc())
        .limit(5)
    )
    rows = result.all()
    
    response = []
    for booking, guest in rows:
        booking_dict = booking.model_dump()
        # Dates to ISO string for JSON serialization
        booking_dict["check_in"] = booking.check_in.isoformat()
        booking_dict["check_out"] = booking.check_out.isoformat()
        booking_dict["created_at"] = booking.created_at.isoformat()
        booking_dict["updated_at"] = booking.updated_at.isoformat()

        guest_dict = guest.model_dump()
        guest_dict["created_at"] = guest.created_at.isoformat()

        booking_dict["guest"] = guest_dict
        response.append(booking_dict)
    
    return response


@router.get("/rate-shopper")
async def get_rate_shopper_matrix(current_user: CurrentUser, session: DbSession):
    """
    Reads the competitor rate shopper matrix from the database and returns it as JSON.
    """
    from app.rate_shopper.competitor import Competitor, CompetitorRate
    
    # Get all competitors for this hotel
    comp_query = select(Competitor).where(Competitor.hotel_id == current_user.hotel_id)
    comp_res = await session.execute(comp_query)
    competitors = comp_res.scalars().all()
    comp_ids = [c.id for c in competitors]
    
    if not comp_ids:
        return []
        
    # Get all competitor rates for these competitors, ordered by check_in_date
    rates_query = (
        select(CompetitorRate, Competitor)
        .join(Competitor, CompetitorRate.competitor_id == Competitor.id)
        .where(CompetitorRate.competitor_id.in_(comp_ids))
        .order_by(CompetitorRate.check_in_date.asc())
    )
    rates_res = await session.execute(rates_query)
    rows = rates_res.all()
    
    records = []
    for rate, competitor in rows:
        records.append({
            "Hotel Name": competitor.name,
            "Date": rate.check_in_date.strftime("%d-%m-%Y"),
            "Status": rate.status,
            "Room Type": rate.room_type,
            "EP (Base)": str(rate.ep_base) if rate.ep_base is not None else "",
            "EP (Total)": str(rate.ep_total) if rate.ep_total is not None else "",
            "CP (Base)": str(rate.cp_base) if rate.cp_base is not None else "",
            "CP (Total)": str(rate.cp_total) if rate.cp_total is not None else "",
            "MAP (Base)": str(rate.map_base) if rate.map_base is not None else "",
            "MAP (Total)": str(rate.map_total) if rate.map_total is not None else "",
            "AP (Base)": str(rate.ap_base) if rate.ap_base is not None else "",
            "AP (Total)": str(rate.ap_total) if rate.ap_total is not None else "",
        })
    return records


