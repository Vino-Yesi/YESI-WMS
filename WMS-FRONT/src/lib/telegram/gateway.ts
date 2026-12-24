/**
 * Telegram Gateway API client (v3.2) — passwordless login by phone number.
 *
 * The Gateway API (https://gatewayapi.telegram.org) is Telegram's official
 * verification platform: you POST a phone number in E.164 and Telegram delivers
 * a verification code **to the Telegram account registered on that number** —
 * no bot conversation, no chat linking, no SMS gateway. That is exactly what a
 * phone-number sign-in needs: the operator proves control of the number by
 * reading a code inside their own Telegram app.
 *
 * Everything about this module is shaped by the project invariants:
 *
 *  • **Secrets never leak.** The Gateway access token goes through the same
 *    AES-GCM-256 vault as marketplace credentials; only a masked fingerprint is
 *    kept in the clear. The token is redacted from every error path.
 *  • **No invented numbers.** Every status the UI shows (`sent`, `delivered`,
 *    `read`, `request_cost`, `remaining_balance`) is copied from a real Gateway
 *    response. When the platform does not report it, the field is absent.
 *  • **Server-side preference.** When a Supabase project is configured the
 *    Gateway calls are proxied through the `wms-api` Edge Function so the token
 *    can live in Edge secrets instead of the browser. The direct path (sealed
 *    token, CORS-enabled endpoint) remains for the offline/edge deployment.
 *  • **Fail closed on verification.** `verifyGatewayCode()` only mints a session
 *    when Gateway returns `code_valid`; a transport error is never a pass.
 *
 * Only a *code Telegram generated* can be verified through
 * `checkVerificationStatus`. Supplying our own `code` would move verification
 * back into the client, so this client deliberately does not do that.
 */

import { db, logAction, upsertPreferenceByKey } from '@/lib/db';
import { sealWithVault, openWithVault, fingerprintSecret } from '@/lib/marketplace/vault';
import { validateEndpointUrl } from '@/lib/integrations/secureEndpoints';
import {
  getSupabaseClient,
  isSupabaseConfigured,
  SUPABASE_URL,
  SUPABASE_ANON_KEY,
  WMS_TENANT_CODE,
  WMS_DEFAULT_WAREHOUSE,
} from '@/lib/supabase';
import { maskPhone, toE164 } from '@/lib/otpChannels';
import type {
  GatewayRequestStatus,
  GatewaySendResult,
  GatewayVerificationOutcome,
  SealedGatewayConfig,
  TelegramGatewayConfig,
} from './types';

export const TELEGRAM_GATEWAY_DEFAULT_BASE = 'https://gatewayapi.telegram.org';
const CONFIG_PREF_KEY = 'telegram_gateway_config_v1';

/** Code lifetime requested from Gateway (seconds, API range 30…3600). */
export const GATEWAY_CODE_TTL_SECONDS = 300;
/** Digits Telegram should generate (API range 4…8). */
export const GATEWAY_CODE_LENGTH = 6;

// ─── configuration (sealed) ─────────────────────────────────────────────────

/**
 * Seal a Gateway access token. The token is validated for shape BEFORE any
 * network call: Gateway tokens are long URL-safe strings, and refusing junk
 * early keeps the login screen from blaming Telegram for a typo.
 */
