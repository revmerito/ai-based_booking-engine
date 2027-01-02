"""Dashboard changes must reach the booking service's email outbox."""
import pytest

from app.bookings import booking_email


class _Session:
    def __init__(self, calls, error=None):
        self.calls, self.error = calls, error

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        return False

    async def execute(self, statement, values):
        if self.error:
            raise self.error
        self.calls.append((str(statement), values))

    async def commit(self):
        self.calls.append("commit")


@pytest.mark.asyncio
async def test_queue_writes_one_event(monkeypatch):
    calls = []
    monkeypatch.setattr(booking_email, "async_session", lambda: _Session(calls))
    assert await booking_email.queue_booking_email("b1", "booking_cancelled")
    assert "public_booking_outbox" in calls[0][0]
    assert calls[0][1] == {"booking_id": "b1", "event": "booking_cancelled"}
    assert calls[1] == "commit"


@pytest.mark.asyncio
async def test_missing_outbox_reports_false_so_the_old_email_is_sent(monkeypatch):
    monkeypatch.setattr(booking_email, "async_session", lambda: _Session([], RuntimeError("no table")))
    assert await booking_email.queue_booking_email("b1", "booking_confirmed") is False
