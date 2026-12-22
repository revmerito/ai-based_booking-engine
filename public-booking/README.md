# Native Go public booking

Go 1.27.5 service for hotel/chain search widgets, server-rendered room selection,
checkout, confirmation, booking lookup/cancellation, pricing, quotes and Razorpay
orders/verification/webhooks. Browser interaction uses a small local JavaScript
file; public booking execution does not proxy to Python.

**Deployment status, 22 December 2026:** Go and the connected Python PMS are
deployed successfully to Railway production. The native Go service is available
at https://public-booking-go-production.up.railway.app; a property entry is
`/book/<hotel-slug>/rooms`. Health, property pages/catalogs and authoritative quotes
were checked against production without creating reservations or payments.
The production Python Redis subscription was also verified.

The existing Cloudflare frontend has not switched its `/book/...` paths yet:
the available Cloudflare account does not contain the Staybooker Pages project.
GitHub publication is also blocked by repository write permissions, so these
Railway releases used authorized local uploads. Publish the local commits before
relying on future GitHub autodeploys. Existing React routes/Python public handlers
remain for a controlled cutover and rollback. The new UI's presentation differences
and outstanding provider/load checks are described below.

## Python and Go connection

Both services use the **same PostgreSQL database/schema and Redis database**.
Go writes the existing `bookings`, `guests`, `payments`, promo and loyalty tables,
including the existing uppercase PostgreSQL enum values. The Python PMS continues
to manage rooms, rate plans, policies and staff. Go reads those records directly;
there is no replicated catalog to synchronize.

Reservation/payment/cancellation mutations write a PostgreSQL outbox in the same
transaction. A separate Go worker invalidates the Python PMS cache prefixes and
publishes `staybooker:public-booking:events`. Every Python worker subscribes and
forwards events only to the owning hotel's authenticated staff WebSockets.
Redis outages leave events pending for retry. Pub/sub delivery to disconnected
WebSocket clients is best effort; database state and subsequent dashboard reads
are authoritative. Notification delivery retries independently of PMS dispatch.

Set the backend's `PUBLIC_BOOKING_GO_URL` to the Go service's trusted private
origin (on Railway, `http://public-booking-go.railway.internal:8090`). Existing
Razorpay webhook URLs then forward Go-owned orders/receipts to Go with the exact
signed body and signature/event headers. Provider failures retain their status
for retry and never fall through into Python payment logic. Legacy orders keep
their existing Python handler. This compatibility route is deployed in production.

Both admin booking creation and Go reservations acquire room-type locks in sorted
order. Go additionally checks requested quantities on **every stay night** and
serializes competing guest wallets/promos. The existing admin's manual-booking
business rules are otherwise unchanged.

The separate AI concierge remains in Python/React. Its existing checkout handoff
is accepted by the Go client and repriced by Go. Chat is not part of the native
booking execution service.

## Run locally

1. Apply `migrations/001_public_booking.sql` using a migration role against the
   existing PMS PostgreSQL schema. Apply once, before starting Go. This service
   does not create/alter the legacy business tables and does not auto-migrate at
   startup. Back up the database and rehearse against a staging clone first.
   Create a dedicated private login role `staybooker_public_go`, provision its
   password through the deployment's secret store, then apply
   `migrations/002_runtime_privileges.sql`. Server-only tables have RLS enabled
   and no access for Supabase `anon`/`authenticated`; the runtime role gets
   explicit policies and only the catalog/booking privileges it needs.
2. Copy `.env.example` to `.env` and supply the PMS database/Redis addresses.
   Export those variables in the process environment; `go run` does not load
   `.env` automatically. Use `APP_ENV=development` for local HTTP only.
3. From this directory run `go run ./cmd/server` (default port 8090).
4. For frontend development set `PUBLIC_BOOKING_GO=true` before running Vite.
   Set `PUBLIC_ORIGIN=http://localhost:8080` for requests through Vite, or
   `http://localhost:8090` if opening Go directly. Use the same hostname in the
   browser and `PUBLIC_ORIGIN`.
5. Open `/book/<existing-hotel-slug>/rooms` on that origin.

For Docker, build from the repository root:

```sh
docker build -f public-booking/Dockerfile -t staybooker-public .
docker compose -f compose.public-booking.yaml up --build public-booking
```

The Compose file runs Go only: PostgreSQL/Redis are the shared PMS services, not
new empty databases. Container `127.0.0.1` is the container itself; use the real
shared service addresses in `.env`. On a Docker network shared with the frontend,
the service alias is `public-booking`. The optional frontend Nginx fragment uses
Docker DNS; adapt the resolver/upstream for non-Docker infrastructure.

## Production configuration and cutover

