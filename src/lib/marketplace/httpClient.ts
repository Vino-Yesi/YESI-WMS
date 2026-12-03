/**
 * Marketplace HTTP Gateway — the ONLY path from adapters to the network.
 *
 * Controls layered on every call:
 *   1. Rate limiting (token bucket, see rateLimiter.ts)
 *   2. Hard timeout via AbortController — no hung sockets
 *   3. Retry with exponential backoff + full jitter on 429/5xx/network,
 *      honoring Retry-After when the vendor sends it
 *   4. Circuit breaker — after N consecutive failures the breaker opens and
 *      calls fail fast locally for a cooldown, protecting both vendor quota
 *      and the operator's session
 *   5. Audit trail — every attempt recorded with redacted secrets
 *   6. HTTPS enforcement — plain http:// endpoints are refused outright
 */

import type { GatewayAuditEntry, MarketplaceId } from './types';
import { rateLimiter } from './rateLimiter';
import { redactSecrets } from './vault';

export interface GatewayRequest {
  marketplace: MarketplaceId;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  url: string;
  headers: Record<string, string>;
  /** JSON-serializable body (form bodies pass a prebuilt string) */
  body?: string;
  timeoutMs?: number;
  maxAttempts?: number;
  /** secrets to redact from any error/audit output */
  redact?: Array<string | undefined>;
  /** circuit breaker key override (defaults to marketplace) */
  breakerKey?: string;
}

export interface GatewayResponse<T = unknown> {
  ok: boolean;
  status: number;
  data: T | null;
  error?: string;
  outcome: GatewayAuditEntry['outcome'];
  attempts: number;
  durationMs: number;
}

export interface BreakerOptions {
  failureThreshold: number;
  cooldownMs: number;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_ATTEMPTS = 4;
const BASE_BACKOFF_MS = 600;
const MAX_BACKOFF_MS = 15_000;

const DEFAULT_BREAKER: BreakerOptions = { failureThreshold: 5, cooldownMs: 30_000 };

interface BreakerState {
  failures: number;
  openedAt: number | null;
  state: 'closed' | 'open' | 'half_open';
}

export class CircuitBreaker {
  private options: BreakerOptions;
  private breakers = new Map<string, BreakerState>();

  constructor(options: BreakerOptions = DEFAULT_BREAKER) {
    this.options = options;
  }

  private getBreaker(key: string): BreakerState {
    let s = this.breakers.get(key);
    if (!s) {
      s = { failures: 0, openedAt: null, state: 'closed' };
      this.breakers.set(key, s);
    }
    return s;
  }

  canPass(key: string): boolean {
    const s = this.getBreaker(key);
    if (s.state === 'closed') return true;
    const elapsed = s.openedAt ? Date.now() - s.openedAt : Infinity;
    if (elapsed >= this.options.cooldownMs) {
      s.state = 'half_open';
      return true;
    }
    return false;
  }

  recordSuccess(key: string): void {
    const s = this.getBreaker(key);
    s.failures = 0;
    s.openedAt = null;
    s.state = 'closed';
  }

  recordFailure(key: string): void {
    const s = this.getBreaker(key);
    s.failures += 1;
    if (s.state === 'half_open' || s.failures >= this.options.failureThreshold) {
      s.state = 'open';
      s.openedAt = Date.now();
    }
  }

  state(key: string): { state: string; failures: number; retryInMs: number } {
    const s = this.getBreaker(key);
    const retryInMs = s.openedAt
      ? Math.max(0, this.options.cooldownMs - (Date.now() - s.openedAt))
      : 0;
    return { state: s.state, failures: s.failures, retryInMs };
  }

