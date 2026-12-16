# Telegram Bot Login Codes — One-Time Sign-in (v1.7 → v3.3)

TS-WMS-style login codes ("Ваш одноразовый код для входа") delivered by a Telegram bot — built entirely on the **free Bot API**. No webhook, no backend, no monthly cost: the browser talks to `api.telegram.org` directly (it sends `Access-Control-Allow-Origin: *`), and chat discovery uses `getUpdates` long polling.

**v3.3 — this is the only way to sign in.** The password form and the e-mail
relay were removed from the login screen: every operator enters a login ID and
receives the code on their linked Telegram account.

## How it works

```
operator ──login ID──▶ Login screen ──resolves operator──▶ otp engine
                          (username / @handle /               │  6-digit code (crypto RNG, 5 min TTL,
                           e-mail / phone)                    │  SHA-256 stored — never plaintext)
                                                              ▼
                                               Bot API sendMessage → linked Telegram chat
                                                              │
                                     "Enter code" screen ◀─────┘
                       operator types the code → session issued (audited LOGIN_OTP_SUCCESS)
```

- The login ID only **names** the operator — e-mail and phone are accepted as identifiers, never as delivery channels.
- Delivery is Telegram-only: the linked bot DM, or the Telegram Gateway for an enrolled phone number (`docs/TELEGRAM-GATEWAY-AUTH.md`).
- **No linked chat → no code.** The screen reports `NO_CHANNEL` and points at User Management → *Link chat*; it never falls back to a password or an e-mail address.
- On the OTP-first login path a delivery failure is a hard error (`DELIVERY_FAILED`). The fail-open / **enforce** policy still governs `loginDetailed()`'s password second factor, which the auth layer keeps for tooling and tests but the login screen no longer exposes.

## Admin setup (User Management → Telegram 2FA)

1. **Create the bot** — message [@BotFather](https://t.me/BotFather) in Telegram: `/newbot` → choose a name → copy the `123456:AA…` token.
2. **Probe & seal** — paste the token in the panel; the app calls `getMe` to verify and seals it with AES-GCM-256 (only `••••0000`-style fingerprints are kept in the clear).
3. **Link chats** — per operator: *Link chat* shows a code (e.g. `/start CF9CUB`); the operator sends that command to your bot in Telegram; the panel discovers the chat id via `getUpdates` within 90 s and stores the binding.
4. Optional: **API base override** (HTTPS-only, SSRF-validated) for sandbox endpoints; **enforce** for fail-closed delivery on the password second factor.

## Operator experience

1. On the sign-in card type your **login ID** (username, `@handle`, e-mail address or phone number) and select **Get code**.
2. The card switches to **Enter code** — "Code sent via Telegram · Destination: @Vi•••••".
3. The bot message looks exactly like the TS-WMS flow:
   `YESI-WMS one-time login code: 592536 · For: Administrator · Valid 5 minutes · never share this code.`
4. Type the 6 digits → **Verify & continue**. Resend has a 30 s cooldown (5/hour cap); wrong codes give 5 attempts; a failed resend now surfaces as an error instead of a fake "code sent" confirmation.

## Security properties

| Property | Implementation |
|---|---|
| Code secrecy | `crypto.getRandomValues`, 10⁶ space, 5-minute TTL, single use |
| Storage | only SHA-256 hashes in `otpChallenges` (Dexie v12); plaintext never persisted |
| Brute force | 5 verify attempts per challenge, then challenge is dead |
| Throttling | 30 s resend cooldown, 5 sends/hour/operator |
| Token secrecy | sealed in the vault envelope; fingerprints only; token redacted from every error path |
| Binding integrity | one chat per operator (`&username` unique); link codes expire in 10 min |
| Audit | `TELEGRAM_BOT_CONFIGURED / _PROBE / _CLEARED`, `TELEGRAM_CHAT_LINKED / _UNLINKED`, `TELEGRAM_2FA_CODE_SENT / _FAILED / _VERIFIED`, `LOGIN_2FA_CHALLENGE / _SUCCESS / _FAIL_OPEN` |
| Availability | login path fails closed with `DELIVERY_FAILED` / `NO_CHANNEL` copy that names the missing link; the fail-open/enforce policy still applies to `loginDetailed()`'s password second factor |

## Tables (Dexie v12)

- `telegramLinks: '++id, &username, chatId, linkedAt'`
- `otpChallenges: '++id, &username, expiresAt, createdAt'`

## Tests

23 tests in `WMS-FRONT/src/__tests__/telegram-otp.test.ts`: OTP lifecycle (send/verify/reuse/attempts/expiry/no-challenge), throttling, pure policy (`otpHoldDecision`), the Telegram-only delivery refusals (no linked chat / no sealed bot token), link extraction + `getUpdates` flow, token sealing (plaintext-leak assertions on preferences), redaction, SSRF rejection, `getMe` probe — all against a mocked `fetch`.

The sign-in surface itself is pinned by `login-page.test.tsx` (Telegram-only: no
password form, no escape hatch) and `telegram-only-login.test.tsx` (a failed
resend must surface as an error; a rotation reached through a verified code must
complete without a current password).

## Cost

**$0.** Bot API is free (no message caps relevant at WMS scale), no server component, no webhook — the PWA is the only piece that runs.
