/**
 * OTP-first login orchestrator (v3.3) — **Telegram-only sign-in**.
 *
 * The sign-in box takes ONE login ID — plain username, @handle, e-mail address
 * or phone number — and always routes the 6-digit code to **Telegram**:
 *
 *   resolution order
 *   ├─ @handle / username / e-mail → operator match → linked Telegram chat (bot DM)
 *   ├─ phone identifier            → enrolled number → Telegram Gateway (code lands
 *   │                                in the Telegram app registered on that number)
 *   └─ otherwise                   → NO_CHANNEL, with copy that says exactly what
 *                                    an administrator has to link
 *
 * There is no e-mail delivery and no password escape hatch any more: sign-in is
 * Telegram-only, so an operator whose Telegram account is not linked receives
 * nothing and is told precisely why. E-mail and phone *identifiers* are still
 * accepted — they are ways to name the operator, not delivery channels.
 *
 * v3.2's **Telegram Gateway** channel stays for enrolled phone numbers: the
 * code is issued by Telegram itself and verified server-side. An unbound number
 * that proves itself is a *new device claim*, not a login, and is refused with
 * `PHONE_NOT_ENROLLED` instead of silently minting a session.
 *
 * Lockout state is honoured — an account locked for failed attempts cannot
 * sidestep the lock by requesting codes.
 *
 * Pure resolution logic lives here; challenge storage/throttling stays in
 * telegram/otp.ts, Gateway state in telegram/gateway.ts and bot delivery in
 * telegram/bot.ts.
 */

import { db } from '@/lib/db';
import { getLocalLockoutState } from '@/lib/lockout';
import { getTelegramLink } from '@/lib/telegram/bot';
import {
  activeOtpChannel,
  isOtpRateLimited,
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
      /** operator-facing copy: where the code was delivered */
      message: string;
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
 * Pure channel preference for a resolved operator (unit-testable).
 *
 * Sign-in is Telegram-only: the linked bot chat wins, an enrolled phone
 * number falls back to the Telegram Gateway (both deliver inside Telegram).
 * An operator with neither gets `null` → `NO_CHANNEL`, and the login screen
 * says which link is missing instead of offering another way in.
 */
export function pickChannelForUser(
  user: ChannelUser & { hasTelegramLink: boolean; gatewayAvailable?: boolean },
): { channel: OtpChannel; destination: string } | null {
  if (user.hasTelegramLink) {
    return { channel: 'telegram', destination: user.username };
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
    // The address only NAMES the operator — the code still goes to Telegram.
    return finishTarget(user, null, (await getTelegramLink(user.username)) !== null, await isGatewayAvailable());
  }

  if (classified.kind === 'phone') {
    const digits = classified.phone.replace(/\D/g, '');
    const gatewayAvailable = await isGatewayAvailable();
    const e164 = toE164(classified.phone);

    const user = allUsers.find((u) => (u.phone ?? '').replace(/\D/g, '') === digits);
    if (user) {
      const hasLink = (await getTelegramLink(user.username)) !== null;
      // Telegram-only delivery: the linked bot chat first, otherwise the
      // enrolled number through the Gateway — both land inside Telegram.
      return finishTarget(user, null, hasLink, gatewayAvailable);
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
    return { ok: false, code: 'IDENTIFIER_UNKNOWN', message: 'Enter your login ID — username, @handle, e-mail or phone number.' };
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
        message: 'No operator matches that login ID.',
      };
    }
    if (target.reason === 'PHONE_NOT_ENROLLED') {
      return {
        ok: false,
        code: 'PHONE_NOT_ENROLLED',
        message:
          'That number is not enrolled yet. Telegram can reach it, but an administrator must attach the number to an operator account first.',
      };
    }
    return {
      ok: false,
      code: 'NO_CHANNEL',
      message:
        'This operator has no linked Telegram account for code delivery. Ask an administrator to link one in User Management.',
    };
  }

  // Lockout is keyed by the OPERATOR username — a lock earned by failed sign-in
  // attempts also blocks code requests, no matter which identifier was typed.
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

  // Telegram-only: everything that is not a Gateway challenge goes out as a
  // bot DM to the operator's linked chat.
  const send = await requestLoginOtp(target.username, target.displayName);
  if (!send.sent) {
    return { ok: false, code: 'DELIVERY_FAILED', message: send.message };
  }
  return {
    ok: true,
    username: target.username,
    channel: target.channel,
    maskedDestination: target.maskedDestination,
    message: send.message,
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

  // One throttle for every channel: a resend inside the 30 s cooldown (or past
  // the hourly cap) is RATE_LIMITED — never dressed up as a delivered code.
  const rate = await isOtpRateLimited(username);
  if (rate.limited) {
    const waitS = Math.max(1, Math.ceil((rate.hourlyBlocked ? 3_600_000 : rate.waitMs) / 1000));
    return { ok: false, code: 'RATE_LIMITED', message: `Please wait ${waitS}s before requesting another code.` };
  }

  if (channel === 'gateway') {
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

  // A live challenge left over from an older build (e-mail channel) falls
  // through to the Telegram branch: sign-in is Telegram-only from here on.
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