  reset(key?: string): void {
    if (key) this.breakers.delete(key);
    else this.breakers.clear();
  }
}

export const circuitBreaker = new CircuitBreaker();

/**
 * v1.6 — operator-facing breaker posture for the three marketplaces.
 * The default breaker key IS the marketplace id (`req.breakerKey ?? req.marketplace`),
 * so the header traffic-light can read state without touching request internals.
 */
export interface MarketplaceBreakerStatus {
  marketplace: 'ozon' | 'wildberries' | 'yandex';
  state: string;
  failures: number;
  retryInMs: number;
}

export function marketplaceBreakerPosture(): MarketplaceBreakerStatus[] {
  const ids: MarketplaceBreakerStatus['marketplace'][] = ['ozon', 'wildberries', 'yandex'];
  return ids.map((marketplace) => {
    const st = circuitBreaker.state(marketplace);
    return { marketplace, ...st };
  });
}

const inMemoryAudit: GatewayAuditEntry[] = [];
const AUDIT_MAX = 200;
export type AuditSink = (entry: GatewayAuditEntry) => void;
const auditSinks: AuditSink[] = [];

export function onGatewayAudit(sink: AuditSink): () => void {
  auditSinks.push(sink);
  return () => {
    const i = auditSinks.indexOf(sink);
    if (i >= 0) auditSinks.splice(i, 1);
  };
}

function recordAudit(entry: GatewayAuditEntry): void {
  inMemoryAudit.push(entry);
  if (inMemoryAudit.length > AUDIT_MAX) inMemoryAudit.shift();
  for (const sink of auditSinks) {
    try {
      sink(entry);
    } catch {
      // a broken sink must never break the gateway
    }
  }
}

export function recentAuditEntries(): GatewayAuditEntry[] {
  return [...inMemoryAudit];
}

/**
 * One-shot secure reachability probe for generic integration endpoints
 * (ERP/OMS/TMS). Enforces HTTPS + SSRF rules, hard timeout, no retries
 * (probes must never hammer a third-party system), and records an audit
 * entry through the shared gateway pipeline.
 */
export async function probeEndpoint(params: {
  url: string;
  method?: 'GET' | 'HEAD';
  headers?: Record<string, string>;
  timeoutMs?: number;
  redact?: string[];
}): Promise<{ ok: boolean; status: number; message: string; durationMs: number }> {
  const startedAt = Date.now();
  try {
    assertHttpsUrl(params.url);
  } catch (e) {
    const message = e instanceof Error ? e.message : 'invalid URL';
    recordAudit({
      ts: new Date().toISOString(),
      marketplace: 'ozon', // generic endpoints share the audit pipeline
      method: 'PROBE',
      path: safePath(params.url),
      ok: false,
      durationMs: Date.now() - startedAt,
      attempt: 1,
      outcome: 'client_error',
    });
    return { ok: false, status: 0, message, durationMs: Date.now() - startedAt };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? 10_000);
  try {
    const resp = await fetch(params.url, {
      method: params.method ?? 'GET',
      headers: params.headers,
      signal: controller.signal,
    });
    const durationMs = Date.now() - startedAt;
    const message = resp.ok
      ? `Endpoint reachable (HTTP ${resp.status})`
      : `Endpoint responded HTTP ${resp.status}${resp.status === 401 || resp.status === 403 ? ' — credential rejected' : ''}`;
    recordAudit({
      ts: new Date().toISOString(),
      marketplace: 'ozon',
      method: 'PROBE',
      path: new URL(params.url).pathname,
      httpStatus: resp.status,
      ok: resp.ok,
      durationMs,
      attempt: 1,
      outcome: classifyStatus(resp.status),
    });
    return { ok: resp.ok, status: resp.status, message: redactSecrets(message, params.redact ?? []), durationMs };
  } catch (e) {
    const durationMs = Date.now() - startedAt;
    const raw = e instanceof Error ? e.message : 'probe failed';
    const aborted = raw.toLowerCase().includes('abort');
    recordAudit({
      ts: new Date().toISOString(),
      marketplace: 'ozon',
      method: 'PROBE',
      path: safePath(params.url),
      ok: false,
      durationMs,
      attempt: 1,
      outcome: aborted ? 'timeout' : 'network',
    });
    return {
      ok: false,
      status: 0,
      message: redactSecrets(aborted ? 'Probe timed out' : `Network error: ${raw}`, params.redact ?? []),
      durationMs,
    };
  } finally {
    clearTimeout(timer);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function classifyStatus(status: number): GatewayAuditEntry['outcome'] {
  if (status === 401 || status === 403) return 'auth_failed';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'server_error';
  if (status >= 400) return 'client_error';
  return 'ok';
}

export function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function backoffDelay(attempt: number, retryAfterHeader: string | null): number {
  if (retryAfterHeader) {
    const seconds = parseInt(retryAfterHeader, 10);
    if (!Number.isNaN(seconds) && seconds >= 0 && seconds <= 120) {
      return seconds * 1000 + Math.floor(Math.random() * 250);
    }
  }
  const exp = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** (attempt - 1));
  // full jitter
  return Math.floor(Math.random() * exp);
}

/** Enforce HTTPS for every marketplace endpoint (SSRF / downgrade guard). */
export function assertHttpsUrl(raw: string): void {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`MARKETPLACE_BAD_URL: "${raw}" is not a valid URL.`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`MARKETPLACE_INSECURE_URL: marketplace endpoints must be HTTPS (${raw}).`);
  }
  const host = parsed.hostname;
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host.endsWith('.local') ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host === '0.0.0.0'
  ) {
    throw new Error(`MARKETPLACE_SSRF_BLOCKED: private/internal host "${host}" is not a marketplace endpoint.`);
  }
}

