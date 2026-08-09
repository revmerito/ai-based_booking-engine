"""
Shared outbound-HTTP defaults.

Every httpx client in this codebase used to be constructed as
`httpx.AsyncClient()`, which has NO timeout — httpx waits forever by default.
A single unresponsive third party (Meta/WhatsApp, Google, Razorpay, Supabase,
a hotelier's Google Sheet webhook) could therefore pin a worker indefinitely;
enough of them and the whole API stops serving requests.

Use `httpx.AsyncClient(timeout=HTTP_TIMEOUT)` everywhere instead.
"""
import httpx

from app.core.utils.config import get_settings

_settings = get_settings()

# connect: fail fast when the host is unreachable.
# read:    the real ceiling — how long we wait for the other side to answer.
# write/pool: keep small; we send tiny JSON payloads and pool waits mean the
#             client is saturated, which is better surfaced than hidden.
HTTP_TIMEOUT = httpx.Timeout(
    connect=5.0,
    read=getattr(_settings, "HTTP_READ_TIMEOUT", 15.0),
    write=10.0,
    pool=5.0,
)

# Longer ceiling for calls that are legitimately slow (LLM completions, report
# generation). Still bounded — "slow" must never mean "forever".
HTTP_TIMEOUT_LONG = httpx.Timeout(connect=5.0, read=60.0, write=10.0, pool=5.0)
