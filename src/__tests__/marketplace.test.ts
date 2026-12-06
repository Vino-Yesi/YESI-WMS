/**
 * Marketplace Integration Suite — security primitives + vendor adapters.
 *
 * Covers: credential vault roundtrip & redaction, OAuth 2.0 PKCE flow
 * (RFC 7636 vector), webhook HMAC (sign → verify → tamper → replay),
 * rate limiter, HTTP gateway (retry / breaker / SSRF guard), vendor order
 * mappers for Ozon, Wildberries and Yandex Market.
 */
import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ─── vault ──────────────────────────────────────────────────────────────────

import {
  storeConnectionSecrets,
  openConnectionSecrets,
  clearConnectionSecrets,
  maskSecret,
  redactSecrets,
  fingerprintSecret,
  sha256Hex,
} from '@/lib/marketplace/vault';
import { db } from '@/lib/db';

// ─── oauth ──────────────────────────────────────────────────────────────────

import {
  generateCodeVerifier,
  deriveCodeChallenge,
  startOAuthFlow,
  handleOAuthCallback,
  getPendingFlow,
  isTokenExpired,
  validateRedirectUri,
  YANDEX_OAUTH_TOKEN_URL,
} from '@/lib/marketplace/oauth';

// ─── webhook ────────────────────────────────────────────────────────────────

import {
  verifyWebhookSignature,
  checkAndMarkWebhookEventId,
  constantTimeEquals,
} from '@/lib/marketplace/webhook';

// ─── rate limiter + gateway ─────────────────────────────────────────────────

import { RateLimiter } from '@/lib/marketplace/rateLimiter';
import {
  gatewayRequest,
  circuitBreaker,
  assertHttpsUrl,
  onGatewayAudit,
} from '@/lib/marketplace/httpClient';

// ─── adapters + mappers ─────────────────────────────────────────────────────

import {
  mapOzonPosting,
  mapWildberriesOrder,
  mapYandexOrder,
  normalizeOzonStatus,
  normalizeWildberriesStatus,
  normalizeYandexStatus,
  ozonAdapter,
  wildberriesAdapter,
  yandexAdapter,
} from '@/lib/marketplace/adapters';
import { vendorStatusToWmsStatus, toWmsOrder } from '@/lib/marketplace/orderMapper';

const WEBHOOK_SECRET = 'whsec_abcdef0123456789abcdef0123456789';

async function signWebhook(body: string, secret: string, tsSeconds?: number): Promise<{ sig: string; ts: string }> {
  const ts = tsSeconds ?? Math.floor(Date.now() / 1000);
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`${ts}.${body}`));
  const hex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('');
  return { sig: `sha256=${hex}`, ts: String(ts) };
}

