# YESI-WMS v3.0 Enterprise — Hybrid Cloud + Offline-First Fulfillment Platform

**YESI-WMS** (`yesi-wms-enterprise`) is a warehouse management system built across **12 standardized WMS domains**, powered by **Supabase PostgreSQL 17** (53 RLS-enabled tables, 2 reporting views, 29 stored functions, 122 indexes) and an **offline-first Dexie/IndexedDB edge tier** with a **leased transactional outbox**. Scans are answered from local dimensional stock, then replayed to the cloud with idempotency keys, so RF scanners, tablets and desktop stations keep working through Wi-Fi dropouts.

**Production security status:** RLS being enabled does not prove that policies scope access safely. A supplied read-only audit of `wmstel` (`soxaauqlzdjvalyllaxy`) reported broad unconditional `anon`/`authenticated` table policies and direct grants; the browser also still calls Supabase tables, RPCs, and Realtime directly. The selected Edge-only access model is not implemented yet. Do not revoke direct access or deploy new production policy changes until the client paths are migrated and tested; see the [deployment and readiness guide](docs/VERCEL-DEPLOYMENT.md).

Two invariants drive the design:

1. **One warehouse at a time.** Every operational row is stamped with `tenant_code` + `warehouse_code` and every read is filtered by them. Switching sites cannot post stock against another site's balances.
2. **No invented numbers.** Anything the UI reports — availability, shipped-today counts, sync throughput, carrier tracking — comes from a real ledger row, a real dispatch timestamp or a real gateway response. Where a fact is not available, the UI says so.

---

## Architecture

### Linked project separation

This repository keeps the frontend, cloud backend, and native application in separate ownership folders while sharing one root toolchain and Git history:

| Folder | Responsibility |
|---|---|
| [`WMS-FRONT/`](WMS-FRONT/) | React/Vite UI, PWA assets, unit tests, and browser smoke tests |
| [`WMS-BACK/`](WMS-BACK/) | Supabase Edge Functions and PostgreSQL migrations |
| [`WMS-APP/`](WMS-APP/) | Tauri desktop shell, native capabilities, and platform icons |

The root `package.json` and lockfile link the projects through common build/test commands. The native app packages the frontend build, and the frontend calls the backend API; source data and implementation are not copied between folders.

### Cloud (Supabase PostgreSQL 17)

| Domain | Contents |
|---|---|
| `core` | Tenants (`YESI-FZCO`), companies, warehouses (`DXB-FC1`, `SHJ-HUB2`), roles, users (`pgcrypto` bcrypt), sessions, configurations |
| `master` | UOMs, categories, suppliers, customers, products, SKUs, barcodes (GS1/EAN/UPC/QR), packaging levels |
| `location` | Zones, aisles, racks, levels, bins (`PHONE-A-01-01`), pick sequence, putaway strategies |
| `inbound` | Purchase orders, dock appointments, GRNs, inbound lines, QC inspections, directed putaway tasks |
| `inventory` | Multi-dimensional balances (bin × lot × status × serial), append-only ledger, lots/expiry, serials/IMEI, reservations, cycle counts |
| `outbound` | Sales orders, waves, allocations, pick lists, pick tasks, pack stations, cartons, box types |
| `replenish` | Min/max forward-pick rules, replenishment tasks, transfers |
| `transport` | Carriers, shipments, manifests, posting records (POD media), dock doors |
| `returns` | RMA headers/lines, inspection grading, dispositions (`RESTOCK`, `QUARANTINE`, `SCRAP`, `RTV`) |
| `integration` | **`wms_event_outbox`** (leased, retry-counted, dead-lettered), webhook inbox, integration endpoints, connected devices, command idempotency |
| `audit` | Immutable audit log, system events, operational telemetry |
| `reporting` | `v_wms_kpi_summary` (22 columns), `v_wms_users_safe`, `wms_system_metrics` |

Schema history lives in `WMS-BACK/supabase/migrations/` as `001`…`011`; `008` (`20261114180000`) introduced the dimensional stock model, the leased outbox, command idempotency, the bootstrap/rotation RPCs and the telemetry table, `009` (`20261209120000`) adds Telegram Gateway phone authentication (`wms_users.phone_number`, the request ledger and the enrolment/authorise/complete RPCs), `010` (`20261214183000`) fixes dispatch/reservation ordering, and `011` (`20261216120000`) repairs credential rotation for Telegram-only sign-in: `wms_assert_context` accepts a tenant-wide (NULL) warehouse so `wms_rotate_operator_password` stops raising `WAREHOUSE_REQUIRED`, and `wms_rotate_password_after_otp` clears a flagged credential for a Telegram-verified session.

