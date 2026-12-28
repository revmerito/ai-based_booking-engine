"""
Staff "Login As": a 30-minute token, minted in the Super Admin console, that
opens one hotel as one of its users.

It is signed with a key derived from SECRET_KEY for this purpose only, so no
other token signed with SECRET_KEY is accepted here and these tokens are not
accepted anywhere that expects a Supabase login (superadmin-go included).
superadmin-go derives the same key: see internal/admin/hotels.go.
"""
import hashlib
import hmac
from typing import Optional

import jwt
from sqlalchemy import or_
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.attributes import set_committed_value
from sqlmodel import select

from app.bookings.links import UserHotelLink
from app.brand_console.hotel import Hotel
from app.core.utils.config import get_settings
from app.guests.user import User

SESSION_FLAG = "login_as"


def login_as_key() -> bytes:
    return hmac.new(get_settings().SECRET_KEY.encode(), b"staybooker-login-as", hashlib.sha256).digest()


def verify_login_as_token(token: str) -> Optional[dict]:
    """The claims of a valid Login As token, else None."""
    try:
        claims = jwt.decode(token, login_as_key(), algorithms=["HS256"],
                            options={"verify_aud": False, "require": ["exp", "sub"]})
    except jwt.PyJWTError:
        return None
    return claims if claims.get("impersonation") is True and claims.get("hotel_id") else None


async def login_as_user(session: AsyncSession, claims: dict) -> Optional[User]:
    """The user the token names, working in the token's hotel for this request.

    The hotel is set without marking the row as changed: the owner's own
    selected hotel must not move because staff opened another one.
    """
    subject, hotel_id = claims["sub"], claims["hotel_id"]
    user = (await session.execute(
        select(User).where(or_(User.supabase_id == subject, User.id == subject))
    )).scalars().first()
    hotel = await session.get(Hotel, hotel_id)
    if not user or not hotel:
        return None
    if user.hotel_id != hotel_id:
        link = await session.get(UserHotelLink, (user.id, hotel_id))
        if not link or not link.is_active:
            return None
    set_committed_value(user, "hotel_id", hotel_id)
    set_committed_value(user, "hotel", hotel)
    session.info[SESSION_FLAG] = True
    return user
