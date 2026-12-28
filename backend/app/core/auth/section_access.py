"""Dashboard sections each hotel role may use, enforced on the API.

Staff tick these per hotel in the Super Admin console
(hotel.settings.role_permissions). The sidebar hides the pages; this stops the
same person from calling the endpoints directly. Defaults and section names
mirror frontend/src/core/lib/rolePermissions.ts.
"""
DEFAULT_ROLE_SECTIONS = {
    "MANAGER": (
        "/dashboard", "/analytics", "/reports", "/rooms", "/rates", "/rate-shopper", "/availability",
        "/bookings", "/taxes", "/guests", "/payments", "/reviews", "/loyalty", "/addons",
        "/revenue/pricing", "/revenue/recovery", "/settings",
    ),
    "STAFF": ("/availability", "/bookings", "/guests"),
}

_API = "/api/v1"
# (path prefix, sections that use it, reads are checked too). First match wins.
# Reads are left open where other pages need the data, e.g. rooms and rate plans
# in the New Booking form.
_RULES = tuple((_API + prefix, sections, reads) for prefix, sections, reads in (
    ("/analytics", ("/analytics", "/reports"), True),
    ("/reports", ("/analytics", "/reports"), True),
    ("/agent/usage", ("/agent", "/analytics"), True),
    ("/agent", ("/agent",), True),
    ("/knowledge-base", ("/agent", "/integration", "/settings"), False),
    ("/dashboard/rate-shopper", ("/rate-shopper",), True),
    ("/competitors", ("/rate-shopper",), True),
    ("/integration/google", ("/reviews",), True),
    ("/integration/settings", ("/integration", "/settings"), True),
    ("/integration", ("/integration",), True),
    ("/channel-manager", ("/channel-settings",), True),
    ("/loyalty", ("/loyalty",), True),
    ("/revenue/pricing-rules", ("/revenue/pricing",), True),
    ("/revenue/recovery", ("/revenue/recovery",), True),
    ("/payments", ("/payments",), True),
    ("/bookings/guests", ("/guests",), True),
    ("/bookings", ("/bookings", "/availability"), False),
    ("/leads", ("/bookings",), False),
    ("/availability", ("/availability", "/rooms"), False),
    ("/rooms", ("/rooms",), False),
    ("/amenities", ("/rooms", "/addons"), False),
    ("/rates", ("/rates", "/rooms"), False),
    ("/addons", ("/addons",), False),
    ("/promos/validate", (), False),
    ("/promos", ("/settings",), False),
    ("/hotels/me/social-proof", ("/settings",), False),
    ("/hotels/me", ("/settings", "/taxes", "/rooms", "/integration"), False),
))


def section_denied(hotel, role: str, path: str, method: str) -> bool:
    """May this role not make this request? Owners and Staybooker staff always may."""
    if role not in DEFAULT_ROLE_SECTIONS or hotel is None:
        return False
    for prefix, sections, reads in _RULES:
        if path == prefix or path.startswith(prefix + "/"):
            if not sections or (method in ("GET", "HEAD") and not reads):
                return False
            saved = (getattr(hotel, "settings", None) or {}).get("role_permissions") or {}
            allowed = saved.get(role) or DEFAULT_ROLE_SECTIONS[role]
            return not any(section in allowed for section in sections)
    return False
