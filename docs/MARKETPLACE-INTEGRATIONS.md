# Marketplace Integrations — Ozon · Wildberries · Yandex Market

YESI-WMS ships a unified marketplace layer that pulls, pushes and fetches orders
from the three RU marketplaces, with credential security as the primary design
constraint. This document is the operator + developer guide.

> Module code: `WMS-FRONT/src/lib/marketplace/` · UI: `Marketplace Hub` (`/marketplace`)
> Tests: `WMS-FRONT/src/__tests__/marketplace.test.ts`, `WMS-FRONT/src/__tests__/marketplace-sync.test.ts`

---

## 1. Capabilities at a glance

| Capability | Ozon | Wildberries | Yandex Market |
|---|---|---|---|
| Auth model | `Client-Id` + `Api-Key` headers | static token (`Authorization:`) | **OAuth 2.0** (Yandex OAuth, code + PKCE) |
| Pull orders | `POST /v3/posting/fbs/list` | `GET /api/v3/orders` (cursor paging) | `GET /v2/campaigns/{id}/orders` |
| Fetch single | `POST /v3/posting/fbs/get` | recent-window scan + match | `GET /v2/campaigns/{id}/orders/{orderId}` |
| Push ship | `POST /v4/posting/fbs/ship` | `PATCH /api/v3/supplies/{id}/orders` | `PUT /v2/campaigns/{id}/orders/{orderId}/status` |
| Push tracking | `POST /v1/posting/fbs/set-tracking-number` | — (via supply flow) | via status push |
| Rate-limit policy | token bucket 50 req / 10 s | 60 req / 10 s | 30 req / 10 s |
| Idempotent push queue | ✔ (Dexie `marketplaceEvents`) | ✔ | ✔ |

All vendor payloads are normalized to a single `MarketplaceOrder` shape before
they reach the WMS edge tier; WMS orders get ids like `OZON-<posting>`,
`WILDBERRIES-<order>` / `YANDEX-<order>` and a `channel` column so every
dashboard can split by vendor.

## 2. Security model

1. **Encrypted credential vault** (`vault.ts`) — AES-GCM-256, one
   *non-extractable* `CryptoKey` stored in a dedicated IndexedDB
   (`yesi_wms_mkt_vault_v1`). Plaintext secrets never touch the operational
   Dexie DB, `localStorage`, logs or the UI. Only masked fingerprints
   (`••••5678` + truncated SHA-256) are persisted alongside the sealed envelope.
2. **OAuth 2.0 with PKCE + CSRF state** (`oauth.ts`, Yandex) —
   - `code_verifier` (RFC 7636) generated per flow, challenge `S256`;
   - cryptographically random `state`, validated on callback, 10-minute TTL;
   - redirect URIs restricted to HTTPS (or loopback for local dev) matching the
     current origin — open-redirect exfiltration is rejected;
   - access tokens auto-refreshed 60 s before expiry; refresh tokens sealed in
     the vault; token POST bodies never logged.
3. **Resilient gateway** (`httpClient.ts`) — the only network path:
   - HTTPS enforced, SSRF guard (private/loopback hosts rejected);
   - hard timeout (20 s default) via `AbortController`;
   - retry with exponential backoff + full jitter on `429`/`5xx`/network,
     honoring `Retry-After`; **no retries on 4xx auth errors** (fail fast, no
     key lockout risk);
   - circuit breaker (5 consecutive failures → open 30 s, then half-open);
   - per-marketplace token-bucket rate limiting before every attempt;
   - secrets redacted from every error message and audit entry.
4. **Inbound webhooks** (`webhook.ts`) — HMAC-SHA256 over `<ts>.<body>`,
   constant-time comparison, ±5 min replay window, per-event dedupe table
   (`webhookEvents`, 24 h window).
5. **RBAC** — the Marketplace Hub route requires the `integrations.manage`
   permission (admin + supervisor roles only).
6. **Audit trail** — connection creation, credential sealing/wiping, pulls,
   pushes, fetches and gateway calls are all written to the local audit log
   with redacted content.

## 3. Operator setup

### Ozon Seller
1. Seller cabinet → *Settings → API keys* → generate an Api-Key (store it
   immediately; it is shown once).
2. Marketplace Hub → *Add connection* → **Ozon Seller**, fill `Client-Id`
   (numeric, public) + Api-Key → *Create*.
3. *Set key* (or fill the API key at creation) → *Test* → `Pull orders`.

The key is sealed with AES-GCM before it is written to disk; the UI only ever
shows `••••<last-4>`.

### Wildberries
1. Seller profile → *API access* → create a token with the required scopes
   (Marketplace / Statistics).
2. Add a **Wildberries** connection, paste the token, *Test* →
   the adapter calls `GET /api/v3/marketplaces` to verify.
3. For shipping, WB FBS uses supplies: queue `attach_supply` with an open
   supply id (or select it when draining the queue).

