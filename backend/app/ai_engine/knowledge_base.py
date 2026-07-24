"""
Hotel knowledge-base: hotelier-authored FAQ/policy/local-info entries that the
guest AI agent retrieves via semantic search instead of stuffing everything
into the system prompt.

Embeddings are stored as compact-JSON text (portable across SQLite and
Postgres) rather than a hard pgvector column type, because the test suite
runs entirely on SQLite (see backend/tests/conftest.py) and a Postgres-only
column type would break every test in the repo, not just this domain's.
On Postgres we still get a real pgvector similarity search: the stored text
is cast to ::vector at query time and ranked with the <=> cosine-distance
operator. On SQLite (tests/local dev) we fall back to an in-Python cosine
similarity scan — the same "degrade, never crash" pattern RedisClient uses
for its in-memory fallback.
"""
from typing import List, Optional, Dict
from datetime import datetime
import json
import logging
import uuid

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlmodel import SQLModel, Field, select, func
from sqlalchemy import Column, Text, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.auth.deps import CurrentUser, DbSession, require_hotel_role
from app.core.utils.config import get_settings

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/knowledge-base", tags=["AI Knowledge Base"])

# Bound the cost/storage surface per tenant — this is hotelier-authored
# content, not user-generated at scale, so a small cap is plenty and keeps
# embedding spend and guest-query scan size predictable.
_MAX_TITLE_LEN = 200
_MAX_CONTENT_LEN = 4000
_MAX_CHUNKS_PER_HOTEL = 200
_EMBEDDING_MODEL = "text-embedding-3-small"


# ---------------------------------------------------------------------------
# Model
# ---------------------------------------------------------------------------

class HotelKnowledgeChunk(SQLModel, table=True):
    __tablename__ = "hotel_knowledge_chunks"

    id: str = Field(default_factory=lambda: str(uuid.uuid4()), primary_key=True)
    hotel_id: str = Field(foreign_key="hotels.id", index=True)
    source_type: str = Field(default="custom", max_length=50)
    title: str = Field(max_length=_MAX_TITLE_LEN)
    content: str = Field(sa_column=Column(Text))
    # Compact JSON array of floats, e.g. "[0.01,-0.02,...]" — see module
    # docstring for why this isn't a native pgvector column.
    embedding: Optional[str] = Field(default=None, sa_column=Column(Text))
    created_at: datetime = Field(default_factory=datetime.utcnow)
    updated_at: datetime = Field(default_factory=datetime.utcnow)


# ---------------------------------------------------------------------------
# Schemas
# ---------------------------------------------------------------------------

class KnowledgeChunkCreate(BaseModel):
    title: str
    content: str
    source_type: str = "custom"


class KnowledgeChunkRead(BaseModel):
    id: str
    title: str
    content: str
    source_type: str
    created_at: datetime


# ---------------------------------------------------------------------------
# Embedding generation (lazy import — same pattern as agno model imports
# elsewhere in ai_engine; keeps module import cheap when embeddings unused)
# ---------------------------------------------------------------------------

async def _generate_embedding(text_input: str) -> Optional[List[float]]:
    """Returns None (never raises) if no platform embedding key is configured
    or the call fails — callers must degrade gracefully, not crash the guest
    chat or the hotelier's CRUD request."""
    settings = get_settings()
    if not settings.OPENAI_API_KEY or not text_input:
        return None
    try:
        from openai import AsyncOpenAI

        client = AsyncOpenAI(api_key=settings.OPENAI_API_KEY)
        resp = await client.embeddings.create(
            model=_EMBEDDING_MODEL, input=text_input[:_MAX_CONTENT_LEN]
        )
        return resp.data[0].embedding
    except Exception as exc:
        logger.warning("Embedding generation failed: %s", exc)
        return None


def _cosine_similarity(a: List[float], b: List[float]) -> float:
    if not a or not b or len(a) != len(b):
        return 0.0
    dot = sum(x * y for x, y in zip(a, b))
    norm_a = sum(x * x for x in a) ** 0.5
    norm_b = sum(y * y for y in b) ** 0.5
    if norm_a == 0 or norm_b == 0:
        return 0.0
    return dot / (norm_a * norm_b)


# ---------------------------------------------------------------------------
# Retrieval — used by the guest agent tool, not exposed as a public endpoint
# ---------------------------------------------------------------------------

