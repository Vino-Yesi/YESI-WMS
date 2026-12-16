# Telegram Gateway Authentication (v3.2)

Phone-number sign-in for YESI-WMS. An operator types a phone number on the login
screen; **Telegram** delivers a one-time code to the Telegram account registered
on that number, and the WMS only ever learns Telegram's verdict — never the code.

This is the third delivery channel next to the Telegram **bot** DM (`docs/TELEGRAM-2FA.md`)
and the **e-mail** relay. It exists because a phone number is the one identifier a
warehouse operator always remembers, and because a code that arrives inside the
operator's own Telegram app needs no SMS gateway, no bot chat link and no extra
SIM.

---

## 1. What the operator sees

```
       ┌────────────────────────────────┐
       │  Log in                        │
       │  ┌──────────────────────────┐  │
       │  │ +971 52 446 8664      📱 │  │   ← one field
       │  └──────────────────────────┘  │
       │  ┌──────────────────────────┐  │
       │  │        GET CODE          │  │
       │  └──────────────────────────┘  │
       │  Telegram Gateway will deliver │
       │  the code to the Telegram      │
       │  account on that number.       │
       └────────────────────────────────┘
                     │
                     ▼   six digit boxes, 5-minute TTL
       Telegram message: "YESI-WMS code 592536"
                     │
                     ▼
       Session issued (8 h, hashed token) · LOGIN_SUCCESS audited
```

* Nothing changes for operators with a bot chat or an e-mail address — those
  channels still win (see the resolution order below).
