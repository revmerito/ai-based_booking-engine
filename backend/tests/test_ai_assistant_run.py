"""The hotelier assistant end to end with a scripted model: no AI provider is called."""
import json
import uuid
from types import SimpleNamespace

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.rooms.room import RoomType

pytestmark = pytest.mark.asyncio


@pytest.fixture
async def assistant(monkeypatch, seeded_hotel):
    """make(*turns) → (agent, seen): `turns` are the model's replies, a text or [(tool, args), …]."""
    import agno.models.openai as openai_models
    from agno.db.in_memory import InMemoryDb
    from agno.models.base import Model
    from agno.models.metrics import MessageMetrics
    from agno.models.response import ModelResponse
    from app.ai_engine import agent as engine_module
    from app.core.db.database import engine

    script, seen, sizes = [], [], []

    class Scripted(Model):
        def __init__(self, id="scripted", **_):
            super().__init__(id=id)

        async def ainvoke(self, *args, **kwargs):
            seen.append({t["function"]["name"] for t in kwargs.get("tools") or []})
            sizes.append(len(json.dumps(kwargs.get("tools"))) + sum(len(str(m.content)) for m in kwargs["messages"]))
            turn = script.pop(0)
            usage = MessageMetrics(input_tokens=90, output_tokens=10, total_tokens=100)
            if isinstance(turn, str):
                return ModelResponse(role="assistant", content=turn, response_usage=usage)
            return ModelResponse(role="assistant", response_usage=usage, tool_calls=[
                {"id": uuid.uuid4().hex, "type": "function", "function": {"name": n, "arguments": json.dumps(a)}}
                for n, a in turn])

        async def ainvoke_stream(self, *args, **kwargs):
            yield await self.ainvoke(*args, **kwargs)

        def invoke(self, *args, **kwargs): raise NotImplementedError
        def invoke_stream(self, *args, **kwargs): raise NotImplementedError
        def _parse_provider_response(self, response, **kwargs): return response
        def _parse_provider_response_delta(self, response): return response

    store = InMemoryDb()
    monkeypatch.setattr(openai_models, "OpenAILike", Scripted)
    monkeypatch.setattr(engine_module, "_get_agent_session_db", lambda: store)

    async def key(*_):
        return "test-key"
    monkeypatch.setattr("app.core.auth.vault.get_hotel_ai_key", key)

    name = f"Lake {uuid.uuid4().hex[:6]}"
    session = AsyncSession(engine, expire_on_commit=False)
    room = RoomType(id=str(uuid.uuid4()), hotel_id=seeded_hotel.id, name=name, base_price=1000.0, total_inventory=2)
    session.add(room)
    await session.commit()
    user = SimpleNamespace(id="u-owner", hotel_id=seeded_hotel.id, role="OWNER", hotel=None)

    async def make(*turns, query=None):
        script[:] = turns
        return await engine_module.create_agent_executor(session, user, user_query=query)

    yield SimpleNamespace(make=make, seen=seen, sizes=sizes, room=room, session=session,
                          owner=engine_module.chat_owner(user))
    await session.delete(room)
    await session.commit()
    await session.close()


async def _price(a):
    await a.session.refresh(a.room)
    return a.room.base_price


async def test_every_question_reaches_every_tool(assistant):
    agent = await assistant.make("hello", query="What are my room rates?")
    await agent.arun("What are my room rates?", user_id=assistant.owner)
    assert {"get_room_inventory", "update_room_price", "create_quick_booking", "find_guest", "get_revenue_trend",
            "block_room_dates", "get_weather_forecast", "get_local_events", "get_competitor_rates"} <= assistant.seen[0]
    assert "cancel_booking" not in assistant.seen[0]
    # About 4 characters a token, paid on every call from the hotel's daily limit.
    assert assistant.sizes[0] < 12_500
    print("SIZE", assistant.sizes)
    agent = await assistant.make("ok", query="cancel booking BK1")
    await agent.arun("cancel booking BK1", user_id=assistant.owner)
    assert "cancel_booking" in assistant.seen[1]


async def test_several_tools_at_once_share_the_database_session(assistant):
    agent = await assistant.make(
        [("get_room_inventory", {}), ("get_pending_approvals", {}), ("get_today", {})], "All good.",
        query="overview")
    result = await agent.arun("overview", user_id=assistant.owner)
    assert result.content == "All good."
    assert not [t.tool_name for t in result.tools if t.tool_call_error]
    assert assistant.room.name in str(result.tools[0].result)


