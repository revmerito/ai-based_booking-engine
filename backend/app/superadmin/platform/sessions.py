"""
Super Admin — Active session tracking and force-logout.

Sessions are tracked in Redis when users call authenticated endpoints.
Key: session:{user_id}:{token_fingerprint}
Value: JSON { user_id, email, role, hotel_id, ip, user_agent, last_seen, created_at }

NOTE: The HTTP routes (GET /sessions, DELETE /sessions/{user_id}) defined at the
bottom of this file are intentionally NOT mounted. The superadmin router was scope-
trimmed on 2026-06-20 (see app/superadmin/__init__.py). Only `is_token_revoked` is
live — called from app/core/auth/deps.py on every authenticated request. Do not delete this file.
"""
import hashlib
import json
import logging
import time
from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException, Request
from app.core.auth.deps import DbSession
from app.core.cache.redis_client import redis_client
from app.guests.user import User
from app.system.audit import AuditLog
from app.superadmin.hotels.hotels import get_super_admin, _get_client_ip, require_permission

logger = logging.getLogger(__name__)
# NOTE: this router is intentionally NOT registered in app/superadmin/__init__.py.
# The module is still imported for is_token_revoked(), which is called on every authenticated request from
# app/core/auth/deps.py, so this file must not be deleted. The two routes below
# (list active sessions / force-logout a user) are dead until someone builds UI
# for them; wire them into the superadmin router at that point rather than
# shipping an endpoint nothing can reach.
router = APIRouter()

SESSION_TTL = 60 * 60 * 24 * 7  # 7 days
REVOKED_PREFIX = "revoked_token:"
SESSION_PREFIX = "active_session:"


# The list is in Redis, a network trip away, and is asked on every request.
_REVOKED_RECHECK_SECONDS = 30
_revoked_seen: dict[str, tuple[float, bool]] = {}


def token_fingerprint(token: str) -> str:
    """Identifies one login in the session and revocation keys. Never use the
    start of a token: that is its header, the same for every user, so revoking
    one person would log everyone out."""
    return hashlib.sha256(token.encode()).hexdigest() if token else ""


async def is_token_revoked(fingerprint: str) -> bool:
    """Whether superadmin force-revoked a token; takes effect within 30 seconds."""
    now = time.monotonic()
    seen = _revoked_seen.get(fingerprint)
    if seen and now - seen[0] < _REVOKED_RECHECK_SECONDS:
        return seen[1]
    try:
        revoked = await redis_client.aget_value(f"{REVOKED_PREFIX}{fingerprint}") is not None
    except Exception:
        revoked = False
    if len(_revoked_seen) > 1000:
        _revoked_seen.clear()
    _revoked_seen[fingerprint] = (now, revoked)
    return revoked


def _parse_sessions() -> list[dict]:
    r = redis_client.get_instance()
    sessions = []
    if r:
        try:
            keys = r.keys(f"{SESSION_PREFIX}*")
            for key in keys:
                raw = r.get(key)
                if raw:
                    try:
                        sessions.append(json.loads(raw))
                    except Exception:
                        pass
        except Exception:
            pass
    else:
        # In-memory fallback
        for key, (val, _) in redis_client._local_memory_cache.items():
            if key.startswith(SESSION_PREFIX):
                try:
                    sessions.append(json.loads(val))
                except Exception:
                    pass
    return sessions


@router.get("/sessions")
async def list_active_sessions(super_admin: User = Depends(require_permission("superadmin.sessions.read"))):
    """List all active user sessions tracked in Redis."""
    sessions = _parse_sessions()
    sessions.sort(key=lambda s: s.get("last_seen", ""), reverse=True)
    return {
        "total": len(sessions),
        "sessions": sessions,
    }


@router.delete("/sessions/{user_id}")
async def revoke_user_sessions(
    user_id: str,
    request: Request,
    session: DbSession,
    super_admin: User = Depends(require_permission("superadmin.sessions.write")),
):
    """Force-logout all sessions for a user by revoking their token prefixes."""
    r = redis_client.get_instance()
    revoked = 0

    pattern = f"{SESSION_PREFIX}{user_id}:*"
    if r:
        try:
            keys = r.keys(pattern)
            for key in keys:
                # Extract fingerprint and mark as revoked for 7 days
                fingerprint = key.split(":")[-1]
                r.setex(f"{REVOKED_PREFIX}{fingerprint}", SESSION_TTL, "1")
                r.delete(key)
                revoked += 1
        except Exception as e:
            logger.error("Session revocation failed for user %s: %s", user_id, e)
    else:
        # In-memory fallback
        to_del = [k for k in redis_client._local_memory_cache if k.startswith(f"{SESSION_PREFIX}{user_id}:")]
        for k in to_del:
            fingerprint = k.split(":")[-1]
            redis_client.set_value(f"{REVOKED_PREFIX}{fingerprint}", "1", expire=SESSION_TTL)
            redis_client.delete_value(k)
            revoked += 1

    # Fetch user's email to make the log descriptive
    target_user = await session.get(User, user_id)
    target_email = target_user.email if target_user else user_id
    
    session.add(AuditLog(
        user_id=super_admin.id,
        user_email=super_admin.email,
        action="REVOKE_SESSIONS",
        description=f"Force-revoked all {revoked} active sessions for user '{target_email}'",
        ip_address=_get_client_ip(request),
    ))
    await session.commit()

    return {
        "status": "success",
        "user_id": user_id,
        "sessions_revoked": revoked,
        "message": f"All {revoked} sessions revoked. User will be logged out on next request.",
    }


