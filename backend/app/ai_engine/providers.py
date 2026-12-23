"""
LLM provider resolution shared by the guest concierge and the hotelier agent.

Why this exists: the Super Admin "AI Provider" dropdown lets staff pick a
provider per hotel, but both agent factories only special-cased gemini and
deepseek and sent EVERYTHING else to OpenAILike with base_url=None. That
silently pointed OpenRouter/Ollama keys at api.openai.com, so the saved config
looked fine in the console while the agent failed at runtime.

OpenRouter and Ollama both expose OpenAI-compatible APIs, so they work through
OpenAILike — they just need the right base URL. Keeping the mapping in one
place stops the two factories from drifting apart.
"""
from __future__ import annotations

from typing import Optional

# Providers handled by a dedicated agno model class, not OpenAILike.
NATIVE_PROVIDERS = {"gemini", "google", "deepseek"}

# OpenAI-compatible providers → their API base URL.
# None means "use the SDK default" (i.e. api.openai.com).
_PROVIDER_BASE_URLS: dict[str, Optional[str]] = {
    "groq": "https://api.groq.com/openai/v1",
    "openrouter": "https://openrouter.ai/api/v1",
    # Ollama is normally self-hosted; this is only a sane fallback. A hotel
    # running Ollama off-box must set an explicit base URL in the console.
    "ollama": "http://localhost:11434/v1",
    "openai": None,
}

# Sensible cheap default model per provider, used only when no model is set.
_PROVIDER_DEFAULT_MODELS: dict[str, str] = {
    "groq": "llama-3.1-8b-instant",
    "openrouter": "openai/gpt-4o-mini",
    "ollama": "llama3.1",
    "openai": "gpt-4o-mini",
}

SUPPORTED_PROVIDERS = sorted(NATIVE_PROVIDERS | set(_PROVIDER_BASE_URLS))


def normalize_provider(ai_provider: Optional[str], api_key: Optional[str] = None) -> str:
    """
    Lower-case/trim the configured provider. When it's blank, infer it from the
    key prefix — the same heuristic both factories already used inline.
    """
    provider = (ai_provider or "").lower().strip()
    if provider:
        return provider
    key = api_key or ""
    if key.startswith("gsk_"):
        return "groq"
    if key.startswith("sk-or-"):  # OpenRouter keys are sk-or-... — check before plain sk-
        return "openrouter"
    if key.startswith("sk-"):
        return "openai"
    if key.startswith("AIza"):
        return "gemini"
    return ""


def resolve_base_url(provider: str, configured_base_url: Optional[str] = None) -> Optional[str]:
    """
    Base URL for an OpenAI-compatible provider. An explicitly configured URL
    always wins so a hotel can point at a proxy or a self-hosted endpoint.
    """
    if configured_base_url:
        return configured_base_url
    return _PROVIDER_BASE_URLS.get(provider)


def resolve_default_model(provider: str, fallback: str = "gpt-4o-mini") -> str:
    """Cheap default model for a provider, used only when none is configured."""
    return _PROVIDER_DEFAULT_MODELS.get(provider, fallback)


# A value above a model's own output limit makes the provider reject every
# request, so one bad console value (e.g. 50000) would break all guest chats.
# Chat replies never need more than a few thousand tokens: clamp to a safe range.
MAX_OUTPUT_TOKENS_CAP = 8192


def clamp_max_tokens(value: Optional[int], default: int = 1024) -> int:
    """Configured max output tokens, bounded to what providers accept."""
    try:
        v = int(value) if value else default
    except (TypeError, ValueError):
        v = default
    return max(64, min(v, MAX_OUTPUT_TOKENS_CAP))