**Lifecycle RPCs** (`SECURITY DEFINER`, `FOR UPDATE` row locks, strictly idempotent):

- `wms_authenticate_user_v2` — bcrypt verification scoped to tenant **and** warehouse, device binding, lockout, `LOGIN_SUCCESS` audit, 8-hour hashed session token, `must_change_password` flag.
- `wms_get_bootstrap_status` / `wms_bootstrap_first_admin` / `wms_rotate_operator_password` — first-run admin creation and credential rotation, with `wms_validate_password_strength` enforced server-side.
- `wms_receive_inbound_grn` (14 args) — atomic GRN + lot + QC hold **or** directed putaway task. Receiving never increments allocatable stock; putaway does.
- `wms_complete_putaway_task` — blocked unless QC is `passed`/`released` (`QC_CHECKPOINT_BLOCKED`).
- `wms_allocate_order_fefo` — `FOR UPDATE` FEFO reservation across bins/lots/expiry (`expiry ASC NULLS LAST, pick_sequence ASC NULLS LAST`); a shortfall raises `ALLOCATION_CONFLICT` and reserves nothing.
- `wms_confirm_pick_task` / `wms_confirm_order_packed` — scan-verified picking and carton/weight confirmation.
- `wms_dispatch_order` — atomic deduction, shipment/manifest creation, outbox event emission.
- `wms_process_return_rma`, `wms_release_qc_hold` (supervisor/admin only).
- `wms_execute_command` — the single server-authoritative entry point the client uses; 9 commands routed through `wms_command_idempotency` so a replayed request is deduplicated instead of double-posted.
- Reliability: `wms_claim_outbox_batch`, `wms_complete_outbox_event`, `wms_get_outbox_metrics`, `wms_record_telemetry`, `wms_purge_telemetry`, `wms_purge_expired_idempotency`, `wms_ingest_webhook`, `wms_guard_ledger_immutability` (ledger rows are `REVOKE`d from update/delete).

### Edge Function gateway (`WMS-BACK/supabase/functions/wms-api`, v3.1.0)

`GET` → `health`, `metrics`, `bootstrap_status` · `POST` → `bootstrap_admin`, `rotate_password`, `command`, `telemetry`, `outbox_metrics`, `flush_outbox`, `webhook_order`, `telegram_gateway`.

The gateway enforces an origin allowlist (`WMS_ALLOWED_ORIGINS`; unset ⇒ all browser origins rejected), requires a bearer token for `metrics` (`WMS_METRICS_TOKEN`), verifies an HMAC signature on `webhook_order` (`WMS_WEBHOOK_SECRET`), and returns a machine-readable `INVALID_JSON_PAYLOAD` 400 rather than a stack trace. `health` reports its own security posture so the client can display what is actually configured.

### Marketplace integrations (`WMS-FRONT/src/lib/marketplace`, v3.1)

Unified **pull / push / fetch** order sync with **Ozon Seller**, **Wildberries** and **Yandex Market** APIs, managed from **Marketplace Hub** (`/marketplace`, permission `integrations.manage`):

- **Encrypted credential vault** — AES-GCM-256 with a non-extractable Web Crypto key in a dedicated IndexedDB store; plaintext secrets never persist anywhere, only masked fingerprints do.
- **OAuth 2.0 (Yandex)** — authorization-code flow with PKCE (S256), CSRF `state`, validated redirect URIs, automatic refresh 60 s before expiry. Ozon (`Client-Id` + `Api-Key`) and Wildberries (static token) live in the same vault.
- **Resilient gateway** — HTTPS + SSRF enforcement, hard timeouts, retry with exponential backoff + jitter honoring `Retry-After`, per-marketplace token-bucket rate limits, circuit breaker, and a secret-redacting audit trail on every call.
- **Idempotent push queue** — WMS `Packed`/`Shipped` transitions enqueue vendor ops (Ozon ship, Yandex status, WB supply attach) with retry + dead-letter; pulls never duplicate or downgrade local workflow statuses.
- **Signed inbound webhooks** — HMAC-SHA256 with constant-time compare and replay protection.

Setup guides per marketplace: [`docs/MARKETPLACE-INTEGRATIONS.md`](docs/MARKETPLACE-INTEGRATIONS.md).

### Edge tier (browser / Tauri)

