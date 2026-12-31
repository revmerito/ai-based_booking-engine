"""
What the hotel teaches its guest concierge: its own answers to guests' questions,
written in the dashboard (AI Assistant > Teach AI), and the questions the concierge
could not answer, which wait there for an answer.

The concierge reads the answers in its prompt (see guest_agent.py), so they work in
any language and with any AI provider, without a separate search service.
"""
from datetime import datetime
import re
from typing import List
import uuid

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlmodel import SQLModel, Field, select, func
from sqlalchemy import Column, Text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.auth.deps import CurrentUser, DbSession, require_hotel_role

router = APIRouter(prefix="/knowledge-base", tags=["AI Knowledge Base"])

_MAX_TITLE_LEN = 200
_MAX_CONTENT_LEN = 2000
_MAX_ANSWERS = 100
_MAX_QUESTIONS = 50

ANSWER = "custom"
QUESTION = "question"  # asked by a guest, not answered yet: no content


class HotelKnowledgeChunk(SQLModel, table=True):
    __tablename__ = "hotel_knowledge_chunks"

    id: str = Field(default_factory=lambda: str(uuid.uuid4()), primary_key=True)
    hotel_id: str = Field(foreign_key="hotels.id", ondelete="CASCADE", index=True)
    source_type: str = Field(default=ANSWER, max_length=50)
    title: str = Field(max_length=_MAX_TITLE_LEN)
    content: str = Field(sa_column=Column(Text))
    created_at: datetime = Field(default_factory=datetime.utcnow)
    updated_at: datetime = Field(default_factory=datetime.utcnow)


class KnowledgeChunkWrite(BaseModel):
    title: str
    content: str


class KnowledgeChunkRead(BaseModel):
    id: str
    title: str
    content: str
    source_type: str
    created_at: datetime


async def _count(session: AsyncSession, hotel_id: str, kind: str) -> int:
    return (await session.execute(select(func.count()).select_from(HotelKnowledgeChunk).where(
        HotelKnowledgeChunk.hotel_id == hotel_id, HotelKnowledgeChunk.source_type == kind))).scalar_one()


async def taught_answers(session: AsyncSession, hotel_id: str) -> List[dict]:
    """The hotel's own answers, oldest first."""
    rows = (await session.execute(
        select(HotelKnowledgeChunk.title, HotelKnowledgeChunk.content)
        .where(HotelKnowledgeChunk.hotel_id == hotel_id, HotelKnowledgeChunk.source_type == ANSWER)
        .order_by(HotelKnowledgeChunk.created_at, HotelKnowledgeChunk.id))).all()
    return [{"title": title, "content": content} for title, content in rows]


async def note_question(session: AsyncSession, hotel_id: str, question: str) -> None:
    """Keep a question the concierge could not answer. Strangers write these: no
    contact details, no repeats, and no more than the hotel can read."""
    from app.brand_console.lead import strip_html_tags
    question = " ".join(strip_html_tags(question or "").split())[:_MAX_TITLE_LEN]
    if len(question) < 5 or "@" in question or len(re.sub(r"\D", "", question)) >= 8:
        return
    known = (await session.execute(select(HotelKnowledgeChunk.id).where(
        HotelKnowledgeChunk.hotel_id == hotel_id, func.lower(HotelKnowledgeChunk.title) == question.lower()
    ).limit(1))).first()
    if known or await _count(session, hotel_id, QUESTION) >= _MAX_QUESTIONS:
        return
    session.add(HotelKnowledgeChunk(hotel_id=hotel_id, source_type=QUESTION, title=question, content=""))
    await session.commit()


def _checked(payload: KnowledgeChunkWrite) -> tuple:
    title, content = payload.title.strip(), payload.content.strip()
    if not title or not content:
        raise HTTPException(status_code=422, detail="Write both the question and the answer")
    if len(title) > _MAX_TITLE_LEN or len(content) > _MAX_CONTENT_LEN:
        raise HTTPException(status_code=422, detail=(
            f"At most {_MAX_TITLE_LEN} characters for the question and {_MAX_CONTENT_LEN} for the answer"))
    return title, content