Use `APP_ENV=production`, an HTTPS `PUBLIC_ORIGIN`, PostgreSQL TLS with hostname
verification (`sslmode=verify-full` and the appropriate CA), and private or TLS
Redis. Go requires Redis in production so PMS event dispatch is configured.
Give Go a dedicated database role with the required table DML and approved Vault
secret-read permissions, not a schema-owner/superuser. Migrations use a separate
role. Vault references fail closed when the referenced credential cannot be read.

Set `TRUSTED_PROXY_CIDRS` to the actual ingress addresses/network only. Client
`X-Forwarded-For` is ignored unless the direct peer is trusted. The Nginx sample
forwards its direct client IP; a CDN deployment must first configure Nginx's real
IP module for that CDN's trusted ranges. Rate limits are PostgreSQL-backed and
shared across Go replicas. Size the **combined** Python and Go pools against the
database/pooler connection budget; Go defaults to 10 connections per replica.

Keep ingress path ownership explicit:

| Route | Owner |
| --- | --- |
| `/book/*` pages (rooms, checkout, confirmation, cancel, widgets, chat) | Existing React UI |
| `/api/v1/public/*` booking/quote/payment/session/loyalty APIs | Go (called same-origin by React via `frontend/src/core/api/publicBooking.ts`) |
| AI chat APIs, recommendations, seasonal deals, widget config, authenticated PMS APIs | Python |

The Go server-rendered pages under `internal/web/templates` are no longer routed by the edge; the
React UI is the guest-facing interface.

Enable the frontend Docker build argument `PUBLIC_BOOKING_GO=true` only after
staging checks pass. The fragment routes native APIs at the frontend origin;
existing chat clients continue using the Python API origin. If the API hostname
is cut over too, retain explicit AI-chat routes to Python. Point each property's
Razorpay webhook at the Go `/api/v1/public/razorpay/webhook` endpoint. A hostname
change also requires webhook/origin/widget-link updates in deployment settings.

Do not let old Python public checkout and Go public checkout write concurrently
after the traffic cutover. Preserve staff/admin paths; disable legacy public
booking/payment write paths at ingress. Existing pending Python orders have no
Go order binding: drain them through their original webhook/verification path
before switching webhook ownership, or perform an audited backfill. Do not
blindly route those in-flight payments to Go. Keep Go-created order/webhook
traffic on Go even if the UI is rolled back, until those payments reconcile.

## Implemented controls and behavior

- Server-rendered HTML uses `html/template` escaping. Public hotel JSON exposes
  explicit fields; Razorpay secrets, Vault IDs and SMTP credentials are private.
- Opaque HttpOnly, Secure-in-production, SameSite session capabilities protect
  booking/confirmation/payment access. Writes require the configured browser
  origin, a custom JSON request header and Go's cross-origin protection.
- Email verification is session/hotel scoped, expires, and has bounded attempts.
  Cross-browser cancellation and points redemption require that proof. Email
  alone is not guest authentication.
- Quotes and reservations share one pricing engine. Money totals use paise.
  Booking requires an explicit matching quoted total; a changed price returns
  409 instead of silently charging a different amount. Client room/add-on prices
  never determine the charge.
- PostgreSQL locks protect inventory/promos/wallets, while durable session-scoped
  idempotency returns the original reservation for the same request/key.
- Razorpay orders are bound to booking/hotel/amount/currency. Ambiguous order
  creation reconciles by receipt instead of blindly creating another charge.
  Verify and webhooks authenticate signatures, fetch authoritative captured
  payment/order records, and use a unique transaction ledger. Replays do not
  reconfirm cancelled bookings or change completed refund state.
- Cancellation evaluates frozen terms in the property's timezone. Refunds are
  recorded as **pending**, not falsely reported as money already refunded.
- Request bodies, headers, request concurrency, DB pools and network deadlines
  are bounded. Shutdown drains HTTP requests and cancels background workers.
- Transactional email uses the property's TLS SMTP or Brevo settings/platform
  sender, custom confirmation/cancellation HTML templates, reply-to and staff
  notification/CC lists. Dynamic guest values are HTML-escaped. SMTP includes
  UTF-8 plain-text and HTML alternatives.
- Optional WhatsApp uses approved guest/admin templates and Graph API v27.0
  (configurable), with per-property or paired platform credentials. Set a default
  country code for local phone numbers; international numbers are preferred.
- Provider calls run under a bounded durable lease without holding database
  connections. Successful recipients/channels remain recorded when another
  channel fails. Delivery is at-least-once: a crash after provider acceptance but
  before its delivery record commits can cause a duplicate. Failures back off
  and remain visible in the outbox.
- Ephemeral rate buckets, email proofs and old session attempts are periodically
  removed. Booking/payment/audit records are retained.

## Remaining release checks and feature differences

