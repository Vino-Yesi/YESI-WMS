/**
 * OTP-first login orchestrator (v3.2).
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
 * v3.2 adds the **Telegram Gateway** channel: a phone number can be verified
 * even when no operator record exists yet, because Gateway delivers the code to
 * the Telegram account registered on that number (no bot chat link needed). The
 * phone is bound to an operator only when an administrator has enrolled it
 * (`db.users.phone` or the Gateway enrolment record) — an unbound number that
 * proves itself is a *new device claim*, not a login, and is refused with a
 * clear reason instead of silently minting a session.
 *
 * "best channel" = the linked Telegram chat when the bot is configured, else
 * the e-mail address on file, else the Gateway channel for the enrolled phone,
 * else NO_CHANNEL (the UI then offers the password path). Lockout state is
 * honoured — an account locked for failed password attempts cannot sidestep the
 * lock by requesting codes.
 *
 * Pure resolution logic lives here; challenge storage/throttling stays in
 * telegram/otp.ts, Gateway state in telegram/gateway.ts, bot delivery in
 * telegram/bot.ts and e-mail delivery in email.ts.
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
  activeGatewayRequest,
  isGatewayAvailable,
  revokeGatewayRequest,
  sendGatewayVerification,
  verifyGatewayCode,
} from '@/lib/telegram/gateway';
import {
  bindCloudGatewayRequest,
  describeCloudPhoneError,
  startCloudPhoneLogin,
} from '@/lib/telegram/phoneAuth';
import {
  classifyIdentifier,
  isPhoneIdentifier,
  maskDestination,
  toE164,
  type ClassifiedIdentifier,
  type OtpChannel,
} from '@/lib/otpChannels';
import type { GatewayVerificationOutcome } from '@/lib/telegram/types';

export interface OtpTarget {
  username: string;
  displayName?: string;
  channel: OtpChannel;
  /** raw destination (e-mail address, telegram handle or E.164 number) */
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
      /**
       * v3.2 — Gateway request id. Not a secret: it is the handle Telegram uses
       * to check the code, and the login session keeps it so verification can
       * happen against Gateway rather than a locally generated code.
       */
      gatewayRequestId?: string;
      /** true when Telegram (not the WMS) generated the code */
      codeIssuedByTelegram?: boolean;
      /** resolved display name (cloud phone resolution) */
      displayName?: string;
      /**
       * v3.2 — cloud-resolved operator profile for a phone login. Present when
       * the server authorised the number even though this device has never
       * cached the account.
       */
      cloudProfile?: {
        displayName?: string;
        role?: string;
        mustChangePassword?: boolean;
      };
    }
  | {
      ok: false;
      code:
        | 'IDENTIFIER_UNKNOWN'
        | 'NO_CHANNEL'
        | 'ACCOUNT_LOCKED'
        | 'RATE_LIMITED'
        | 'DELIVERY_FAILED'
        | 'PHONE_NOT_ENROLLED'
        | 'INVALID_PHONE';
      message: string;
    };

interface ChannelUser {
  username: string;
  displayName?: string;
  email?: string | null;
  phone?: string | null;
}

/**
 * Pure channel preference for a resolved user (unit-testable).
 *
 * Order: linked bot chat → e-mail on file → enrolled phone through the Telegram
 * Gateway. The Gateway branch is only offered when the platform can actually
 * deliver (`gatewayAvailable`, resolved by the caller) so we never promise a
 * code path that will fail.
 */
export function pickChannelForUser(
  user: ChannelUser & { hasTelegramLink: boolean; gatewayAvailable?: boolean },
): { channel: OtpChannel; destination: string } | null {
  if (user.hasTelegramLink) {
    return { channel: 'telegram', destination: user.username };
  }
  if (user.email) {
    return { channel: 'email', destination: user.email };
  }
  const e164 = user.phone ? toE164(user.phone) : null;
  if (e164 && user.gatewayAvailable) {
    return { channel: 'gateway', destination: e164 };
  }
  return null;
}

