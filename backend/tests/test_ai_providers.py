"""
Unit tests for app/ai_engine/providers.py.

Guards the frontend↔backend contract: every provider the Super Admin console
offers must resolve to a usable base URL, otherwise the saved config looks fine
while the agent silently talks to the wrong API host.
"""
import pytest

from app.ai_engine.providers import (
    NATIVE_PROVIDERS,
    SUPPORTED_PROVIDERS,
    normalize_provider,
    resolve_base_url,
    resolve_default_model,
)

# Mirrors the SelectItem values in
# frontend/src/superadmin/components/HotelWorkspace.tsx
CONSOLE_PROVIDERS = ["groq", "openai", "openrouter", "ollama", "deepseek", "gemini"]


class TestProviderCoverage:
    @pytest.mark.parametrize("provider", CONSOLE_PROVIDERS)
    def test_every_console_provider_is_supported(self, provider):
        assert provider in SUPPORTED_PROVIDERS, (
            f"'{provider}' is offered in the Super Admin AI Provider dropdown but no "
            f"agent factory can build it. Supported: {SUPPORTED_PROVIDERS}"
        )

    @pytest.mark.parametrize("provider", ["groq", "openrouter", "ollama"])
    def test_openai_compatible_providers_get_their_own_base_url(self, provider):
        """The original bug: these fell through with base_url=None, so their keys
        were sent to api.openai.com and every call failed."""
        url = resolve_base_url(provider)
        assert url, f"{provider} must resolve a base URL"
        assert "api.openai.com" not in url

    def test_openai_uses_sdk_default(self):
        assert resolve_base_url("openai") is None

    def test_native_providers_are_not_openai_like(self):
        assert "deepseek" in NATIVE_PROVIDERS
        assert "gemini" in NATIVE_PROVIDERS

    def test_explicit_base_url_always_wins(self):
        custom = "https://my-proxy.internal/v1"
        assert resolve_base_url("groq", custom) == custom
        assert resolve_base_url("ollama", custom) == custom


class TestNormalizeProvider:
    def test_explicit_provider_is_lowercased_and_trimmed(self):
        assert normalize_provider("  OpenRouter ") == "openrouter"

    @pytest.mark.parametrize(
        "key,expected",
        [
            ("gsk_abc123", "groq"),
            ("sk-or-v1-abc123", "openrouter"),  # must win over the plain sk- rule
            ("sk-abc123", "openai"),
            ("AIzaSyAbc123", "gemini"),
        ],
    )
    def test_infers_provider_from_key_prefix_when_blank(self, key, expected):
        assert normalize_provider("", key) == expected

    def test_blank_provider_and_unknown_key_returns_empty(self):
        assert normalize_provider("", "mystery-key") == ""

    def test_none_inputs_are_safe(self):
        assert normalize_provider(None, None) == ""


class TestDefaultModels:
    @pytest.mark.parametrize("provider", ["groq", "openrouter", "ollama", "openai"])
    def test_every_openai_compatible_provider_has_a_default_model(self, provider):
        assert resolve_default_model(provider)

    def test_groq_default_is_the_cheap_model(self):
        # CLAUDE.md §4: default to the cheap model, reserve big ones for analytics.
        assert resolve_default_model("groq") == "llama-3.1-8b-instant"

    def test_unknown_provider_falls_back(self):
        assert resolve_default_model("something-new") == "gpt-4o-mini"
