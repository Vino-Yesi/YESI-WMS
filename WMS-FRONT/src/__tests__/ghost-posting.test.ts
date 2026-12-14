/**
 * Ghost-posting detection tests (roadmap gap #10).
 * Seeds a real (fake-indexeddb) ledger: stock balances, movement history and
 * the cloud outbox, then asserts each detector fires on ghosts and stays
 * silent on clean postings.
 */
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach } from 'vitest';

import { db, type OutboxEvent, type StockBalance, type InventoryMovement } from '@/lib/db';
import {
  checkGhostPosting,
  detectMissingDimension,
  detectNoReceiptProvenance,
  detectUnsyncedPriorMovements,
  dimensionKey,
  describeGhostFinding,
  auditGhostPosting,
  type GhostPostingSignal,
} from '@/lib/ghostPosting';

const SCOPE = { tenantCode: 'T1', warehouseCode: 'WH1' };

function signal(overrides: Partial<GhostPostingSignal> = {}): GhostPostingSignal {
  return {
    ...SCOPE,
    sku: 'SKU-GHOST-1',
    location: 'A-01-1',
    lotNumber: 'LOT-A',
    qtyDelta: -2,
    transactionType: 'adjustment',
    note: 'manual',
    ...overrides,
  };
}

async function seedBalance(overrides: Partial<StockBalance> = {}): Promise<void> {
  await db.stockBalances.add({
    sku: 'SKU-GHOST-1',
    location: 'A-01-1',
    lotNumber: 'LOT-A',
    stockStatus: 'AVAILABLE',
    onHandQty: 10,
    reservedQty: 0,
    quarantineQty: 0,
    tenantCode: SCOPE.tenantCode,
    warehouseCode: SCOPE.warehouseCode,
    version: 1,
    updatedAt: new Date().toISOString(),
    ...overrides,
  } as StockBalance);
}

async function seedInflow(overrides: Partial<InventoryMovement> = {}): Promise<void> {
  await db.inventoryMovements.add({
    sku: 'SKU-GHOST-1',
    type: 'inbound',
    quantity: 10,
    toLocation: 'A-01-1',
    lotNumber: 'LOT-A',
    operator: 'receiving',
    timestamp: new Date(Date.now() - 2 * 86_400_000).toISOString(), // 2 days ago
    tenantCode: SCOPE.tenantCode,
    warehouseCode: SCOPE.warehouseCode,
    ...overrides,
  } as InventoryMovement);
}

beforeEach(async () => {
  await db.stockBalances.clear();
  await db.inventoryMovements.clear();
  await db.outboxEvents.clear();
});

describe('dimensionKey', () => {
  it('normalizes bin/lot to upper-case with DEFAULT lot fallback', () => {
    expect(dimensionKey({ location: 'a-01-1', lotNumber: 'lot-a' })).toBe('A-01-1/LOT-A');
    expect(dimensionKey({ location: 'B-2', lotNumber: null })).toBe('B-2/DEFAULT');
    expect(dimensionKey({ location: 'b-2', lotNumber: '  ' })).toBe('B-2/DEFAULT');
  });
});

describe('detectMissingDimension (check 1)', () => {
  it('flags a negative delta at a bin/lot with no balance row', async () => {
    const finding = await detectMissingDimension(signal({ location: 'Z-99-9', lotNumber: 'NOPE' }));
    expect(finding).not.toBeNull();
    expect(finding!.kind).toBe('negative_on_missing_dimension');
    expect(finding!.severity).toBe('high');
    expect(finding!.detail).toContain('Z-99-9/NOPE');
  });

  it('stays silent when the dimension exists (case-insensitive bin match)', async () => {
    await seedBalance({ location: 'a-01-1' });
    expect(await detectMissingDimension(signal())).toBeNull();
  });

  it('never fires for positive deltas (receiving at a new bin is normal)', async () => {
    expect(await detectMissingDimension(signal({ qtyDelta: 5, location: 'NEW-1' }))).toBeNull();
  });
});

describe('detectNoReceiptProvenance (check 2)', () => {
  it('flags a negative delta with no positive inflow in the lookback window', async () => {
    await seedBalance();
    const finding = await detectNoReceiptProvenance(signal());
    expect(finding).not.toBeNull();
    expect(finding!.kind).toBe('no_receipt_provenance');
    expect(finding!.severity).toBe('medium');
  });

  it('stays silent when a receipt/putaway/return/transfer proves provenance', async () => {
    await seedBalance();
    for (const type of ['inbound', 'putaway', 'return', 'transfer'] as const) {
      await db.inventoryMovements.clear();
      await seedInflow({ type });
      expect(await detectNoReceiptProvenance(signal())).toBeNull();
    }
  });

  it('ignores inflows outside the 7-day lookback (provenance expired)', async () => {
    await seedBalance();
    await seedInflow({ timestamp: new Date(Date.now() - 9 * 86_400_000).toISOString() });
    expect(await detectNoReceiptProvenance(signal())).not.toBeNull();
  });

  it('ignores inflows at a different bin or lot (dimension mismatch)', async () => {
    await seedBalance();
    await seedInflow({ toLocation: 'B-02-2', lotNumber: 'LOT-A' });
    expect(await detectNoReceiptProvenance(signal())).not.toBeNull();
    await db.inventoryMovements.clear();
    await seedInflow({ toLocation: 'A-01-1', lotNumber: 'LOT-B' });
    expect(await detectNoReceiptProvenance(signal())).not.toBeNull();
  });
});