export async function saveTelegramGatewayConfig(input: {
  token: string;
  apiBaseUrl?: string;
  senderUsername?: string;
  operator: string;
}): Promise<{ fingerprintMasked: string; senderUsername?: string }> {
  const token = input.token.trim();
  if (!/^[A-Za-z0-9_-]{24,}$/.test(token)) {
    throw new Error('TELEGRAM_GATEWAY_BAD_TOKEN: expected the access token copied from the Telegram Gateway settings page.');
  }
  const apiBaseUrl = input.apiBaseUrl?.trim();
  if (apiBaseUrl) validateEndpointUrl(apiBaseUrl);

  let senderUsername: string | undefined;
  if (input.senderUsername?.trim()) {
    const handle = input.senderUsername.trim().replace(/^@/, '');
    if (!/^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(handle)) {
      throw new Error('TELEGRAM_GATEWAY_BAD_SENDER: sender_username must be a Telegram channel handle (4–32 chars, no @).');
    }
    senderUsername = handle;
  }

  const envelope = await sealWithVault({ token });
  const tokenFingerprint = await fingerprintSecret(token);
  const config: SealedGatewayConfig = {
    envelope,
    tokenFingerprint,
    apiBaseUrl: apiBaseUrl || undefined,
    senderUsername,
    configuredAt: new Date().toISOString(),
    configuredBy: input.operator,
  };
  await upsertPreferenceByKey(CONFIG_PREF_KEY, JSON.stringify(config));
  await logAction(
    'TELEGRAM_GATEWAY_CONFIGURED',
    `Gateway token sealed (${tokenFingerprint.masked})${senderUsername ? `, sender @${senderUsername}` : ''}`,
    input.operator,
  );
  return { fingerprintMasked: tokenFingerprint.masked, senderUsername };
}

/** Open the sealed token. Returns null when unconfigured or unopenable. */
export async function getTelegramGatewayConfig(): Promise<TelegramGatewayConfig | null> {
  const pref = await db.preferences.where('key').equals(CONFIG_PREF_KEY).first();
  if (!pref) return null;
  try {
    const stored = JSON.parse(pref.value) as SealedGatewayConfig;
    const secrets = await openWithVault<{ token: string }>(stored.envelope);
    if (!secrets?.token) return null;
    return {
      token: secrets.token,
      apiBaseUrl: stored.apiBaseUrl || TELEGRAM_GATEWAY_DEFAULT_BASE,
      senderUsername: stored.senderUsername,
    };
  } catch {
    return null;
  }
}

/** Status for the admin panel — never returns the token itself. */
export async function getTelegramGatewayStatus(): Promise<{
  configured: boolean;
  fingerprintMasked?: string;
  apiBaseUrl?: string;
  senderUsername?: string;
  configuredAt?: string;
  configuredBy?: string;
}> {
  const pref = await db.preferences.where('key').equals(CONFIG_PREF_KEY).first();
  if (!pref) return { configured: false };
  try {
    const stored = JSON.parse(pref.value) as SealedGatewayConfig;
    return {
      configured: Boolean(stored.envelope),
      fingerprintMasked: stored.tokenFingerprint?.masked,
      apiBaseUrl: stored.apiBaseUrl || TELEGRAM_GATEWAY_DEFAULT_BASE,
      senderUsername: stored.senderUsername,
      configuredAt: stored.configuredAt,
      configuredBy: stored.configuredBy,
    };
  } catch {
    return { configured: false };
  }
}

export async function clearTelegramGatewayConfig(operator: string): Promise<void> {
  await db.preferences.where('key').equals(CONFIG_PREF_KEY).delete();
  await logAction('TELEGRAM_GATEWAY_CLEARED', 'Sealed Gateway access token removed', operator);
}

/**
 * True when a phone-number login can be attempted at all:
 * either an Edge Function is configured (server-side token) or a sealed token
 * exists locally. The login screen uses this to decide whether the phone path
 * is offered instead of failing after the operator typed their number.
 */
export async function isGatewayAvailable(): Promise<boolean> {
  if (isSupabaseConfigured) return true;
  return (await getTelegramGatewayConfig()) !== null;
}

// ─── Edge Function proxy ────────────────────────────────────────────────────

/**
 * Call `action=telegram_gateway` on the wms-api Edge Function. Returns null when
 * the function itself is not reachable so the caller can fall back to the
 * browser-direct path (or report a delivery failure) with an honest message.
 */
/** Headers the Edge gateway requires on every mutating call, including phone login. */
export function gatewayEdgeRequestHeaders(): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    apikey: SUPABASE_ANON_KEY,
    Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
    'x-tenant-code': WMS_TENANT_CODE,
    'x-warehouse-code': WMS_DEFAULT_WAREHOUSE,
  };
}