async def search_knowledge_base(
    session: AsyncSession, hotel_id: str, query: str, top_k: int = 3
) -> List[Dict[str, str]]:
    query = (query or "").strip()[:500]
    if not query:
        return []

    query_embedding = await _generate_embedding(query)
    if not query_embedding:
        return []

    is_postgres = session.bind is not None and session.bind.dialect.name == "postgresql"
    if is_postgres:
        qvec_json = json.dumps(query_embedding, separators=(",", ":"))
        try:
            rows = (
                await session.execute(
                    text(
                        "SELECT title, content FROM hotel_knowledge_chunks "
                        "WHERE hotel_id = :hotel_id AND embedding IS NOT NULL "
                        "ORDER BY embedding::vector <=> CAST(:qvec AS vector) "
                        "LIMIT :top_k"
                    ),
                    {"hotel_id": hotel_id, "qvec": qvec_json, "top_k": top_k},
                )
            ).all()
            return [{"title": r.title, "content": r.content} for r in rows]
        except Exception as exc:
            logger.warning("pgvector search failed for hotel %s: %s", hotel_id, exc)
            return []

    # SQLite / non-Postgres fallback: small per-tenant scan, brute-force cosine.
    result = await session.execute(
        select(HotelKnowledgeChunk).where(
            HotelKnowledgeChunk.hotel_id == hotel_id,
            HotelKnowledgeChunk.embedding.is_not(None),
        )
    )
    scored = []
    for chunk in result.scalars().all():
        try:
            vec = json.loads(chunk.embedding)
        except Exception:
            continue
        scored.append((_cosine_similarity(query_embedding, vec), chunk))
    scored.sort(key=lambda t: t[0], reverse=True)
    return [{"title": c.title, "content": c.content} for _, c in scored[:top_k]]


# ---------------------------------------------------------------------------
# CRUD routes (hotelier-facing)
# ---------------------------------------------------------------------------

@router.post(
    "/",
    response_model=KnowledgeChunkRead,
    status_code=201,
    dependencies=[Depends(require_hotel_role("OWNER", "MANAGER"))],
)
async def create_knowledge_chunk(
    payload: KnowledgeChunkCreate, current_user: CurrentUser, session: DbSession
):
    if not current_user.hotel_id:
        raise HTTPException(status_code=400, detail="No hotel associated with this user")

    title = (payload.title or "").strip()[:_MAX_TITLE_LEN]
    content = (payload.content or "").strip()[:_MAX_CONTENT_LEN]
    if not title or not content:
        raise HTTPException(status_code=422, detail="title and content are required")

    count_res = await session.execute(
        select(func.count()).select_from(HotelKnowledgeChunk).where(
            HotelKnowledgeChunk.hotel_id == current_user.hotel_id
        )
    )
    if (count_res.scalar() or 0) >= _MAX_CHUNKS_PER_HOTEL:
        raise HTTPException(
            status_code=400,
            detail=f"Knowledge base limit reached ({_MAX_CHUNKS_PER_HOTEL} entries max)",
        )

    embedding = await _generate_embedding(f"{title}\n{content}")
    chunk = HotelKnowledgeChunk(
        hotel_id=current_user.hotel_id,  # server-derived — never trust a client hotel_id
        title=title,
        content=content,
        source_type=(payload.source_type or "custom").strip()[:50],
        embedding=json.dumps(embedding, separators=(",", ":")) if embedding else None,
    )
    session.add(chunk)
    await session.commit()
    await session.refresh(chunk)
    return chunk


@router.get("/", response_model=List[KnowledgeChunkRead])
async def list_knowledge_chunks(
    current_user: CurrentUser,
    session: DbSession,
    limit: int = Query(50, le=200),
    offset: int = Query(0, ge=0),
):
    if not current_user.hotel_id:
        return []
    result = await session.execute(
        select(HotelKnowledgeChunk)
        .where(HotelKnowledgeChunk.hotel_id == current_user.hotel_id)
        .order_by(HotelKnowledgeChunk.created_at.desc())
        .limit(limit)
        .offset(offset)
    )
    return result.scalars().all()


@router.delete(
    "/{chunk_id}",
    status_code=204,
    dependencies=[Depends(require_hotel_role("OWNER", "MANAGER"))],
)
async def delete_knowledge_chunk(chunk_id: str, current_user: CurrentUser, session: DbSession):
    result = await session.execute(
        select(HotelKnowledgeChunk).where(
            HotelKnowledgeChunk.id == chunk_id,
            HotelKnowledgeChunk.hotel_id == current_user.hotel_id,  # IDOR guard
        )
    )
    chunk = result.scalars().first()
    if not chunk:
        raise HTTPException(status_code=404, detail="Knowledge base entry not found")
    await session.delete(chunk)
    await session.commit()
