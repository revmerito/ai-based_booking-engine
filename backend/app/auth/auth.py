"""
Authentication Router

Login is handled by Supabase. There is no signup or self-onboarding here:
Staybooker staff create every hotel and login in the Super Admin console.
"""
from fastapi import APIRouter

router = APIRouter(prefix="/auth", tags=["Authentication"])
