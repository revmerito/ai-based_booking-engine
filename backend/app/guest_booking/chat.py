from typing import List, Optional, Any, Dict
from datetime import date
from fastapi import APIRouter, HTTPException, Query, Depends, status, BackgroundTasks
from sqlmodel import select, and_, or_
from pydantic import BaseModel, EmailStr
import uuid
import logging
from app.core.db.database import get_session
from app.core.auth.deps import DbSession
from app.ai_engine.ai_usage import (
    enforce_ai_token_quota,
    persist_ai_usage_db as _persist_ai_usage_db,
    record_usage_soon,
)
from app.brand_console.hotel import Hotel, HotelRead
from app.rooms.room import RoomType, RoomTypeRead, RoomBlock
from app.bookings.booking import Booking, BookingStatus, Guest
from app.rate_plans.rates_model import RatePlan, RoomRate
from app.ai_engine.answers import AgentRunFailed, answer_text
from app.rate_plans.promo import PromoCode
from app.core.cache.redis_client import redis_client
import json
from app.services.email_service import get_email_service
from app.core.utils.time import utcnow
from app.core.utils.feature_flags import assert_hotel_not_paused

router = APIRouter(prefix="/public", tags=["Public"])
logger = logging.getLogger(__name__)

# Max characters accepted from a guest chat message. Caps the prompt-injection
# and token-cost surface — a real guest question is never this long, but an
# attacker could otherwise paste a huge instruction payload to fight the system
# prompt or burn tokens. The agent still has tool_call_limit + max_tokens caps.
_MAX_GUEST_MSG_CHARS = 2000


def _bound_guest_text(text: Optional[str]) -> str:
    if not text:
        return ""
    text = str(text)
    return text[:_MAX_GUEST_MSG_CHARS]

class RateOption(BaseModel):
    id: str # rate_plan_id
    name: str # rate_plan_name (e.g. "Room Only", "Breakfast Included")
    meal_plan_code: str
    price_per_night: float
    total_price: float
    inclusions: List[str]
    is_refundable: bool = True
    cancellation_policy: Optional[str] = None
    savings_text: Optional[str] = None # e.g. "Save INR 2,000"
    is_package: bool = False
    image_url: Optional[str] = None

class PublicRoomSearchResult(RoomTypeRead):
    """
    Extended room response for public search.
    Includes calculated price and availability.
    """
    available_rooms: int
    price_starting_at: float
    rate_options: List[RateOption]


async def resolve_hotel_id(identifier: str, session: DbSession) -> str:
    # Normalize identifier (convert spaces and %20 to hyphens, lowercase)
    normalized = identifier.strip().replace("%20", "-").replace(" ", "-").lower()
    
    cache_key = f"public:slug-to-id:{normalized}"
    try:
        cached = redis_client.get_value(cache_key)
        if cached:
            return cached
    except Exception as e:
        logger.error(f"Failed to get slug-to-id cache: {e}")

    # Query DB
    query = select(Hotel).where(or_(Hotel.slug == normalized, Hotel.id == identifier, Hotel.id == normalized))
    result = await session.execute(query)
    hotel = result.scalar_one_or_none()
    
    if hotel:
        # Cache mapping
        try:
            redis_client.set_value(f"public:slug-to-id:{hotel.slug}", hotel.id, expire=86400)
            redis_client.set_value(f"public:slug-to-id:{hotel.id}", hotel.id, expire=86400)
            if normalized != hotel.slug:
                redis_client.set_value(f"public:slug-to-id:{normalized}", hotel.id, expire=86400)
        except Exception as e:
            logger.error(f"Failed to set slug-to-id cache: {e}")
        return hotel.id
    return identifier


# --- Public Booking Schemas ---
class PublicGuestCreate(BaseModel):
    first_name: str
    last_name: str
    email: str
    phone: str
    nationality: str = "IN"
    id_type: str = "passport"
    id_number: str = "PENDING"

class PublicRoomBooking(BaseModel):
    room_type_id: str
    room_type_name: str
    price_per_night: float
    total_price: float
    guests: int = 1
    rate_plan_id: Optional[str] = None
    rate_plan_name: Optional[str] = None

class PublicAddOn(BaseModel):
    id: str
    name: str
    price: float

class PublicBookingCreate(BaseModel):
    check_in: date
    check_out: date
    guest: PublicGuestCreate
    rooms: List[PublicRoomBooking]
    addons: List[PublicAddOn] = []
    special_requests: Optional[str] = None
    promo_code: Optional[str] = None
    payment_method: Optional[str] = None

class PublicBookingResponse(BaseModel):
    id: str
    booking_number: str
    status: str
    check_in: date
    check_out: date
    total_amount: float
    guest: dict
    rooms: List[dict]



def generate_booking_number() -> str:
    """Unique booking number generate karta hai"""
    timestamp = utcnow().strftime("%Y%m%d")
    unique_part = str(uuid.uuid4())[:6].upper()
    return f"BK{timestamp}{unique_part}"


# --- Guest AI Chat ---