@pytest.mark.parametrize("decision,price", [("proceed", 4001), ("cancel", 1000)])
async def test_a_price_change_waits_for_the_answer(assistant, decision, price):
    """As the page does it: streamed chat, then a new agent for the confirmation."""
    call = ("update_room_price", {"room_name": assistant.room.name, "new_price": 4001})
    agent = await assistant.make([call], query="change price")
    events = [e async for e in agent.arun("change price", user_id=assistant.owner, stream=True, stream_events=True)]
    paused = next(e for e in events if e.event == "TeamRunPaused")
    assert await _price(assistant) == 1000

    from app.ai_assistant.agent import _build_confirmation_prompt
    assert assistant.room.name in _build_confirmation_prompt(paused)

    agent = await assistant.make("Done.")
    other_hotel = assistant.owner.split(":")[0] + ":another-hotel"
    assert await agent.aget_run_output(paused.run_id, paused.session_id, user_id=other_hotel) is None
    run = await agent.aget_run_output(paused.run_id, paused.session_id, user_id=assistant.owner)
    assert run.is_paused
    from app.ai_engine.ai_usage import extract_total_tokens
    assert extract_total_tokens(run) == 100
    for request in run.active_requirements:
        request.confirm() if decision == "proceed" else request.reject(note="no")
    result = await agent.acontinue_run(run_response=run, requirements=run.requirements, session_id=paused.session_id, user_id=assistant.owner)
    assert result.content == "Done." and not result.is_paused
    assert extract_total_tokens(result) == 200  # the paused part included
    assert await _price(assistant) == price


async def test_streamed_answer_ends_with_the_events_the_page_reads(assistant):
    agent = await assistant.make([("get_room_inventory", {})], "Lake is 1000.", query="rates")
    events = [e async for e in agent.arun("rates", user_id=assistant.owner, stream=True, stream_events=True)]
    names = [e.event for e in events]
    assert "TeamToolCallStarted" in names and "TeamRunContent" in names
    done = next(e for e in events if e.event == "TeamRunCompleted")
    assert done.content == "Lake is 1000." and done.session_id


async def test_the_answer_leaves_out_the_introduction():
    from app.ai_engine.answers import final_text
    m = lambda role, content, **kw: SimpleNamespace(role=role, content=content, tool_calls=kw.get("calls"), from_history=False)
    run = SimpleNamespace(content="I'll look.# Rates", messages=[
        m("user", "rates?"), m("assistant", "I'll look.", calls=[1]), m("tool", "1000"), m("assistant", "# Rates")])
    assert final_text(run) == "# Rates"
    assert final_text(SimpleNamespace(content="Hello")) == "Hello"


async def test_the_page_gets_the_answer_first_and_then_what_to_ask_next(assistant, monkeypatch):
    """The real chat endpoint, from the message to the lines the page reads."""
    from httpx import ASGITransport, AsyncClient
    from app.ai_assistant import agent as page
    from app.core.auth.deps import get_current_active_user
    from main import app

    agent = await assistant.make(
        [("get_room_inventory", {})], "Lake is 1000.",
        json.dumps({"suggestions": ["Show free rooms this weekend", "Show revenue this month"]}), query="rates")

    async def ready(*_, **__):
        return agent

    async def free(*_, **__):
        return None
    monkeypatch.setattr("app.ai_engine.agent.create_agent_executor", ready)
    monkeypatch.setattr(page, "enforce_ai_token_quota", free)
    monkeypatch.setattr(page, "record_usage_soon", lambda *_, **__: None)
    user = SimpleNamespace(id="u-owner", hotel_id=assistant.room.hotel_id, role="OWNER",
                           hotel=SimpleNamespace(feature_ai_agent=True, feature_ai_assistant=True))
    app.dependency_overrides[get_current_active_user] = lambda: user
    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            reply = await client.post("/api/v1/agent/chat/stream", json={"message": "rates"})
    finally:
        app.dependency_overrides.pop(get_current_active_user, None)
    lines = [json.loads(line[6:]) for line in reply.text.splitlines() if line.startswith("data: ")]
    kinds = [line["type"] for line in lines]
    assert [line["delta"] for line in lines if line["type"] == "content"] == ["Lake is 1000."]  # once
    assert kinds.index("content") < kinds.index("followups") < kinds.index("done")
    assert next(line for line in lines if line["type"] == "followups")["items"] == [
        "Show free rooms this weekend", "Show revenue this month"]
