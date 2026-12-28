"""
Availability package.
Splits the original monolithic availability.py into focused sub-modules:
  helpers.py  — _assert_room_type_owned, clear_availability_cache
  rate_calendar.py — nightly prices and stay rules, per room or rate plan
  read.py     — GET /availability, GET /rate-calendar, GET /blocks
  write.py    — POST /blocks, DELETE /blocks/{id}, POST /rates,
                POST /weekend-update, POST /copy, POST /bulk
"""
from fastapi import APIRouter

from .read import router as _read_router
from .write import router as _write_router

# Re-export so all existing callers keep working:
#   from app.calendar import clear_availability_cache
from .helpers import clear_availability_cache  # noqa: F401

# Sub-routers own the /availability prefix — outer router is just a combiner.
router = APIRouter()
router.include_router(_read_router)
router.include_router(_write_router)

