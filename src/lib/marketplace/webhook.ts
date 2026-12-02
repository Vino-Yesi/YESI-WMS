/**
 * Inbound Webhook Verification — HMAC-SHA256, constant-time compare, replay guard.
 *
 * Used when a marketplace (or the Supabase edge gateway acting for one) pushes
 * order events INTO the WMS. Every inbound webhook must present:
 *   x-yesi-signature: sha256=<hex hmac of "<timestamp>.<rawBody>">
 *   x-yesi-timestamp: unix seconds, within ±300 s
 * and a body whose event id has not been seen in the dedupe window.
 */

import { db } from '../db';

export const WEBHOOK_MAX_SKEW_MS = 5 * 60 * 1000;
export const WEBHOOK_DEDUPE_MS = 24 * 60 * 60 * 1000;

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function hmacSha256Hex(secret: string, payload: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret) as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(payload) as BufferSource);
  return bytesToHex(new Uint8Array(sig));
}

/** Constant-time hex comparison — prevents timing oracles. */
export function constantTimeEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export interface WebhookVerifyInput {
  rawBody: string;
  signatureHeader: string | null | undefined;
  timestampHeader: string | null | undefined;
  secret: string;
  now?: number;
}

export interface WebhookVerifyResult {
  ok: boolean;
  reason?: 'missing_signature' | 'bad_timestamp' | 'stale_timestamp' | 'signature_mismatch' | 'bad_secret';
}

export async function verifyWebhookSignature(input: WebhookVerifyInput): Promise<WebhookVerifyResult> {
  if (!input.secret || input.secret.length < 16) {
    return { ok: false, reason: 'bad_secret' };
  }
  if (!input.signatureHeader || !input.timestampHeader) {
    return { ok: false, reason: 'missing_signature' };
  }
  const ts = Number(input.timestampHeader);
  if (!Number.isFinite(ts)) {
    return { ok: false, reason: 'bad_timestamp' };
  }
  const now = input.now ?? Date.now();
  if (Math.abs(now - ts * 1000) > WEBHOOK_MAX_SKEW_MS) {
    return { ok: false, reason: 'stale_timestamp' };
  }
  const expected = await hmacSha256Hex(input.secret, `${ts}.${input.rawBody}`);
  const provided = input.signatureHeader.replace(/^sha256=/i, '').trim().toLowerCase();
  if (!constantTimeEquals(expected, provided)) {
    return { ok: false, reason: 'signature_mismatch' };
  }
  return { ok: true };
}

/**
 * Replay protection: an event id may be accepted once per dedupe window.
 * Must be called inside the same trust boundary that verified the signature.
 */
export async function checkAndMarkWebhookEventId(eventId: string): Promise<boolean> {
  if (!eventId) return false;
  const table = (db as unknown as { webhookEvents: DexieWebhookEvents }).webhookEvents;
  const cutoff = Date.now() - WEBHOOK_DEDUPE_MS;
  const existing = await table.where('eventId').equals(eventId).first();
  if (existing) return false;
  await table.add({ eventId, seenAt: new Date().toISOString(), cutoffHint: cutoff });
  return true;
}

interface DexieWebhookEvents {
  where: (k: string) => { equals: (v: string) => { first: () => Promise<{ eventId: string } | undefined> } };
  add: (v: { eventId: string; seenAt: string; cutoffHint: number }) => Promise<unknown>;
}
