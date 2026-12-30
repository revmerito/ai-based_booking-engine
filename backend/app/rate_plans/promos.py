from fastapi import APIRouter, Depends, HTTPException, Query
from sqlmodel import select, or_
from typing import List, Optional
from datetime import datetime, date

from app.core.auth.deps import DbSession, CurrentUser
from app.rate_plans.promo import PromoCode, PromoCodeCreate
from app.brand_console.hotel import Hotel

router = APIRouter()

@router.get("/", response_model=List[PromoCode])
async def list_promos(
    current_user: CurrentUser,
    session: DbSession
):
    """List all promo codes for a hotel"""
    query = select(PromoCode).where(PromoCode.hotel_id == current_user.hotel_id)
    result = await session.execute(query)
    return result.scalars().all()

@router.post("/", response_model=PromoCode)
async def create_promo(
    promo_in: PromoCodeCreate,
    current_user: CurrentUser,
    session: DbSession
):
    """Create a new promo code.

    Body is validated via PromoCodeCreate (not the table model) so bad/missing
    input fails as a clean 422 instead of a 500 at DB commit, and the client
    can't mass-assign server-owned fields.
    """
    # Check if code exists (tenant-scoped)
    existing_query = select(PromoCode).where(
        PromoCode.code == promo_in.code,
        PromoCode.hotel_id == current_user.hotel_id
    )
    result = await session.execute(existing_query)
    if result.scalar_one_or_none():
        raise HTTPException(status_code=400, detail="Promo code already exists")

    promo = PromoCode(
        **promo_in.model_dump(),
        hotel_id=current_user.hotel_id,  # server-set: tenant isolation
    )
    session.add(promo)
    await session.commit()
    await session.refresh(promo)
    return promo

@router.delete("/{promo_id}")
async def delete_promo(
    promo_id: str,
    current_user: CurrentUser,
    session: DbSession
):
    """Delete a promo code"""
    promo = await session.get(PromoCode, promo_id)
    if not promo or promo.hotel_id != current_user.hotel_id:
        raise HTTPException(status_code=404, detail="Promo not found")
        
    await session.delete(promo)
    await session.commit()
    return {"ok": True}

from pydantic import BaseModel

class ValidatePromoRequest(BaseModel):
    code: str
    hotel_id: str
    booking_amount: float
    nights: int = 0  # needed to price a "free_night" reward

from app.core.utils.limiter import limiter
from fastapi import Request

@router.post("/validate")
@limiter.limit("10/minute")
async def validate_promo(
    request: Request,
    payload: ValidatePromoRequest,
    session: DbSession
):
    """
    Validate a promo code and calculate discount.
    Returns: { "valid": bool, "discount": float, "final_amount": float, "message": str }
    """
    code = payload.code
    hotel_id = payload.hotel_id
    booking_amount = payload.booking_amount

    # Get hotel's chain_id
    hotel_res = await session.execute(select(Hotel.chain_id).where(Hotel.id == hotel_id))
    chain_id = hotel_res.scalar_one_or_none()

    # A hotel outside any chain must only match its own codes: comparing with a
    # NULL chain_id would match every other hotel's codes too.
    scope = PromoCode.hotel_id == hotel_id
    if chain_id:
        scope = or_(scope, PromoCode.chain_id == chain_id)
    query = select(PromoCode).where(
        PromoCode.code == code,
        scope,
        PromoCode.is_active == True
    ).order_by(PromoCode.id)
    result = await session.execute(query)
    # The hotel and its chain may both use the same code.
    promo = result.scalars().first()
    
    if not promo:
        return {"valid": False, "message": "Invalid coupon code", "discount": 0}
        
    # Check Dates
    today = date.today()
    if promo.start_date and today < promo.start_date:
        return {"valid": False, "message": "Coupon not yet active", "discount": 0}
    if promo.end_date and today > promo.end_date:
        return {"valid": False, "message": "Coupon expired", "discount": 0}
        
    # Check Usage
    if promo.max_usage is not None and promo.current_usage >= promo.max_usage:
        return {"valid": False, "message": "Coupon usage limit exceeded", "discount": 0}
        
    # Calculate Discount
    discount = 0.0
    if promo.discount_type == "percentage":
        discount = (booking_amount * promo.discount_value) / 100
    elif promo.discount_type == "free_night":
        discount = booking_amount / payload.nights if payload.nights > 0 else 0.0
    else:
        discount = promo.discount_value
        
    # Ensure discount doesn't exceed total amount
    if discount > booking_amount:
        discount = booking_amount
        
    return {
        "valid": True,
        "code": promo.code,
        "discount": round(discount, 2),
        "final_amount": round(booking_amount - discount, 2),
        "message": "Coupon applied successfully!"
    }

