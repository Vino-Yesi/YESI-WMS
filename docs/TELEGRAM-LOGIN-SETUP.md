# Telegram Login — Step-by-Step Setup with a Real Example

Everything an administrator does to turn on **Telegram-only sign-in** for
YESI-WMS, from zero to an operator receiving a six-digit code in Telegram.
Each step says *where to click*, *what to type*, *what you should see*, and
*what happens under the hood*.

> Companion documents: [`TELEGRAM-2FA.md`](TELEGRAM-2FA.md) (bot channel
> internals & security properties), [`TELEGRAM-GATEWAY-AUTH.md`](TELEGRAM-GATEWAY-AUTH.md)
> (optional phone/Gateway channel), [`OPERATOR-QUICK-START.md`](OPERATOR-QUICK-START.md)
> (what the operator does).

---

## The example used throughout

| Thing | Example value used below |
|---|---|
| Tenant / warehouse | `YESI-FZCO` / `DXB-FC1` |
| First administrator | `vinoth` (the pre-filled bootstrap identity) |
| Bot | name **YESI-WMS Bot**, username **`@Yesi_WMSBot`** |
| Bot token (example only) | `123456:AAExampleToken-NotARealSecret` |
| Operator account | `floor.ops` — display name *Floor Operator*, local password `Floor!Operator2026`, phone `+971 52 446 8664` |
| Operator's Telegram | first name *Ahmed*, private DM with the bot, chat id `555001234` |
| Link code (generated) | `CF9CUB` |
| Login code (example) | `592536` |

---

## Where each credential lives (read this first)

Getting credentials into the wrong place is the only way to break this setup.
The system deliberately keeps them apart:

| Credential | Where it lives | Where it must **never** go |
|---|---|---|
| **Bot token** (BotFather `123456:AA…`) | Sealed AES-GCM-256 in the browser vault (Dexie `preferences`, per terminal). Only a fingerprint like `••••0000` is stored in the clear. | `.env`, `VITE_*`, Git, URLs, logs |
| **Telegram Gateway token** (`AAEF…`, optional phone channel) | Supabase Edge secret `TELEGRAM_GATEWAY_TOKEN` (or sealed in the same admin panel for edge/offline) | `VITE_*` — it is billable and grants the whole balance |
| **Supabase anon key** | `VITE_SUPABASE_ANON_KEY` (publishable by design) | service-role key — that one is an Edge secret only |
| **Tenant / default warehouse** | `VITE_WMS_TENANT_CODE`, `VITE_WMS_DEFAULT_WAREHOUSE` | — |
| **Operator password** | PBKDF2 hash in the users table / local credential store | plaintext anywhere |
| **One-time login code** | SHA-256 hash in `otpChallenges` (5 min TTL, 5 attempts) | plaintext, logs, audit rows |

---

## Step 1 — Create the bot with BotFather

