"""
Users Router
Current user profile aur management.
"""
from fastapi import APIRouter, Request
import logging

from app.core.auth.deps import CurrentUser, DbSession, get_current_user
from app.core.utils.limiter import limiter
from app.guests.user import UserRead, User
from typing import Annotated
from fastapi import Depends, Query

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/users", tags=["Users"])


@router.get("/me", response_model=UserRead)
async def get_current_user_profile(current_user: Annotated[User, Depends(get_current_user)]):
    """
    Get logged in user's profile.
    Frontend isko use karta hai auth state verify karne ke liye.
    Returns user even if inactive (suspended) so frontend can show correct screen.
    """
    return current_user


@router.get("", response_model=list[UserRead])
async def get_users(
    current_user: CurrentUser,
    session: DbSession,
    limit: int = Query(default=50, le=200),
    offset: int = Query(default=0, ge=0),
):
    """
    Get all users for the current hotel.
    Team management page ke liye.
    """
    from app.guests.user import User
    from sqlmodel import select

    result = await session.execute(
        select(User)
        .where(User.hotel_id == current_user.hotel_id)
        .offset(offset)
        .limit(limit)
    )
    return result.scalars().all()


from pydantic import BaseModel
from fastapi import HTTPException, status
import app.core.auth.security as security

class TeamMemberCreate(BaseModel):
    name: str
    email: str
    password: str
    role: str

@router.post("", response_model=UserRead)
@limiter.limit("10/hour")
async def create_team_member(
    request: Request,
    data: TeamMemberCreate,
    current_user: CurrentUser,
    session: DbSession
):
    """
    Add a new team member to the hotel.
    """
    from app.guests.user import UserRole, User
    from sqlmodel import select
    
    if current_user.role not in [UserRole.OWNER, UserRole.MANAGER]:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Not authorized to add team members")
        
    # SECURITY: a hotel can only add its own team. SUPER_ADMIN is a Staybooker
    # employee and is created only from the Super Admin console.
    if data.role not in (UserRole.OWNER.value, UserRole.MANAGER.value, UserRole.STAFF.value):
        raise HTTPException(status_code=400, detail="Invalid role")
    if current_user.role == UserRole.MANAGER and data.role == UserRole.OWNER.value:
        raise HTTPException(status_code=403, detail="Managers cannot create owners")

    if len(data.password) < 8:
        raise HTTPException(status_code=400, detail="Password must be at least 8 characters")

    existing_stmt = select(User).where(User.email == data.email.lower().strip())
    res_existing = await session.execute(existing_stmt)
    if res_existing.scalar_one_or_none():
        raise HTTPException(status_code=400, detail="A user with this email already exists")
        
    from app.core.db.supabase import get_supabase
    supabase_client = get_supabase()
    
    from app.brand_console.hotel import Hotel
    hotel = await session.get(Hotel, current_user.hotel_id)
    hotel_name = hotel.name if hotel else "Hotel"
    
    try:
        sb_user = supabase_client.auth.admin.create_user({
            "email": data.email.lower().strip(),
            "password": data.password,
            "email_confirm": True,
            "user_metadata": {
                "name": data.name,
                "hotel_name": hotel_name
            }
        })
        supabase_id = sb_user.user.id
    except Exception as e:
        logger.error("Supabase registration failed for team member creation: %s", e)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to create team member account. Please try again."
        )
        
    # The on_auth_user_created trigger already inserted a stub row. Update it instead
    # of inserting a new row (which would collide on supabase_id / email unique indexes).
    trigger_user = (await session.execute(
        select(User).where(User.supabase_id == str(supabase_id))
    )).scalars().first()

    if trigger_user:
        trigger_user.name = data.name
        trigger_user.email = data.email.lower().strip()
        trigger_user.role = UserRole(data.role)
        trigger_user.hotel_id = current_user.hotel_id
        trigger_user.hashed_password = ""
        trigger_user.is_active = True
        new_user = trigger_user
    else:
        new_user = User(
            id=supabase_id,
            email=data.email.lower().strip(),
            hashed_password="",
            name=data.name,
            role=UserRole(data.role),
            hotel_id=current_user.hotel_id,
        )
        session.add(new_user)

    await session.commit()
    await session.refresh(new_user)

    return new_user

