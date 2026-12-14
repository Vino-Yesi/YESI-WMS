/**
 * Cloud-authoritative phone-login primitives (v3.2).
 *
 * The login screen must be able to answer "can this number sign in?" on a
 * *fresh browser* — an operator's phone is not a device-bound secret, so the
 * answer has to come from the server, not from a local IndexedDB row that only
 * exists after a previous password login.
 *
 * Three RPCs from migration 009 back this module:
 *
 *   wms_authenticate_phone_gateway(phone, tenant, device)
 *       → who owns the number, is the account active and unlocked, and a
 *         pre-issued request row (rate limited: 3 / 10 min / number)
 *   wms_bind_phone_gateway_request(tenant, phone, request_id, …)
 *       → attach Telegram's request id to that row after the code is sent
 *   wms_complete_phone_gateway(tenant, request_id, verification_status, …)
 *       → record the Telegram verdict; `code_valid` mints the 8-hour session
 *
 * Every function degrades to `{ available: false }` (never throws) when cloud is
 * not configured, so the offline path in `otpLogin.ts` stays in charge.
 */

import { supabase, isSupabaseConfigured, WMS_TENANT_CODE } from '@/lib/supabase';

export interface CloudPhoneProfile {
  username: string;
  displayName?: string;
  role?: string;
  phoneNumber: string;
  destination: string;
  mustChangePassword?: boolean;
  requestRow?: string;
}

export type CloudPhoneStart =
  | { available: false }
  | { available: true; ok: true; profile: CloudPhoneProfile }
  | { available: true; ok: false; error: string };

function isCloudUsable(): boolean {
  return isSupabaseConfigured && (typeof navigator === 'undefined' || navigator.onLine);
}

/** Map the RPC's machine-readable errors to operator-facing copy. */
export function describeCloudPhoneError(error: string): { code: 'PHONE_NOT_ENROLLED' | 'ACCOUNT_LOCKED' | 'RATE_LIMITED' | 'DELIVERY_FAILED'; message: string } {
  if (error.startsWith('PHONE_NOT_ENROLLED')) {
    return {
      code: 'PHONE_NOT_ENROLLED',
      message:
        'That number is not enrolled yet. Telegram can reach it, but an administrator must attach the number to an operator account first.',
    };
  }
  if (error.startsWith('ACCOUNT_LOCKED')) {
    return {
      code: 'ACCOUNT_LOCKED',
      message: 'This account is temporarily locked. Try again later or ask an administrator to release the lock.',
    };
  }
  if (error.startsWith('RATE_LIMITED')) {
    return {
      code: 'RATE_LIMITED',
      message: 'Too many codes were requested for this number. Wait a few minutes before trying again.',
    };
  }
  if (error.startsWith('ACCOUNT_INACTIVE')) {
    return { code: 'PHONE_NOT_ENROLLED', message: 'This operator account is inactive.' };
  }
  return { code: 'DELIVERY_FAILED', message: error };
}

/** Ask the server whether this number may sign in, and open a request row. */
export async function startCloudPhoneLogin(phone: string, deviceId: string): Promise<CloudPhoneStart> {
  if (!isCloudUsable()) return { available: false };
  try {
    const { data, error } = await supabase.rpc('wms_authenticate_phone_gateway', {
      p_phone: phone,
      p_tenant_code: WMS_TENANT_CODE,
      p_device_id: deviceId,
    });
    if (error) return { available: false };
    const row = data as Record<string, unknown> | null;
    if (!row) return { available: false };
    if (!row.ok) {
      return { available: true, ok: false, error: String(row.error ?? 'PHONE_LOGIN_REFUSED') };
    }
    return {
      available: true,
      ok: true,
      profile: {
        username: String(row.username),
        displayName: row.display_name ? String(row.display_name) : undefined,
        role: row.role ? String(row.role) : undefined,
        phoneNumber: String(row.phone_number ?? phone),
        destination: String(row.destination ?? phone),
        mustChangePassword: Boolean(row.must_change_password),
        requestRow: row.request_row ? String(row.request_row) : undefined,
      },
    };
  } catch {
    return { available: false };
  }
}

/** Bind Telegram's request_id to the row opened by `startCloudPhoneLogin`. */
export async function bindCloudGatewayRequest(input: {
  phone: string;
  requestId: string;
  deliveryStatus?: string;
  requestCost?: number;
}): Promise<boolean> {
  if (!isCloudUsable()) return false;
  try {
    const { error } = await supabase.rpc('wms_bind_phone_gateway_request', {
      p_tenant_code: WMS_TENANT_CODE,
      p_phone: input.phone,
      p_request_id: input.requestId,
      p_delivery_status: input.deliveryStatus ?? null,
      p_request_cost: input.requestCost ?? null,
    });
    return !error;
  } catch {
    return false;
  }
}

export type CloudPhoneCompletion =
  | { available: false }
  | { available: true; ok: true; sessionToken: string | null; username: string }
  | { available: true; ok: false; error: string };

/**
 * Record the Telegram verdict server-side. A `code_valid` answer is the only
 * branch that can produce a session token; anything else returns the reason.
 */
export async function completeCloudPhoneLogin(input: {
  requestId: string;
  verificationStatus: string;
  deviceId: string;
  userAgent?: string;
}): Promise<CloudPhoneCompletion> {
  if (!isCloudUsable()) return { available: false };
  try {
    const { data, error } = await supabase.rpc('wms_complete_phone_gateway', {
      p_tenant_code: WMS_TENANT_CODE,
      p_request_id: input.requestId,
      p_verification_status: input.verificationStatus,
      p_device_id: input.deviceId,
      p_user_agent: input.userAgent ?? null,
    });
    if (error) return { available: true, ok: false, error: error.message };
    const row = data as Record<string, unknown> | null;
    if (!row?.ok) return { available: true, ok: false, error: String(row?.error ?? 'GATEWAY_COMPLETION_FAILED') };
    const user = (row.user ?? {}) as Record<string, unknown>;
    return {
      available: true,
      ok: true,
      sessionToken: row.session_token ? String(row.session_token) : null,
      username: String(user.username ?? ''),
    };
  } catch (e) {
    return { available: true, ok: false, error: e instanceof Error ? e.message : 'network error' };
  }
}