1. In Telegram, open a chat with **[@BotFather](https://t.me/BotFather)**.
2. Send `/newbot`.
   - Display name → `YESI-WMS Bot`
   - Username → `Yesi_WMSBot` (must end in `bot`, must be unique)
3. BotFather replies with something like:

   ```
   Done! Congratulations on your new bot. You will find it at t.me/Yesi_WMSBot.

   Use this token to access the HTTP API:
   123456:AAExampleToken-NotARealSecret
   ```

4. Copy that token. **It is a password** — anyone holding it can send messages
   as your bot. Do not paste it into chat, tickets, or Git.

Optional hygiene (recommended):

- `/setuserpic` — give the bot your logo so operators recognise the DM.
- `/setdescription` — "Official YESI-WMS login codes. Never share a code."
- `/setprivacy` — keep the default *enabled*; the bot only needs DMs.

No webhook, no server, no cost: the browser calls `api.telegram.org` directly
(free Bot API, `Access-Control-Allow-Origin: *`).

---

## Step 2 — Bootstrap the first administrator

1. Open the WMS (locally: `npm run dev` → `http://localhost:3000`).
2. On a fresh database the sign-in card opens **First-run setup** with
   username `vinoth` / e-mail `vinoth@yesi.ae` pre-filled.
3. Set a strong password (≥ 10 characters, ≥ 3 of: lowercase, uppercase,
   digit, symbol) — e.g. `Vinoth!Admin2026` — confirm it, then **Create
   administrator**.
4. You land in the Operations Center. The bootstrap card never re-opens.

You are now signed in on this terminal, so you can configure Telegram.

---

## Step 3 — Seal the bot token (User Management → Telegram 2FA)

1. Left navigation → **User Management** → tab **Telegram 2FA**.
2. Section *Telegram bot 2FA — one-time login codes*.
3. Paste the BotFather token into **BotFather token (sealed on save)**.
   - Optional: **API base override** — leave empty unless you run a sandbox
     Bot API server (HTTPS only, SSRF-validated).
4. Press **Probe & seal**.

**What you should see**

```
token ••••0000 · fail-open
```

The probe calls `getMe` with your token first, so a typo or a revoked token is
refused *before* anything is stored. On success the token is encrypted with
AES-GCM-256 and written to the local vault; only a masked fingerprint remains
in the clear. Audit rows: `TELEGRAM_BOT_PROBE`, then `TELEGRAM_BOT_CONFIGURED` (`TELEGRAM_BOT_CLEARED` when you press **Wipe**).

**Failure messages and what they mean**

| Message | Cause | Fix |
|---|---|---|
| `Paste the BotFather token first.` | Empty field | Copy the token from BotFather |
| `getMe failed: 401 Unauthorized` | Wrong/revoked token | Re-copy from BotFather (`/revoke` then `/token`) |
| Token probes but save fails | Vault unavailable (private mode / wiped storage) | Retry in a normal window |

**Wipe** removes the token and disables Telegram sign-in on this terminal.

---

## Step 4 — Create the operator accounts

Still in **User Management** → **New user**:

| Field | Example |
|---|---|
| Username | `floor.ops` |
| Password | `Floor!Operator2026` — a **local** credential that backs the offline copy of the account; sign-in never asks for it |
| Display name | `Floor Operator` |
| Role | `operator` (or `supervisor` / `admin`) |

Press **Create user**. The operator exists but still cannot sign in — no chat
is linked yet. (Phone numbers are added later, in step 7; an e-mail identifier
only works if the account record carries one, and it still delivers to Telegram.)

---

## Step 5 — Link each operator's Telegram chat

This is the step that makes "code arrives in Telegram" true.

1. In the **Telegram 2FA** tab, find *Operator chats (N linked)*.
2. Next to `floor.ops` press **🔗 Link chat**.
3. The row turns into:

   ```
   send /start CF9CUB to the bot in Telegram (90 s)…
   ```

4. On the **operator's phone**: open Telegram → start a chat with
   **@Yesi_WMSBot** → send exactly:

   ```
   /start CF9CUB
   ```

5. Within 90 seconds the panel discovers the message via `getUpdates` and the
   row becomes:

   ```
   Ahmed (555001234)     since 2026-12-16 14:02     Unlink
   ```

**Notes**

- The link code is one-time and expires in 10 minutes; the poll window is
  90 seconds. Miss it → press **Link chat** again for a fresh code.
- One chat per operator (`&username` unique) — re-linking replaces the old chat.
- **Repeat on every terminal that will be used for sign-in.** The bot token
  and the link registry live in each terminal's local vault/IndexedDB (a
  cloud link registry is a planned migration). Linking on the admin desktop
  does not enable sign-in on a warehouse tablet.

---

## Step 6 — Sign in (the moment of truth)

On any configured terminal:

1. **Log in** card → one field, placeholder
   `Login ID (username, @handle or phone)` → type `floor.ops`
   (equivalents: `@floor.ops`, or — after step 7 — `+971 52 446 8664`).
   The field only *names* the operator; it never selects a delivery channel.
2. Press **Get code**. Card switches to **Enter code**:

   ```
   Code sent via Telegram · Destination: @Ah•••   (first two letters of the chat name + bullets)
   ```

3. The operator's Telegram gets, from **@Yesi_WMSBot**:

   ```
   YESI-WMS one-time login code: 592536
   For: Floor Operator
   Valid 5 minutes · never share this code.
   ```

4. Type the six digits → **Verify & continue** → Operations Center.
   Audit: `LOGIN_OTP_SUCCESS`.