async def _room_for_answer(session: AsyncSession, hotel_id: str) -> None:
    if await _count(session, hotel_id, ANSWER) >= _MAX_ANSWERS:
        raise HTTPException(status_code=400, detail=f"At most {_MAX_ANSWERS} answers. Delete one first.")


async def _own(session: AsyncSession, hotel_id: str, chunk_id: str) -> HotelKnowledgeChunk:
    chunk = (await session.execute(select(HotelKnowledgeChunk).where(
        HotelKnowledgeChunk.id == chunk_id,
        HotelKnowledgeChunk.hotel_id == hotel_id,  # IDOR guard
    ))).scalars().first()
    if not chunk:
        raise HTTPException(status_code=404, detail="Knowledge base entry not found")
    return chunk


async def _save(session: AsyncSession, chunk: HotelKnowledgeChunk) -> HotelKnowledgeChunk:
    from app.ai_engine.guest_agent import invalidate_guest_agent_cache
    session.add(chunk)
    await session.commit()
    await session.refresh(chunk)
    invalidate_guest_agent_cache(chunk.hotel_id)
    return chunk


@router.post("/", response_model=KnowledgeChunkRead, status_code=201,
             dependencies=[Depends(require_hotel_role("OWNER", "MANAGER"))])
async def create_knowledge_chunk(payload: KnowledgeChunkWrite, current_user: CurrentUser, session: DbSession):
    if not current_user.hotel_id:
        raise HTTPException(status_code=400, detail="No hotel associated with this user")
    title, content = _checked(payload)
    await _room_for_answer(session, current_user.hotel_id)
    # hotel_id is server-derived: never trust one from the client.
    return await _save(session, HotelKnowledgeChunk(hotel_id=current_user.hotel_id, title=title, content=content))


@router.get("/", response_model=List[KnowledgeChunkRead])
async def list_knowledge_chunks(
    current_user: CurrentUser,
    session: DbSession,
    limit: int = Query(200, le=200),
    offset: int = Query(0, ge=0),
):
    """Answers (source_type custom) and open questions of guests (source_type question)."""
    if not current_user.hotel_id:
        return []
    return (await session.execute(
        select(HotelKnowledgeChunk)
        .where(HotelKnowledgeChunk.hotel_id == current_user.hotel_id)
        .order_by(HotelKnowledgeChunk.created_at.desc())
        .limit(limit).offset(offset))).scalars().all()


@router.put("/{chunk_id}", response_model=KnowledgeChunkRead,
            dependencies=[Depends(require_hotel_role("OWNER", "MANAGER"))])
async def update_knowledge_chunk(
    chunk_id: str, payload: KnowledgeChunkWrite, current_user: CurrentUser, session: DbSession
):
    """Change an answer, or answer a guest's question, which makes it an answer."""
    title, content = _checked(payload)
    chunk = await _own(session, current_user.hotel_id, chunk_id)
    if chunk.source_type == QUESTION:
        await _room_for_answer(session, chunk.hotel_id)
    chunk.title, chunk.content, chunk.source_type = title, content, ANSWER
    chunk.updated_at = datetime.utcnow()
    return await _save(session, chunk)


@router.delete("/{chunk_id}", status_code=204,
               dependencies=[Depends(require_hotel_role("OWNER", "MANAGER"))])
async def delete_knowledge_chunk(chunk_id: str, current_user: CurrentUser, session: DbSession):
    from app.ai_engine.guest_agent import invalidate_guest_agent_cache
    chunk = await _own(session, current_user.hotel_id, chunk_id)
    await session.delete(chunk)
    await session.commit()
    invalidate_guest_agent_cache(current_user.hotel_id)