### Yandex Market (OAuth 2.0)
1. [oauth.yandex.ru](https://oauth.yandex.ru/) → register an application with
   access to **Yandex Market Partner API**.
2. Add the exact redirect URI shown in the Hub's OAuth tab
   (`<app-origin>/marketplace?oauth=callback` — must be HTTPS except on
   localhost) to the app settings.
3. Marketplace Hub → *Add connection* → **Yandex Market** → fill the OAuth
   `client_id` and the campaign id (scope) → *Create*.
4. OAuth tab → *Authorize* → complete the flow in the new tab → paste the
   redirected URL back → *Complete with callback*. Tokens are sealed in the
   vault; the connection turns `connected`.
5. *Pull orders* hits `GET /v2/campaigns/{campaignId}/orders`.

## 4. Order sync behavior

- **Pull** — adapter pulls a 7-day window (paginated), raw normalized orders
  are recorded in `marketplaceOrders`, then mapped/upserted into the WMS
  `orders` table. Re-pulling is idempotent: existing rows are updated, local
  workflow statuses (`Picking`, `Packed`, `QCHold`, `ReadyToShip`) are never
  downgraded by vendor data.
- **Push** — WMS lifecycle changes fire `onWmsOrderStatusChange`:
  - order reaches `Packed` → vendor ship op queued (Ozon ship, Yandex
    `SHIPPED` status, WB attach-to-supply);
  - order reaches `Shipped` with tracking → Ozon tracking-number push.
  Events carry idempotency keys (`<connection>:<op>:<vendorOrderId>`), retry
  with exponential backoff (2^n minutes, cap 60 min) and dead-letter after 5
  failed attempts. Draining is manual per connection or via the Hub button.
- **Fetch** — single-order lookup by vendor id (useful for support calls).
- **Autopull** — per-connection `autoPull` flag + interval; run via
  `runDueAutoPulls(operator)` from the automation loop.

## 5. Gateway posture dashboards

The Hub's *Gateway & Logs* tab shows:

- token-bucket level per marketplace (`available/burst`);
- circuit-breaker state (closed / open / half-open) and failure counts;
- the push queue with retry counts and dead letters;
- the sync log (pull / push / fetch per connection);
- a gateway audit tail (every HTTP attempt with outcome class and latency,
  secrets redacted).

## 6. Developer reference

```
WMS-FRONT/src/lib/marketplace/
├── types.ts          unified model + documented rate-limit defaults
├── vault.ts          AES-GCM credential vault + fingerprints + redaction
├── oauth.ts          OAuth 2.0 (PKCE, state, refresh) — Yandex
├── rateLimiter.ts    per-marketplace token bucket
├── httpClient.ts     gateway: timeout, retry, breaker, audit, SSRF guard
├── adapters.ts       ozon / wildberries / yandex adapters + mappers
├── orderMapper.ts    normalized order → WMS order (idempotent upsert)
├── webhook.ts        HMAC-SHA256 inbound verification + replay guard
└── syncEngine.ts     orchestration: pull / push queue / fetch / autopull
```

Extend for a new marketplace:

1. Add `MarketplaceId`, base URL, rate limit and status normalizer in
   `types.ts` / `adapters.ts`.
2. Implement `MarketplaceAdapter` (testConnection, pullOrders, fetchOrder,
   pushUpdate) — call `gatewayRequest()` only, never `fetch()` directly.
3. Map payloads to `MarketplaceOrder` in the adapter, then reuse the generic
   `orderMapper` upsert path.
4. Cover the adapter with mapper + guardrail tests in
   `marketplace.test.ts`.

## 7. Threat-model notes

- Secrets at rest: sealed AES-GCM-256; key non-extractable; vault DB separate
  from operational DB; destruction of the vault DB renders records unreadable.
- Secrets in transit: HTTPS enforced at the gateway; no secret appears in URLs
  (Ozon/WB/Yandex all read them from headers/body).
- Logs: `redactSecrets()` scrubs every redact-listed value before writing;
  UI displays fingerprints only.
- Callbacks: OAuth `state` + PKCE prevent code interception and CSRF; redirect
  URIs validated against open redirects.
- Replays: signed webhooks expire after 5 minutes and event ids are deduped
  for 24 hours.
- Quota abuse: token bucket + circuit breaker protect vendor quotas and avoid
  accidental bans from retry storms.
- Tenancy: pulled orders carry `tenantCode` + `warehouseCode` from the
  connection, preserving the "one warehouse at a time" invariant.

## Integration Hub hardening (v1.4)

- `WMS-FRONT/src/lib/integrations/secureEndpoints.ts` — endpoint credentials are sealed with AES-GCM-256
  (`saveEndpointCredentials`), surfaced only as masked fingerprints
  (`readEndpointFingerprints`), and unsealed solely inside the probe path.
- `validateEndpointUrl` rejects non-HTTPS and private-network targets
  (`MARKETPLACE_INSECURE_URL` / `MARKETPLACE_SSRF_BLOCKED`) before anything is persisted;
  `probeEndpoint` re-validates at request time (10 s abort, audited as `INTEGRATION_PROBE`).
- The Add/Edit forms in `IntegrationHub.tsx` carry password fields for API key / webhook
  secret; card actions: 🔍 secure probe, 🔑 set key, plus per-secret wipe chips.

## Labels & Documents tab

`MarketplaceHub.tsx → Labels & Documents` pulls fresh orders through a sealed API-key
connection (hardened gateway: rate limit · retry · breaker) and generates locally:

| Document | Function | Layout | Audit |
|---|---|---|---|
| Order labels PDF | `generateOrderLabelsPdf` | 100×150 mm, 2 per A4 page, Code128 posting barcode + QR | `MARKETPLACE_LABELS_GENERATED` |
| Assembly list PDF | `generateAssemblyListPdf` | Section A SKU-consolidated pick list, Section B per-order check-off | `MARKETPLACE_ASSEMBLY_LIST_GENERATED` |
| Posting CSV | `generatePostingCsv` | 16 columns, RFC 4180 quoting, CRLF, UTF-8 BOM, batch ref | `MARKETPLACE_POSTING_CSV_GENERATED` |

Connections additionally accept an **HTTPS-only gateway base-URL override**
(`baseUrlOverride`, sealed with the other secrets) for sandbox/regional endpoints.
Offline regeneration of the demo documents:

```
EXPORT_DOCS=1 npx vitest run src/__tests__/zz-export-documents.test.ts   # → exports/
```
