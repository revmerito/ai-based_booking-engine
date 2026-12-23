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
