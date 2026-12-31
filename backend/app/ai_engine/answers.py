"""Read an AI run's answer without ever passing a provider error to a guest."""


class AgentRunFailed(RuntimeError):
    """The AI provider refused or failed the request."""


def final_text(run) -> str:
    """The answer alone. `content` also holds what the model wrote before each
    tool call, glued on without a space ("I'll look that up.# Results")."""
    for message in reversed(getattr(run, "messages", None) or []):
        if getattr(message, "role", None) != "assistant" or getattr(message, "from_history", False):
            continue
        text = getattr(message, "content", None)
        if isinstance(text, str) and text.strip() and not getattr(message, "tool_calls", None):
            return text
        break
    return getattr(run, "content", None) or ""


def answer_text(result) -> str:
    """Text of a finished run.

    Agno does not raise when the provider rejects a call (bad key, no credit).
    It returns a run whose status is ERROR and whose content is the provider's
    raw message, which can name the key. Raise instead, so callers use their
    own wording.
    """
    status = getattr(result, "status", None)
    if str(getattr(status, "value", status)).upper() == "ERROR":
        raise AgentRunFailed(str(getattr(result, "content", "") or "AI run failed"))
    return final_text(result)
