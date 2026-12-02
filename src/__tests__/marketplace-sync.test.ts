/**
 * Marketplace Sync Engine — end-to-end flow against fake-indexeddb.
 *
 * Pull: stubbed Ozon FBS list → normalized → WMS orders (idempotent re-pull)
 * Push: queue → drain (stubbed ship endpoint) → done, dedupe by idempotency key
 * Lifecycle hook: WMS order → Packed enqueues a vendor ship push.
 */
import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { db } from '@/lib/db';
import {
  pullMarketplaceOrders,
  queuePushEvent,
  drainMarketplaceEvents,
  fetchMarketplaceOrder,
  onWmsOrderStatusChange,
  testMarketplaceConnection,
} from '@/lib/marketplace/syncEngine';
import { storeConnectionSecrets } from '@/lib/marketplace/vault';
import { circuitBreaker } from '@/lib/marketplace/httpClient';

const OZON_FBS_RESPONSE = {
  result: {
    postings: [
      {
        posting_number: '47201354-0001-1',
        order_number: '88111111-0001-1',
        status: 'awaiting_packaging',
        in_process_at: '2026-12-01T09:00:00Z',
        delivery_method: { name: 'OzonCourier' },
        products: [
          { offer_id: 'YESI-CASE-01', quantity: 2, price: '1745.00', name: 'Phone Case' },
        ],
      },
      {
        posting_number: '47201354-0002-1',
        status: 'delivering',
        in_process_at: '2026-12-01T10:30:00Z',
        products: [{ offer_id: 'YESI-CASE-02', quantity: 1 }],
      },
    ],
    last_id: 42,
  },
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

beforeEach(async () => {
  circuitBreaker.reset();
  await Promise.all([
    db.marketplaceConnections.clear(),
    db.marketplaceOrders.clear(),
    db.marketplaceSyncLogs.clear(),
    db.marketplaceEvents.clear(),
    db.orders.clear(),
    db.auditLogs.clear(),
    db.inventory.clear(),
  ]);
  await db.marketplaceConnections.add({
    connectionId: 'conn-ozon-e2e',
    marketplace: 'ozon',
    authMethod: 'api_key',
    name: 'Ozon DXB',
    status: 'disconnected',
    clientIdentifier: '1002003',
    scopes: [],
    tenantCode: 'YESI-FZCO',
    warehouseCode: 'DXB-FC1',
    autoPull: 0,
    pullIntervalMinutes: 15,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  await storeConnectionSecrets('conn-ozon-e2e', { apiKey: 'ozon_key_for_e2e_12345', clientId: '1002003' });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('sync engine — pull', () => {
  it('pulls FBS postings and creates WMS orders with tenancy stamps', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      expect(url).toContain('api-seller.ozon.ru/v3/posting/fbs/list');
      return jsonResponse(OZON_FBS_RESPONSE);
    });
    vi.stubGlobal('fetch', fetchMock);

    const outcome = await pullMarketplaceOrders('conn-ozon-e2e', 'operator-a');
    expect(outcome.errors).toHaveLength(0);
    expect(outcome.pulled).toBe(2);
    expect(outcome.imported).toBe(2);

    const orders = await db.orders.toArray();
    expect(orders).toHaveLength(2);
    const o1 = orders.find((o) => o.orderId === 'OZON-47201354-0001-1');
    expect(o1).toBeTruthy();
    expect(o1?.status).toBe('Pending');
    expect(o1?.channel).toBe('ozon');
    expect(o1?.tenantCode).toBe('YESI-FZCO');
    expect(o1?.warehouseCode).toBe('DXB-FC1');
    expect(o1?.requiredSkus).toContain('YESI-CASE-01 x2');
    expect(o1?.priority).toBe('high');

    // connection metadata advanced
    const conn = await db.marketplaceConnections.where('connectionId').equals('conn-ozon-e2e').first();
    expect(conn?.status).toBe('connected');
    expect(conn?.lastSync).toBeTruthy();

    // sync log recorded
    const logs = await db.marketplaceSyncLogs.toArray();
    expect(logs.some((l) => l.direction === 'pull' && l.status === 'success')).toBe(true);
  });

  it('re-pulling is idempotent (updates, never duplicates)', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(OZON_FBS_RESPONSE));
    vi.stubGlobal('fetch', fetchMock);

    await pullMarketplaceOrders('conn-ozon-e2e', 'operator-a');
    // simulate a local workflow status that must NOT be downgraded by vendor pull
    const packed = await db.orders.where('orderId').equals('OZON-47201354-0001-1').first();
    await db.orders.update(packed!.id!, { status: 'Packed' });

    const outcome2 = await pullMarketplaceOrders('conn-ozon-e2e', 'operator-a');
    expect(outcome2.pulled).toBe(2);
    expect(outcome2.imported).toBe(0);
    expect(outcome2.updated).toBe(2);

    const orders = await db.orders.toArray();
    expect(orders).toHaveLength(2);
    const o1 = orders.find((o) => o.orderId === 'OZON-47201354-0001-1');
    expect(o1?.status).toBe('Packed'); // local flow status preserved
  });

  it('records vendor errors on the connection and in the log', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ error: { code: 'ACCESS_DENIED', message: 'bad key' } }, 403));
    vi.stubGlobal('fetch', fetchMock);
    const outcome = await pullMarketplaceOrders('conn-ozon-e2e', 'operator-a');
    expect(outcome.errors.length).toBeGreaterThan(0);
    const conn = await db.marketplaceConnections.where('connectionId').equals('conn-ozon-e2e').first();
    expect(conn?.status).toBe('error');
    const logs = await db.marketplaceSyncLogs.toArray();
    expect(logs.some((l) => l.direction === 'pull' && l.status === 'error')).toBe(true);
  });
});