/** Execute one gateway request with all reliability + audit layers. */
export async function gatewayRequest<T = unknown>(req: GatewayRequest): Promise<GatewayResponse<T>> {
  assertHttpsUrl(req.url);
  const breakerKey = req.breakerKey ?? req.marketplace;
  const maxAttempts = req.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const timeoutMs = req.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const redactList = [...(req.redact ?? [])];
  const startedAt = Date.now();
  let attempts = 0;
  let lastOutcome: GatewayAuditEntry['outcome'] = 'network';

  while (attempts < maxAttempts) {
    attempts += 1;

    // 1. circuit breaker
    if (!circuitBreaker.canPass(breakerKey)) {
      const st = circuitBreaker.state(breakerKey);
      const message = `Circuit breaker open for ${breakerKey}; retry in ${Math.round(st.retryInMs / 1000)}s.`;
      recordAudit({
        ts: new Date().toISOString(),
        marketplace: req.marketplace,
        method: req.method,
        path: new URL(req.url).pathname,
        ok: false,
        durationMs: Date.now() - startedAt,
        attempt: attempts,
        outcome: 'circuit_open',
      });
      return { ok: false, status: 0, data: null, error: message, outcome: 'circuit_open', attempts, durationMs: Date.now() - startedAt };
    }

    // 2. rate limit
    const rl = rateLimiter.tryAcquire(req.marketplace);
    if (!rl.granted) {
      await sleep(rl.waitMs);
    }

    // 3. attempt with hard timeout
    const attemptStart = Date.now();
    let attemptDurationMs = 0;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let resp: Response;
      try {
        resp = await fetch(req.url, {
          method: req.method,
          headers: req.headers,
          body: req.body,
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      attemptDurationMs = Date.now() - attemptStart;

      const text = await resp.text();
      let parsed: unknown = null;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = text;
        }
      }

      const outcome = classifyStatus(resp.status);
      lastOutcome = outcome;
      recordAudit({
        ts: new Date().toISOString(),
        marketplace: req.marketplace,
        method: req.method,
        path: new URL(req.url).pathname,
        httpStatus: resp.status,
        ok: resp.ok,
        durationMs: attemptDurationMs,
        attempt: attempts,
        outcome,
      });

      if (resp.ok) {
        circuitBreaker.recordSuccess(breakerKey);
        return { ok: true, status: resp.status, data: parsed as T, outcome: 'ok', attempts, durationMs: Date.now() - startedAt };
      }

      const errBody = typeof parsed === 'string' ? parsed.slice(0, 200) : JSON.stringify(parsed).slice(0, 300);
      if (!isRetryableStatus(resp.status) || attempts >= maxAttempts) {
        if (resp.status >= 500 || resp.status === 429) circuitBreaker.recordFailure(breakerKey);
        return {
          ok: false,
          status: resp.status,
          data: parsed as T,
          error: redactSecrets(`HTTP ${resp.status}: ${errBody}`, redactList),
          outcome,
          attempts,
          durationMs: Date.now() - startedAt,
        };
      }
      // retryable status → backoff and loop
      if (resp.status === 429 || resp.status >= 500) circuitBreaker.recordFailure(breakerKey);
      await sleep(backoffDelay(attempts, resp.headers.get('retry-after')));
      continue;
    } catch (e) {
      attemptDurationMs = Date.now() - attemptStart;
      const rawMessage = e instanceof Error ? e.message : 'network failure';
      const aborted = rawMessage.toLowerCase().includes('abort');
      lastOutcome = aborted ? 'timeout' : 'network';
      circuitBreaker.recordFailure(breakerKey);
      recordAudit({
        ts: new Date().toISOString(),
        marketplace: req.marketplace,
        method: req.method,
        path: safePath(req.url),
        ok: false,
        durationMs: attemptDurationMs,
        attempt: attempts,
        outcome: lastOutcome,
      });
      if (attempts >= maxAttempts) {
        return {
          ok: false,
          status: 0,
          data: null,
          error: redactSecrets(`${aborted ? 'Request timeout' : 'Network error'}: ${rawMessage}`, redactList),
          outcome: lastOutcome,
          attempts,
          durationMs: Date.now() - startedAt,
        };
      }
      await sleep(backoffDelay(attempts, null));
      continue;
    }
  }
  return {
    ok: false,
    status: 0,
    data: null,
    error: 'Unreachable: attempts exhausted',
    outcome: lastOutcome,
    attempts,
    durationMs: Date.now() - startedAt,
  };
}

function safePath(raw: string): string {
  try {
    return new URL(raw).pathname;
  } catch {
    return raw;
  }
}
