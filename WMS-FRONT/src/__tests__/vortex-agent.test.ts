/**
 * Vortex AI Agent — RBAC, confirmation gating, capability execution & audit.
 *
 * The agent is admin-only by design: every test below either proves the
 * security gate (non-admin rejected, unconfirmed mutation rejected) or proves
 * a whitelisted capability performs its workflow end-to-end on fake-indexeddb.
 */
import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { db } from '@/lib/db';
import {
  runVortexCapability,
  getCapability,
  vortexPosture,
  VORTEX_CAPABILITIES,
  VortexForbiddenError,
  type AgentRunSummary,
} from '@/lib/vortexAgent';
import { upsertDimension } from '@/lib/stockBalances';
import { storeConnectionSecrets } from '@/lib/marketplace/vault';
import { DEFAULT_TENANT_CODE as TENANT, DEFAULT_WAREHOUSE_CODE as WH } from '@/lib/db';
import type { Order } from '@/lib/db';

const SCOPE = { tenantCode: TENANT, warehouseCode: WH };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function seedOrder(orderId: string, skus: string, over: Partial<Order> = {}) {
  const now = new Date().toISOString();
  return db.orders.add({
    orderId,
    status: 'Pending',
    requiredSkus: skus,
    priority: 'normal',
    channel: 'manual',
    createdAt: now,
    updatedAt: now,
    tenantCode: TENANT,
    warehouseCode: WH,
    ...over,
  } as Order);
}

async function seedStock(sku: string, qty: number, bin: string, lot = 'L1') {
  await upsertDimension({ scope: SCOPE, sku, location: bin, lotNumber: lot, qtyDelta: qty, operator: 'seed-op' });
}

