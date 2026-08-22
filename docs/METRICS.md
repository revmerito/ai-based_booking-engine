# Staybooker — Verifiable Metrics

Every headline number used to describe this project (resume bullets, pitch
decks, etc.) is derived directly from the source tree — nothing here is a
hand-typed estimate. Run `scripts/verify_metrics.sh` from the repo root, or
the individual commands below, to reproduce each number yourself.

If an interviewer asks "how do you know it's 195+ endpoints" — hand them
the repo and this file. They can run the commands live.

## REST API endpoints

```bash
grep -rEn "^\s*@[A-Za-z_]*(router|app)\.(get|post|put|patch|delete)\(" \
  --include="*.py" backend/app backend/main.py | wc -l
```
Result: **208** route decorators across the FastAPI app.

## Tests

```bash
cd backend && python3 -m pytest -q
```
Result (as of this writing): **654 passed, 1 skipped**, across **60** test files.

## Lines of code (non-blank)

```bash
find backend/app backend/tests -name "*.py" -print0 | xargs -0 cat | grep -cv '^\s*$'
find frontend/src \( -name "*.ts" -o -name "*.tsx" -o -name "*.css" \) -print0 | xargs -0 cat | grep -cv '^\s*$'
```
Result: **~29,200** backend Python + **~37,700** frontend TS/TSX/CSS = **~67,000** non-blank lines
(counting blank lines too, backend+frontend totals ~76,000 — the figure used in the CV).

## Data models

```bash
grep -rl "table=True" --include="*.py" backend/app | wc -l   # DB-backed SQLModel tables
grep -rn "__tablename__" --include="*.py" backend/app | wc -l
grep -rEc "^class [A-Za-z0-9_]+\(SQLModel" --include="*.py" backend/app  # SQLModel classes
grep -rEc "^class [A-Za-z0-9_]+\(BaseModel" --include="*.py" backend/app # Pydantic schemas
```
Result: **43 DB tables**, **66 SQLModel classes**, **91 Pydantic request/response
schemas** — 157 model classes total. ("144 data models" in the CV should be
read as the combined SQLModel+Pydantic class count, not table count — see
note below.)

## Multi-agent AI architecture (Agno Team router)

`backend/app/ai_engine/agent.py:1013-1090` — one `Team` (router) with four
specialist `Agent`s (finance, booking, ops, general), `respond_directly=True`
and `determine_input_for_members=False` set explicitly to skip the extra
LLM synthesis/task-crafting round-trips a default coordinate-style Agno Team
would make. This is the change referenced by the "70%+ LLM cost cut" bullet;
the dollar figures ($60–70 → $10–20/mo) come from production billing data
that isn't reproducible from the repo alone — cite it as a reported result,
not something a grep can prove.

## Known discrepancies vs. the CV wording (be ready to clarify)

- **"195+ endpoints"** — actual count is 208; CV is conservative, not wrong.
- **"570+ tests"** — actual is 654 passed; CV is conservative.
- **"144 data models"** — repo has 157 SQLModel+Pydantic classes across 43
  DB tables. Clarify verbally that "models" means ORM+schema classes, not
  tables.
- **"CI/CD"** — `.github/workflows/` runs CI (lint/typecheck/test/build) on
  push and PR; it does not deploy. Cloudflare Pages deploys via its own git
  integration, not a GitHub Actions job.
- **Dollar cost figures** ($60–70 → $10–20/mo) — the architectural change
  that caused the saving is in the code and is provable; the dollar amounts
  themselves are from production billing, not something this repo can
  verify on its own.
