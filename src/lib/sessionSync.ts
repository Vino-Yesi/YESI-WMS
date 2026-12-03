/**
 * Cross-tab session coherence (v1.6) — closes the gap where signing out (or
 * rotating / being timed out) in one tab left sibling tabs fully authenticated,
 * because the encrypted session lives in per-tab `sessionStorage`.
 *
 * Mechanism: every sign-out / rotation broadcasts a `SessionEvent` through
 * BroadcastChannel when available AND through a localStorage write (storage
 * events fire only in *other* tabs, which is exactly what we want). Receivers
 * dedupe by nonce (both transports can deliver the same event) and the auth
 * provider forces a local sign-out when the event targets the signed operator.
 *
 * Pure helpers (`parseSessionEvent`, `shouldForceSignOut`) are unit-tested;
 * the module never throws — a broken channel must not break auth.
 */

export type SessionEventType = 'signed-out' | 'rotated';

export interface SessionEvent {
  /** random id — receivers dedupe on it (BroadcastChannel + storage both fire) */
  nonce: string;
  type: SessionEventType;
  operator: string;
  at: string;
}

export const SESSION_CHANNEL_NAME = 'yesi-wms-session';
export const SESSION_EVENT_STORAGE_KEY = 'yesi_session_event_v1';

const NONCE_CACHE_MAX = 32;

// ─── pure helpers (unit-tested) ─────────────────────────────────────────────

/** Validate an unknown payload as a SessionEvent; null when malformed. */
export function parseSessionEvent(raw: unknown): SessionEvent | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const e = raw as Record<string, unknown>;
  if (e.type !== 'signed-out' && e.type !== 'rotated') return null;
  if (typeof e.operator !== 'string') return null;
  if (typeof e.nonce !== 'string' || e.nonce.length === 0) return null;
  if (typeof e.at !== 'string' || Number.isNaN(new Date(e.at).getTime())) return null;
  return { nonce: e.nonce, type: e.type, operator: e.operator, at: e.at };
}

/**
 * Should the tab holding a session for `currentUsername` force a sign-out
 * for this event? Both event types revoke sibling sessions of the SAME
 * operator: 'signed-out' (manual logout or inactivity timeout) and 'rotated'
 * (rotation revokes other active sessions for that operator, per the
 * credential-rotation contract).
 */
export function shouldForceSignOut(event: SessionEvent, currentUsername: string | undefined): boolean {
  if (!currentUsername) return false;
  if (event.operator.toLowerCase() !== currentUsername.toLowerCase()) return false;
  return event.type === 'signed-out' || event.type === 'rotated';
}

// ─── broadcast / subscribe ──────────────────────────────────────────────────

function makeNonce(): string {
  try {
    if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  } catch {
    /* fall through */
  }
  return `n-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Broadcast a session revocation event to all OTHER tabs. Never throws. */
export function broadcastSessionEvent(input: { type: SessionEventType; operator: string }): void {
  if (typeof window === 'undefined') return;
  const event: SessionEvent = { nonce: makeNonce(), at: new Date().toISOString(), ...input };
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel(SESSION_CHANNEL_NAME);
      channel.postMessage(event);
      channel.close();
    }
  } catch {
    /* channel is best-effort */
  }
  try {
    // Storage events fire in every other tab sharing this origin — the
    // reliable fallback (and a breadcrumb for debugging).
    window.localStorage.setItem(SESSION_EVENT_STORAGE_KEY, JSON.stringify(event));
  } catch {
    /* localStorage unavailable (private mode) — channel may have sufficed */
  }
}

/**
 * Subscribe to session events from other tabs. Returns an unsubscribe fn.
 * Dedupes by nonce so dual-transport delivery triggers one handler call.
 */
export function onSessionEvent(handler: (event: SessionEvent) => void): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const seenNonces: string[] = [];
  const deliver = (raw: unknown) => {
    const event = parseSessionEvent(raw);
    if (!event) return;
    if (seenNonces.includes(event.nonce)) return;
    seenNonces.push(event.nonce);
    if (seenNonces.length > NONCE_CACHE_MAX) seenNonces.shift();
    try {
      handler(event);
    } catch {
      /* handler bugs must not break the listener */
    }
  };

  let channel: BroadcastChannel | null = null;
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(SESSION_CHANNEL_NAME);
      channel.onmessage = (msg: MessageEvent) => deliver(msg.data);
    }
  } catch {
    channel = null;
  }

  const onStorage = (ev: StorageEvent) => {
    if (ev.key !== SESSION_EVENT_STORAGE_KEY || ev.newValue == null) return;
    try {
      deliver(JSON.parse(ev.newValue));
    } catch {
      /* malformed payload */
    }
  };
  window.addEventListener('storage', onStorage);

  return () => {
    window.removeEventListener('storage', onStorage);
    try {
      channel?.close();
    } catch {
      /* noop */
    }
  };
}