- **Dexie v10** (`WMS-FRONT/src/lib/db.ts`): `stockBalances`, `outboxEvents`, `telemetryEvents` plus the operational tables, with compound tenancy indexes (`[tenantCode+warehouseCode+…]`).
- **`WMS-FRONT/src/lib/stockBalances.ts`** — the dimensional FEFO stock engine. Every local mutation goes through `upsertDimension` / `transferDimension` / `commitAllocationPlan` / `consumeReservationUnits`, so availability, the rollup and the ledger can never disagree.
- **`WMS-FRONT/src/lib/lifecycle.ts`** — the 8 transactional steps (GRN → QC → putaway → allocate → pick → pack → dispatch → RMA), each in one Dexie transaction with a deterministic idempotency key.
- **`WMS-FRONT/src/lib/supabaseSync.ts`** — leased outbox drain under a Web Lock, cloud snapshot pull, telemetry batching, dead-letter queue with retry/discard.
- **`WMS-FRONT/src/lib/spreadsheet.ts`** — hardened ingestion boundary for untrusted uploads (size/type guards, prototype-pollution key filtering, primitive coercion).

---

## First run and credentials

**There are no default credentials, and none are seeded.** The first user is created through the login screen's bootstrap mode:

1. If the tenant has no active users, the login screen switches to **Bootstrap first admin** (cloud: `wms_get_bootstrap_status` → `wms_bootstrap_first_admin`; offline: `requiresBootstrap()` → `bootstrapInitialAdmin()`).
2. The password is validated in the browser *and* server-side: ≥10 characters, ≥3 of 4 character classes, not equal to the username, not on the common-password list.
3. Operators created later (or migrated from a legacy build) are flagged `must_change_password` and are routed into **Rotate credential** mode at sign-in.

For the step-by-step sign-in and warehouse workflow, see the
[Operator Quick Start](docs/OPERATOR-QUICK-START.md).

Development only: setting `VITE_WMS_ENABLE_DEMO_SEED=true` seeds a sample Ozon wave (SKUs, balances, orders). Demo accounts are created with `mustChangePassword: true`, and a production build never seeds demo data unless that flag is explicitly `true`. The active posture is surfaced on the boot screen.

---

## Quick start

```bash
# 1. Install dependencies (peer ranges require the legacy resolver)
npm install --legacy-peer-deps

# 2. Configure environment (.env.example documents every variable)
cp .env.example .env

# 3. Development server (binds 0.0.0.0:3000)
npm run dev

# 4. Verification
npm run check:security   # secret + hardcoding gate (blocks the build)
npm test                 # vitest unit suites
npm run lint             # eslint
npm run typecheck        # tsc -b
npm run build            # security gate + tsc -b + vite build (+ PWA)
npm run test:e2e         # Playwright smoke suite (CI installs Chromium)
```

Leaving `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` empty is supported: the app boots into **Offline-Edge mode**, queues every lifecycle command in the local outbox and replays it (with idempotency keys) once a cloud scope is configured.

For the complete credential sources, local configuration, Supabase CLI access,
Edge secrets, and first-run bootstrap, see the
[Supabase Access & Credential Setup](docs/SUPABASE-ACCESS-AND-CREDENTIALS.md).

---

## Deployment & observability

Full architecture, SOPs and runbooks: [`docs/ARCHITECTURE-AND-OPERATIONS.md`](docs/ARCHITECTURE-AND-OPERATIONS.md). Module-by-module workflow catalog: [`docs/WORKFLOW-AND-DEVELOPER-CATALOG.md`](docs/WORKFLOW-AND-DEVELOPER-CATALOG.md). Step-by-step build / develop / deploy procedures — including the secure drop-file (drag-and-drop) release flow: [`docs/BUILD-DEVELOP-DEPLOY-SOP.md`](docs/BUILD-DEVELOP-DEPLOY-SOP.md).

For static frontend hosting on Vercel, see the [Vercel Frontend Deployment](docs/VERCEL-DEPLOYMENT.md) guide. Vercel serves only the Vite frontend; Supabase Postgres and the Edge Function remain separately provisioned.

```bash
docker compose up -d --build
```

Leave `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` empty to publish the same Offline-Edge build the local preview uses. Grafana still needs `GRAFANA_ADMIN_PASSWORD`.

| Service | Endpoint | Purpose |
|---|---|---|
| WMS web app (Nginx 1.27) | `http://localhost:8080` (`/healthz`) | SPA + PWA; serves CSP, `X-Frame-Options`, `nosniff`, `Referrer-Policy`, `Permissions-Policy`, HSTS (see `ops/nginx.conf`) |
| Supabase Edge API | `/functions/v1/wms-api` | Health, Prometheus metrics, command execution, outbox flush, order webhooks |
| Prometheus | `http://localhost:9090` | Scrapes `wms-api?action=metrics` every 30 s (bearer token required) |
| Grafana | `http://localhost:3001` | Throughput, outbox depth and dead-letter dashboards |