class GuestChatRequest(BaseModel):
    hotel_slug: str
    message: str
    history: List[Dict[str, str]] = [] # [{"role": "user", "content": "Hi"}, {"role": "assistant", "content": "Hello"}]

class GuestChatResponse(BaseModel):
    response: str

from fastapi import Request
from fastapi.responses import StreamingResponse
from app.core.utils.limiter import limiter, get_real_ip


# ---------------------------------------------------------------------------
# Pre-warm: populate hotel data cache before first guest message
# ---------------------------------------------------------------------------

@router.post("/chat/warm/{hotel_slug}", status_code=204)
@limiter.limit("30/minute")
async def prewarm_guest_agent_cache(request: Request, hotel_slug: str, session: DbSession):
    """
    Pre-warm the hotel data cache for a given slug.
    Call this on widget load so the first guest message hits cache, not DB.
    """
    hotel_id = await resolve_hotel_id(hotel_slug, session)
    from app.ai_engine.guest_agent import _fetch_hotel_data
    await _fetch_hotel_data(session, hotel_id)


_OFFLINE = "The AI concierge is offline for this hotel. Please contact the front desk directly."
_FAILED = "I can't answer right now. Please try again in a while, or contact the hotel directly."


async def hotel_ai_config(session, hotel) -> dict:
    """The AI provider, key and model this hotel uses."""
    from app.core.auth.vault import get_hotel_ai_key
    from app.integration.integration import IntegrationSettings
    settings = (await session.execute(
        select(IntegrationSettings).where(IntegrationSettings.hotel_id == hotel.id)
    )).scalar_one_or_none()

    def configured(name: str):
        return getattr(settings, name, None) or getattr(hotel, name, None)

    return {
        "provider": configured("ai_provider"),
        "key": await get_hotel_ai_key(session, settings, hotel),
        "model": configured("ai_model"),
        "base_url": configured("ai_base_url"),
        "max_tokens": configured("ai_max_tokens"),
    }


class _GuestChat:
    """One message to a hotel's concierge: who answers, and what it reads."""

    def __init__(self, session, hotel, config: dict, messages: list, agent):
        self.session, self.hotel, self.config = session, hotel, config
        self.messages, self.agent = messages, agent

    @classmethod
    async def open(cls, payload: GuestChatRequest, session) -> "_GuestChat":
        from agno.agent import Message
        from app.ai_engine.guest_agent import create_guest_agent_graph, plain_text
        from app.core.auth.deps import check_hotel_feature

        hotel = (await session.execute(select(Hotel).where(
            or_(Hotel.slug == payload.hotel_slug, Hotel.id == payload.hotel_slug)
        ))).scalars().first()
        if not hotel:
            raise HTTPException(status_code=404, detail="Hotel not found")
        assert_hotel_not_paused(hotel)
        # Deactivated hotels must be indistinguishable from non-existent ones.
        if not getattr(hotel, "is_active", True):
            raise HTTPException(status_code=404, detail="Hotel not found")
        check_hotel_feature(hotel, "feature_guest_bot")
        # The hotel's own daily AI budget: the limit per address can be spoofed.
        await enforce_ai_token_quota("guest", hotel.id, session)

        config = await hotel_ai_config(session, hotel)
        # The page sends the chat so far: bound it like the message itself.
        messages = []
        for msg in payload.history[-20:]:
            role, text = msg.get("role"), plain_text(_bound_guest_text(msg.get("content")))
            if role in ("user", "assistant") and text:
                messages.append(Message(role=role, content=text))
        messages.append(Message(role="user", content=_bound_guest_text(payload.message)))

        agent = await create_guest_agent_graph(
            session, hotel.id, config["provider"], config["key"], config["model"],
            config["base_url"], hotel.name, config["max_tokens"])
        return cls(session, hotel, config, messages, agent)

    async def second_try(self, text: str):
        """Once more, when the answer promised a booking card that is not there. None if that is not so."""
        from agno.agent import Message
        from app.ai_engine.guest_agent import NO_CARD_NOTE, card_is_missing
        if not card_is_missing(self.agent, text):
            return None
        logger.warning("Guest agent for hotel %s promised a booking card without preparing it", self.hotel.id)
        return await self.agent.arun(self.messages + [
            Message(role="assistant", content=text), Message(role="user", content=NO_CARD_NOTE)])

    async def answer_without_tools(self):
        """For when the provider refuses the tools or a tool breaks. Raises when it fails too."""
        from agno.agent import Agent
        from app.ai_engine.guest_agent import get_guest_system_prompt_content
        from app.ai_engine.providers import (
            clamp_max_tokens, normalize_provider, resolve_base_url, resolve_default_model,
        )

        provider = normalize_provider(self.config["provider"] or "", self.config["key"])
        limit = clamp_max_tokens(self.config["max_tokens"])
        if provider in ("gemini", "google"):
            from agno.models.google import Gemini
            model = Gemini(id=self.config["model"] or "gemini-1.5-flash", api_key=self.config["key"],
                           max_output_tokens=limit)
        elif provider == "deepseek":
            from agno.models.deepseek import DeepSeek
            model = DeepSeek(id=self.config["model"] or "deepseek-flash", api_key=self.config["key"],
                             use_thinking=False, max_tokens=limit)
        else:
            from agno.models.openai import OpenAILike
            model = OpenAILike(id=self.config["model"] or resolve_default_model(provider), api_key=self.config["key"],
                               base_url=resolve_base_url(provider, self.config["base_url"]), max_tokens=limit)
        prompt = await get_guest_system_prompt_content(self.session, self.hotel.id, self.hotel.name)
        prompt += ("\nYour tools are not working right now: do not state free rooms or prices for dates, and do not "
                   "take a booking. Point the guest to the search on this page or to the hotel's contact.")
        return await Agent(model=model, instructions=prompt).arun(self.messages)


