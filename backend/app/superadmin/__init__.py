from fastapi import APIRouter, Depends

from .hotels.hotels import router as hotels_router, get_super_admin
from .dashboard.users import router as users_router

# Keep cross-used MODELS imported at startup so create_all builds their tables
# even though their admin routers were removed. The rest of the app (auth,
# quota enforcement, hotel/user chain links) depends on these tables existing.
from .platform.platform_model import SuperAdminRole  # noqa: F401 — require_permission()
from .subscriptions.subscription import Subscription  # noqa: F401 — AI quota / billing
from .chains.chain import Chain  # noqa: F401 — hotel & user chain association

# Scope trimmed (2026-06-20): the Super Admin surface is intentionally reduced to
# the two things needed at current scale —
#   1. Hotels — list + per-hotel feature toggles (the control centre)
#   2. Users  — add/manage hotel staff and their access
# The previous tabs (subscriptions, commissions, payouts, KYC, tickets, revenue,
# health, cache, sessions, integrations, chains/bulk, platform, exports) and their
# routers were removed. Shared MODELS that the rest of the app still depends on are
# kept (subscriptions.subscription.Subscription, chains.chain.Chain,
# platform.platform_model TAB_PERMISSIONS/SuperAdminRole, platform.sessions token
# helpers) — only their admin routers/pages are gone.
#   Base safety net (2026-08-03): every route under /superadmin/* now requires
#   at minimum SUPER_ADMIN role, enforced here at the router level — not just
#   per-route via require_permission(). A route added later without its own
#   explicit permission dependency previously fell open to any authenticated
#   user; now the worst case is "any super admin", never "any logged-in user".
#   Fine-grained require_permission() checks on individual routes are unchanged
#   and still layer on top of this for specific actions.
router = APIRouter(
    prefix="/superadmin",
    tags=["Super Admin"],
    dependencies=[Depends(get_super_admin)],
)
router.include_router(hotels_router)
router.include_router(users_router)
