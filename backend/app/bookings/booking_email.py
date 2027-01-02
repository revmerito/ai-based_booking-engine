"""
Booking emails for changes made in the dashboard.

The booking service (public-booking, Go) writes and sends every booking email
from its outbox. Queueing there gives dashboard bookings the same designed
email, CC list, retries and WhatsApp messages as online bookings.
"""
import logging

import httpx
from sqlalchemy import text

from app.core.db.database import async_session
from app.core.utils.config import get_settings

logger = logging.getLogger(__name__)

# The same event-time facts as emit() in public-booking/internal/booking/reservations.go.
# The dashboard has already refreshed its own caches, hence backend_dispatched_at.
_QUEUE = text("""
    INSERT INTO public_booking_outbox(booking_id, event_type, payload, backend_dispatched_at)
    SELECT id, :event, jsonb_build_object('booking', jsonb_build_object(
        'booking_number', booking_number, 'status', status, 'check_in', check_in, 'check_out', check_out,
        'rooms', rooms, 'total_amount', total_amount, 'paid_amount', paid_amount,
        'refund_amount', refund_amount, 'refund_status', refund_status)), now()
    FROM bookings WHERE id = :booking_id
""")


async def queue_booking_email(booking_id: str, event: str) -> bool:
    """Queue the emails for one booking event. False when the outbox is not available."""
    try:
        async with async_session() as session:
            await session.execute(_QUEUE, {"booking_id": booking_id, "event": event})
            await session.commit()
        return True
    except Exception:
        logger.exception("Could not queue the %s email of booking %s", event, booking_id)
        return False


async def sample_booking_email(slug: str, settings: dict) -> dict | None:
    """The hotel's confirmation email with a made-up booking: {subject, html}."""
    config = get_settings()
    base = (config.PUBLIC_BOOKING_GO_URL or config.FRONTEND_URL).rstrip("/")
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            response = await client.post(
                f"{base}/api/v1/public/hotels/{slug}/email-preview",
                json={
                    "event": "booking_confirmed",
                    "message": settings.get("email_message_confirmed") or "",
                    "signature": settings.get("email_signature") or "",
                    "template": settings.get("email_template_booking_confirmed") or settings.get("email_template") or "",
                },
                headers={"Origin": config.FRONTEND_URL.rstrip("/"), "X-Booking-Request": "1"},
            )
            response.raise_for_status()
            sample = response.json()
            return sample if sample.get("html") and sample.get("subject") else None
    except Exception:
        logger.warning("Sample booking email is unavailable", exc_info=True)
        return None
