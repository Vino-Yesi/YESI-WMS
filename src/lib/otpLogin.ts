/**
 * OTP-first login orchestrator (v3.1).
 *
 * The sign-in box takes ONE identifier — e-mail, Telegram handle, phone number
 * or plain username — and routes a 6-digit code to the delivery channel that
 * operator actually has:
 *
 *   resolution order
 *   ├─ e-mail identifier  → user whose `email` matches          → email channel
 *   ├─ @handle / username → telegramLinks registry + user match → telegram channel
 *   ├─ phone identifier   → user whose `phone` matches          → user's best channel
 *   └─ plain username     → user match                          → user's best channel
 *
 * "best channel" = the linked Telegram chat when the bot is configured, else
 * the e-mail address on file, else NO_CHANNEL (the UI then offers the password
 * path). Lockout state is honoured — an account locked for failed password
 * attempts cannot sidestep the lock by requesting codes.
 *
 * Pure resolution logic lives here; challenge storage/throttling stays in
 * telegram/otp.ts (shared by both channels) and delivery in telegram/bot.ts
 * and email.ts.
 */

import { db } from '@/lib/db';
import { getLocalLockoutState } from '@/lib/lockout';
import { getTelegramLink } from '@/lib/telegram/bot';
import {
  activeOtpChannel,
  isOtpRateLimited,
  requestEmailLoginOtp,
  requestLoginOtp,
} from '@/lib/telegram/otp';
import {
  classifyIdentifier,
  maskDestination,
  type ClassifiedIdentifier,
  type OtpChannel,
} from '@/lib/otpChannels';

export interface OtpTarget {
  username: string;
  displayName?: string;
  channel: OtpChannel;
  /** raw destination (e-mail address or telegram handle) */
  destination: string;
  /** masked destination safe for UI hints */
  maskedDestination: string;
}

export type OtpRequestOutcome =
  | {
      ok: true;
      username: string;
      channel: OtpChannel;
      maskedDestination: string;
      message: string;
      /** DEV echo of the code (dev builds without an e-mail relay only) */
      devCode?: string;
    }
  | {
      ok: false;
      code: 'IDENTIFIER_UNKNOWN' | 'NO_CHANNEL' | 'ACCOUNT_LOCKED' | 'RATE_LIMITED' | 'DELIVERY_FAILED';
      message: string;
    };

interface ChannelUser {
  username: string;
  displayName?: string;
  email?: string | null;
  phone?: string | null;
}

/** Pure channel preference for a resolved user (unit-testable). */
export function pickChannelForUser(
  user: ChannelUser & { hasTelegramLink: boolean },
): { channel: OtpChannel; destination: string } | null {
  if (user.hasTelegramLink) {
    return { channel: 'telegram', destination: user.username };
  }
  if (user.email) {
    return { channel: 'email', destination: user.email };
  }
  return null;
}

function finishTarget(
  user: ChannelUser,
  forced: { channel: OtpChannel; destination: string } | null,
  hasTelegramLink: boolean,
): OtpTarget | { reason: 'NO_CHANNEL' } {
  const choice = forced ?? pickChannelForUser({ ...user, hasTelegramLink });
  if (!choice) return { reason: 'NO_CHANNEL' };
  return {
    username: user.username,
    displayName: user.displayName,
    channel: choice.channel,
    destination: choice.destination,
    maskedDestination: maskDestination(choice.channel, choice.destination),
  };
}