* A number that has never been enrolled gets a **clear refusal** ("an
  administrator must attach the number to an operator account first"), not a
  generic "unknown identifier".

---

## 2. Channel resolution order

`resolveOtpTarget()` in `WMS-FRONT/src/lib/otpLogin.ts` is the single decision point:

| Identifier typed | Resolution |
|---|---|
| `ops@yesi.ae` | operator with that e-mail → **e-mail** channel |
| `@vino` / `vino` | Telegram link registry → **bot** channel, else e-mail, else Gateway |
| `+971 52 446 8664` | **server** authorises the number → **Gateway** channel |
| anything else | operator match → bot → e-mail → Gateway |

For phone identifiers the answer comes from the **server**
(`wms_authenticate_phone_gateway`), so a brand-new browser with an empty
IndexedDB still signs the operator in. When cloud is not configured the offline
edge path checks `db.users.phone` instead.

A number that Telegram can reach but that is not enrolled is **not** a login: it
is a *device claim*. Proving control of a number that no administrator attached
to an account would otherwise let anyone with any SIM mint a session — so the
login is refused with `PHONE_NOT_ENROLLED` and the reason is shown.

---

## 3. Enrol a number

**Admin UI** — *User Management → Phone sign-in*:

1. Seal the Gateway access token (or rely on the Edge secret, below).
2. Probe a number with **checkSendAbility** — Gateway charges one message only
   when the number *can* receive codes; an unreachable number is free.
3. Type the number next to the operator and press **Enrol**. The RPC normalises
   to E.164, enforces one number per operator per tenant, and writes a
   `USER_PHONE_ENROLLED` audit row.
4. **Revoke live code** kills a verification already in flight; **Remove** clears
   the enrolment (the operator then needs a linked bot chat to receive codes —
   sign-in is Telegram-only).

**SQL** — same operations, useful for provisioning scripts:

```sql
-- pilot enrolment used by migration 009 (safe to re-run)
SELECT public.wms_provision_gateway_pilot('YESI-FZCO', '+971 52 446 8664');

-- explicit enrolment (admin session required)
SELECT public.wms_enrol_user_phone(
  p_session_token => '<admin session token>',
  p_tenant_code   => 'YESI-FZCO',
  p_username      => 'floor.admin',
  p_phone         => '+971 52 446 8664'
);

-- helper: what does the DB think this number is?
SELECT public.wms_normalise_e164('00971 52 446 8664');   -- +971524468664
```

> Migration `009` runs `wms_provision_gateway_pilot('YESI-FZCO', '+971 52 446 8664')`
> at the end. It attaches the requested number to the tenant's first active
> administrator **without creating a password or a session**. On a fresh project
> where no operator exists yet it returns `NO_OPERATOR` — bootstrap the first
> admin, then re-run it.

---

## 4. Where the Gateway token lives

Two supported deployments; the code tries the server first and falls back:

| Deployment | Token location | Flow |
|---|---|---|
| **Cloud** (recommended) | `supabase secrets set TELEGRAM_GATEWAY_TOKEN=…` | browser → `wms-api` Edge Function (`action=telegram_gateway`) → gatewayapi.telegram.org |
| **Edge / offline** | sealed in the AES-GCM-256 vault from the admin panel | browser → gatewayapi.telegram.org directly |

Required Edge secrets:

```bash
supabase secrets set TELEGRAM_GATEWAY_TOKEN=AAEFAAAA…      # required
supabase secrets set TELEGRAM_GATEWAY_SENDER=yesi_ae       # optional verified channel
supabase secrets set TELEGRAM_GATEWAY_URL=https://gatewayapi.telegram.org  # optional
supabase secrets set WMS_ALLOWED_ORIGINS=https://yesi-wms.vercel.app       # required for browsers
supabase functions deploy wms-api --no-verify-jwt          # the proxy itself must exist
```

The deployment notes identify `soxaauqlzdjvalyllaxy` as the pilot project and
record migration `009` plus the Vercel front end. They disagree on whether the
Gateway token and origin allowlist are currently set and whether `wms-api` is
deployed. Treat these as historical notes, verify the project in the dashboard,
then check `supabase secrets list` and the gateway health response before
changing anything. See
[`SUPABASE-ACCESS-AND-CREDENTIALS.md`](SUPABASE-ACCESS-AND-CREDENTIALS.md)
for the target-project and credential checklist.

#### Deploying `wms-api` — two supported paths

**A. GitHub Actions (recommended, no laptop needed).** The workflow deploys on
any push to `main` that touches `WMS-BACK/supabase/functions/**`, and can be run manually
from the Actions tab. It needs one repository secret:

| Name | Where to get it | Scope |
| --- | --- | --- |
| `SUPABASE_ACCESS_TOKEN` | supabase.com/dashboard/account/tokens → *Generate new token* (`sbp_…`) | Settings → Secrets and variables → Actions → **New repository secret** |

If the deploy job reports `SUPABASE_ACCESS_TOKEN is empty`, run the
**Supabase token diagnostic** workflow (`workflow_dispatch`) — it separates the
three causes that look identical from inside the job:

1. the secret does not exist;
2. it exists but **environment-scoped** (under `Preview`/`Production`), where a job
   that does not declare `environment:` cannot see it — move it to repository
   scope;
3. the name differs by a character (must be exactly `SUPABASE_ACCESS_TOKEN`).

It also rejects the wrong credential type: `sb_publishable_…`, `sb_secret_…` and
legacy anon/service_role JWTs are all **not** management credentials and cannot
deploy a function. Whatever is stored, it prints only a boolean, the length and
the first three characters — never the value.

Optional repository *variable* `SUPABASE_PROJECT_REF` overrides the default
project (`soxaauqlzdjvalyllaxy`). Before deploying, the job runs
`scripts/check-edge-secrets.mjs`, which fails the build if `TELEGRAM_GATEWAY_TOKEN`
is missing — `wms-api` fails closed, and a red build is easier to read than a 503
at the login screen. Without the secret the job warns and skips rather than
failing every push.

**B. Locally, with your own login.**

```bash
npx supabase login                                   # browser + Telegram confirm
npx supabase link --project-ref soxaauqlzdjvalyllaxy
node scripts/check-edge-secrets.mjs soxaauqlzdjvalyllaxy
npx supabase functions deploy wms-api --no-verify-jwt --use-api
```

`--no-verify-jwt` is mandatory: the gateway verifies its own
`wms_sess_<64hex>` session tokens, and the login endpoints are unauthenticated by
definition — a Supabase JWT layer would reject the very request that starts a
login. `--use-api` bundles server-side and avoids needing Docker.

**Verify the deploy (in this order):**

```bash
REF=soxaauqlzdjvalyllaxy
KEY=<anon or publishable key>
BASE="https://$REF.supabase.co/functions/v1/wms-api"

# 1. function exists and the origin policy is loaded
curl -s "$BASE?action=health&warehouse=DXB-FC1" -H "apikey: $KEY"
#    expect version 3.1.0, security.allowed_origin_count >= 3

# 2. proxy reaches Telegram with the stored token (free: own number)
curl -s -X POST "$BASE?action=telegram_gateway" -H "apikey: $KEY" \
  -H 'Content-Type: application/json' -d '{"gateway_action":"ability","phone_number":"+971524468664"}'
#    expect {"ok":true,...} — ACCESS_TOKEN_INVALID here means the secret is wrong

# 3. a real code, then 4. the verdict
#    gateway_action=send {phone_number} → request_id
#    gateway_action=check {request_id, code} → verification_status.status == "code_valid"
```

Sending to the number the Gateway account was opened with is **free**, so the
whole chain can be proven before any balance is funded. Treat phone sign-in as
unavailable until the health and Gateway checks above confirm the Edge Function
is deployed and configured; other sign-in options remain available according
to the live deployment.

The token is billable and grants the whole verification balance, so it is never
placed in a `VITE_*` variable: those are inlined into the browser bundle. In the
sealed-token deployment only a masked fingerprint is readable back
(`token ••••K1Lm`), and the token is redacted from every error path.

---

## 5. Flow, server side

```
POST /functions/v1/wms-api?action=telegram_gateway
  { gateway_action: "send" | "check" | "revoke" | "ability", … }

1. RLS-safe service-role client validates tenant + warehouse scope
2. E.164 shape check, then in-memory rate limit (3 / 10 min / phone / action)
3. Gateway call with TELEGRAM_GATEWAY_TOKEN (Bearer), 12 s hard timeout
4. wms_audit_logs row: GATEWAY_CODE_REQUESTED / _CHECKED (number masked)
5. Gateway's RequestStatus envelope returned verbatim (token never echoed)
```

Database side (migration `009`):

| Object | Purpose |
|---|---|
| `wms_users.phone_number` | E.164 enrolment, `UNIQUE (tenant_id, phone_number)` |
| `wms_telegram_gateway_requests` | one row per issued code: `request_id`, status, attempts, delivery status, cost |
| `wms_authenticate_phone_gateway` | authorises the number, refuses locked/inactive/rate-limited, pre-issues the request row |
| `wms_bind_phone_gateway_request` | binds Telegram's `request_id` to that row after the send |
| `wms_complete_phone_gateway` | records `code_valid` / `code_invalid` / `expired` / `code_max_attempts_exceeded`; **only `code_valid` mints the session** |
| `wms_enrol_user_phone` | admin-only enrolment / de-enrolment, audited |
| `wms_provision_gateway_pilot` | idempotent pilot enrolment helper |

Session issuance reuses the existing machinery: a 32-byte random token, stored
only as a SHA-256 hash in `wms_user_sessions`, 8-hour lifetime, `LOGIN_SUCCESS`
audit row with the masked number and the request id.

---

## 6. Security properties

| Property | Implementation |
|---|---|
| Code secrecy | Telegram generates and verifies the 6-digit code; the WMS never receives it and never stores it |
| Forged verdicts | a session is minted **only** on `code_valid` from gatewayapi.telegram.org; transport failures return `error`, never pass |
| Request binding | the Gateway `request_id` is bound to one operator row (`wms_telegram_gateway_requests`), so a code issued for A cannot finish B |
| Enumeration | unknown numbers return `PHONE_NOT_ENROLLED` only after the E.164 check, and no Gateway call is made |
| Brute force | Gateway caps verification attempts (`code_max_attempts_exceeded`); local lockout from failed passwords also blocks the phone factor |
| Cost control | 3 sends / 10 min / number (DB) **and** 3 / 10 min / phone+action (Edge); `ttl` 300 s so undelivered codes are refunded |
| Secret exposure | token sealed AES-GCM-256 or held in Edge secrets; masked fingerprint only; redacted from errors; never in `VITE_*` |
| Single use | `status = 'verified'` closes the request row; `wms_complete_phone_gateway` refuses an already-resolved request |
| Audit | `TELEGRAM_GATEWAY_CONFIGURED/_CLEARED/_PROBE`, `_CODE_SENT`, `_SEND_FAILED`, `_VERIFIED`, `_VERIFY_ERROR`, `GATEWAY_LOGIN_REJECTED`, `USER_PHONE_ENROLLED/_REMOVED`, `LOGIN_SUCCESS` |
| No lock bypass | `ACCOUNT_LOCKED` from `wms_users.locked_until` blocks code delivery before a message is paid for |

---

## 7. Operator-facing error copy

| Condition | Message |
|---|---|
| `PHONE_INVALID` | Enter a phone number in international format, e.g. +971 52 446 8664. |
| `PHONE_NOT_ENROLLED` | That number is not enrolled yet … an administrator must attach the number to an operator account first. |
| `ACCOUNT_LOCKED` | This account is temporarily locked … or ask an administrator to release the lock. |
| `RATE_LIMITED` | Too many codes were requested for this number. Wait a few minutes. |
| `code_invalid` | Wrong code — check the Telegram message and try again. |
| `expired` | This code expired — request a new one. |
| `code_max_attempts_exceeded` | Too many wrong codes. Request a new one. |

---

## 8. Tests

* `WMS-FRONT/src/__tests__/telegram-gateway.test.ts` — 20 tests: E.164 normalisation
  (including `00971…` and national-format refusal), token sealing/redaction,
  send (`code_length`, `ttl`, bearer header, no client-supplied code), request
  binding, `code_valid` versus every failure status, transport failure never
  passing, revoke, `checkSendAbility` probe, channel preference order, and the
  "proven but unenrolled number is not a login" rule.
* `WMS-FRONT/src/__tests__/login-page.test.tsx` — 5 tests guarding the reference login
  surface (brand, single login-ID field, `Get code` action, Telegram-only
  delivery with no password form anywhere, phone validation before any network
  call, local brand asset).

Run them with:

```bash
npx vitest run src/__tests__/telegram-gateway.test.ts src/__tests__/login-page.test.tsx
```

---

## 9. Cost

Gateway charges per **successfully delivered** verification message; codes that
expire undelivered are refunded, `checkSendAbility` is free when the number
cannot receive codes, and messages to your own number are free. The Edge
function reports the real `request_cost` and `remaining_balance` from Gateway, so
the panel never estimates a number.