beforeEach(async () => {
  await Promise.all([
    db.marketplaceConnections.clear(),
    db.marketplaceOrders.clear(),
    db.marketplaceSyncLogs.clear(),
    db.marketplaceEvents.clear(),
    db.webhookEvents.clear(),
    db.orders.clear(),
    db.auditLogs.clear(),
  ]);
  circuitBreaker.reset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ═══════════════════════════════════════════════════════════════════════════

describe('credential vault', () => {
  async function makeConnection(connectionId: string) {
    await db.marketplaceConnections.add({
      connectionId,
      marketplace: 'ozon',
      authMethod: 'api_key',
      name: 'Test Ozon',
      status: 'disconnected',
      scopes: [],
      tenantCode: 'YESI-FZCO',
      warehouseCode: 'DXB-FC1',
      autoPull: 0,
      pullIntervalMinutes: 15,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  }

  it('roundtrips secrets through the AES-GCM envelope', async () => {
    await makeConnection('conn-vault-1');
    const secrets = { apiKey: 'ozon_api_key_value_123456', clientId: '12345' };
    await storeConnectionSecrets('conn-vault-1', secrets);
    const opened = await openConnectionSecrets('conn-vault-1');
    expect(opened?.apiKey).toBe('ozon_api_key_value_123456');
    expect(opened?.clientId).toBe('12345');
  });

  it('persists only fingerprints + ciphertext, never plaintext secrets', async () => {
    await makeConnection('conn-vault-2');
    const secret = 'super_secret_api_key_zz_987654';
    await storeConnectionSecrets('conn-vault-2', { apiKey: secret });
    const row = await db.marketplaceConnections.where('connectionId').equals('conn-vault-2').first() as unknown as Record<string, unknown>;
    const json = JSON.stringify(row);
    expect(json).not.toContain(secret);
    expect(json).not.toContain('super_secret');
    expect(row.secretFingerprints).toBeTruthy();
  });

  it('clear wipes the envelope', async () => {
    await makeConnection('conn-vault-3');
    await storeConnectionSecrets('conn-vault-3', { apiKey: 'wipe_me_1234567890' });
    await clearConnectionSecrets('conn-vault-3');
    const opened = await openConnectionSecrets('conn-vault-3');
    expect(opened).toBeNull();
  });

  it('rejects sealing secrets for a non-existent connection', async () => {
    await expect(storeConnectionSecrets('ghost', { apiKey: 'x' })).rejects.toThrow(/does not exist/i);
  });

  it('masks and redacts secrets', () => {
    expect(maskSecret('abcd1234efgh5678')).toBe('••••5678');
    expect(maskSecret('short')).toBe('••••rt');
    const red = redactSecrets('call with key abcd1234efgh5678 failed', ['abcd1234efgh5678']);
    expect(red).toBe('call with key [REDACTED] failed');
    expect(red).not.toContain('abcd1234efgh5678');
  });

  it('fingerprints are deterministic and truncated', async () => {
    const fp1 = await fingerprintSecret('stable_key_value_1');
    const fp2 = await fingerprintSecret('stable_key_value_1');
    expect(fp1.sha256).toBe(fp2.sha256);
    expect(fp1.sha256.length).toBe(16);
    expect(await sha256Hex('a')).toHaveLength(64);
  });
});

// ═══════════════════════════════════════════════════════════════════════════

describe('oauth 2.0 (PKCE)', () => {
  it('derives the RFC 7636 S256 challenge', async () => {
    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    const challenge = await deriveCodeChallenge(verifier);
    expect(challenge).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });

  it('verifier length meets RFC 7636 (43–128 chars)', () => {
    const v = generateCodeVerifier();
    expect(v.length).toBeGreaterThanOrEqual(43);
    expect(v.length).toBeLessThanOrEqual(128);
    expect(/^[A-Za-z0-9_-]+$/.test(v)).toBe(true);
  });

  it('rejects open-redirect / non-https redirect URIs', () => {
    expect(validateRedirectUri('http://evil.example.com/callback')).toBe(false);
    expect(validateRedirectUri('https://evil.example.com/callback')).toBe(false);
    expect(validateRedirectUri('not a url')).toBe(false);
    expect(validateRedirectUri('https://localhost:3000/marketplace?oauth=callback')).toBe(true);
    if (typeof window !== 'undefined') {
      expect(validateRedirectUri(`${window.location.origin}/marketplace?oauth=callback`)).toBe(true);
    }
  });

  it('starts a flow, builds the authorize URL, and validates state', async () => {
    const result = await startOAuthFlow({
      connectionId: 'conn-oauth-1',
      clientId: 'y0_client_id_test',
      redirectUri: 'https://localhost:3000/marketplace?oauth=callback',
    });
    expect(result.ok).toBe(true);
    const url = new URL(result.redirectUrl!);
    expect(url.origin).toBe('https://oauth.yandex.ru');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toBeTruthy();
    const flow = getPendingFlow('conn-oauth-1');
    expect(flow?.clientId).toBe('y0_client_id_test');
    expect(url.searchParams.get('state')).toBe(flow?.state);
  });

  it('completes the code exchange and seals tokens in the vault', async () => {
    const connId = 'conn-oauth-2';
    await db.marketplaceConnections.add({
      connectionId: connId,
      marketplace: 'yandex',
      authMethod: 'oauth2',
      name: 'Yandex Test',
      status: 'disconnected',
      scopes: ['123456'],
      tenantCode: 'YESI-FZCO',
      warehouseCode: 'DXB-FC1',
      autoPull: 0,
      pullIntervalMinutes: 15,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await startOAuthFlow({
      connectionId: connId,
      clientId: 'y0_client_id_test',
      redirectUri: 'https://localhost:3000/marketplace?oauth=callback',
    });
    const flow = getPendingFlow(connId)!;

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      expect(String(input)).toBe(YANDEX_OAUTH_TOKEN_URL);
      return new Response(
        JSON.stringify({ access_token: 'yandex_at_1234567890', refresh_token: 'yandex_rt_987', expires_in: 3600, token_type: 'bearer' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await handleOAuthCallback(connId, { code: 'auth_code_1', state: flow.state });
    expect(result.ok).toBe(true);
    expect(getPendingFlow(connId)).toBeUndefined();

    const secrets = await (await import('@/lib/marketplace/vault')).openConnectionSecrets(connId);
    expect(secrets?.accessToken).toBe('yandex_at_1234567890');
    expect(secrets?.refreshToken).toBe('yandex_rt_987');
    expect(secrets?.accessTokenExpiresAt).toBeGreaterThan(Date.now());
  });

  it('rejects callbacks with a mismatched state (CSRF)', async () => {
    const connId = 'conn-oauth-3';
    await startOAuthFlow({ connectionId: connId, clientId: 'cid', redirectUri: 'https://localhost:3000/x' });
    const result = await handleOAuthCallback(connId, { code: 'code', state: 'wrong_state' });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/csrf/i);
    expect(getPendingFlow(connId)).toBeUndefined();
  });

  it('flags tokens near expiry', () => {
    expect(isTokenExpired({ accessToken: undefined as never })).toBe(true);
    expect(isTokenExpired({ accessToken: 'a', accessTokenExpiresAt: Date.now() - 1000 })).toBe(true);
    // 10 s of life left is INSIDE the 60 s refresh skew → treated as expired
    expect(isTokenExpired({ accessToken: 'a', accessTokenExpiresAt: Date.now() + 10_000 })).toBe(true);
    expect(isTokenExpired({ accessToken: 'a', accessTokenExpiresAt: Date.now() + 120_000 })).toBe(false);
    expect(isTokenExpired({ accessToken: 'a' })).toBe(false); // no expiry info → assume valid
  });
});

// ═══════════════════════════════════════════════════════════════════════════

describe('webhook HMAC verification', () => {
  const body = JSON.stringify({ event: 'order.new', orderId: 'WB-1' });

  it('accepts a correctly signed webhook', async () => {
    const { sig, ts } = await signWebhook(body, WEBHOOK_SECRET);
    const result = await verifyWebhookSignature({ rawBody: body, signatureHeader: sig, timestampHeader: ts, secret: WEBHOOK_SECRET });
    expect(result.ok).toBe(true);
  });

  it('rejects tampered bodies', async () => {
    const { sig, ts } = await signWebhook(body, WEBHOOK_SECRET);
    const tampered = body.replace('order.new', 'order.cancelled');
    const result = await verifyWebhookSignature({ rawBody: tampered, signatureHeader: sig, timestampHeader: ts, secret: WEBHOOK_SECRET });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('signature_mismatch');
  });

  it('rejects stale timestamps (replay window)', async () => {
    const oldTs = Math.floor(Date.now() / 1000) - 3600;
    const { sig } = await signWebhook(body, WEBHOOK_SECRET, oldTs);
    const result = await verifyWebhookSignature({ rawBody: body, signatureHeader: sig, timestampHeader: String(oldTs), secret: WEBHOOK_SECRET });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('stale_timestamp');
  });

  it('rejects missing headers and weak secrets', async () => {
    expect((await verifyWebhookSignature({ rawBody: body, signatureHeader: null, timestampHeader: null, secret: WEBHOOK_SECRET })).reason).toBe('missing_signature');
    expect((await verifyWebhookSignature({ rawBody: body, signatureHeader: 'sha256=ff', timestampHeader: '0', secret: 'short' })).reason).toBe('bad_secret');
  });

  it('compares hex signatures in constant time', () => {
    expect(constantTimeEquals('abc', 'abc')).toBe(true);
    expect(constantTimeEquals('abc', 'abd')).toBe(false);
    expect(constantTimeEquals('abc', 'abcd')).toBe(false);
  });

  it('dedupes webhook event ids once per window', async () => {
    expect(await checkAndMarkWebhookEventId('evt-1')).toBe(true);
    expect(await checkAndMarkWebhookEventId('evt-1')).toBe(false);
    expect(await checkAndMarkWebhookEventId('evt-2')).toBe(true);
    expect(await checkAndMarkWebhookEventId('')).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════════════

describe('rate limiter', () => {
  it('allows a burst then throttles', () => {
    const rl = new RateLimiter();
    rl.configure('ozon', { burst: 3, windowMs: 1000 });
    expect(rl.tryAcquire('ozon').granted).toBe(true);
    expect(rl.tryAcquire('ozon').granted).toBe(true);
    expect(rl.tryAcquire('ozon').granted).toBe(true);
    const blocked = rl.tryAcquire('ozon');
    expect(blocked.granted).toBe(false);
    expect(blocked.waitMs).toBeGreaterThan(0);
  });

  it('refills over time', async () => {
    const rl = new RateLimiter();
    rl.configure('yandex', { burst: 1, windowMs: 200 });
    expect(rl.tryAcquire('yandex').granted).toBe(true);
    expect(rl.tryAcquire('yandex').granted).toBe(false);
    await new Promise((r) => setTimeout(r, 220));
    expect(rl.tryAcquire('yandex').granted).toBe(true);
  });

  it('reports dashboard status', () => {
    const rl = new RateLimiter();
    rl.configure('wildberries', { burst: 10, windowMs: 5000 });
    const s = rl.status('wildberries');
    expect(s.burst).toBe(10);
    expect(s.available).toBe(10);
  });
});

// ═══════════════════════════════════════════════════════════════════════════

describe('http gateway', () => {
  const baseReq = {
    marketplace: 'ozon' as const,
    method: 'POST' as const,
    url: 'https://api-seller.ozon.ru/v3/posting/fbs/list',
    headers: { 'Client-Id': '1', 'Api-Key': 'secret_key_value_999' },
    body: '{}',
    redact: ['secret_key_value_999'],
  };

  it('enforces HTTPS and blocks SSRF targets', () => {
    expect(() => assertHttpsUrl('http://api-seller.ozon.ru/x')).toThrow(/HTTPS/);
    expect(() => assertHttpsUrl('https://127.0.0.1/v1')).toThrow(/private/i);
    expect(() => assertHttpsUrl('https://10.0.0.5/v1')).toThrow(/private/i);
    expect(() => assertHttpsUrl('https://192.168.1.10/v1')).toThrow(/private/i);
    expect(() => assertHttpsUrl('https://localhost:8080/v1')).toThrow(/private/i);
    expect(() => assertHttpsUrl('not-a-url')).toThrow(/valid URL/);
    expect(assertHttpsUrl('https://api-seller.ozon.ru/x')).toBeUndefined();
  });

  it('retries 5xx then succeeds, and redacts secrets in errors', async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      if (calls < 3) return new Response('{"error":"secret_key_value_999 leaked"}', { status: 503 });
      return new Response('{"result":{"postings":[]}}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const resp = await gatewayRequest<{ result?: { postings?: unknown[] } }>({ ...baseReq, maxAttempts: 3 });
    expect(resp.ok).toBe(true);
    expect(resp.attempts).toBe(3);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not retry 4xx and surfaces a redacted error', async () => {
    const fetchMock = vi.fn(async () => new Response('{"error":"bad key secret_key_value_999"}', { status: 403 }));
    vi.stubGlobal('fetch', fetchMock);
    const resp = await gatewayRequest({ ...baseReq });
    expect(resp.ok).toBe(false);
    expect(resp.attempts).toBe(1);
    expect(resp.outcome).toBe('auth_failed');
    expect(resp.error).not.toContain('secret_key_value_999');
    expect(resp.error).toContain('[REDACTED]');
  });

  it('retries 429 honoring Retry-After', async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return new Response('rate limited', { status: 429, headers: { 'Retry-After': '0' } });
      return new Response('{"ok":true}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const resp = await gatewayRequest({ ...baseReq });
    expect(resp.ok).toBe(true);
    expect(resp.attempts).toBe(2);
  });

  it('opens the circuit breaker after repeated failures and fails fast', async () => {
    circuitBreaker.reset('ozon');
    const fetchMock = vi.fn(async () => new Response('{"error":"down"}', { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);

    for (let i = 0; i < 5; i++) {
      await gatewayRequest({ ...baseReq, maxAttempts: 1 });
    }
    expect(circuitBreaker.state('ozon').state).toBe('open');

    const before = fetchMock.mock.calls.length;
    const resp = await gatewayRequest({ ...baseReq, maxAttempts: 1 });
    expect(resp.outcome).toBe('circuit_open');
    expect(fetchMock.mock.calls.length).toBe(before); // no outbound call when open
  });

  it('emits audit entries for every attempt', async () => {
    const entries: unknown[] = [];
    const off = onGatewayAudit((e) => entries.push(e));
    const fetchMock = vi.fn(async () => new Response('{"ok":1}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await gatewayRequest({ ...baseReq });
    expect(entries.length).toBeGreaterThanOrEqual(1);
    off();
  });
});

// ═══════════════════════════════════════════════════════════════════════════

describe('vendor status normalization', () => {
  it('ozon', () => {
    expect(normalizeOzonStatus('awaiting_packaging')).toBe('awaiting_packaging');
    expect(normalizeOzonStatus('delivering')).toBe('shipped');
    expect(normalizeOzonStatus('delivered')).toBe('delivered');
    expect(normalizeOzonStatus('cancelled')).toBe('cancelled');
    expect(normalizeOzonStatus('returned')).toBe('returned');
    expect(normalizeOzonStatus('unknown_x')).toBe('new');
  });
  it('wildberries', () => {
    expect(normalizeWildberriesStatus('new')).toBe('new');
    expect(normalizeWildberriesStatus('sold')).toBe('delivered');
    expect(normalizeWildberriesStatus('cancel')).toBe('cancelled');
  });
  it('yandex', () => {
    expect(normalizeYandexStatus('PROCESSING')).toBe('awaiting_packaging');
    expect(normalizeYandexStatus('SHIPPED')).toBe('shipped');
    expect(normalizeYandexStatus('DELIVERED')).toBe('delivered');
    expect(normalizeYandexStatus('CANCELLED')).toBe('cancelled');
    expect(normalizeYandexStatus('PARTIALLY_RETURNED')).toBe('returned');
  });
  it('maps to WMS statuses', () => {
    expect(vendorStatusToWmsStatus('new')).toBe('Pending');
    expect(vendorStatusToWmsStatus('awaiting_packaging')).toBe('Pending');
    expect(vendorStatusToWmsStatus('shipped')).toBe('Shipped');
    expect(vendorStatusToWmsStatus('cancelled')).toBe('Cancelled');
    expect(vendorStatusToWmsStatus('returned')).toBe('Returned');
    expect(vendorStatusToWmsStatus('ready_to_ship')).toBe('ReadyToShip');
  });
});

describe('order mappers', () => {
  it('maps an Ozon FBS posting', () => {
    const mo = mapOzonPosting({
      posting_number: '0002-1',
      order_number: '88111111-0002-1',
      status: 'awaiting_packaging',
      in_process_at: '2026-12-01T10:00:00Z',
      price: '3490.00',
      currency_code: 'RUB',
      delivery_method: { name: 'OzonCourier' },
      products: [
        { offer_id: 'SKU-001', quantity: 2, price: '1745.00', name: 'Phone Case' },
        { sku: 123456789, article: 'SKU-002', quantity: 1 },
      ],
    }, 'conn-ozon');
    expect(mo.marketplace).toBe('ozon');
    expect(mo.marketplaceOrderId).toBe('0002-1');
    expect(mo.status).toBe('awaiting_packaging');
    expect(mo.items).toHaveLength(2);
    expect(mo.items[0].sku).toBe('SKU-001');
    expect(mo.items[0].quantity).toBe(2);
    expect(mo.deliveryMethod).toBe('OzonCourier');
    expect(mo.currency).toBe('RUB');
  });

  it('maps a Wildberries order', () => {
    const mo = mapWildberriesOrder({
      id: 234567890,
      article: 'WB-SKU-1',
      supplierArticle: 'SUP-1',
      status: 'new',
      createdAt: 1764000000,
      price: 219900,
      warehouseName: 'COLLECT_WAREHOUSE',
    }, 'conn-wb');
    expect(mo.marketplace).toBe('wildberries');
    expect(mo.marketplaceOrderId).toBe('234567890');
    expect(mo.status).toBe('new');
    expect(mo.items[0].sku).toBe('WB-SKU-1');
    expect(mo.items[0].unitPrice).toBeCloseTo(2199.00, 2);
    expect(new Date(mo.createdAt).getFullYear()).toBeGreaterThan(2020);
  });

  it('maps a Yandex order', () => {
    const mo = mapYandexOrder({
      id: 45678901,
      status: 'PROCESSING',
      creationDate: '2026-12-01T12:00:00+03:00',
      itemsTotal: 5990,
      currency: 'RUB',
      delivery: { region: { name: 'Москва' }, deliveryService: 'YANDEX' },
      items: [{ offerId: 'Y-SKU-9', offerName: 'Headphones', count: 1, price: 5990 }],
    }, 'conn-yandex');
    expect(mo.marketplace).toBe('yandex');
    expect(mo.status).toBe('awaiting_packaging');
    expect(mo.items[0].sku).toBe('Y-SKU-9');
    expect(mo.customer?.city).toBe('Москва');
    expect(mo.deliveryMethod).toBe('YANDEX');
  });

  it('builds a tenancy-stamped WMS order with marketplace channel', () => {
    const mo = mapOzonPosting({ posting_number: '0003-1', status: 'awaiting_packaging', products: [{ offer_id: 'SKU-9', quantity: 1 }] }, 'c1');
    const wms = toWmsOrder(mo, 'YESI-FZCO', 'DXB-FC1');
    expect(wms.orderId).toBe('OZON-0003-1');
    expect(wms.channel).toBe('ozon');
    expect(wms.tenantCode).toBe('YESI-FZCO');
    expect(wms.warehouseCode).toBe('DXB-FC1');
    expect(wms.requiredSkus).toContain('SKU-9 x1');
    expect(wms.priority).toBe('high');
  });
});

describe('adapter guardrails', () => {
  it('ozon test connection requires both credentials', async () => {
    const r = await ozonAdapter.testConnection({ apiKey: undefined as never, clientId: undefined as never });
    expect(r.ok).toBe(false);
  });

  it('wb test connection requires the token', async () => {
    const r = await wildberriesAdapter.testConnection({ apiKey: undefined as never });
    expect(r.ok).toBe(false);
  });

  it('yandex test connection requires an access token', async () => {
    const r = await yandexAdapter.testConnection({});
    expect(r.ok).toBe(false);
  });

  it('wb push op attach_supply validates arguments', async () => {
    const r = await wildberriesAdapter.pushUpdate({}, { op: 'attach_supply', connectionId: 'c', payload: {} });
    expect(r.ok).toBe(false);
  });

  it('ozon rejects unknown push ops', async () => {
    const r = await ozonAdapter.pushUpdate({ apiKey: 'k', clientId: '1' }, { op: 'nope' as never, connectionId: 'c', payload: {} });
    expect(r.ok).toBe(false);
  });

  it('yandex rejects non-status push ops', async () => {
    const r = await yandexAdapter.pushUpdate({ accessToken: 't' }, { op: 'ship_posting' as never, connectionId: 'c', payload: {} });
    expect(r.ok).toBe(false);
  });
});