function finishTarget(
  user: ChannelUser,
  forced: { channel: OtpChannel; destination: string } | null,
  hasTelegramLink: boolean,
  gatewayAvailable = false,
): OtpTarget | { reason: 'NO_CHANNEL' } {
  const choice = forced ?? pickChannelForUser({ ...user, hasTelegramLink, gatewayAvailable });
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
): Promise<OtpTarget | { reason: 'IDENTIFIER_UNKNOWN' | 'NO_CHANNEL' | 'PHONE_NOT_ENROLLED' }> {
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
    const gatewayAvailable = await isGatewayAvailable();
    const e164 = toE164(classified.phone);

    const user = allUsers.find((u) => (u.phone ?? '').replace(/\D/g, '') === digits);
    if (user) {
      const hasLink = (await getTelegramLink(user.username)) !== null;
      // An enrolled operator whose number is verifiable gets the Gateway channel
      // when neither a bot chat nor an e-mail is on file.
      const forced =
        !hasLink && !user.email && e164 && gatewayAvailable
          ? ({ channel: 'gateway', destination: e164 } as const)
          : null;
      return finishTarget(user, forced, hasLink, gatewayAvailable);
    }

    // No operator carries this number. Gateway can still prove control of it —
    // but a proven number is a *device claim*, not a login, so the caller must
    // ask an administrator to enrol it. Reporting that explicitly is better than
    // the generic "no operator matches" (which hides a real configuration gap).
    if (gatewayAvailable && e164) return { reason: 'PHONE_NOT_ENROLLED' };
    return { reason: 'IDENTIFIER_UNKNOWN' };
  }

  // telegram handle (with or without @) or plain username
  const name = classified.kind === 'telegram' ? classified.handle : classified.name;
  const user = allUsers.find((u) => u.username.toLowerCase() === name.toLowerCase());
  if (!user) return { reason: 'IDENTIFIER_UNKNOWN' };
  const link = await getTelegramLink(user.username);
  if (link) {
    return finishTarget(user, { channel: 'telegram', destination: name }, true);
  }
  return finishTarget(user, null, false, await isGatewayAvailable());
}

