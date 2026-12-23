# Super Admin Feature Map

## Purpose
Platform-level control. Sirf Staybooker team ke log (not hotel owners) use karte hain.
Current scope: **Hotels** (list, features, integrations, provision, delete, impersonate) aur
**Users** (staff, employees, roles). Purane tabs (KYC, payouts, tickets, revenue...) 2026-06 mein hata diye gaye the.

## Kaun serve karta hai
Backend ab **Go service `superadmin-go/`** hai (Railway service `superadmin-go`).
UI wahi React console hai (`frontend/src/superadmin/`).

```
superadmin.staybooker.ai / app.staybooker.ai
  → React console calls /api/v1/superadmin/* (same origin)   ← frontend/src/core/api/client.ts (baseFor)
  → Cloudflare Pages worker                                   ← frontend/public/_worker.js
  → SUPERADMIN_GO_ORIGIN (superadmin-go on Railway)           ← Pages env var
```
`SUPERADMIN_GO_ORIGIN` hata do to worker wapas Python API (`api.staybooker.ai`) pe bhejta hai — yahi rollback hai.
Python routes (`backend/app/superadmin/`, `backend/app/system/admin.py`) abhi rakhe gaye hain sirf rollback ke liye.

## Auth Gate (Go)
```
superadmin-go/internal/auth/jwt.go      ← Supabase token verify (ES256 JWKS / HS256)
superadmin-go/internal/admin/access.go  ← SUPER_ADMIN check, revoked sessions, sub-role permissions
```
- `MASTER_ADMIN_EMAILS` wale log master admin hain: sirf wahi employee add / SUPER_ADMIN promote kar sakte hain.
- `super_admin_roles` row nahi hai = owner (`*`). Row hai to us tier ki permissions (`superadmin.hotels.*` jaise wildcard chalte hain).

## UI → Go handler trail

| UI | Frontend Component | Go handler |
|---|---|---|
| Tabs / access | `superadmin/SuperAdminDashboard.tsx` | `access.go` → `myAccess` |
| Hotels list | `superadmin/components/HotelsTab.tsx` | `hotels.go` → `listHotels` |
| Hotel workspace (features, AI, integrations, permissions) | `superadmin/components/HotelWorkspace.tsx` | `hotels.go` → `updateHotel`, `updateRolePermissions`; `aitest.go` → `testAI` |
| Bulk actions | `HotelsTab.tsx` | `hotels.go` → `bulkHotels` |
| Delete hotel | `HotelWorkspace.tsx` | `hotels.go` → `deleteHotel` |
| Provision hotel | `superadmin/components/ProvisionHotelDialog.tsx` | `provision.go` → `provisionHotel` |
| Impersonate | `SuperAdminDashboard.tsx` | `hotels.go` → `impersonate` |
| Users / employees | `superadmin/components/UsersTab.tsx` | `users.go` |
| Legacy admin screens | `frontend/src/admin/` | `legacy.go` |

## Secrets
Razorpay secret, webhook secret, SMTP password, WhatsApp key aur AI key **Supabase Vault** mein jaate hain (`vault.go`).
Form `__KEEP__` / khali bheje to purana secret nahi badalta; `__CLEAR__` bheje to hatta hai. UI ko sirf `*_hint` (masked) aur `has_*` flags milte hain.

## Common Bugs & Where to Look
```
"401"                 → token expired / revoked → access.go authenticate()
"403 Forbidden"       → role ya sub-role permission → access.go permissionGranted()
"Data nahi aa raha"   → Railway logs: railway logs -s superadmin-go
"Secret save nahi"    → vault.go (Vault fail hone pe request reject hoti hai, plain text kabhi save nahi hota)
"Tab blank hai"       → superadmin/components/<Tab>.tsx → network tab mein /api/v1/superadmin/* response
```

## Deploy
```
railway up --ci -s superadmin-go            # repo root se; Dockerfile: superadmin-go/Dockerfile
SUPERADMIN_INTEGRATION=1 go test ./...      # superadmin-go/ ke andar
```
Frontend deploy hamesha Pages production env ke saath build karo (Turnstile key etc.), warna login captcha toot jata hai.

## Team roles, plans, module locks, chains (2026-12-23)

| Kya | Kahan | Notes |
|---|---|---|
| Team roles | Users → Add Employee / ⋮ menu | `support` (default), `ops`, `finance`, `viewer`, `owner`. Delete hotel, Login As, secrets = owner only. Sirf master admin role badal sakta hai (`tiers.go`) |
| Plan & Billing | Hotel → Plan & Billing tab | `GET/PUT /superadmin/hotels/{id}/subscription`, `renew: true` purana plan expire karke naya start karta hai |
| Dashboard modules | Hotel → Features → Dashboard Modules | `settings.locked_modules`; dashboard mein chhupta hai (`frontend/src/core/lib/moduleLocks.ts`) aur Python API 403 deti hai (`backend/app/core/auth/deps.py`) |
| Single vs Chain | Chains tab, Hotel → Features → Property Type, Provision dialog | `hotels.chain_id` null = single property. Chain admin = hotel user with `users.chain_id` (Brand Console). Single property ko property switcher / Brand Console nahi dikhta |
