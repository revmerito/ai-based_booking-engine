from app.core.utils.occupancy import average_pct, occupancy_pct


def test_small_occupancy_is_not_cut_to_zero():
    assert occupancy_pct(1, 300) == 0.3
    # One of ten rooms sold on one night out of 31.
    assert average_pct([occupancy_pct(1, 10)] + [0] * 30) == 0.3


def test_occupancy_stays_in_range():
    assert occupancy_pct(12, 10) == 100
    assert occupancy_pct(1, 0) == 0
    assert average_pct([]) == 0
