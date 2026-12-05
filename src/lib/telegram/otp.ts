/**
 * Telegram OTP engine (v1.7) — one-time login codes delivered by the bot.
 *
 * Security model:
 * - 6 digits from `crypto.getRandomValues` (never Math.random)
 * - only a SHA-256 hash of the code is stored (plaintext exists in memory
 *   and in the Telegram message — never in IndexedDB or audits)
 * - single active challenge per operator (new send replaces the old one)
 * - 5-minute expiry, max 5 verification attempts, single use
 * - resend throttle: 30 s cooldown, max 5 sends per hour per operator
 * - delivery failure: fail-open by default (audited) or hard-block when the
 *   bot config sets enforce=true — `otpHoldDecision()` is the pure policy.
 */

import { db, logAction } from '@/lib/db';
import { sha256Hex } from '@/lib/marketplace/vault';
import { sendEmailOtpMail } from '@/lib/email';
import { maskEmail, maskHandle, type OtpChannel } from '@/lib/otpChannels';
import { OTP_MAX_ATTEMPTS, OTP_MAX_PER_HOUR, OTP_SEND_COOLDOWN_MS, OTP_TTL_MS, getTelegramBotConfig, getTelegramLink, sendTelegramMessage } from './bot';

export interface OtpSendResult {
  sent: boolean;
  message: string;
  /** masked destination for the login screen hint */
  chatName?: string;
  /** DEV/staging echo of the code when no e-mail relay is configured */
  devCode?: string;
}

export interface OtpVerifyResult {
  ok: boolean;
  code: 'OK' | 'NO_CHALLENGE' | 'EXPIRED' | 'TOO_MANY_ATTEMPTS' | 'INVALID_CODE' | 'ALREADY_USED';
  message: string;
}

export interface OtpSendContext {
  enabled: boolean;
  sendResult: OtpSendResult | null;
}

/** Pure 2FA policy used by auth.loginDetailed (unit-tested). */
export function otpHoldDecision(
  enabled: boolean,
  send: OtpSendResult | null,
  enforce: boolean,
): 'none' | 'otp' | 'otp_delivery_failed' | 'fail_open' {
  if (!enabled || !send) return 'none';
  if (send.sent) return 'otp';
  return enforce ? 'otp_delivery_failed' : 'fail_open';
}

export function generateOtp(): string {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return String(buf[0] % 1_000_000).padStart(6, '0');
}

const THROTTLE_KEY = (username: string) => `telegram_otp_throttle_${username.toLowerCase()}`;

interface ThrottleState {
  lastSentAt: number;
  hourStart: number;
  hourCount: number;
}

async function getThrottle(username: string): Promise<ThrottleState> {
  const pref = await db.preferences.where('key').equals(THROTTLE_KEY(username)).first();
  if (!pref) return { lastSentAt: 0, hourStart: 0, hourCount: 0 };
  try {
    return JSON.parse(pref.value) as ThrottleState;
  } catch {
    return { lastSentAt: 0, hourStart: 0, hourCount: 0 };
  }
}

export async function otpResendWaitMs(username: string): Promise<number> {
  const t = await getThrottle(username);
  const remaining = OTP_SEND_COOLDOWN_MS - (Date.now() - t.lastSentAt);
  return Math.max(0, remaining);
}

async function markThrottle(username: string): Promise<void> {
  const now = Date.now();
  const t = await getThrottle(username);
  const hourStart = now - t.hourStart < 3_600_000 ? t.hourStart : now;
  const hourCount = now - t.hourStart < 3_600_000 ? t.hourCount + 1 : 1;
  await db.preferences.put({
    key: THROTTLE_KEY(username),
    value: JSON.stringify({ lastSentAt: now, hourStart, hourCount } satisfies ThrottleState),
    createdAt: new Date().toISOString(),
  });
}