async function callGatewayEdge(payload: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  const client = getSupabaseClient();
  if (!client) return null;
  try {
    const resp = await fetch(`${SUPABASE_URL}/functions/v1/wms-api?action=telegram_gateway`, {
      method: 'POST',
      headers: gatewayEdgeRequestHeaders(),
      body: JSON.stringify({
        tenant_code: WMS_TENANT_CODE,
        warehouse_code: WMS_DEFAULT_WAREHOUSE,
        ...payload,
      }),
    });
    const data = (await resp.json().catch(() => null)) as Record<string, unknown> | null;
    // 404 / 501 => the function predates this action; treat as "not available"
    if (resp.status === 404 || resp.status === 501) return null;
    return data;
  } catch {
    return null;
  }
}

// ─── direct Gateway API ─────────────────────────────────────────────────────

function redactToken(message: string, token: string): string {
  return token ? message.split(token).join('••••') : message;
}

interface GatewayCallOptions {
  /** explicit token/base (tests, or an admin probe before sealing) */
  token?: string;
  apiBaseUrl?: string;
  timeoutMs?: number;
}

function isGatewayEnvelope(value: unknown): value is { ok: boolean; result?: GatewayRequestStatus; error?: string; error_code?: number } {
  return Boolean(value) && typeof value === 'object' && typeof (value as { ok?: unknown }).ok === 'boolean';
}

/**
 * POST one Gateway method. Returns a uniform `{ok, result, error}` envelope:
 * Gateway reports failures with `ok:false` plus a machine-readable
 * `error`/`error_code`, and those are surfaced verbatim (minus the token).
 */