class UserUpdateProfile(BaseModel):
    name: str | None = None

@router.patch("/me", response_model=UserRead)
async def update_current_user(
    update_data: UserUpdateProfile,
    current_user: CurrentUser,
    session: DbSession
):
    """
    Update logged in user's profile info (Name).
    """
    if update_data.name:
        current_user.name = update_data.name
    
    session.add(current_user)
    await session.commit()
    await session.refresh(current_user)
    return current_user


class UserChangePassword(BaseModel):
    current_password: str
    new_password: str

@router.patch("/me/password")
@limiter.limit("5/hour")
async def change_password(
    request: Request,
    password_data: UserChangePassword,
    current_user: CurrentUser,
    session: DbSession
):
    """
    Change the signed-in user's password.

    Login is verified by Supabase Auth, not by our local `hashed_password`
    column — so updating only the local hash would report success while the
    user still had to sign in with their OLD password. Supabase is therefore
    the source of truth here and is updated FIRST; the local hash is kept in
    sync afterwards so the two never drift.
    """
    import asyncio

    # 1. Verify the current password against our local hash. Users are created
    #    with the same password in both stores, so this stays a valid check and
    #    keeps us from calling out to Supabase on a bad guess.
    if not security.verify_password(password_data.current_password, current_user.hashed_password):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Incorrect password"
        )

    new_password = (password_data.new_password or "").strip()
    if len(new_password) < 8:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="New password must be at least 8 characters",
        )

    # 2. Update Supabase Auth — the credential store that actually gates login.
    #    If this fails we must NOT touch the local hash, otherwise the two
    #    stores diverge and the user is locked out of a working password.
    if current_user.supabase_id:
        try:
            from app.core.db.supabase import get_supabase
            supabase_client = get_supabase()
            await asyncio.to_thread(
                supabase_client.auth.admin.update_user_by_id,
                current_user.supabase_id,
                {"password": new_password},
            )
        except Exception as exc:
            logger.error("Supabase password update failed for user %s: %s", current_user.id, exc)
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="Could not update your password right now. Please try again.",
            )

    # 3. Mirror it locally so the current-password check keeps working.
    current_user.hashed_password = security.get_password_hash(new_password)
    session.add(current_user)
    await session.commit()

    return {"message": "Password updated successfully"}


class TeamMemberUpdate(BaseModel):
    role: str | None = None
    is_active: bool | None = None


@router.patch("/{user_id}", response_model=UserRead)
async def update_team_member(
    user_id: str,
    data: TeamMemberUpdate,
    current_user: CurrentUser,
    session: DbSession,
):
    """Change a team member's role, or stop and restore their access."""
    from app.bookings.links import UserHotelLink
    from app.guests.user import UserRole
    from sqlmodel import select

    if current_user.role not in [UserRole.OWNER, UserRole.MANAGER]:
        raise HTTPException(status_code=403, detail="Not authorized to change team members")

    member = await session.get(User, user_id)
    if not member or member.hotel_id != current_user.hotel_id:
        raise HTTPException(status_code=404, detail="Team member not found")
    if member.id == current_user.id:
        raise HTTPException(status_code=400, detail="You cannot change your own access")
    if member.role not in (UserRole.MANAGER, UserRole.STAFF):
        raise HTTPException(status_code=403, detail="Only Staybooker can change an owner's access")
    if data.role is not None and data.role not in (UserRole.MANAGER.value, UserRole.STAFF.value):
        raise HTTPException(status_code=400, detail="Invalid role")

    # One login can work at several hotels; this hotel must not decide for them.
    elsewhere = (await session.execute(
        select(UserHotelLink).where(
            UserHotelLink.user_id == member.id,
            UserHotelLink.hotel_id != current_user.hotel_id,
            UserHotelLink.is_active == True,  # noqa: E712
        )
    )).scalars().first()
    if elsewhere:
        raise HTTPException(
            status_code=409,
            detail="This login also works at another hotel. Please contact Staybooker to change it.",
        )

    if data.role is not None:
        member.role = UserRole(data.role)
    if data.is_active is not None:
        member.is_active = data.is_active
    session.add(member)
    await session.commit()
    await session.refresh(member)
    return member
