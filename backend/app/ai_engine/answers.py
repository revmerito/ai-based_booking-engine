"""Read an AI run's answer without ever passing a provider error to a guest."""


class AgentRunFailed(RuntimeError):
    """The AI provider refused or failed the request."""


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
    return getattr(result, "content", None) or ""