export async function isOtpRateLimited(username: string): Promise<{ limited: boolean; waitMs: number; hourlyBlocked: boolean }> {
  const t = await getThrottle(username);
  const waitMs = Math.max(0, OTP_SEND_COOLDOWN_MS - (Date.now() - t.lastSentAt));
  const hourlyBlocked = Date.now() - t.hourStart < 3_600_000 && t.hourCount >= OTP_MAX_PER_HOUR;
  return { limited: waitMs > 0 || hourlyBlocked, waitMs, hourlyBlocked };
}

/**
 * Create the challenge for `username` and send the code to the linked chat.
 * Never throws — transport/business failures become {sent:false, message}.
 */
export async function requestLoginOtp(username: string, displayName?: string): Promise<OtpSendResult> {
  const throttle = await isOtpRateLimited(username);
  if (throttle.limited) {
    const waitS = Math.max(1, Math.ceil((throttle.hourlyBlocked ? 3_600_000 : throttle.waitMs) / 1000));
    return { sent: false, message: `Please wait ${waitS}s before requesting another code.` };
  }

  const config = await getTelegramBotConfig();
  const link = await getTelegramLink(username);
  if (!config || !link) {
    return { sent: false, message: 'Telegram 2FA is not fully configured for this account.' };
  }

  const code = generateOtp();
  const codeHash = await sha256Hex(code);
  const now = new Date();
  const row = {
    username: username.toLowerCase(),
    codeHash,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + OTP_TTL_MS).toISOString(),
    attempts: 0,
    consumedAt: null,
    lastSendStatus: 'sent',
    channel: 'telegram' as OtpChannel,
    destination: maskHandle(link.chatName ?? username),
  };

  const text =
    `<b>YESI-WMS one-time login code: ${code}</b>\n` +
    `For: ${displayName || username}\n` +
    `Valid 5 minutes · never share this code.`;

  const resp = await sendTelegramMessage(link.chatId, text);
  const sent = Boolean(resp.ok);

  await db.transaction('rw', db.otpChallenges, async () => {
    const existing = await db.otpChallenges.where('username').equals(username.toLowerCase()).first();
    if (!sent && existing && existing.expiresAt > now.toISOString() && existing.lastSendStatus === 'sent') {
      // keep the still-valid prior challenge so a retry isn't required
    } else {
      if (existing?.id != null) await db.otpChallenges.update(existing.id, row);
      else await db.otpChallenges.add(row);
    }
  });

  await markThrottle(username);
  if (sent) {
    await logAction('TELEGRAM_2FA_CODE_SENT', `Login code sent to ${link.chatName} for ${username}`, username);
    return { sent: true, message: `Code sent to Telegram chat “${link.chatName}”.`, chatName: link.chatName };
  }
  await db.otpChallenges.where('username').equals(username.toLowerCase()).modify({ lastSendStatus: 'send_failed' });
  await logAction('TELEGRAM_2FA_SEND_FAILED', `Delivery to ${link.chatName} failed: ${resp.description ?? 'unknown'}`, username);
  return { sent: false, message: `Telegram delivery failed: ${resp.description ?? 'unknown error'}`, chatName: link.chatName };
}

/**
 * v3.1 — e-mail channel sibling of requestLoginOtp: identical throttle,
 * challenge lifetime and verification semantics (verifyLoginOtp is shared),
 * only the transport differs. The plaintext code never touches IndexedDB.
 */
