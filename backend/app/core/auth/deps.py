"""
Authentication Dependencies
Protected routes ke liye current user retrieve karta hai.
"""
from typing import Annotated
from fastapi import Depends, HTTPException, Request, status
from fastapi.security import OAuth2PasswordBearer
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import select

from app.core.auth.section_access import section_denied
from app.core.db.database import get_session
from app.core.db.supabase import verify_supabase_token
from app.guests.user import User
from sqlalchemy.orm import selectinload
import logging
import json
from app.core.cache.redis_client import redis_client

logger = logging.getLogger(__name__)

# OAuth2 scheme - Frontend Authorization header se token extract karega
oauth2_scheme = OAuth2PasswordBearer(tokenUrl="/api/v1/auth/login")

async def get_current_user(
    token: Annotated[str, Depends(oauth2_scheme)],
    session: Annotated[AsyncSession, Depends(get_session)]
) -> User:
    """
    Token verify karke current user return karta hai.
    Supabase Native Auth support ke saath. Optimized with Redis caching for verification.
    """
    credentials_exception = HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Could not validate credentials",
        headers={"WWW-Authenticate": "Bearer"},
    )
    
    # Staff "Login As" token: names both the user and the hotel to open.
    from app.core.auth.login_as import login_as_user, verify_login_as_token
    claims = verify_login_as_token(token)
    if claims:
        user = await login_as_user(session, claims)
        if user is None:
            raise credentials_exception
        return user

    # Check if the token payload is cached in Redis to skip the expensive decoding
    cache_key = f"auth_payload:{token}"
    payload = None
    r = redis_client.get_instance()
    try:
        if r:
            cached_payload = r.get(cache_key)
            if cached_payload:
                payload = json.loads(cached_payload)
    except Exception as e:
        logger.warning(f"Redis cache read failed during auth token verification: {e}")

    # Supabase Token verify karo (Returns payload now)
    if not payload:
        payload = await verify_supabase_token(token)
        if payload and r:
            try:
                # SECURITY: cap the cache TTL at the token's own expiry. Caching a
                # decoded payload bypasses re-verification (incl. the exp check),
                # so a cached entry must never outlive the token itself.
                import time as _time
                exp = payload.get("exp")
                ttl = 600
                if isinstance(exp, (int, float)):
                    ttl = int(min(600, max(0, exp - _time.time())))
                if ttl > 0:
                    r.setex(cache_key, ttl, json.dumps(payload))
            except Exception as e:
                logger.warning(f"Redis cache write failed during auth token cache: {e}")
    if payload is None:
        logger.warning("Token verification failed in get_current_user (likely expired/invalid token)")
        raise credentials_exception
    
    supabase_id = payload.get("sub")
    email = payload.get("email")
    # PII (email/supabase_id) is logged at DEBUG only — at INFO this fires on
    # every authenticated request, leaking PII into logs and inflating egress.
    logger.debug(f"Auth Attempt: supabase_id={supabase_id}, email={email}")
    
    # 1. User database se fetch karo using supabase_id
    query = select(User).where(User.supabase_id == supabase_id).options(selectinload(User.hotel))
    result = await session.execute(query)
    user = result.scalar_one_or_none()
    
    # 2. Fallback: Agar ID se nahi mila, toh email se check karo (Linking logic)
    if user is None:
        logger.debug(f"User not found by ID {supabase_id}, checking by email {email}")
        if email:
            query = select(User).where(User.email == email).options(selectinload(User.hotel))
            result = await session.execute(query)
            user = result.scalar_one_or_none()
            
            if user:
                logger.debug(f"Linking existing user {email} with Supabase ID {supabase_id}")
                user.supabase_id = supabase_id
                session.add(user)
                await session.commit()
                await session.refresh(user)
    from app.core.utils.config import get_settings
    settings = get_settings()
    admin_emails = settings.master_admin_email_set
    effective_email = (email or (user.email if user else "") or "").lower().strip()
    is_master = effective_email in admin_emails

    # User exists but has no active hotel: pick one they are linked to.
    if user and not user.hotel_id and user.role != "SUPER_ADMIN" and not is_master:
        from app.bookings.links import UserHotelLink

        link = (await session.execute(
            select(UserHotelLink).where(
                UserHotelLink.user_id == user.id, UserHotelLink.is_active == True)  # noqa: E712
        )).scalars().first()
        if link:
            user.hotel_id = link.hotel_id
            session.add(user)
            await session.commit()
            await session.refresh(user)

    # SECURITY: hotels and logins are created only in the Super Admin console.
    # A valid Supabase token alone (anyone can sign up there) must never
    # create a user or a hotel here.
    if user is None or (not user.hotel_id and user.role != "SUPER_ADMIN" and not is_master):
        logger.warning("Login without a hotel refused (supabase_id=%s)", supabase_id)
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="This login is not linked to any hotel. Please contact Staybooker.",
        )

    # 3. Master Admin Auto-Promotion - configured via MASTER_ADMIN_EMAILS env var
    if is_master and user.role != "SUPER_ADMIN":
        from app.guests.user import UserRole
        user.role = UserRole.SUPER_ADMIN
        session.add(user)
        await session.commit()
        await session.refresh(user)
        logger.info("MASTER ADMIN AUTO-PROMOTED (user_id=%s)", user.id)

    return user