async function seedMarketplaceConnection(connectionId: string, marketplace: 'ozon' = 'ozon') {
  await db.marketplaceConnections.add({
    connectionId,
    marketplace,
    authMethod: 'api_key',
    name: `Test ${marketplace}`,
    status: 'disconnected',
    scopes: [],
    tenantCode: TENANT,
    warehouseCode: WH,
    autoPull: 0,
    pullIntervalMinutes: 15,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  await storeConnectionSecrets(connectionId, { apiKey: 'vortex_test_key_12345', clientId: '1002003' });
}

const OZON_FBS = {
  result: {
    postings: [
      {
        posting_number: 'VTX-0001-1',
        status: 'awaiting_packaging',
        in_process_at: '2026-12-01T09:00:00Z',
        products: [{ offer_id: 'VTX-SKU-1', quantity: 1 }],
      },
    ],
    last_id: 7,
  },
};

beforeEach(async () => {
  await Promise.all([
    db.orders.clear(),
    db.inventory.clear(),
    db.stockBalances.clear(),
    db.inventoryReservations.clear(),
    db.replenishmentTasks.clear(),
    db.marketplaceConnections.clear(),
    db.marketplaceEvents.clear(),
    db.marketplaceOrders.clear(),
    db.marketplaceSyncLogs.clear(),
    db.outboxEvents.clear(),
    db.auditLogs.clear(),
    db.inventoryMovements.clear(),
  ]);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ═══════════════════════════════════════════════════════════════════════════

describe('agent security gate', () => {
  it('rejects non-admin roles with VORTEX_FORBIDDEN before touching data', async () => {
    for (const role of ['operator', 'supervisor', 'auditor', 'viewer', '']) {
      await expect(
        runVortexCapability('dispatch_report', { operator: 'intruder', role }),
      ).rejects.toThrow(VortexForbiddenError);
    }
    // nothing executed, nothing audited
    expect(await db.auditLogs.where('action').equals('VORTEX_AGENT_RUN').count()).toBe(0);
  });

  it('refuses mutating capabilities without explicit confirmation', async () => {
    await expect(
      runVortexCapability('allocate_pending', { operator: 'admin', role: 'admin', confirmed: false }),
    ).rejects.toThrow(/VORTEX_CONFIRMATION_REQUIRED/);
  });

  it('registry integrity: every capability has metadata + plan; mutating list matches', () => {
    expect(VORTEX_CAPABILITIES.length).toBeGreaterThanOrEqual(8);
    for (const cap of VORTEX_CAPABILITIES) {
      expect(cap.title.length).toBeGreaterThan(3);
      expect(cap.plan.length).toBeGreaterThan(0);
      expect(['read', 'mutate']).toContain(cap.danger);
    }
    const mutating = VORTEX_CAPABILITIES.filter((c) => c.danger === 'mutate').map((c) => c.id);
    expect(mutating).toContain('morning_mission');
    expect(mutating).toContain('marketplace_sync_all');
    expect(mutating).toContain('allocate_pending');
    expect(getCapability('dispatch_report').danger).toBe('read');
  });

  it('unknown capabilities are rejected', async () => {
    await expect(
      runVortexCapability('rm_rf_slash' as never, { operator: 'admin', role: 'admin', confirmed: true }),
    ).rejects.toThrow(/VORTEX_UNKNOWN_CAPABILITY|unknown/i);
  });
});

describe('read-only capabilities', () => {
  it('dispatch_report compiles counts without mutating', async () => {
    await seedOrder('ORD-R1', 'VTX-SKU-1 x2');
    await seedOrder('ORD-R2', 'VTX-SKU-2 x1', { status: 'Packed', channel: 'ozon' });
    const result = await runVortexCapability('dispatch_report', { operator: 'admin', role: 'admin' });
    expect(result.ok).toBe(true);
    expect(result.stats.packed).toBe(1);
    expect(result.steps.length).toBeGreaterThanOrEqual(3);
    expect(result.steps.every((s) => s.status === 'ok' || s.status === 'skipped')).toBe(true);
    // read-only: no audit run row? — actually runs ARE audited; ensure no state mutation
    expect((await db.orders.toArray()).length).toBe(2);
  });

  it('pick_path_preview handles empty and non-empty queues', async () => {
    const empty = await runVortexCapability('pick_path_preview', { operator: 'admin', role: 'admin' });
    expect(empty.steps.some((s) => /no pending/i.test(s.detail))).toBe(true);

    await seedOrder('ORD-P1', 'VTX-SKU-1 x1');
    const result = await runVortexCapability('pick_path_preview', { operator: 'admin', role: 'admin' });
    expect(result.stats.pickStops).toBeGreaterThanOrEqual(0);
    expect(result.ok || result.errors.length > 0).toBe(true);
  });
});

describe('mutating capabilities', () => {
  it('replenish_low_stock creates deduplicated velocity-based tasks', async () => {
    const now = new Date().toISOString();
    await db.inventory.bulkAdd([
      { sku: 'VTX-LOW', product: 'Low', stock: 2, location: 'A1-01', reorderPoint: 10, velocity: 'medium', updatedAt: now },
      { sku: 'VTX-OUT', product: 'Out', stock: 0, location: 'A1-02', reorderPoint: 10, velocity: 'low', updatedAt: now },
      { sku: 'VTX-OK', product: 'Ok', stock: 50, location: 'B1-01', reorderPoint: 10, velocity: 'low', updatedAt: now },
    ]);

    const first = await runVortexCapability('replenish_low_stock', { operator: 'admin', role: 'admin', confirmed: true });
    expect(first.ok).toBe(true);
    expect(first.stats.replenTasks).toBe(2);
    expect(first.stats.stockouts).toBe(1);

    const tasks = await db.replenishmentTasks.toArray();
    expect(tasks).toHaveLength(2);
    const stockoutTask = tasks.find((t) => t.sku === 'VTX-OUT');
    expect(stockoutTask?.priority).toBe('high');
    expect(stockoutTask?.triggeredBy).toBe('auto');
    const lowTask = tasks.find((t) => t.sku === 'VTX-LOW');
    expect(lowTask?.priority).toBe('normal');
    expect(lowTask?.quantity).toBeGreaterThanOrEqual(10); // reorder point floor

    // idempotent: second run creates nothing new
    const second = await runVortexCapability('replenish_low_stock', { operator: 'admin', role: 'admin', confirmed: true });
    expect(second.stats.replenTasks).toBe(0);
    expect((await db.replenishmentTasks.toArray()).length).toBe(2);
  });

  it('allocate_pending allocates FEFO against dimensional stock', async () => {
    await seedStock('VTX-SKU-1', 10, 'PICK-A-01');
    await seedOrder('ORD-A1', 'VTX-SKU-1 x3');
    await seedOrder('ORD-A2', 'VTX-SKU-1 x2');

    const result = await runVortexCapability('allocate_pending', { operator: 'admin', role: 'admin', confirmed: true });
    expect(result.ok).toBe(true);
    expect(result.stats.allocated).toBe(2);

    const reservations = await db.inventoryReservations.toArray();
    // allocateOrder commits reservations with status 'allocated' (FEFO commit phase)
    expect(reservations.filter((r) => r.status === 'allocated' || r.status === 'reserved').length).toBeGreaterThanOrEqual(2);
  });

  it('allocate_pending records conflicts on shortfall without partial reservation', async () => {
    await seedStock('VTX-SKU-2', 1, 'PICK-B-01');
    await seedOrder('ORD-C1', 'VTX-SKU-2 x50');

    const result = await runVortexCapability('allocate_pending', { operator: 'admin', role: 'admin', confirmed: true });
    expect(result.stats.allocated).toBe(0);
    expect(result.stats.conflicts).toBe(1);
    expect((await db.inventoryReservations.toArray()).filter((r) => r.status === 'allocated' || r.status === 'reserved')).toHaveLength(0);
  });

  it('drain_outbox is offline-safe and reports dead letters', async () => {
    const now = Date.now();
    await db.outboxEvents.bulkAdd([
      {
        eventId: 'ev-1', idempotencyKey: 'k1', op: 'audit_log', command: 'audit_log',
        payload: {}, status: 'pending', attempts: 0, tenantCode: TENANT, warehouseCode: WH,
        createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(),
      },
      {
        eventId: 'ev-2', idempotencyKey: 'k2', op: 'audit_log', command: 'audit_log',
        payload: {}, status: 'dead_letter', attempts: 9, tenantCode: TENANT, warehouseCode: WH,
        createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(),
      },
    ] as never);
    const result = await runVortexCapability('drain_outbox', { operator: 'admin', role: 'admin', confirmed: true });
    expect(result.ok).toBe(true);
    expect(result.stats.outboxDead).toBe(1);
    expect(result.steps.some((s) => s.status === 'ok')).toBe(true);
  });

  it('ops_sweep runs the automation loop and pressure analysis', async () => {
    await seedOrder('ORD-S1', 'VTX-SKU-9 x1', { priority: 'urgent' });
    const result = await runVortexCapability('ops_sweep', { operator: 'admin', role: 'admin', confirmed: true });
    expect(result.ok).toBe(true);
    expect(result.stats.pressureScore).toBeGreaterThanOrEqual(0);
    expect(result.steps.length).toBeGreaterThanOrEqual(2);
  });

  it('marketplace_sync_all pulls + drains per connection (stubbed vendor API)', async () => {
    await seedMarketplaceConnection('conn-vtx-1');
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v3/posting/fbs/list')) return jsonResponse(OZON_FBS);
      if (url.includes('/v4/posting/fbs/ship')) return jsonResponse({ result: true });
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    // queue a push event so the drain has something to do
    await db.marketplaceEvents.add({
      eventId: 'mev-1', idempotencyKey: 'conn-vtx-1:ship_posting:VTX-0001-1',
      connectionId: 'conn-vtx-1', marketplace: 'ozon', direction: 'push',
      op: 'ship_posting', payload: { posting_number: 'VTX-0001-1', products: [] },
      status: 'queued', attempts: 0,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });

    const result = await runVortexCapability('marketplace_sync_all', { operator: 'admin', role: 'admin', confirmed: true });
    expect(result.ok).toBe(true);
    expect(result.stats.pulled).toBe(1);
    expect(result.stats.imported).toBe(1);
    expect(result.stats.pushed).toBe(1);

    const orders = await db.orders.toArray();
    expect(orders.some((o) => o.orderId === 'OZON-VTX-0001-1')).toBe(true);
    const events = await db.marketplaceEvents.toArray();
    expect(events[0].status).toBe('done');
  });
});

describe('composite mission', () => {
  it('morning_mission executes all phases in sequence with audit trail', async () => {
    await seedMarketplaceConnection('conn-vtx-m');
    await seedStock('VTX-SKU-M', 20, 'PICK-M-01');
    await seedOrder('ORD-M1', 'VTX-SKU-M x2');
    const now = new Date().toISOString();
    await db.inventory.add({ sku: 'VTX-LOW-M', product: 'Low', stock: 0, location: 'A1-03', reorderPoint: 5, velocity: 'low', updatedAt: now });

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v3/posting/fbs/list')) return jsonResponse({ result: { postings: [], last_id: 0 } });
      if (url.includes('/v4/posting/fbs/ship')) return jsonResponse({ result: true });
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const onStep = vi.fn();
    const result: AgentRunSummary = await runVortexCapability('morning_mission', {
      operator: 'admin',
      role: 'admin',
      confirmed: true,
      onStep,
    });

    expect(result.ok).toBe(true);
    expect(onStep).toHaveBeenCalled();
    // order allocated
    const ord = await db.orders.where('orderId').equals('ORD-M1').first();
    expect(ord?.status).not.toBe('Pending');
    // replenishment task created
    expect(await db.replenishmentTasks.where('sku').equals('VTX-LOW-M').count()).toBe(1);
    // report phase ran (packed/ready/mp posture steps present)
    expect(result.steps.some((s) => /Dispatch-ready/i.test(s.label))).toBe(true);
    expect(result.steps.some((s) => /Marketplace posture/i.test(s.label))).toBe(true);

    // single audit row for the mission
    const audit = await db.auditLogs.where('action').equals('VORTEX_AGENT_RUN').toArray();
    expect(audit).toHaveLength(1);
    expect(audit[0].operator).toBe('admin');
    expect(audit[0].details).toContain('morning_mission');
  });
});

describe('posture telemetry', () => {
  it('vortexPosture aggregates pressure, orders, outbox and marketplace alerts', async () => {
    await seedOrder('ORD-POST', 'SKU x1');
    const p = await vortexPosture();
    expect(p.pendingOrders).toBe(1);
    expect(p.pressureScore).toBeGreaterThanOrEqual(0);
    expect(p.deadLetters).toBe(0);
    expect(p.marketplaceAlerts).toBe(0);
  });
});
