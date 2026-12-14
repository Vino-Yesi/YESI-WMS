/**
 * v1.6 cross-tab session coherence + gateway posture tests.
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  parseSessionEvent,
  shouldForceSignOut,
  broadcastSessionEvent,
  onSessionEvent,
  SESSION_EVENT_STORAGE_KEY,
  type SessionEvent,
} from '@/lib/sessionSync';
import { circuitBreaker, marketplaceBreakerPosture } from '@/lib/marketplace/httpClient';

const evt = (over: Partial<SessionEvent> = {}): SessionEvent => ({
  nonce: 'n-1',
  type: 'signed-out',
  operator: 'admin',
  at: new Date().toISOString(),
  ...over,
});

describe('parseSessionEvent', () => {
  it('accepts a valid signed-out event', () => {
    // Compare against the SAME instance: evt() stamps `at` with a fresh
    // Date each call, so two calls can straddle a millisecond boundary
    // (latent race that only passed when both calls landed in the same ms).
    const e = evt();
    expect(parseSessionEvent(e)).toEqual(e);
  });

  it('accepts a rotated event', () => {
    expect(parseSessionEvent(evt({ type: 'rotated' }))?.type).toBe('rotated');
  });

  it('rejects unknown types, bad payloads and missing fields', () => {
    expect(parseSessionEvent(null)).toBeNull();
    expect(parseSessionEvent('signed-out')).toBeNull();
    expect(parseSessionEvent(evt({ type: 'nonsense' as never }))).toBeNull();
    expect(parseSessionEvent(evt({ operator: 42 as never }))).toBeNull();
    expect(parseSessionEvent(evt({ nonce: '' }))).toBeNull();
    expect(parseSessionEvent(evt({ at: 'not-a-date' }))).toBeNull();
  });
});

describe('shouldForceSignOut', () => {
  it('forces sign-out for the same operator on both revoking types', () => {
    expect(shouldForceSignOut(evt(), 'admin')).toBe(true);
    expect(shouldForceSignOut(evt({ type: 'rotated' }), 'admin')).toBe(true);
  });

  it('never affects other operators or signed-out tabs', () => {
    expect(shouldForceSignOut(evt(), 'operator-1')).toBe(false);
    expect(shouldForceSignOut(evt(), undefined)).toBe(false);
  });

  it('matches operator names case-insensitively', () => {
    expect(shouldForceSignOut(evt({ operator: 'Admin' }), 'admin')).toBe(true);
  });
});

describe('broadcast / subscribe roundtrip (storage transport)', () => {
  afterEach(() => {
    window.localStorage.removeItem(SESSION_EVENT_STORAGE_KEY);
  });

  it('writes the event to localStorage for other tabs', () => {
    broadcastSessionEvent({ type: 'signed-out', operator: 'vinovj' });
    const raw = window.localStorage.getItem(SESSION_EVENT_STORAGE_KEY);
    expect(raw).toBeTruthy();
    const parsed = parseSessionEvent(JSON.parse(raw!));
    expect(parsed?.type).toBe('signed-out');
    expect(parsed?.operator).toBe('vinovj');
    expect(parsed?.nonce.length).toBeGreaterThan(0);
  });

  it('delivers a storage event from a sibling tab exactly once (nonce dedupe)', () => {
    const seen: SessionEvent[] = [];
    const unsubscribe = onSessionEvent((e) => seen.push(e));
    const payload = JSON.stringify(evt({ nonce: 'dup-1' }));
    const make = () => new StorageEvent('storage', { key: SESSION_EVENT_STORAGE_KEY, newValue: payload });
    window.dispatchEvent(make());
    window.dispatchEvent(make()); // same nonce — dual transport / repeat
    expect(seen).toHaveLength(1);
    expect(seen[0].operator).toBe('admin');
    unsubscribe();
  });

  it('delivers subsequent distinct events after unsubscribe stops', () => {
    const seen: SessionEvent[] = [];
    const unsubscribe = onSessionEvent((e) => seen.push(e));
    window.dispatchEvent(
      new StorageEvent('storage', { key: SESSION_EVENT_STORAGE_KEY, newValue: JSON.stringify(evt({ nonce: 'a' })) }),
    );
    unsubscribe();
    window.dispatchEvent(
      new StorageEvent('storage', { key: SESSION_EVENT_STORAGE_KEY, newValue: JSON.stringify(evt({ nonce: 'b' })) }),
    );
    expect(seen).toHaveLength(1);
  });

  it('ignores malformed and foreign-key storage events', () => {
    const seen: SessionEvent[] = [];
    const unsubscribe = onSessionEvent((e) => seen.push(e));
    window.dispatchEvent(new StorageEvent('storage', { key: 'something-else', newValue: JSON.stringify(evt()) }));
    window.dispatchEvent(new StorageEvent('storage', { key: SESSION_EVENT_STORAGE_KEY, newValue: 'not-json{[', }));
    window.dispatchEvent(new StorageEvent('storage', { key: SESSION_EVENT_STORAGE_KEY, newValue: null }));
    expect(seen).toHaveLength(0);
    unsubscribe();
  });
});

describe('marketplace breaker posture', () => {
  it('reports closed breakers on a fresh registry', () => {
    circuitBreaker.reset();
    const posture = marketplaceBreakerPosture();
    expect(posture.map((p) => p.marketplace)).toEqual(['ozon', 'wildberries', 'yandex']);
    expect(posture.every((p) => p.state === 'closed' && p.failures === 0)).toBe(true);
  });

  it('reflects failures and clears after reset', () => {
    circuitBreaker.reset();
    for (let i = 0; i < 5; i++) circuitBreaker.recordFailure('ozon');
    const ozon = marketplaceBreakerPosture().find((p) => p.marketplace === 'ozon')!;
    expect(ozon.failures).toBe(5);
    expect(ozon.state).toBe('open');
    expect(ozon.retryInMs).toBeGreaterThan(0);
    circuitBreaker.reset('ozon');
    expect(marketplaceBreakerPosture().find((p) => p.marketplace === 'ozon')!.state).toBe('closed');
  });
});