@router.post("/chat/guest", response_model=GuestChatResponse)
@limiter.limit("15/minute;200/day")  # one visitor must not use up the hotel's day
async def chat_with_guest_ai(
    request: Request,
    payload: GuestChatRequest,
    session: DbSession
):
    """The guests' concierge, answer in one piece."""
    from app.ai_engine.guest_agent import with_attachments
    try:
        chat = await _GuestChat.open(payload, session)
        if not chat.agent:
            return GuestChatResponse(response=_OFFLINE)
        # The address tells real visitors apart in the usage report.
        visitor = get_real_ip(request)
        try:
            result = await chat.agent.arun(chat.messages)
            await _persist_ai_usage_db(chat.hotel.id, result, agent_type="guest", user_identifier=visitor)
            again = await chat.second_try(answer_text(result))
            if again:
                await _persist_ai_usage_db(chat.hotel.id, again, agent_type="guest", user_identifier=visitor)
            return GuestChatResponse(response=with_attachments(chat.agent, answer_text(again or result)))
        except Exception as problem:
            logger.warning("Guest agent failed for hotel %s, retrying without tools: %s", chat.hotel.id, problem)
            result = await chat.answer_without_tools()
            await _persist_ai_usage_db(chat.hotel.id, result, agent_type="guest", user_identifier=visitor)
            return GuestChatResponse(response=answer_text(result))
    except HTTPException:
        raise
    except Exception:
        logger.exception("Guest chat failed for %s", payload.hotel_slug)
        return GuestChatResponse(response=_FAILED)


@router.post("/chat/guest/stream")
@limiter.limit("15/minute;200/day")  # one visitor must not use up the hotel's day
async def stream_guest_ai(
    request: Request,
    payload: GuestChatRequest,
    session: DbSession,
):
    """
    The same as server-sent events, so the answer appears while it is written:
    {"token"} more text, {"reset"} the text so far was only an introduction to a lookup,
    {"final"} the whole answer with its pictures and booking card, then [DONE].
    """
    from app.ai_engine.guest_agent import with_attachments
    try:
        chat = await _GuestChat.open(payload, session)
    except HTTPException:
        raise
    except Exception:
        logger.exception("Guest chat could not start for %s", payload.hotel_slug)
        raise HTTPException(status_code=500, detail="Failed to initialize AI agent")
    visitor = get_real_ip(request)

    def event(**data) -> str:
        return f"data: {json.dumps(data)}\n\n"

    async def events():
        if not chat.agent:
            yield event(final=_OFFLINE)
            yield "data: [DONE]\n\n"
            return
        answer, finished = "", None
        try:
            async for evt in chat.agent.arun(chat.messages, stream=True, stream_events=True):
                kind = getattr(evt, "event", "")
                if kind == "RunError":
                    raise AgentRunFailed(getattr(evt, "content", None) or "AI run failed")
                if kind == "ToolCallStarted":
                    answer = ""
                    yield event(reset=True)
                elif kind == "RunContent" and isinstance(evt.content, str) and evt.content:
                    answer += evt.content
                    yield event(token=evt.content)
                elif kind == "RunCompleted":
                    finished = evt
            text = answer.strip() or str(getattr(finished, "content", None) or "")
            if not text:
                raise AgentRunFailed("The AI gave no answer")
            again = await chat.second_try(text)
            if again:
                record_usage_soon(chat.hotel.id, again, agent_type="guest", user_identifier=visitor)
                text = answer_text(again)
            yield event(final=with_attachments(chat.agent, text))
        except Exception as problem:
            logger.warning("Guest agent failed for hotel %s, retrying without tools: %s", chat.hotel.id, problem)
            try:
                finished = await chat.answer_without_tools()
                yield event(final=answer_text(finished))
            except Exception:
                logger.exception("Guest chat failed for hotel %s", chat.hotel.id)
                yield event(final=_FAILED)
        finally:
            # Also when the guest closes the page half way.
            if finished is not None:
                record_usage_soon(chat.hotel.id, finished, agent_type="guest", user_identifier=visitor)
        yield "data: [DONE]\n\n"

    return StreamingResponse(
        events(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