async function gatewayCall(
  method: 'sendVerificationMessage' | 'checkVerificationStatus' | 'revokeVerificationMessage' | 'checkSendAbility',
  payload: Record<string, unknown>,
  opts?: GatewayCallOptions,
): Promise<{ ok: boolean; result?: GatewayRequestStatus; error?: string; errorCode?: number; transportError?: boolean }> {
  let token = opts?.token;
  let base = opts?.apiBaseUrl;
  if (!token || !base) {
    const config = await getTelegramGatewayConfig();
    if (!config) {
      return { ok: false, error: 'TELEGRAM_GATEWAY_NOT_CONFIGURED', transportError: true };
    }
    token = token ?? config.token;
    base = base ?? config.apiBaseUrl;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts?.timeoutMs ?? 12_000);
  try {
    const resp = await fetch(`${base.replace(/\/+$/, '')}/${method}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const data = (await resp.json().catch(() => null)) as unknown;
    if (!isGatewayEnvelope(data)) {
      return { ok: false, error: `HTTP ${resp.status} (non-JSON Gateway response)`, transportError: true };
    }
    if (!data.ok) {
      const error = redactToken(String(data.error ?? `HTTP ${resp.status}`), token);
      return { ok: false, error, errorCode: data.error_code };
    }
    return { ok: true, result: data.result };
  } catch (e) {
    const message = e instanceof Error ? e.message : 'network error';
    return { ok: false, error: redactToken(message, token), transportError: true };
  } finally {
    clearTimeout(timer);
  }
}

// ─── public operations ──────────────────────────────────────────────────────

export interface GatewaySendOptions {
  /** operator this challenge belongs to (audit + local verification record) */
  username: string;
  /** E.164, +971… — normalised by the caller or here */
  phone: string;
  /** false => let Telegram generate the code (default, recommended) */
  generateCode?: boolean;
  payload?: string;
}

/**
 * Send a verification code to a phone number.
 *
 * Strategy: the Edge Function is tried first when cloud is configured, because
 * that keeps the Gateway token server-side. Should the function be missing or
 * unreachable, the direct call runs with the sealed local token. Either way the
 * returned `request_id` is the ONLY thing needed to verify later, so a challenge
 * row is written only after a real success.
 */
export async function sendGatewayVerification(
  opts: GatewaySendOptions,
): Promise<GatewaySendResult & { requestId?: string; generatedByTelegram?: boolean }> {
  const phone = toE164(opts.phone);
  if (!phone) {
    return { sent: false, message: 'Enter a phone number in international format, e.g. +971 52 446 8664.' };
  }

  const payload = {
    phone_number: phone,
    code_length: GATEWAY_CODE_LENGTH,
    ttl: GATEWAY_CODE_TTL_SECONDS,
    payload: (opts.payload ?? `yesi-wms:login:${opts.username}`).slice(0, 128),
  };

  // 1. server-side path
  if (isSupabaseConfigured) {
    const proxied = await callGatewayEdge({ gateway_action: 'send', ...payload });
    if (proxied) {
      const status = (proxied.result ?? null) as GatewayRequestStatus | null;
      const requestId = status?.request_id;
      if (!proxied.ok || !requestId) {
        const message = String(proxied.error ?? 'Telegram Gateway refused the request.');
        await logAction('TELEGRAM_GATEWAY_SEND_FAILED', `${phone}: ${message}`, opts.username);
        return { sent: false, message };
      }
      await recordGatewayChallenge(opts.username, requestId, phone);
      await logAction('TELEGRAM_GATEWAY_CODE_SENT', `Gateway code sent to ${phone} (request ${requestId})`, opts.username);
      return {
        sent: true,
        requestId,
        generatedByTelegram: true,
        message: 'Code sent through Telegram Gateway. Open Telegram on the phone you entered.',
        deliveryStatus: status?.delivery_status?.status,
        requestCost: status?.request_cost,
        remainingBalance: status?.remaining_balance,
      };
    }
  }

  // 2. direct path (sealed token)
  const call = await gatewayCall('sendVerificationMessage', payload);
  if (!call.ok || !call.result?.request_id) {
    const message = call.error ?? 'Telegram Gateway refused the request.';
    await logAction('TELEGRAM_GATEWAY_SEND_FAILED', `${phone}: ${message}`, opts.username);
    return { sent: false, message };
  }
  const requestId = call.result.request_id;
  await recordGatewayChallenge(opts.username, requestId, phone);
  await logAction('TELEGRAM_GATEWAY_CODE_SENT', `Gateway code sent to ${phone} (request ${requestId})`, opts.username);
  return {
    sent: true,
    requestId,
    generatedByTelegram: true,
    message: 'Code sent through Telegram Gateway. Open Telegram on the phone you entered.',
    deliveryStatus: call.result.delivery_status?.status,
    requestCost: call.result.request_cost,
    remainingBalance: call.result.remaining_balance,
  };
}

/**
 * Verify the code the operator typed. `code_valid` is the only success value;
 * `code_invalid` costs an attempt, and `expired` / `code_max_attempts_exceeded`
 * end the challenge for good. Any transport error returns `ERROR` (never `ok`).
 */
export async function verifyGatewayCode(input: {
  username: string;
  requestId: string;
  code: string;
}): Promise<GatewayVerificationOutcome> {
  const code = input.code.replace(/\D/g, '');
  if (code.length < 4) {
    return { ok: false, status: 'code_invalid', message: 'Enter the code from your Telegram app.' };
  }

  let status: string | undefined;
  let errorMessage: string | undefined;

  if (isSupabaseConfigured) {
    const proxied = await callGatewayEdge({
      gateway_action: 'check',
      request_id: input.requestId,
      code,
    });
    if (proxied) {
      if (!proxied.ok) {
        errorMessage = String(proxied.error ?? 'Gateway verification failed.');
      } else {
        status = (proxied.result as GatewayRequestStatus | null)?.verification_status?.status;
      }
    }
  }

  if (!status && !errorMessage) {
    const call = await gatewayCall('checkVerificationStatus', { request_id: input.requestId, code });
    if (!call.ok) {
      errorMessage = call.error;
    } else {
      status = call.result?.verification_status?.status;
    }
  }

  if (errorMessage) {
    await logAction('TELEGRAM_GATEWAY_VERIFY_ERROR', `${input.username}: ${errorMessage}`, input.username);
    return { ok: false, status: 'error', message: `Could not verify with Telegram Gateway: ${errorMessage}` };
  }

  switch (status) {
    case 'code_valid':
      await markGatewayChallengeConsumed(input.username);
      await logAction('TELEGRAM_GATEWAY_VERIFIED', `Gateway code verified for ${input.username} (request ${input.requestId})`, input.username);
      return { ok: true, status: 'code_valid', message: 'Verified.' };
    case 'expired':
      await markGatewayChallengeConsumed(input.username);
      return { ok: false, status: 'expired', message: 'This code expired — request a new one.' };
    case 'code_max_attempts_exceeded':
      await markGatewayChallengeConsumed(input.username);
      return { ok: false, status: 'code_max_attempts_exceeded', message: 'Too many wrong codes. Request a new one.' };
    case 'code_invalid':
      return { ok: false, status: 'code_invalid', message: 'Wrong code — check the Telegram message and try again.' };
    default:
      return {
        ok: false,
        status: 'error',
        message: `Unexpected Gateway verification status: ${status ?? 'missing'}.`,
      };
  }
}

/** Best-effort revoke (logout, new code requested, admin cancel). Never throws. */
export async function revokeGatewayRequest(requestId: string): Promise<boolean> {
  if (isSupabaseConfigured) {
    const proxied = await callGatewayEdge({ gateway_action: 'revoke', request_id: requestId });
    if (proxied) return Boolean(proxied.ok);
  }
  const call = await gatewayCall('revokeVerificationMessage', { request_id: requestId });
  return call.ok;
}

/**
 * Probe used by the admin panel before sealing a token. Uses `checkSendAbility`
 * against a supplied number, which is free when the number CANNOT receive codes
 * and costs one message when it can — so the panel only calls it on demand and
 * labels the cost honestly in the UI.
 */
export async function probeGatewayAbility(input: {
  phone: string;
  token?: string;
  apiBaseUrl?: string;
}): Promise<{ ok: boolean; message: string; requestId?: string; requestCost?: number }> {
  const phone = toE164(input.phone);
  if (!phone) return { ok: false, message: 'Enter a valid E.164 phone number, e.g. +971524468664.' };
  const call = await gatewayCall(
    'checkSendAbility',
    { phone_number: phone },
    { token: input.token, apiBaseUrl: input.apiBaseUrl },
  );
  if (!call.ok) return { ok: false, message: call.error ?? 'Gateway refused the ability check.' };
  await logAction('TELEGRAM_GATEWAY_PROBE', `checkSendAbility OK for ${phone}`, 'admin');
  return {
    ok: true,
    message: `Telegram can deliver codes to ${phone}.`,
    requestId: call.result?.request_id,
    requestCost: call.result?.request_cost,
  };
}

// ─── local challenge record ─────────────────────────────────────────────────

/**
 * The Gateway-issued request id is the only secret-free handle we need, and it
 * is bound to the operator username so a code requested for A cannot finish a
 * login for B. No code and no token is persisted.
 */
async function recordGatewayChallenge(username: string, requestId: string, phone: string): Promise<void> {
  const now = Date.now();
  const row = {
    username: username.toLowerCase(),
    codeHash: `gateway:${requestId}`,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + GATEWAY_CODE_TTL_SECONDS * 1000).toISOString(),
    attempts: 0,
    consumedAt: null as string | null,
    lastSendStatus: 'sent',
    channel: 'gateway' as const,
    destination: maskPhone(phone),
  };
  await db.transaction('rw', db.otpChallenges, async () => {
    const existing = await db.otpChallenges.where('username').equals(row.username).first();
    if (existing?.id != null) await db.otpChallenges.update(existing.id, row);
    else await db.otpChallenges.add(row);
  });
}

async function markGatewayChallengeConsumed(username: string): Promise<void> {
  const existing = await db.otpChallenges.where('username').equals(username.toLowerCase()).first();
  if (existing?.id != null) {
    await db.otpChallenges.update(existing.id, { consumedAt: new Date().toISOString() });
  }
}

/** Live Gateway request for an operator (null when none / consumed / expired). */
export async function activeGatewayRequest(username: string): Promise<{ requestId: string; destination: string } | null> {
  const row = await db.otpChallenges.where('username').equals(username.toLowerCase()).first();
  if (!row || row.channel !== 'gateway') return null;
  if (row.consumedAt || row.expiresAt < new Date().toISOString()) return null;
  const requestId = row.codeHash?.startsWith('gateway:') ? row.codeHash.slice('gateway:'.length) : '';
  if (!requestId) return null;
  return { requestId, destination: row.destination ?? '' };
}