describe('detectUnsyncedPriorMovements (check 3)', () => {
  it('flags stale unsynced stock_movement outbox entries for the SKU', async () => {
    await db.outboxEvents.add({
      eventId: 'ev-1',
      idempotencyKey: 'k1',
      tenantCode: SCOPE.tenantCode,
      warehouseCode: SCOPE.warehouseCode,
      command: 'stock_movement',
      payload: { sku: 'SKU-GHOST-1' },
      status: 'pending',
      retryCount: 3,
      nextRetryAt: Date.now(),
      createdAt: new Date(Date.now() - 10 * 60_000).toISOString(), // 10 min ago
      updatedAt: new Date().toISOString(),
    });
    const finding = await detectUnsyncedPriorMovements(signal());
    expect(finding).not.toBeNull();
    expect(finding!.kind).toBe('unsynced_prior_movements');
    expect(finding!.detail).toContain('1 earlier stock movement');
  });

  it('stays silent for other commands, SKUs, scopes and fresh entries', async () => {
    const row = (over: Record<string, unknown>): OutboxEvent => ({
      eventId: 'ev-x',
      idempotencyKey: 'kx',
      tenantCode: SCOPE.tenantCode,
      warehouseCode: SCOPE.warehouseCode,
      command: 'stock_movement',
      payload: { sku: 'SKU-GHOST-1' },
      status: 'pending',
      retryCount: 0,
      nextRetryAt: Date.now(),
      createdAt: new Date(Date.now() - 10 * 60_000).toISOString(),
      updatedAt: new Date().toISOString(),
      ...over,
    } as OutboxEvent);
    await db.outboxEvents.add(row({ eventId: 'a', idempotencyKey: 'ka', command: 'order_sync' }));
    await db.outboxEvents.add(row({ eventId: 'b', idempotencyKey: 'kb', payload: { sku: 'SKU-OTHER' } }));
    await db.outboxEvents.add(row({ eventId: 'c', idempotencyKey: 'kc', tenantCode: 'T2' }));
    await db.outboxEvents.add(row({ eventId: 'd', idempotencyKey: 'kd', createdAt: new Date().toISOString() }));
    await db.outboxEvents.add(row({ eventId: 'e', idempotencyKey: 'ke', status: 'published' }));
    expect(await detectUnsyncedPriorMovements(signal())).toBeNull();
  });
});

describe('checkGhostPosting (combined)', () => {
  it('returns both findings for a raw negative delta with a stale outbox', async () => {
    await db.outboxEvents.add({
      eventId: 'stale',
      idempotencyKey: 'ks',
      tenantCode: SCOPE.tenantCode,
      warehouseCode: SCOPE.warehouseCode,
      command: 'stock_movement',
      payload: { sku: 'SKU-GHOST-1' },
      status: 'pending',
      retryCount: 1,
      nextRetryAt: Date.now(),
      createdAt: new Date(Date.now() - 9 * 60_000).toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const findings = await checkGhostPosting(signal({ location: 'GHOST-BIN', lotNumber: null }));
    expect(findings.map((f) => f.kind)).toEqual([
      'negative_on_missing_dimension',
      'unsynced_prior_movements',
    ]);
  });

  it('returns [] for a clean posting (dimension exists, receipt proven, outbox synced)', async () => {
    await seedBalance();
    await seedInflow();
    expect(await checkGhostPosting(signal())).toEqual([]);
  });

  it('skips the provenance check when the dimension itself is missing', async () => {
    const findings = await checkGhostPosting(signal({ location: 'MISSING-BIN' }));
    expect(findings.map((f) => f.kind)).toEqual(['negative_on_missing_dimension']);
  });
});

describe('describeGhostFinding / auditGhostPosting', () => {
  it('formats findings with severity and kind', () => {
    const text = describeGhostFinding({
      kind: 'negative_on_missing_dimension',
      severity: 'high',
      detail: 'boom',
    });
    expect(text).toBe('[HIGH] negative_on_missing_dimension: boom');
  });

  it('writes an audit row once per flagged posting and skips clean ones', async () => {
    const before = await db.auditLogs.count();
    await auditGhostPosting(signal(), [
      { kind: 'no_receipt_provenance', severity: 'medium', detail: 'd1' },
    ], 'Supervisor');
    expect(await db.auditLogs.count()).toBe(before + 1);
    await auditGhostPosting(signal(), []);
    expect(await db.auditLogs.count()).toBe(before + 1);

    const rows = await db.auditLogs.reverse().limit(1).toArray();
    expect(rows[0].action).toBe('INVENTORY_GHOST_POSTING_SUSPECTED');
    expect(rows[0].operator).toBe('Supervisor');
    expect(rows[0].details).toContain('no_receipt_provenance');
  });
});