/** Resolve + lockout-check + rate-limit-check + send. Never throws. */
export async function requestLoginCode(identifier: string): Promise<OtpRequestOutcome> {
  const clean = identifier.trim();
  if (!clean) {
    return { ok: false, code: 'IDENTIFIER_UNKNOWN', message: 'Enter your e-mail, Telegram handle or username.' };
  }

  // ── phone identifiers: the SERVER decides, so a fresh browser works ─────────
  if (isPhoneIdentifier(clean)) {
    const e164 = toE164(clean);
    if (!e164) {
      return {
        ok: false,
        code: 'INVALID_PHONE',
        message: 'Enter a phone number in international format, e.g. +971 52 446 8664.',
      };
    }
    const cloud = await startCloudPhoneLogin(e164, cloudDeviceId());
    if (cloud.available) {
      if (!cloud.ok) {
        const mapped = describeCloudPhoneError(cloud.error);
        return { ok: false, code: mapped.code, message: mapped.message };
      }
      // The server has authorised the number; only now does a code get sent.
      const lock = await getLocalLockoutState(cloud.profile.username);
      if (lock.lockedUntil > Date.now()) {
        const minsLeft = Math.max(1, Math.ceil((lock.lockedUntil - Date.now()) / 60_000));
        return {
          ok: false,
          code: 'ACCOUNT_LOCKED',
          message: `Account temporarily locked due to failed login attempts. Try again in ${minsLeft} min.`,
        };
      }
      const rate = await isOtpRateLimited(cloud.profile.username);
      if (rate.limited) {
        const waitS = Math.max(1, Math.ceil((rate.hourlyBlocked ? 3_600_000 : rate.waitMs) / 1000));
        return { ok: false, code: 'RATE_LIMITED', message: `Please wait ${waitS}s before requesting another code.` };
      }
      const sent = await sendGatewayVerification({
        username: cloud.profile.username,
        phone: e164,
        payload: `yesi-wms:login:${cloud.profile.username}`,
      });
      if (!sent.sent) return { ok: false, code: 'DELIVERY_FAILED', message: sent.message };
      if (sent.requestId) {
        await bindCloudGatewayRequest({
          phone: e164,
          requestId: sent.requestId,
          deliveryStatus: sent.deliveryStatus,
          requestCost: sent.requestCost,
        }).catch(() => false);
      }
      return {
        ok: true,
        username: cloud.profile.username,
        channel: 'gateway',
        maskedDestination: maskDestination('gateway', e164),
        message: sent.message,
        gatewayRequestId: sent.requestId,
        codeIssuedByTelegram: sent.generatedByTelegram,
        displayName: cloud.profile.displayName,
        cloudProfile: {
          displayName: cloud.profile.displayName,
          role: cloud.profile.role,
          mustChangePassword: cloud.profile.mustChangePassword,
        },
      };
    }
    // cloud unreachable → fall through to the local enrolment check below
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
    if (target.reason === 'PHONE_NOT_ENROLLED') {
      return {
        ok: false,
        code: 'PHONE_NOT_ENROLLED',
        message:
          'That number is not enrolled yet. Telegram Gateway can reach it, but an administrator must attach the number to an operator account first — or sign in with your password.',
      };
    }
    return {
      ok: false,
      code: 'NO_CHANNEL',
      message:
        'This operator has no linked Telegram chat, e-mail or enrolled number for code delivery. Ask an administrator to link one, or sign in with your password.',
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

  if (target.channel === 'gateway') {
    const sent = await sendGatewayVerification({
      username: target.username,
      phone: target.destination,
    });
    if (!sent.sent) {
      return { ok: false, code: 'DELIVERY_FAILED', message: sent.message };
    }
    return {
      ok: true,
      username: target.username,
      channel: 'gateway',
      maskedDestination: target.maskedDestination,
      message: sent.message,
      gatewayRequestId: sent.requestId,
      codeIssuedByTelegram: sent.generatedByTelegram,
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

/**
 * v3.2 — verify a Gateway-issued code for the pending login.
 *
 * Resolves the live Gateway request bound to the operator (written when the code
 * was sent), asks Gateway whether the typed code is valid, and hands the outcome
 * back to the auth layer. A request id passed in explicitly wins, so a reloaded
 * page that kept its non-secret request handle can still finish verification.
 */
export async function verifyGatewayLoginCode(
  username: string,
  code: string,
  requestId?: string,
): Promise<GatewayVerificationOutcome & { cloudSessionToken?: string | null }> {
  const active = requestId ? { requestId } : await activeGatewayRequest(username);
  if (!active?.requestId) {
    return { ok: false, status: 'error', message: 'No live Telegram Gateway request — request a new code.' };
  }

  const outcome = await verifyGatewayCode({ username, requestId: active.requestId, code });
  if (!outcome.ok) return outcome;

  // The server records the verdict and — only for code_valid — mints the
  // session. When cloud is unreachable the edge session path takes over.
  try {
    const { completeCloudPhoneLogin } = await import('@/lib/telegram/phoneAuth');
    const completion = await completeCloudPhoneLogin({
      requestId: active.requestId,
      verificationStatus: outcome.status,
      deviceId: cloudDeviceId(),
      userAgent: typeof navigator !== 'undefined' ? navigator.userAgent.slice(0, 180) : 'YESI-WMS',
    });
    if (completion.available && completion.ok) {
      return { ...outcome, cloudSessionToken: completion.sessionToken };
    }
    if (completion.available && !completion.ok) {
      return {
        ok: false,
        status: 'error',
        message: `Telegram confirmed the code but the session was refused: ${completion.error}`,
      };
    }
  } catch {
    // fall through to the edge session
  }
  return outcome;
}

/** Stable per-browser device id used for Gateway request binding. */
function cloudDeviceId(): string {
  try {
    const key = 'yesi_device_id';
    const existing = globalThis.sessionStorage?.getItem(key);
    if (existing) return existing;
    const buf = new Uint8Array(8);
    crypto.getRandomValues(buf);
    const id = `dev-${Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('')}`;
    globalThis.sessionStorage?.setItem(key, id);
    return id;
  } catch {
    return 'dev-unknown';
  }
}

/** Cancel the live Gateway request (new code, back button, sign-out). */
export async function cancelGatewayLogin(username: string): Promise<void> {
  const active = await activeGatewayRequest(username);
  if (!active) return;
  await revokeGatewayRequest(active.requestId).catch(() => undefined);
}

/** Re-send the code over the channel that owns the live challenge. */
export async function resendActiveLoginCode(username: string): Promise<OtpRequestOutcome> {
  const channel = await activeOtpChannel(username);
  const user = (await db.users.toArray()).find((u) => u.username.toLowerCase() === username.toLowerCase());
  const gatewayAvailable = await isGatewayAvailable();

  if (channel === 'gateway') {
    const rate = await isOtpRateLimited(username);
    if (rate.limited) {
      const waitS = Math.max(1, Math.ceil((rate.hourlyBlocked ? 3_600_000 : rate.waitMs) / 1000));
      return { ok: false, code: 'RATE_LIMITED', message: `Please wait ${waitS}s before requesting another code.` };
    }
    const e164 = user?.phone ? toE164(user.phone) : null;
    if (!e164 || !gatewayAvailable) {
      return { ok: false, code: 'NO_CHANNEL', message: 'This number can no longer receive Gateway codes.' };
    }
    const sent = await sendGatewayVerification({ username, phone: e164 });
    if (!sent.sent) return { ok: false, code: 'DELIVERY_FAILED', message: sent.message };
    return {
      ok: true,
      username,
      channel: 'gateway',
      maskedDestination: maskDestination('gateway', e164),
      message: sent.message,
      gatewayRequestId: sent.requestId,
      codeIssuedByTelegram: sent.generatedByTelegram,
    };
  }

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
