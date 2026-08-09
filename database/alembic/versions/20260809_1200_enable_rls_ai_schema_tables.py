"""Enable RLS on ai schema tables (agno_sessions, agno_schema_versions, agno_memories)

These tables were created by the Agno framework without Row Level Security enabled,
leaving them fully readable/writable via the Supabase anon key. The backend accesses
them exclusively via service_role, so enabling RLS (with no extra policies) locks them
down correctly — service_role bypasses RLS by default.

Revision ID: 20260809_1200
Revises: 20260622_1200_add_widget_feature_toggles
Create Date: 2026-08-09

"""
from alembic import op

revision = "20260809_1200"
down_revision = "20260622_1200"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("ALTER TABLE ai.agno_sessions        ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE ai.agno_schema_versions  ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE ai.agno_memories         ENABLE ROW LEVEL SECURITY")


def downgrade() -> None:
    op.execute("ALTER TABLE ai.agno_sessions        DISABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE ai.agno_schema_versions  DISABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE ai.agno_memories         DISABLE ROW LEVEL SECURITY")
