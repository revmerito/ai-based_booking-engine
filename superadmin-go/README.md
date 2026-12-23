# Super Admin API (Go)

Native Go replacement for the Python `/api/v1/superadmin/*` and legacy
`/api/v1/admin/*` routes. The React console is unchanged: on the production
Pages hosts (`app.`, `superadmin.staybooker.ai`, the `pages.dev` alias) it calls
these paths on its own origin and the Pages worker forwards them, with the
bearer token, to `SUPERADMIN_GO_ORIGIN`. Until that variable is set the worker
forwards to the Python API, so the console works either way.

## Behaviour kept from Python

- Supabase access tokens verified locally (ES256 via JWKS, HS256 via
  `SUPABASE_JWT_SECRET`); `revoked_token:` Redis entries are honoured.
- `SUPER_ADMIN` role (or `MASTER_ADMIN_EMAILS`) required; sub-role permissions
  from `super_admin_roles` with `*` and `category.*` wildcards.
- Master-admin guards for promoting, suspending, deleting and adding employees.
- Secrets written through Supabase Vault with `__KEEP__` / `__CLEAR__`
  sentinels and masked `<field>_hint` previews; secrets never returned.
- Every write records an `audit_logs` row; hotel deletion, provisioning
  (Supabase invite), user creation (argon2 hash compatible with passlib),
  impersonation (30-minute HS256 token), social-proof refresh and the orphaned
  media sweep follow the Python implementation.

## Differences

- Vault failures are rejected instead of falling back to plain-text storage.
- Hotel updates also clear the public hotel cache and bump `hotel_version`,
  so open booking pages refresh.
- Legacy `/admin/users` and `/admin/hotels` no longer return password hashes
  or AI keys.
- "Test AI" calls the provider's chat API directly instead of building the
  full guest agent.

## Run and test

```sh
go run ./cmd/server                     # needs the variables in .env.example
SUPERADMIN_INTEGRATION=1 go test ./...  # starts an embedded PostgreSQL
```

Docker builds from the repository root:
`docker build -f superadmin-go/Dockerfile .`

## Production (deployed 23 December 2026)

- Railway service `superadmin-go` in project `staybooker.ai`:
  https://superadmin-go-production.up.railway.app (`/health`).
  Built from the repository root with `RAILWAY_DOCKERFILE_PATH=superadmin-go/Dockerfile`:
  `railway up --ci -s superadmin-go`.
- Variables were copied from the Python backend (same database, Redis and
  Supabase project); `DATABASE_URL` additionally uses
  `sslmode=verify-full` with the bundled Supabase CA.
- Cloudflare Pages production variable
  `SUPERADMIN_GO_ORIGIN=https://superadmin-go-production.up.railway.app`
  switches the console to Go. Delete it (and redeploy) to roll back to Python.
- `MASTER_ADMIN_EMAILS=tech.revmerito@gmail.com` is set on both `superadmin-go`
  and the Python backend (23 December 2026); only master admins can add
  employees or promote users to SUPER_ADMIN.
- Production has no `SUPABASE_JWT_SECRET`: tokens are verified through the
  JWKS and impersonation tokens are signed with `SECRET_KEY`, which the
  backends cannot verify (same as before the migration). Set the Supabase JWT
  secret on both services to make "Login As" work.