# Dashboard modules Staybooker staff can lock per hotel from the Super Admin
# console (hotel.settings.locked_modules). Maps module → API path prefixes it owns.
LOCKABLE_MODULE_API_PREFIXES = {
    "/analytics": ("/api/v1/analytics/dashboard", "/api/v1/analytics/reports"),
    "/reports": ("/api/v1/reports",),
    "/rate-shopper": ("/api/v1/competitors",),
    "/reviews": ("/api/v1/integration/google",),
    "/channel-settings": ("/api/v1/channel-manager",),
    "/loyalty": ("/api/v1/loyalty",),
    "/addons": ("/api/v1/addons",),
    "/revenue/pricing": ("/api/v1/revenue/pricing-rules",),
    "/revenue/recovery": ("/api/v1/revenue/recovery",),
}


def locked_module_for(hotel, path: str, method: str):
    """Return the locked module a request belongs to, or None."""
    locked = ((getattr(hotel, "settings", None) or {}).get("locked_modules") or []) if hotel else []
    for module in locked:
        for prefix in LOCKABLE_MODULE_API_PREFIXES.get(module, ()):
            if path.startswith(prefix):
                # Add-on reads feed the booking dialogs; only management is locked.
                if module == "/addons" and method == "GET":
                    return None
                return module
    return None


# Reads that tell a dashboard tab which hotel is open, and the switch itself.
_ANY_HOTEL_PATHS = ("/api/v1/properties", "/api/v1/users/me")
OTHER_HOTEL_OPEN = "Another hotel is open in this login"


def check_tab_hotel(request: Request, user: User) -> None:
    """Refuse a request from a dashboard tab that shows another hotel.

    The open hotel belongs to the login, not to the tab. After switching in a
    second tab, the first one would otherwise save into the wrong hotel. The
    header can only refuse; it never grants access to a hotel.
    """
    tab_hotel = request.headers.get("x-hotel-id")
    path = request.url.path
    if not tab_hotel or tab_hotel == user.hotel_id or path.startswith(_ANY_HOTEL_PATHS):
        return
    if request.method == "GET" and path == "/api/v1/hotels/me":
        return
    raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=OTHER_HOTEL_OPEN)


async def get_current_active_user(
    current_user: Annotated[User, Depends(get_current_user)],
    token: Annotated[str, Depends(oauth2_scheme)],
    request: Request,
) -> User:
    """Shortcut dependency for active user"""
    if not current_user.is_active:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="User is deactivated")
    if current_user.hotel and not current_user.hotel.is_active:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Hotel is deactivated")
    check_tab_hotel(request, current_user)
    role = current_user.role.value if hasattr(current_user.role, "value") else str(current_user.role)
    if role != "SUPER_ADMIN" and locked_module_for(current_user.hotel, request.url.path, request.method):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="This feature is locked for your property. Contact Staybooker to enable it.",
        )
    if section_denied(current_user.hotel, role, request.url.path, request.method):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Your role does not have access to this section. Ask the hotel owner.",
        )

    # Check if token has been force-revoked by superadmin
    token_prefix = token[:16] if token else ""
    try:
        from app.superadmin.platform.sessions import is_token_revoked, record_session
        if is_token_revoked(token_prefix):
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Session revoked by admin")
        # Record active session (best-effort, non-blocking)
        record_session(current_user.id, token_prefix, {
            "user_id": current_user.id,
            "email": current_user.email,
            "role": str(current_user.role),
            "hotel_id": current_user.hotel_id,
        })
    except HTTPException:
        raise
    except Exception:
        pass  # Never block auth because of session tracking failure

    try:
        import sentry_sdk
        sentry_sdk.set_user({
            "id": str(current_user.id),
            "role": str(current_user.role),
        })
        if current_user.hotel_id:
            sentry_sdk.set_tag("hotel_id", str(current_user.hotel_id))
    except Exception:
        pass  # Sentry context is best-effort; never block auth on SDK failure

    return current_user


# Type alias for cleaner route signatures
CurrentUser = Annotated[User, Depends(get_current_active_user)]
DbSession = Annotated[AsyncSession, Depends(get_session)]


def require_hotel_role(*allowed_roles: str):
    """Dependency factory enforcing intra-tenant role tiers (OWNER/MANAGER/STAFF).

    Without this, any authenticated hotel user — including STAFF — could perform
    full hotel-admin actions via the API (the frontend sidebar was the only gate).
    SUPER_ADMIN (including impersonation) is always allowed. Use on mutating
    config endpoints, e.g.:

        @router.post("/", dependencies=[Depends(require_hotel_role("OWNER", "MANAGER"))])
    """
    allowed = {r.upper() for r in allowed_roles}

    async def _dep(current_user: CurrentUser) -> User:
        role = current_user.role.value if hasattr(current_user.role, "value") else str(current_user.role)
        if role == "SUPER_ADMIN" or role in allowed:
            return current_user
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"This action requires one of roles: {sorted(allowed)}",
        )

    return _dep

def require_feature(feature_flag: str):
    """Dependency factory enforcing that the current user's hotel has a specific feature enabled.
    
    Usage:
        @router.post("/", dependencies=[Depends(require_feature("feature_ai_agent"))])
    """
    async def _dep(current_user: CurrentUser) -> User:
        if current_user.hotel and not getattr(current_user.hotel, feature_flag, False):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"This feature ({feature_flag}) is locked for your property. Please upgrade your plan."
            )
        return current_user
    return _dep


def check_hotel_feature(hotel, feature_flag: str) -> None:
    """Helper function to enforce feature lock on public/unauthenticated routes."""
    if not hotel or not getattr(hotel, feature_flag, False):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"Feature {feature_flag} is currently disabled for this property."
        )
