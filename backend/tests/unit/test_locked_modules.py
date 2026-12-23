from types import SimpleNamespace

from app.core.auth.deps import locked_module_for


def _hotel(*modules):
    return SimpleNamespace(settings={"locked_modules": list(modules)})


def test_locked_module_blocks_its_api_prefix():
    hotel = _hotel("/rate-shopper", "/channel-settings")
    assert locked_module_for(hotel, "/api/v1/competitors/rates", "GET") == "/rate-shopper"
    assert locked_module_for(hotel, "/api/v1/channel-manager/settings", "POST") == "/channel-settings"


def test_unlocked_or_unrelated_paths_pass():
    hotel = _hotel("/rate-shopper")
    assert locked_module_for(hotel, "/api/v1/bookings", "GET") is None
    assert locked_module_for(_hotel(), "/api/v1/competitors", "GET") is None
    assert locked_module_for(SimpleNamespace(settings=None), "/api/v1/competitors", "GET") is None
    assert locked_module_for(None, "/api/v1/competitors", "GET") is None


def test_addon_reads_stay_open_when_module_locked():
    hotel = _hotel("/addons")
    assert locked_module_for(hotel, "/api/v1/addons", "GET") is None
    assert locked_module_for(hotel, "/api/v1/addons", "POST") == "/addons"
