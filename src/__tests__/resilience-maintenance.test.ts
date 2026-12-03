/**
 * v1.5 stability pass tests — global resilience net + marketplace log retention.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ─── in-memory db fake for maintenance ──────────────────────────────────────

interface Row { id?: number; createdAt?: string; seenAt?: string; status?: string }
const tables: Record<string, Row[]> = {
  auditLogs: [],
  marketplaceSyncLogs: [],
  marketplaceEvents: [],
  webhookEvents: [],
};
const deletedIds: Record<string, number[]> = { marketplaceSyncLogs: [], marketplaceEvents: [], webhookEvents: [] };
const prefs = new Map<string, string>();

vi.mock('@/lib/db', () => ({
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
    auditLogs: { add: async () => 1, where: () => ({ below: () => ({ toArray: async () => [] }) }) },
    inventoryMovements: { where: () => ({ below: () => ({ toArray: async () => [] }) }) },
    workerTasks: { where: () => ({ below: () => ({ and: () => ({ toArray: async () => [] }) }) }) },
    qcHolds: { where: () => ({ below: () => ({ and: () => ({ toArray: async () => [] }) }) }) },
    table: (name: string) => ({
      bulkDelete: async (ids: number[]) => {
        deletedIds[name].push(...ids);
      },
    }),
    // marketplace tables expose the filter(...) -> toArray() chain used by the sweep
    marketplaceSyncLogs: { filter: (f: (r: Row) => boolean) => ({ toArray: async () => tables.marketplaceSyncLogs.filter(f) }) },
    marketplaceEvents: { filter: (f: (r: Row) => boolean) => ({ toArray: async () => tables.marketplaceEvents.filter(f) }) },
    webhookEvents: { filter: (f: (r: Row) => boolean) => ({ toArray: async () => tables.webhookEvents.filter(f) }) },
  },
  logAction: async () => 1,
}));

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
    deletedIds.marketplaceSyncLogs = [];
    deletedIds.marketplaceEvents = [];
    deletedIds.webhookEvents = [];
    prefs.clear();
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