/** Resolve an identifier to the operator + delivery channel. */
export async function resolveOtpTarget(
  identifier: string,
): Promise<OtpTarget | { reason: 'IDENTIFIER_UNKNOWN' | 'NO_CHANNEL' }> {
  const classified: ClassifiedIdentifier = classifyIdentifier(identifier);
  if (classified.kind === 'username' && !classified.name) return { reason: 'IDENTIFIER_UNKNOWN' };

  const allUsers = await db.users.toArray();

  if (classified.kind === 'email') {
    const needle = classified.email;
    const user = allUsers.find((u) => (u.email ?? '').toLowerCase() === needle);
    if (!user) return { reason: 'IDENTIFIER_UNKNOWN' };
    return finishTarget(user, { channel: 'email', destination: classified.email }, await getTelegramLink(user.username) !== null);
  }

  if (classified.kind === 'phone') {
    const digits = classified.phone.replace(/\D/g, '');
    const user = allUsers.find((u) => (u.phone ?? '').replace(/\D/g, '') === digits);
    if (!user) return { reason: 'IDENTIFIER_UNKNOWN' };
    return finishTarget(user, null, await getTelegramLink(user.username) !== null);
  }

  // telegram handle (with or without @) or plain username
  const name = classified.kind === 'telegram' ? classified.handle : classified.name;
  const user = allUsers.find((u) => u.username.toLowerCase() === name.toLowerCase());
  if (!user) return { reason: 'IDENTIFIER_UNKNOWN' };
  const link = await getTelegramLink(user.username);
  if (link) {
    return finishTarget(user, { channel: 'telegram', destination: name }, true);
  }
  return finishTarget(user, null, false);
}

/** Resolve + lockout-check + rate-limit-check + send. Never throws. */
export async function requestLoginCode(identifier: string): Promise<OtpRequestOutcome> {
  const clean = identifier.trim();
  if (!clean) {
    return { ok: false, code: 'IDENTIFIER_UNKNOWN', message: 'Enter your e-mail, Telegram handle or username.' };
  }

  const target = await resolveOtpTarget(clean);
  if ('reason' in target) {
    if (target.reason === 'IDENTIFIER_UNKNOWN') {
      return {
        ok: false,
        code: 'IDENTIFIER_UNKNOWN',
        message: 'No operator matches that e-mail, Telegram handle or username.',
      };
    }
    return {
      ok: false,
      code: 'NO_CHANNEL',
      message:
        'This operator has no linked Telegram chat or e-mail for code delivery. Ask an administrator to link one, or sign in with your password.',
    };
  }

  // Lockout is keyed by the OPERATOR username (same key space as the password
  // path) — a lock earned by failed password attempts also blocks code requests,
  // no matter which identifier the operator typed.
  const lock = await getLocalLockoutState(target.username);
  if (lock.lockedUntil > Date.now()) {
    const minsLeft = Math.max(1, Math.ceil((lock.lockedUntil - Date.now()) / 60_000));
    return {
      ok: false,
      code: 'ACCOUNT_LOCKED',
      message: `Account temporarily locked due to failed login attempts. Try again in ${minsLeft} min.`,
    };
  }

  const rate = await isOtpRateLimited(target.username);
  if (rate.limited) {
    const waitS = Math.max(1, Math.ceil((rate.hourlyBlocked ? 3_600_000 : rate.waitMs) / 1000));
    return {
      ok: false,
      code: 'RATE_LIMITED',
      message: `Please wait ${waitS}s before requesting another code.`,
    };
  }

  const send =
    target.channel === 'email'
      ? await requestEmailLoginOtp(target.username, target.destination, target.displayName)
      : await requestLoginOtp(target.username, target.displayName);

  if (!send.sent) {
    return { ok: false, code: 'DELIVERY_FAILED', message: send.message };
  }
  return {
    ok: true,
    username: target.username,
    channel: target.channel,
    maskedDestination: target.maskedDestination,
    message: send.message,
    devCode: send.devCode,
  };
}

/** Re-send the code over the channel that owns the live challenge. */
export async function resendActiveLoginCode(username: string): Promise<OtpRequestOutcome> {
  const channel = await activeOtpChannel(username);
  const user = (await db.users.toArray()).find((u) => u.username.toLowerCase() === username.toLowerCase());

  if (channel === 'email') {
    const email = user?.email ?? '';
    const send = await requestEmailLoginOtp(username, email, user?.displayName);
    if (!send.sent) return { ok: false, code: 'DELIVERY_FAILED', message: send.message };
    return {
      ok: true,
      username,
      channel: 'email',
      maskedDestination: maskDestination('email', email),
      message: send.message,
    };
  }

  const send = await requestLoginOtp(username, user?.displayName);
  if (!send.sent) return { ok: false, code: 'DELIVERY_FAILED', message: send.message };
  return {
    ok: true,
    username,
    channel: 'telegram',
    maskedDestination: maskDestination('telegram', username),
    message: send.message,
  };
}
