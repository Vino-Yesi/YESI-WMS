# Telegram Bot 2FA — One-Time Login Codes (v1.7)

TS-WMS-style login codes ("Ваш одноразовый код для входа") delivered by a Telegram bot — built entirely on the **free Bot API**. No webhook, no backend, no monthly cost: the browser talks to `api.telegram.org` directly (it sends `Access-Control-Allow-Origin: *`), and chat discovery uses `getUpdates` long polling.

## How it works

```
operator ──password──▶ Login screen ──verified──▶ otp engine
                                                    │  6-digit code (crypto RNG, 5 min TTL,
                                                    │  SHA-256 stored — never plaintext)
                                                    ▼
                                     Bot API sendMessage → operator's Telegram chat
                                                    │
login pauses at "Two-Factor Verification" ◀──────── ┘
operator types the code → session issued (audited LOGIN_2FA_SUCCESS)
```

- Passwords verify exactly as before (cloud RPC or offline PBKDF2). Telegram 2FA is a **second factor**, not a replacement.
- Only operators with a **linked chat** face the code step — everyone else logs in unchanged.
- Delivery failure **fails open** by default (audited `LOGIN_2FA_FAIL_OPEN`) so a Telegram outage never locks the floor; flip **enforce** in the admin panel to hard-require the code instead.

## Admin setup (User Management → Telegram 2FA)

1. **Create the bot** — message [@BotFather](https://t.me/BotFather) in Telegram: `/newbot` → choose a name → copy the `123456:AA…` token.
2. **Probe & seal** — paste the token in the panel; the app calls `getMe` to verify and seals it with AES-GCM-256 (only `••••0000`-style fingerprints are kept in the clear).
3. **Link chats** — per operator: *Link chat* shows a code (e.g. `/start CF9CUB`); the operator sends that command to your bot in Telegram; the panel discovers the chat id via `getUpdates` within 90 s and stores the binding.
4. Optional: **API base override** (HTTPS-only, SSRF-validated) for sandbox endpoints; **enforce** for fail-closed delivery.

## Operator experience

1. Sign in with username + password as usual.
2. The screen switches to **Two-Factor Verification** — "Code sent to Telegram chat 'Vino'".
3. The bot message looks exactly like the TS-WMS flow:
   `YESI-WMS one-time login code: 592536 · For: Administrator · Valid 5 minutes · never share this code.`
4. Type the 6 digits → **Verify & sign in**. Resend has a 30 s cooldown (5/hour cap); wrong codes give 5 attempts.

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
| Availability | fail-open default; enforce mode opt-in; 2FA engine errors never brick login |

## Tables (Dexie v12)

- `telegramLinks: '++id, &username, chatId, linkedAt'`
- `otpChallenges: '++id, &username, expiresAt, createdAt'`

## Tests

22 tests in `WMS-FRONT/src/__tests__/telegram-otp.test.ts`: OTP lifecycle (send/verify/reuse/attempts/expiry/no-challenge), throttling, pure policy (`otpHoldDecision`), link extraction + `getUpdates` flow, token sealing (plaintext-leak assertions on preferences), redaction, SSRF rejection, `getMe` probe — all against a mocked `fetch`.

## Cost

**$0.** Bot API is free (no message caps relevant at WMS scale), no server component, no webhook — the PWA is the only piece that runs.