**Rules that are already enforced for you**

| Rule | Value |
|---|---|
| Code lifetime | 5 minutes, single use |
| Wrong codes | 5 attempts per code, then it is dead |
| Resend cooldown | 30 s (a refusal shows as an error, never a fake "sent") |
| Send cap | 5 codes per operator per hour |
| No password form | there is no way back to a password on the login card |

---

## Step 7 (optional) — Phone numbers via Telegram Gateway

For operators who prefer typing a phone number: Telegram itself delivers the
code into their Telegram app — no bot chat link required on that terminal.

1. **Edge secret (cloud mode):**

   ```bash
   supabase secrets set TELEGRAM_GATEWAY_TOKEN=AAEF…            # from core.telegram.org/gateway
   supabase secrets set WMS_ALLOWED_ORIGINS=https://your-app.example
   supabase functions deploy wms-api --no-verify-jwt
   ```

2. **User Management → Phone sign-in** tab:
   - paste the Gateway access token into **Gateway access token (sealed on
     save)** → **Seal token** (needed on edge/offline terminals; in cloud mode
     the Edge secret alone is enough);
   - **Delivery ability probe** → type `+971 52 446 8664` → **Probe number**
     (charged only when the number can actually receive codes — unreachable
     numbers are free);
   - **Enrolled numbers** table → type the number next to `floor.ops` →
     **Enrol**. The RPC normalises to E.164, enforces one number per operator
     per tenant and writes a `USER_PHONE_ENROLLED` audit row.

3. Sign-in with `+971 52 446 8664` → code arrives in the operator's own
   Telegram app → **Verify & continue** (server-minted 8-hour session).

**Resolution order** (`resolveOtpTarget`): linked bot chat → enrolled phone →
`NO_CHANNEL`. An e-mail identifier only *names* the operator; the code always
goes to Telegram.

---

## Troubleshooting table

| You see | Meaning | Fix |
|---|---|---|
| `Telegram sign-in is not configured on this device — an administrator must seal the bot token…` | No sealed token on this terminal | Step 3 on this terminal |
| `No Telegram chat is linked to floor.ops — an administrator must link one…` | Operator has no linked chat | Step 5 on this terminal |
| `Please wait 12s before requesting another code.` | 30 s resend cooldown | Wait, then **Resend** |
| `Please wait 2847s…` | 5/hour cap reached | Wait for the hour to roll |
| `Code sent` never appears but an error does | Delivery failed (bot blocked, chat deleted, token revoked) | Re-check the bot chat isn't blocked; re-link; probe the token |
| Link times out: `No /start CF9CUB message arrived within 90 s` | Wrong chat, typo in the code, or >10 min old | Send `/start <code>` to **@Yesi_WMSBot** (not a group, not another bot) and retry |
| Code arrives but is rejected | Typo, expired (5 min), or already used | **Resend** and enter the newest code |
| Code arrives on one terminal but sign-in says not configured | Vault is per terminal | Run steps 3–5 on that terminal |
| `ACCESS_TOKEN_INVALID` from the Gateway | Edge secret missing/wrong | `supabase secrets list`, re-set `TELEGRAM_GATEWAY_TOKEN` |

---

## Verification checklist

```bash
# Edge function alive (cloud mode)
curl -s "https://<REF>.supabase.co/functions/v1/wms-api?action=health&warehouse=DXB-FC1" \
  -H "apikey: $VITE_SUPABASE_ANON_KEY"
# → version, security.allowed_origin_count >= 1
```

In the UI:

- [ ] **Telegram 2FA** tab shows `token ••••0000` (not "not configured").
- [ ] *Operator chats* lists every operator with a chat name + id.
- [ ] A login ID for a linked operator returns `Code sent via Telegram`.
- [ ] The bot DM contains a 6-digit code and the code signs the operator in.
- [ ] An unlinked operator gets the explicit *No Telegram chat is linked…*
      message (not a generic failure).
- [ ] `npm run build` and `npx vitest run` are green on the branch.

---

## Cost

**$0/month.** Bot API messages are free; the optional Telegram Gateway charges
only for numbers that can actually receive a code (one message per enrolment
probe / login code), and its token is kept out of the browser bundle.
