"""Values added to a model's enum after its table was created must reach the database."""
import main  # noqa: F401  registers every model
from sqlmodel import SQLModel

from app.core.db.database import missing_enum_values


def test_only_missing_values_of_known_types_are_added():
    statements = missing_enum_values(SQLModel.metadata, {"bookingsource": {"DIRECT", "BOOKING_ENGINE", "MANUAL"}})
    assert "ALTER TYPE bookingsource ADD VALUE IF NOT EXISTS 'AI_AGENT'" in statements
    assert "ALTER TYPE bookingsource ADD VALUE IF NOT EXISTS 'WALK_IN'" in statements
    assert not any("'DIRECT'" in s or "bookingstatus" in s for s in statements)