The native templates include verified loyalty redemption, manual offer claims,
flexible-date availability/rate previews, English/Hindi core labels, display-only
currency conversion and configured social-proof statistics. Currency conversion
uses the browser's direct request to ExchangeRate-API with attribution; payments
always use the hotel's authoritative currency and amount. Tenant-controlled
arbitrary CSS/JavaScript is deliberately not executed under the new CSP. Widget
layouts use native styles rather than exact replicas of the previous React UI.
Review the new presentation before a full replacement.

Gateway capture/webhook integration was tested with authoritative provider
fixtures, not live credentials. Before production, run real Razorpay **test-mode**
checkout and webhook delivery against staging, including interrupted checkout,
duplicate callbacks, underpayment, cancellation/payment races and reconciliation.
No real payment was initiated by the implementation tests. Refund execution is
still a separate hotel/admin process; this service computes/stores the liability
and does not automatically call the Refund API.

Validate the migration/permissions against the actual staging schema, tenant
settings/Vault and actual email/WhatsApp delivery and ingress. The Python
dependency is pinned to SQLModel 0.0.44 to preserve the existing UTC-naive schema;
0.0.45+ needs a separate explicit datetime migration across both services.
Go-owned pending holds expire after the configured
TTL (20 minutes by default). Expiry reconciles gateway state first: captured funds
confirm the booking, authorized payments and provider failures retain the hold
for retry, and unpaid holds release inventory. Late captures on cancelled bookings
are recorded for review without resurrecting the reservation. Do not
infer a speedup or traffic capacity from the language choice: benchmark the
complete deployment/database under representative load.

## Verification

```sh
go vet ./...
golangci-lint run ./...
go test ./...
# Isolated embedded PostgreSQL, or supply a TEST-ONLY database URL:
BOOKING_INTEGRATION=1 go test ./... -count=1
# Linux CI includes PostgreSQL and runs the race detector:
BOOKING_INTEGRATION=1 go test -race -coverprofile=coverage.out ./...
go run golang.org/x/vuln/cmd/govulncheck@latest ./cmd/server
```

Tests use isolated schemas and never read the application's `DATABASE_URL`.
`BOOKING_TEST_DATABASE_URL` is optional; without it the integration fixture starts
a temporary PostgreSQL. Windows in the current workspace has CGO disabled;
race-detector validation runs through WSL/Linux with CGO and in Linux CI.
The Python bridge has independent unit tests in
`backend/tests/unit/test_public_booking_bridge.py`.

Local verification: 77 Go tests pass, including isolated PostgreSQL/Redis,
overselling/idempotency, captured payments/webhooks, expiry and notification
retries. WSL/Linux race detection, build, vet and lint pass; `govulncheck` reports
no vulnerabilities. Measured statement coverage is 69.9% in booking and 75.1% in
HTTP, below the intended 80% release target. The Python 3.11 regression suite
passes 661 tests (one skipped), and all 18 frontend tests pass, including native
Go checkout/cancellation form regression tests. The frontend production build
passes. An extracted Ubuntu Nginx binary passed configuration validation and six
HTTP routing checks with fixture upstreams (Go pages/assets/API, Python chat,
React chat/dashboard). Railway built and started the production Go container;
the local Docker daemon remains unavailable. A regression also runs the booking,
cancellation, calendar and catalog paths under the restricted runtime database
role, including the minimal column permission required for inventory row locks.
Actual provider capture/delivery and representative deployment load testing
remain unverified; live smoke checks did not create reservations, charges or
email/WhatsApp deliveries.

## Official documentation reviewed

- [Go release history, including Go 1.27.5 (December 2026)](https://go.dev/doc/devel/release)
- [Go HTTP server and cross-origin protection](https://pkg.go.dev/net/http)
- [Go HTML template escaping](https://pkg.go.dev/html/template)
- [Database connection management](https://go.dev/doc/database/manage-connections)
- [Go security best practices](https://go.dev/doc/security/best-practices)
- [Razorpay standard checkout](https://razorpay.com/docs/payments/payment-gateway/web-integration/standard/integration-steps)
- [Razorpay order reconciliation filters](https://razorpay.com/docs/api/orders/fetch-all)
- [Brevo transactional email](https://developers.brevo.com/reference/send-transac-email)
- [Redis async pub/sub](https://redis.readthedocs.io/en/stable/examples/asyncio_examples.html)
- [PostgreSQL row locking](https://www.postgresql.org/docs/current/explicit-locking.html)
- [ExchangeRate-API free endpoint and attribution](https://www.exchangerate-api.com/docs/free)
- [Meta Graph API versions](https://developers.facebook.com/docs/graph-api/changelog/)
- [WhatsApp template messages](https://developers.facebook.com/documentation/business-messaging/whatsapp/overview)
- [SQLModel datetime upgrade requirements](https://sqlmodel.tiangolo.com/advanced/datetime/)
