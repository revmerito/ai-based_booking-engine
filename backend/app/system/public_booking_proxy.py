"""Route existing provider webhook URLs to the native owner during cutover."""
from urllib.parse import urlsplit

import httpx
from fastapi import HTTPException, Response
from sqlalchemy import text


async def forward_go_webhook(session, origin: str, order_id: str | None,
                             receipt: str | None, raw: bytes,
                             signature: str | None, event_id: str | None):
    if not origin or not (order_id or receipt):
        return None
    target = urlsplit(origin)
    private = target.hostname and target.hostname.endswith(".railway.internal")
    if (not target.hostname or target.username or target.password or target.query or target.fragment
            or target.path not in ("", "/")
            or not (target.scheme == "https" or (target.scheme == "http" and private))):
        raise HTTPException(503, "Native payment webhook routing is not configured")
    owned = (await session.execute(text(
        "SELECT EXISTS(SELECT 1 FROM public_payment_orders WHERE order_id=:order_id) "
        "OR EXISTS(SELECT 1 FROM public_booking_attempts WHERE booking_id=:receipt)"
    ), {"order_id": order_id, "receipt": receipt})).scalar_one()
    if not owned:
        return None
    # Forward the exact signed bytes; Go authenticates and reconciles payment.
    # Failures must propagate so Razorpay retries, never fall through to Python.
    headers = {"Content-Type": "application/json",
               "X-Razorpay-Signature": signature or "",
               "X-Razorpay-Event-Id": event_id or ""}
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(30, connect=5),
                                     follow_redirects=False) as client:
            result = await client.post(origin.rstrip("/") + "/api/v1/public/razorpay/webhook",
                                       content=raw, headers=headers)
    except httpx.HTTPError:
        raise HTTPException(503, "Native payment webhook is temporarily unavailable") from None
    return Response(content=result.content, status_code=result.status_code,
                    media_type="application/json")
