"""
Tests for the in-process AI quota fallback (AI-08).

When the usage counter cannot be read the per-agent daily cost cap must NOT silently fail
open. The in-process fallback in ai_usage.py enforces a conservative per-process
floor instead, keyed by agent_type + hotel_id.
"""
import pytest
from fastapi import HTTPException

import app.ai_engine.ai_usage as ai_usage


def _reset_fallback():
    ai_usage._fb_day = None
    ai_usage._fb_counts.clear()


def test_inprocess_fallback_enforces_cap(monkeypatch):
    _reset_fallback()
    # Override token estimate so per_process_cap = max(5, limit // 10)
    # With limit=60: cap = max(5, 6) = 6
    monkeypatch.setattr(ai_usage, "_APPROX_TOKENS_PER_REQ", 1)
    day = "20260610"
    limit = 60  # per_process_cap = max(5, 60 // 10) = 6

    for _ in range(6):
        ai_usage._enforce_inprocess_fallback("guest", "hotel-A", day, limit)

    with pytest.raises(HTTPException) as exc:
        ai_usage._enforce_inprocess_fallback("guest", "hotel-A", day, limit)
    assert exc.value.status_code == 429


def test_inprocess_fallback_is_per_hotel(monkeypatch):
    _reset_fallback()
    monkeypatch.setattr(ai_usage, "_APPROX_TOKENS_PER_REQ", 1)
    day = "20260610"
    limit = 50  # per_process_cap = max(5, 5) = 5

    for _ in range(5):
        ai_usage._enforce_inprocess_fallback("guest", "hotel-A", day, limit)
    # Different hotel has its own independent counter — must not raise.
    ai_usage._enforce_inprocess_fallback("guest", "hotel-B", day, limit)


def test_inprocess_fallback_resets_on_new_day(monkeypatch):
    _reset_fallback()
    monkeypatch.setattr(ai_usage, "_APPROX_TOKENS_PER_REQ", 1)
    limit = 50  # per_process_cap = 5

    for _ in range(5):
        ai_usage._enforce_inprocess_fallback("guest", "hotel-A", "20260610", limit)
    with pytest.raises(HTTPException):
        ai_usage._enforce_inprocess_fallback("guest", "hotel-A", "20260610", limit)

    # New day -> counter resets, must not raise.
    ai_usage._enforce_inprocess_fallback("guest", "hotel-A", "20260611", limit)


def test_inprocess_fallback_is_per_agent_type(monkeypatch):
    _reset_fallback()
    monkeypatch.setattr(ai_usage, "_APPROX_TOKENS_PER_REQ", 1)
    day = "20260610"
    limit = 50  # per_process_cap = 5

    for _ in range(5):
        ai_usage._enforce_inprocess_fallback("guest", "hotel-A", day, limit)
    # Same hotel but different agent type has its own counter — must not raise.
    ai_usage._enforce_inprocess_fallback("whatsapp", "hotel-A", day, limit)


# ─── One counter for the limit and the Usage tab ────────────────────────────────

class _Run:
    def __init__(self, total_tokens):
        self.metrics = {"total_tokens": total_tokens}


async def _usage(hotel_id, agent="hotelier"):
    return (await ai_usage.read_ai_usage_db(hotel_id, 1))[agent]


@pytest.mark.asyncio
async def test_messages_people_and_tokens_are_counted(seeded_hotel):
    before = await _usage(seeded_hotel.id, "whatsapp")
    for tokens, phone in ((300, "+91999"), (200, "+91999"), (100, "+91888")):
        await ai_usage.persist_ai_usage_db(seeded_hotel.id, _Run(tokens), "whatsapp", phone)
    after = await _usage(seeded_hotel.id, "whatsapp")
    assert sum(after["daily_tokens"].values()) - sum(before["daily_tokens"].values()) == 600
    assert after["messages_today"] - before["messages_today"] == 3
    assert after["unique_users_today"] - before["unique_users_today"] == 2


@pytest.mark.asyncio
async def test_a_confirmed_action_is_not_counted_twice(seeded_hotel):
    """The run is recorded when it pauses; its later total includes that part."""
    before = await _usage(seeded_hotel.id)
    await ai_usage.persist_ai_usage_db(seeded_hotel.id, _Run(3000), user_identifier="u")
    await ai_usage.persist_ai_usage_db(seeded_hotel.id, _Run(5000), user_identifier="u", already_recorded=3000)
    after = await _usage(seeded_hotel.id)
    assert sum(after["daily_tokens"].values()) - sum(before["daily_tokens"].values()) == 5000
    assert after["messages_today"] - before["messages_today"] == 1


@pytest.mark.asyncio
async def test_a_renewed_plan_still_has_its_limit(seeded_hotel):
    """Renewing leaves the expired row behind; two rows used to switch the limit off."""
    from datetime import timedelta
    from sqlalchemy.ext.asyncio import AsyncSession
    from app.core.db.database import engine
    from app.superadmin.subscriptions.subscription import Subscription

    now = ai_usage.utcnow()
    async with AsyncSession(engine, expire_on_commit=False) as s:
        rows = [Subscription(hotel_id=seeded_hotel.id, plan_name="Basic", status=status, amount=1,
                             end_date=now + timedelta(days=9), ai_hotelier_daily_limit=limit)
                for status, limit in (("expired", 10_000_000), ("active", 10))]
        s.add_all(rows)
        await s.commit()
        try:
            await ai_usage.persist_ai_usage_db(seeded_hotel.id, _Run(50), user_identifier="u")
            with pytest.raises(HTTPException) as exc:
                await ai_usage.enforce_ai_token_quota("hotelier", seeded_hotel.id, s)
            assert exc.value.status_code == 429
        finally:
            for row in rows:
                await s.delete(row)
            await s.commit()


def test_identifier_is_stored_hashed():
    assert "guest" not in ai_usage._hash_id("guest@example.com")
