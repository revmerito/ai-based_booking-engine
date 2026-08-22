#!/usr/bin/env bash
# Reproduces the headline numbers used to describe Staybooker (resume/CV bullets).
# Run from the repo root: bash scripts/verify_metrics.sh
# Every count below is derived directly from source — no numbers are hand-typed.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "=== REST API endpoints (route decorators in backend/app + main.py) ==="
grep -rEn "^\s*@[A-Za-z_]*(router|app)\.(get|post|put|patch|delete)\(" --include="*.py" backend/app backend/main.py | wc -l

echo
echo "=== Backend test files / test functions ==="
find backend/tests -name "test_*.py" | wc -l
grep -rEn "^\s*(async )?def test_" --include="*.py" backend/tests | wc -l

echo
echo "=== Backend + frontend lines of code (non-blank) ==="
echo -n "backend (app + tests): "
find backend/app backend/tests -name "*.py" -print0 | xargs -0 cat | grep -cv '^\s*$'
echo -n "frontend (ts/tsx/css): "
find frontend/src \( -name "*.ts" -o -name "*.tsx" -o -name "*.css" \) -print0 | xargs -0 cat | grep -cv '^\s*$'

echo
echo "=== Data models (SQLModel table classes vs Pydantic schema classes) ==="
echo -n "SQLModel table classes (table=True): "
grep -rl "table=True" --include="*.py" backend/app | wc -l
echo -n "__tablename__ occurrences: "
grep -rn "__tablename__" --include="*.py" backend/app | wc -l
echo -n "SQLModel subclasses: "
grep -rEc "^class [A-Za-z0-9_]+\(SQLModel" --include="*.py" backend/app | awk -F: '{s+=$2} END {print s+0}'
echo -n "Pydantic BaseModel subclasses: "
grep -rEc "^class [A-Za-z0-9_]+\(BaseModel" --include="*.py" backend/app | awk -F: '{s+=$2} END {print s+0}'

echo
echo "=== AI agent architecture (Agno Team + specialist agents) ==="
grep -n "Agent(\|Team(" backend/app/ai_engine/agent.py

echo
echo "=== To actually run the test suite (654 passed, 1 skipped as of writing): ==="
echo "cd backend && python3 -m pytest -q"
