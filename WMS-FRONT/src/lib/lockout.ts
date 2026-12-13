/**
 * Durable login lockout state (v3.1) — shared by the password path
 * (auth.tsx) and the OTP-first path (otpLogin.ts) so both read and write the
 * SAME IndexedDB-backed counter under the SAME key space. A lock earned by
 * failed password attempts blocks code requests, and vice-versa.
 */

import { db } from '@/lib/db';

export interface LockoutRecord {
  count: number;
  lockedUntil: number;
}

export const LOCKOUT_PREF_PREFIX = 'auth_lockout:';

export async function getLocalLockoutState(username: string): Promise<LockoutRecord> {
  try {
    const key = `${LOCKOUT_PREF_PREFIX}${username.toLowerCase()}`;
    const row = await db.preferences.where('key').equals(key).first();
    if (!row?.value) return { count: 0, lockedUntil: 0 };
    const parsed = JSON.parse(row.value) as LockoutRecord;
    return {
      count: Number(parsed.count || 0),
      lockedUntil: Number(parsed.lockedUntil || 0),
    };
  } catch {
    return { count: 0, lockedUntil: 0 };
  }
}

export async function saveLocalLockoutState(username: string, record: LockoutRecord): Promise<void> {
  try {
    const key = `${LOCKOUT_PREF_PREFIX}${username.toLowerCase()}`;
    const existing = await db.preferences.where('key').equals(key).first();
    const value = JSON.stringify(record);
    if (existing?.id != null) {
      await db.preferences.update(existing.id, { value, createdAt: new Date().toISOString() });
    } else {
      await db.preferences.add({ key, value, createdAt: new Date().toISOString() });
    }
  } catch {
    // IndexedDB unavailable — lockout then stays memory/cloud-scoped
  }
}
