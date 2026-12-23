from app.ai_engine.providers import clamp_max_tokens, MAX_OUTPUT_TOKENS_CAP


def test_clamp_defaults_when_unset():
    assert clamp_max_tokens(None) == 1024
    assert clamp_max_tokens(0) == 1024
    assert clamp_max_tokens("") == 1024


def test_clamp_caps_oversized_values():
    # 50000 was saved from the console and made every provider call 400.
    assert clamp_max_tokens(50000) == MAX_OUTPUT_TOKENS_CAP


def test_clamp_floor_and_passthrough():
    assert clamp_max_tokens(10) == 64
    assert clamp_max_tokens(2000) == 2000
    assert clamp_max_tokens("1500") == 1500
    assert clamp_max_tokens("junk") == 1024