describe('sync engine — test connection', () => {
  it('reports healthy for a valid key and error for a bad one', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ result: [{ warehouse_id: 1 }] })));
    const ok = await testMarketplaceConnection('conn-ozon-e2e');
    expect(ok.ok).toBe(true);

    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: 'FORBIDDEN' }, 403)));
    const bad = await testMarketplaceConnection('conn-ozon-e2e');
    expect(bad.ok).toBe(false);
  });
});

describe('sync engine — push queue', () => {
  it('queues ship ops with idempotency keys (no duplicate events)', async () => {
    const first = await queuePushEvent('conn-ozon-e2e', 'ozon', 'ship_posting', { posting_number: '47201354-0001-1', products: [] });
    expect(first.queued).toBe(true);
    const second = await queuePushEvent('conn-ozon-e2e', 'ozon', 'ship_posting', { posting_number: '47201354-0001-1', products: [] });
    expect(second.queued).toBe(false);
    const events = await db.marketplaceEvents.toArray();
    expect(events).toHaveLength(1);
    expect(events[0].idempotencyKey).toContain('ship_posting');
  });

  it('drains the queue through the vendor API and marks events done', async () => {
    await queuePushEvent('conn-ozon-e2e', 'ozon', 'ship_posting', { posting_number: '47201354-0001-1', products: [{ sku: 123, quantity: 1 }] });
    const calls: Array<{ url: string; body: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), body: String(init?.body ?? '') });
      return jsonResponse({ result: true });
    }));

    const result = await drainMarketplaceEvents('conn-ozon-e2e', 'operator-a');
    expect(result.pushed).toBe(1);
    expect(calls[0].url).toContain('/v4/posting/fbs/ship');
    expect(calls[0].body).toContain('47201354-0001-1');

    const events = await db.marketplaceEvents.toArray();
    expect(events[0].status).toBe('done');
    // `attempts` counts FAILED attempts only — a first-try success stays 0
    expect(events[0].attempts).toBe(0);
  });

  it('retries failed pushes with backoff and dead-letters after 5 attempts', async () => {
    await queuePushEvent('conn-ozon-e2e', 'ozon', 'ship_posting', { posting_number: '47201354-0009-9', products: [] });
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: 'posting not ready' }, 400)));

    for (let i = 0; i < 5; i++) {
      await drainMarketplaceEvents('conn-ozon-e2e', 'operator-a');
    }
    const events = await db.marketplaceEvents.toArray();
    expect(events[0].status).toBe('dead');
    expect(events[0].attempts).toBe(5);
  });
});

describe('sync engine — lifecycle hook', () => {
  it('WMS Packed → enqueues Ozon ship + drains', async () => {
    // the hook only fires for connected connections
    const row = await db.marketplaceConnections.where('connectionId').equals('conn-ozon-e2e').first();
    await db.marketplaceConnections.update(row!.id!, { status: 'connected' });
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ result: true })));
    const order = {
      orderId: 'OZON-47201354-0005-5',
      status: 'Packed' as const,
      requiredSkus: 'YESI-CASE-01 x1',
      priority: 'high' as const,
      channel: 'ozon',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tenantCode: 'YESI-FZCO',
      warehouseCode: 'DXB-FC1',
    };
    await onWmsOrderStatusChange(order, 'operator-a');
    const events = await db.marketplaceEvents.toArray();
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events[0].op).toBe('ship_posting');
    expect(JSON.stringify(events[0].payload)).toContain('47201354-0005-5');
  });

  it('ignores non-marketplace channels', async () => {
    const order = {
      orderId: 'DIRECT-123',
      status: 'Packed' as const,
      requiredSkus: 'SKU x1',
      priority: 'normal' as const,
      channel: 'direct',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await onWmsOrderStatusChange(order, 'operator-a');
    const events = await db.marketplaceEvents.toArray();
    expect(events).toHaveLength(0);
  });
});

describe('sync engine — fetch single', () => {
  it('fetches one posting and imports it', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      expect(String(input)).toContain('/v3/posting/fbs/get');
      return jsonResponse({
        result: {
          posting_number: '47201354-0007-7',
          status: 'awaiting_packaging',
          products: [{ offer_id: 'YESI-CASE-03', quantity: 1 }],
        },
      });
    }));
    const result = await fetchMarketplaceOrder('conn-ozon-e2e', '47201354-0007-7', 'operator-a');
    expect(result.ok).toBe(true);
    const orders = await db.orders.toArray();
    expect(orders.some((o) => o.orderId === 'OZON-47201354-0007-7')).toBe(true);
  });
});
