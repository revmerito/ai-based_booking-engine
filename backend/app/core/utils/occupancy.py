"""Occupancy percentages, shared by the dashboard, the reports and the AI assistant."""


def occupancy_pct(occupied: float, capacity: float) -> float:
    """Share of rooms sold, 0-100 with one decimal: 1 room-night of 300 is 0.3, not 0."""
    if capacity <= 0:
        return 0.0
    return round(max(0.0, min(100.0, occupied / capacity * 100)), 1)


def average_pct(values) -> float:
    values = list(values)
    return round(sum(values) / len(values), 1) if values else 0.0
