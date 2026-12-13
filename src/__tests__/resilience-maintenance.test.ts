/**
 * v1.5 stability pass tests — global resilience net + marketplace log retention.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ─── in-memory db fake for maintenance ──────────────────────────────────────

interface Row { id?: number; timestamp?: string; createdAt?: string; seenAt?: string; status?: string }
const tables: Record<string, Row[]> = {
  auditLogs: [],
  inventoryMovements: [],
  workerTasks: [],
  qcHolds: [],
  marketplaceSyncLogs: [],
  marketplaceEvents: [],
  webhookEvents: [],
};
const deletedIds: Record<string, number[]> = {
  auditLogs: [],
  inventoryMovements: [],
  workerTasks: [],
  qcHolds: [],
  marketplaceSyncLogs: [],
  marketplaceEvents: [],
  webhookEvents: [],
};
const prefs = new Map<string, string>();

vi.mock('@/lib/db', () => {
  const makeTable = (name: string) => ({
    where: (field: keyof Row) => ({
      below: (cutoff: string) => {
        const collection = (matches: (row: Row) => boolean) => ({
          and: (predicate: (row: Row) => boolean) => collection((row) => matches(row) && predicate(row)),
          delete: async () => {
            const removed = tables[name].filter(matches);
            tables[name] = tables[name].filter((row) => !matches(row));
            deletedIds[name].push(...removed.map((row) => row.id).filter((id): id is number => id != null));
            return removed.length;
          },
        });
        return collection((row) => String(row[field] ?? '') < cutoff);
      },
    }),
  });
  return {
    db: {
      preferences: {
        where: () => ({
          first: async () => {
            const value = prefs.get('maintenance_config');
            return value ? { key: 'maintenance_config', value } : undefined;
          },
        }),
        put: async (row: { key: string; value: string }) => {
          prefs.set(row.key, row.value);
          return 1;
        },
      },
      auditLogs: { add: async () => 1, ...makeTable('auditLogs') },
      inventoryMovements: makeTable('inventoryMovements'),
      workerTasks: makeTable('workerTasks'),
      qcHolds: makeTable('qcHolds'),
      marketplaceSyncLogs: makeTable('marketplaceSyncLogs'),
      marketplaceEvents: makeTable('marketplaceEvents'),
      webhookEvents: makeTable('webhookEvents'),
    },
    logAction: async () => 1,
  };
});

import { shouldReport, newReportState, errorKeyFrom, MAX_REPORTS_PER_SESSION } from '@/lib/resilience';
import { runSystemCleanup } from '@/lib/maintenance';

const DAY = 86_400_000;
const old = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY).toISOString();
const fresh = () => new Date().toISOString();

describe('resilience net — report throttling', () => {
  it('reports the first occurrence of a key', () => {
    const st = newReportState();
    expect(shouldReport(st, 'err:a', 1000)).toBe('report');
  });

  it('dedupes the same key inside the 5s window', () => {
    const st = newReportState();
    expect(shouldReport(st, 'err:a', 1000)).toBe('report');
    expect(shouldReport(st, 'err:a', 4000)).toBe('dedupe');
  });

  it('reports again after the window passes', () => {
    const st = newReportState();
    shouldReport(st, 'err:a', 1000);
    expect(shouldReport(st, 'err:a', 1000 + 5001)).toBe('report');
  });

  it('tracks keys independently', () => {
    const st = newReportState();
    shouldReport(st, 'err:a', 1000);
    expect(shouldReport(st, 'err:b', 2000)).toBe('report');
    expect(shouldReport(st, 'err:a', 2000)).toBe('dedupe');
  });

  it('caps the session after 20 reports', () => {
    const st = newReportState();
    for (let i = 0; i < MAX_REPORTS_PER_SESSION; i++) shouldReport(st, `k${i}`, i * 10_000);
    expect(shouldReport(st, 'overflow', 999_999)).toBe('cap');
  });

  it('normalizes whitespace in error keys', () => {
    expect(errorKeyFrom('boom\n  at   x')).toBe('boom at x');
    expect(errorKeyFrom('boom at x')).toBe('boom at x');
  });
});

describe('maintenance — marketplace log retention', () => {
  beforeEach(() => {
    tables.marketplaceSyncLogs = [
      { id: 1, createdAt: old(40) },
      { id: 2, createdAt: old(35) },
      { id: 3, createdAt: fresh() },
    ];
    tables.marketplaceEvents = [
      { id: 11, createdAt: old(45), status: 'done' },
      { id: 12, createdAt: old(45), status: 'queued' },
      { id: 13, createdAt: old(45), status: 'dead' },
      { id: 14, createdAt: fresh(), status: 'done' },
    ];
    tables.webhookEvents = [
      { id: 21, seenAt: old(60) },
      { id: 22, seenAt: fresh() },
    ];
    tables.auditLogs = [{ id: 31, timestamp: old(100) }, { id: 32, timestamp: fresh() }];
    tables.inventoryMovements = [{ id: 41, timestamp: old(70) }, { id: 42, timestamp: fresh() }];
    tables.workerTasks = [
      { id: 51, createdAt: old(40), status: 'completed' },
      { id: 52, createdAt: old(40), status: 'in_progress' },
    ];
    tables.qcHolds = [
      { id: 61, createdAt: old(20), status: 'released' },
      { id: 62, createdAt: old(20), status: 'hold' },
    ];
    for (const name of Object.keys(deletedIds)) deletedIds[name] = [];
    prefs.clear();
  });

  it('deletes expired indexed records without removing active workflow rows', async () => {
    const report = await runSystemCleanup();
    expect(report.auditLogsDeleted).toBe(1);
    expect(report.inventoryMovementsDeleted).toBe(1);
    expect(report.oldCompletedTasksDeleted).toBe(1);
    expect(report.qcHoldsDeleted).toBe(1);
    expect(deletedIds.workerTasks).toEqual([51]);
    expect(deletedIds.qcHolds).toEqual([61]);
  });

  it('deletes sync logs beyond the 30-day retention', async () => {
    const report = await runSystemCleanup();
    expect(report.marketplaceSyncLogsDeleted).toBe(2);
    expect(deletedIds.marketplaceSyncLogs.sort()).toEqual([1, 2]);
  });

  it('prunes only terminal push events (done/dead) — queued survives', async () => {
    const report = await runSystemCleanup();
    expect(report.marketplaceEventsDeleted).toBe(2);
    expect(deletedIds.marketplaceEvents.sort()).toEqual([11, 13]);
    expect(deletedIds.marketplaceEvents).not.toContain(12); // queued
  });

  it('deletes webhook dedupe rows beyond retention', async () => {
    const report = await runSystemCleanup();
    expect(report.webhookEventsDeleted).toBe(1);
    expect(deletedIds.webhookEvents).toEqual([21]);
  });

  it('persists lastCleanup for the 24h gate', async () => {
    await runSystemCleanup();
    const stored = JSON.parse(prefs.get('maintenance_config') ?? '{}');
    expect(stored.lastCleanup).toBeTruthy();
    expect(Number.isNaN(new Date(stored.lastCleanup).getTime())).toBe(false);
  });
});