Operational health is visible in-app at **Cloud Monitor** (`/cloud`): live `v_wms_kpi_summary` for the active warehouse, the immutable ledger tail, outbox status counts with lease/retry/error detail, the dead-letter queue, and the gateway's reported security posture.

---

## Known limitations

These are deliberate, documented gaps rather than silent ones:

- **`xlsx` 0.18.5** is the last release published to npm and carries two advisories (prototype pollution CVE-2023-30533, ReDoS CVE-2024-22363). Patched builds are distributed only from `cdn.sheetjs.com`, which is outside this project's allowed registries. All spreadsheet parsing is therefore funnelled through `WMS-FRONT/src/lib/spreadsheet.ts`, which caps upload size, rejects unsupported types and strips pollution keys before any parsed value reaches business logic. Upgrading the dependency is tracked in `docs/ARCHITECTURE-AND-OPERATIONS.md` → *Accepted dependency risk*.
- **No live carrier tracking feed.** The tracking view reconstructs a trail from this WMS's own dispatch ledger and states that no in-transit status is inferred.
- **HSTS is inert on the container's plain-HTTP listener** and takes effect once TLS is terminated in front of it. `preload` is intentionally not enabled.

## Sign-in (v3.3 — Telegram-only)

Sign-in has exactly one way in: the operator types a **login ID**, and a
six-digit one-time code is delivered to their **linked Telegram account**. The
password form and e-mail delivery were removed from the sign-in surface; every
entry still runs on the same session machinery (8-hour hashed token, device
binding, lockout, audit).

**Turn it on:** [`docs/TELEGRAM-LOGIN-SETUP.md`](docs/TELEGRAM-LOGIN-SETUP.md) is the
click-by-click configuration guide (BotFather → seal the token → create operators →
link chats → first code), with a worked example, the credential-placement table and a
troubleshooting matrix.

| Step | How | Where the code comes from |
|---|---|---|
| **Login ID → code** (the only sign-in) | username, `@handle`, e-mail address or phone number — these *name* the operator | Telegram **bot** DM to the linked chat, or **Telegram Gateway** for an enrolled phone number (code lands in the Telegram app) |
| **Bootstrap / rotate** | automatic first-run and forced-rotation modes — account lifecycle, not sign-in methods | — |

* **No linked Telegram account → no code.** The screen says exactly that and
  points at User Management → *Link chat*; it never falls back to a password or
  an e-mail address. The link is created per device (the chat id lives in the
  device's IndexedDB next to the sealed bot token).
* **No password form.** `loginDetailed()` still exists for tooling and tests,
  but the login screen no longer exposes it.
* **Mandatory rotation still works.** An operator flagged
  `must_change_password` reaches **New password** after the code verifies; with
  a Telegram-verified session no current password is demanded (migration `011`
  adds `wms_rotate_password_after_otp` and un-breaks
  `wms_rotate_operator_password`, which raised `WAREHOUSE_REQUIRED` on every
  cloud call).

### Telegram Gateway phone sign-in

A phone number is verified by Telegram itself: `sendVerificationMessage` to
`gatewayapi.telegram.org` delivers a code to the Telegram account registered on the
number, and `checkVerificationStatus` decides whether the code was right. The WMS
never sees the code and never trusts a local verdict.

* **Enrol** the number first — User Management → **Phone sign-in** (or
  `wms_enrol_user_phone`). A number Telegram can reach but that no account owns is a
  *device claim*, not a login, and is refused with `PHONE_NOT_ENROLLED`.
* **Token placement** — `TELEGRAM_GATEWAY_TOKEN` as a Supabase Edge secret (recommended;
  the browser calls `action=telegram_gateway`) or sealed AES-GCM-256 from the admin panel
  for edge/offline deployment. Never in a `VITE_*` variable.
* **Pilot enrolment** — migration `009` calls `wms_provision_gateway_pilot('YESI-FZCO',
  '+971 52 446 8664')`, attaching the requested number to the tenant's first active
  administrator without creating a password or a session.
* **Cost control** — 3 codes / 10 min / number (DB) and 3 / 10 min / phone+action (Edge);
  300 s TTL so undelivered codes are refunded; real `request_cost` surfaced in the panel.

See `docs/TELEGRAM-GATEWAY-AUTH.md` for the full flow, RPC reference, security table and
error copy. Bot-DM codes remain in `docs/TELEGRAM-2FA.md`.
