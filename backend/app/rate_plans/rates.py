"""
Rates Router — Rate Plan CRUD.
"""
from typing import List

from fastapi import Depends, APIRouter, HTTPException, status

from app.core.auth.deps import CurrentUser, DbSession, require_hotel_role
from app.calendar import clear_availability_cache
from app.core.cache.redis_client import redis_client
from app.ai_engine.guest_agent import invalidate_guest_agent_cache
from app.revenue.rate_signals import bump_rate_version
from app.rate_plans.rates_model import RatePlan, RatePlanCreate, RatePlanRead, RateRestriction, RoomRate
from sqlmodel import delete, select

router = APIRouter(prefix="/rates", tags=["Rates"])


def _clear_rate_caches(hotel_id: str):
    """Clear availability + public room search + guest agent cache when rates change."""
    clear_availability_cache(hotel_id)
    redis_client.delete_pattern(f"public:rooms:{hotel_id}:*")
    redis_client.delete_pattern(f"rooms:{hotel_id}:*")
    invalidate_guest_agent_cache(hotel_id)
    # Rate plan changes can affect any room using that plan — signal all rooms
    bump_rate_version(hotel_id)


def _validate_cancellation_terms(plan: RatePlan) -> None:
    """The hotel must say what a late cancellation costs — never assumed."""
    if not plan.is_refundable or plan.cancellation_hours is None:
        return
    kind = plan.late_cancel_charge_type
    if not kind:
        raise HTTPException(status_code=422, detail="Choose what to charge when a guest cancels after the free-cancellation deadline.")
    value = plan.late_cancel_charge_value
    if kind == "percent" and (value is None or value <= 0 or value > 100):
        raise HTTPException(status_code=422, detail="Enter the late-cancellation charge as a percentage between 1 and 100.")
    if kind == "fixed" and (value is None or value <= 0):
        raise HTTPException(status_code=422, detail="Enter the late-cancellation charge amount.")


@router.get("/plans", response_model=List[RatePlanRead])
async def get_rate_plans(current_user: CurrentUser, session: DbSession):
    result = await session.execute(
        select(RatePlan).where(RatePlan.hotel_id == current_user.hotel_id)
    )
    return result.scalars().all()


@router.patch("/plans/{plan_id}", response_model=RatePlanRead, dependencies=[Depends(require_hotel_role("OWNER", "MANAGER"))])
async def update_rate_plan(
    plan_id: str,
    plan_update: RatePlanCreate,
    current_user: CurrentUser,
    session: DbSession,
):
    result = await session.execute(
        select(RatePlan).where(RatePlan.id == plan_id, RatePlan.hotel_id == current_user.hotel_id)
    )
    rate_plan = result.scalar_one_or_none()
    if not rate_plan:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Rate plan not found")

    for key, value in plan_update.model_dump(exclude_unset=True).items():
        setattr(rate_plan, key, value)
    _validate_cancellation_terms(rate_plan)
    session.add(rate_plan)
    await session.commit()
    await session.refresh(rate_plan)
    _clear_rate_caches(current_user.hotel_id)
    return rate_plan


@router.post("/plans", response_model=RatePlanRead, dependencies=[Depends(require_hotel_role("OWNER", "MANAGER"))])
async def create_rate_plan(plan_data: RatePlanCreate, current_user: CurrentUser, session: DbSession):
    rate_plan = RatePlan(**plan_data.model_dump(), hotel_id=current_user.hotel_id)
    _validate_cancellation_terms(rate_plan)
    session.add(rate_plan)
    await session.commit()
    await session.refresh(rate_plan)
    _clear_rate_caches(current_user.hotel_id)
    return rate_plan


@router.delete("/plans/{plan_id}", dependencies=[Depends(require_hotel_role("OWNER", "MANAGER"))])
async def delete_rate_plan(plan_id: str, current_user: CurrentUser, session: DbSession):
    result = await session.execute(
        select(RatePlan).where(RatePlan.id == plan_id, RatePlan.hotel_id == current_user.hotel_id)
    )
    rate_plan = result.scalar_one_or_none()
    if not rate_plan:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Rate plan not found")

    # Its nightly prices go with it: left behind without a plan, they would become
    # the whole room's prices.
    for model in (RoomRate, RateRestriction):
        await session.execute(delete(model).where(model.rate_plan_id == plan_id))
    await session.delete(rate_plan)
    await session.commit()
    _clear_rate_caches(current_user.hotel_id)
    return {"message": "Rate plan deleted"}


