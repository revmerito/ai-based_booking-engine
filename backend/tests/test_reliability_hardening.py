"""
Guards for the production-audit findings fixed in this sweep.

These are the kind of defects that never fail loudly in CI — an unbounded
query is just slow, a missing timeout only bites when a third party hangs —
so they get their own explicit assertions.
"""
import pathlib
import re

import httpx
import pytest
from httpx import AsyncClient

from app.core.utils.http import HTTP_TIMEOUT, HTTP_TIMEOUT_LONG

BACKEND_APP = pathlib.Path(__file__).resolve().parent.parent / "app"


class TestOutboundHttpTimeouts:
    """A bare httpx.AsyncClient() has NO timeout — it waits forever. One
    unresponsive third party could pin a worker until the process restarted."""

    def test_no_bare_async_client_in_app_code(self):
        offenders = []
        for path in BACKEND_APP.rglob("*.py"):
            # The helper module names the anti-pattern in its own docstring.
            if path.name == "http.py" and path.parent.name == "utils":
                continue
            for i, line in enumerate(path.read_text(errors="ignore").splitlines(), 1):
                if line.lstrip().startswith("#"):
                    continue
                if re.search(r"httpx\.AsyncClient\(\s*\)", line):
                    offenders.append(f"{path.relative_to(BACKEND_APP.parent)}:{i}")
        assert not offenders, (
            "httpx.AsyncClient() without a timeout waits forever. Use "
            "httpx.AsyncClient(timeout=HTTP_TIMEOUT). Offenders: " + ", ".join(offenders)
        )

    def test_timeouts_are_bounded_and_sane(self):
        for t in (HTTP_TIMEOUT, HTTP_TIMEOUT_LONG):
            assert isinstance(t, httpx.Timeout)
            assert t.connect is not None and t.connect > 0
            assert t.read is not None and t.read > 0
        assert HTTP_TIMEOUT_LONG.read > HTTP_TIMEOUT.read


class TestNoHardcodedAdminEmails:
    """The frontend used to grant itself SUPER_ADMIN from a hardcoded email
    list when the API was unreachable, shipping the founder's address in the
    public JS bundle. Role must come from the backend."""

    def test_frontend_has_no_hardcoded_admin_email_role_grant(self):
        src = BACKEND_APP.parent.parent / "frontend" / "src"
        if not src.exists():  # backend-only checkouts
            pytest.skip("frontend not present")
        offenders = []
        for path in list(src.rglob("*.ts")) + list(src.rglob("*.tsx")):
            text = path.read_text(errors="ignore")
            if "admin_emails" in text and "SUPER_ADMIN" in text:
                offenders.append(str(path.relative_to(src)))
        assert not offenders, (
            "Frontend must not decide SUPER_ADMIN from a hardcoded email list: "
            + ", ".join(offenders)
        )


@pytest.mark.asyncio
class TestPaymentsPagination:
    """GET /payments used to select every payment row a hotel had ever taken."""

    async def test_rejects_out_of_range_limit(self, auth_client: AsyncClient):
        assert (await auth_client.get("/api/v1/payments?limit=0")).status_code == 422
        assert (await auth_client.get("/api/v1/payments?limit=5000")).status_code == 422

    async def test_rejects_negative_offset(self, auth_client: AsyncClient):
        assert (await auth_client.get("/api/v1/payments?offset=-1")).status_code == 422

    async def test_defaults_still_work_for_existing_callers(self, auth_client: AsyncClient):
        """The frontend calls /payments with no query params — that must keep working."""
        r = await auth_client.get("/api/v1/payments")
        assert r.status_code == 200
        assert isinstance(r.json(), list)

    async def test_accepts_valid_pagination(self, auth_client: AsyncClient):
        r = await auth_client.get("/api/v1/payments?limit=10&offset=0")
        assert r.status_code == 200
        assert len(r.json()) <= 10

    async def test_requires_auth(self, client: AsyncClient):
        assert (await client.get("/api/v1/payments")).status_code == 401


class TestCloudflareHeaders:
    """The Pages-served SPA shipped with no security headers at all."""

    def _headers_file(self):
        return BACKEND_APP.parent.parent / "frontend" / "public" / "_headers"

    def test_headers_file_exists(self):
        if not (BACKEND_APP.parent.parent / "frontend").exists():
            pytest.skip("frontend not present")
        assert self._headers_file().exists(), "frontend/public/_headers is missing"

    def test_sets_core_security_headers(self):
        if not (BACKEND_APP.parent.parent / "frontend").exists():
            pytest.skip("frontend not present")
        text = self._headers_file().read_text()
        for header in (
            "X-Content-Type-Options: nosniff",
            "Referrer-Policy:",
            "Strict-Transport-Security:",
        ):
            assert header in text, f"missing {header}"

    def test_does_not_block_widget_embedding(self):
        """The booking + chat widgets are iframed on hotelier sites. A
        frame-ancestors / X-Frame-Options restriction here would break every
        embed in production — that regression has already happened once."""
        if not (BACKEND_APP.parent.parent / "frontend").exists():
            pytest.skip("frontend not present")
        text = self._headers_file().read_text()
        directives = "\n".join(
            l for l in text.splitlines() if not l.strip().startswith("#")
        )
        assert "X-Frame-Options" not in directives
        assert "frame-ancestors" not in directives

    def test_csp_starts_in_report_only_mode(self):
        """A blocking CSP that misses one origin takes the dashboard down and
        cannot be verified from CI."""
        if not (BACKEND_APP.parent.parent / "frontend").exists():
            pytest.skip("frontend not present")
        directives = "\n".join(
            l for l in self._headers_file().read_text().splitlines()
            if not l.strip().startswith("#")
        )
        assert "Content-Security-Policy-Report-Only:" in directives
        assert re.search(r"^\s*Content-Security-Policy:", directives, re.MULTILINE) is None