export async function requestEmailLoginOtp(
  username: string,
  email: string,
  displayName?: string,
): Promise<OtpSendResult> {
  const throttle = await isOtpRateLimited(username);
  if (throttle.limited) {
    const waitS = Math.max(1, Math.ceil((throttle.hourlyBlocked ? 3_600_000 : throttle.waitMs) / 1000));
    return { sent: false, message: `Please wait ${waitS}s before requesting another code.` };
  }

  if (!email) {
    return { sent: false, message: 'No e-mail address is linked to this account.' };
  }

  const code = generateOtp();
  const codeHash = await sha256Hex(code);
  const now = new Date();
  const row = {
    username: username.toLowerCase(),
    codeHash,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + OTP_TTL_MS).toISOString(),
    attempts: 0,
    consumedAt: null,
    lastSendStatus: 'sent',
    channel: 'email' as OtpChannel,
    destination: maskEmail(email),
  };

  const delivery = await sendEmailOtpMail({ to: email, code, displayName, username });
  const sent = delivery.sent;

  await db.transaction('rw', db.otpChallenges, async () => {
    const existing = await db.otpChallenges.where('username').equals(username.toLowerCase()).first();
    if (!sent && existing && existing.expiresAt > now.toISOString() && existing.lastSendStatus === 'sent') {
      // keep the still-valid prior challenge so a retry isn't required
    } else {
      if (existing?.id != null) await db.otpChallenges.update(existing.id, row);
      else await db.otpChallenges.add(row);
    }
  });

  await markThrottle(username);
  if (sent) {
    await logAction('OTP_EMAIL_CODE_SENT', `Login code e-mailed to ${maskEmail(email)} for ${username}`, username);
    return { sent: true, message: delivery.message, chatName: maskEmail(email), devCode: delivery.devCode };
  }
  await db.otpChallenges.where('username').equals(username.toLowerCase()).modify({ lastSendStatus: 'send_failed' });
  return { sent: false, message: delivery.message || 'E-mail delivery failed.', chatName: maskEmail(email) };
}

/** Which channel carries the operator's live (unconsumed, unexpired) challenge? */
export async function activeOtpChannel(username: string): Promise<OtpChannel | null> {
  const row = await db.otpChallenges.where('username').equals(username.toLowerCase()).first();
  if (!row || row.consumedAt || row.expiresAt < new Date().toISOString()) return null;
  return row.channel ?? 'telegram';
}


export async function verifyLoginOtp(username: string, code: string): Promise<OtpVerifyResult> {
  const normalized = code.replace(/\D/g, '');
  const row = await db.otpChallenges.where('username').equals(username.toLowerCase()).first();
  if (!row?.id) return { ok: false, code: 'NO_CHALLENGE', message: 'No active code — request a new one.' };
  if (row.consumedAt) return { ok: false, code: 'ALREADY_USED', message: 'This code was already used.' };
  if (row.attempts >= OTP_MAX_ATTEMPTS) {
    return { ok: false, code: 'TOO_MANY_ATTEMPTS', message: 'Too many wrong codes. Request a new one.' };
  }
  if (row.expiresAt < new Date().toISOString()) {
    return { ok: false, code: 'EXPIRED', message: 'This code expired — request a new one.' };
  }

  const attemptHash = await sha256Hex(normalized);
  if (attemptHash !== row.codeHash) {
    await db.otpChallenges.update(row.id, { attempts: row.attempts + 1 });
    await logAction('TELEGRAM_2FA_FAILED', `Wrong code for ${username} (attempt ${row.attempts + 1})`, username);
    const left = OTP_MAX_ATTEMPTS - (row.attempts + 1);
    return {
      ok: false,
      code: 'INVALID_CODE',
      message: left > 0 ? `Wrong code — ${left} attempt${left === 1 ? '' : 's'} left.` : 'Too many wrong codes. Request a new one.',
    };
  }

  await db.otpChallenges.update(row.id, { consumedAt: new Date().toISOString() });
  await logAction('TELEGRAM_2FA_VERIFIED', `Telegram second factor verified for ${username}`, username);
  return { ok: true, code: 'OK', message: 'Verified.' };
}

/** Does this operator face a Telegram second factor right now? */
export async function telegramOtpRequiredFor(username: string): Promise<boolean> {
  const config = await getTelegramBotConfig();
  if (!config) return false;
  const link = await getTelegramLink(username);
  return Boolean(link);
}

/** Fail-open ONLY reports; enforce=true keeps the login blocked. */
export async function otpEnforceMode(): Promise<boolean> {
  const config = await getTelegramBotConfig();
  return Boolean(config?.enforce);
}
