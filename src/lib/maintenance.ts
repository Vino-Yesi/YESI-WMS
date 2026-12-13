import { db, logAction } from './db';

// ─── System Maintenance: Auto Cache & Memory Cleanup ───────────────────

export interface CleanupReport {
  timestamp: string;
  auditLogsDeleted: number;
  inventoryMovementsDeleted: number;
  oldCompletedTasksDeleted: number;
  qcHoldsDeleted: number;
  cacheEntriesCleared: number;
  /** v1.5 — marketplace pipeline log retention */
  marketplaceSyncLogsDeleted: number;
  marketplaceEventsDeleted: number;
  webhookEventsDeleted: number;
  estimatedBytesFreed: number;
  tablesOptimized: string[];
}

export interface MaintenanceConfig {
  auditLogRetentionDays: number;
  movementRetentionDays: number;
  completedTaskRetentionDays: number;
  releasedQCHoldRetentionDays: number;
  /** v1.5 — retention for marketplace sync/webhook/push-event logs */
  marketplaceLogRetentionDays: number;
  autoCleanupEnabled: boolean;
  lastCleanup?: string;
}

const DEFAULT_CONFIG: MaintenanceConfig = {
  auditLogRetentionDays: 90,
  movementRetentionDays: 60,
  completedTaskRetentionDays: 30,
  releasedQCHoldRetentionDays: 14,
  marketplaceLogRetentionDays: 30,
  autoCleanupEnabled: true,
};

// Load or init config from preferences
async function getMaintenanceConfig(): Promise<MaintenanceConfig> {
  const pref = await db.preferences.where({ key: 'maintenance_config' }).first();
  if (pref) {
    try { return { ...DEFAULT_CONFIG, ...JSON.parse(pref.value) }; } catch { /* noop */ }
  }
  return DEFAULT_CONFIG;
}

export async function setMaintenanceConfig(config: Partial<MaintenanceConfig>) {
  const current = await getMaintenanceConfig();
  const merged = { ...current, ...config };
  await db.preferences.put({
    key: 'maintenance_config',
    value: JSON.stringify(merged),
    createdAt: new Date().toISOString(),
  });
}

// Core cleanup function
export async function runSystemCleanup(): Promise<CleanupReport> {
  const config = await getMaintenanceConfig();
  const now = new Date();
  const report: CleanupReport = {
    timestamp: now.toISOString(),
    auditLogsDeleted: 0,
    inventoryMovementsDeleted: 0,
    oldCompletedTasksDeleted: 0,
    qcHoldsDeleted: 0,
    cacheEntriesCleared: 0,
    marketplaceSyncLogsDeleted: 0,
    marketplaceEventsDeleted: 0,
    webhookEventsDeleted: 0,
    estimatedBytesFreed: 0,
    tablesOptimized: [],
  };

  // 1. Audit logs older than retention
  const auditCutoff = new Date(now.getTime() - config.auditLogRetentionDays * 86400000).toISOString();
  report.auditLogsDeleted = await db.auditLogs.where('timestamp').below(auditCutoff).delete();
  report.estimatedBytesFreed += report.auditLogsDeleted * 200;

  // 2. Inventory movements older than retention
  const moveCutoff = new Date(now.getTime() - config.movementRetentionDays * 86400000).toISOString();
  report.inventoryMovementsDeleted = await db.inventoryMovements.where('timestamp').below(moveCutoff).delete();
  report.estimatedBytesFreed += report.inventoryMovementsDeleted * 300;

  // 3. Completed worker tasks older than retention
  const taskCutoff = new Date(now.getTime() - config.completedTaskRetentionDays * 86400000).toISOString();
  report.oldCompletedTasksDeleted = await db.workerTasks
    .where('createdAt')
    .below(taskCutoff)
    .and(t => t.status === 'completed')
    .delete();
  report.estimatedBytesFreed += report.oldCompletedTasksDeleted * 400;

  // 4. Released/rejected QC holds older than retention
  const qcCutoff = new Date(now.getTime() - config.releasedQCHoldRetentionDays * 86400000).toISOString();
  report.qcHoldsDeleted = await db.qcHolds
    .where('createdAt')
    .below(qcCutoff)
    .and(q => q.status !== 'hold')
    .delete();
  report.estimatedBytesFreed += report.qcHoldsDeleted * 250;

  // 5. Clear service worker caches if available
  if ('caches' in window) {
    try {
      const cacheNames = await caches.keys();
      for (const name of cacheNames) {
        const cache = await caches.open(name);
        const requests = await cache.keys();
        // Delete cached responses older than 7 days (check URL for timestamp patterns)
        let cleared = 0;
        for (const request of requests) {
          const response = await cache.match(request);
          if (response) {
            const dateHeader = response.headers.get('date');
            if (dateHeader) {
              const cacheDate = new Date(dateHeader);
              if (now.getTime() - cacheDate.getTime() > 7 * 86400000) {
                await cache.delete(request);
                cleared++;
              }
            }
          }
        }
        report.cacheEntriesCleared += cleared;
      }
    } catch { /* noop in non-secure contexts */ }
  }

  // 5.5 v1.5 — marketplace pipeline logs (sync logs, push events, webhook dedupe)
  const mpCutoff = new Date(now.getTime() - config.marketplaceLogRetentionDays * 86400000).toISOString();
  report.marketplaceSyncLogsDeleted = await db.marketplaceSyncLogs.where('createdAt').below(mpCutoff).delete();
  report.estimatedBytesFreed += report.marketplaceSyncLogsDeleted * 350;

  // Only terminal push events (done/dead) are prunable — queued/in-flight stay.
  report.marketplaceEventsDeleted = await db.marketplaceEvents
    .where('createdAt')
    .below(mpCutoff)
    .and(event => event.status === 'done' || event.status === 'dead')
    .delete();
  report.estimatedBytesFreed += report.marketplaceEventsDeleted * 400;

  report.webhookEventsDeleted = await db.webhookEvents.where('seenAt').below(mpCutoff).delete();
  report.estimatedBytesFreed += report.webhookEventsDeleted * 150;

  // 6. Log cleanup action
  await logAction('SYSTEM_CLEANUP', `Freed ~${(report.estimatedBytesFreed / 1024).toFixed(1)}KB. Audit:${report.auditLogsDeleted} Move:${report.inventoryMovementsDeleted} Tasks:${report.oldCompletedTasksDeleted} QC:${report.qcHoldsDeleted} Cache:${report.cacheEntriesCleared} MP:${report.marketplaceSyncLogsDeleted}/${report.marketplaceEventsDeleted}/${report.webhookEventsDeleted}`, 'SYSTEM');

  // 7. Update last cleanup time
  await setMaintenanceConfig({ lastCleanup: now.toISOString() });

  return report;
}

// Auto-scheduled cleanup (call this on app init)
export async function autoCleanupCheck() {
  const config = await getMaintenanceConfig();
  if (!config.autoCleanupEnabled) return null;

  // Only run if last cleanup was > 24h ago or never
  const lastCleanup = config.lastCleanup ? new Date(config.lastCleanup) : null;
  const now = new Date();
  if (!lastCleanup || (now.getTime() - lastCleanup.getTime()) > 24 * 3600000) {
    return await runSystemCleanup();
  }
  return null;
}

// Get storage usage estimate
export async function getStorageUsage(): Promise<{ usedMB: number; totalMB: number | null; percent: number }> {
  let usedMB = 0;
  let totalMB: number | null = null;

  if ('storage' in navigator && 'estimate' in navigator.storage) {
    try {
      const estimate = await navigator.storage.estimate();
      if (estimate.usage) usedMB = estimate.usage / (1024 * 1024);
      if (estimate.quota) totalMB = estimate.quota / (1024 * 1024);
    } catch { /* noop */ }
  }

  // Fallback: count Dexie records
  if (usedMB === 0) {
    const tables = [
      db.auditLogs, db.inventoryMovements, db.workerTasks,
      db.inbound, db.orders, db.returns, db.cycleCounts,
    ];
    let totalRecords = 0;
    for (const table of tables) {
      totalRecords += await table.count();
    }
    usedMB = totalRecords * 0.5; // Rough estimate: 0.5KB per record
  }

  const percent = totalMB ? Math.round((usedMB / totalMB) * 100) : 0;
  return { usedMB: Math.round(usedMB * 100) / 100, totalMB: totalMB ? Math.round(totalMB * 100) / 100 : null, percent };
}

/**
 * v1.5 — boot-time retention sweep. Called from main.tsx during startup;
 * the stored timestamp check skips table work when a sweep ran within 24 hours.
 * Never throws: a failing sweep must not block app startup.
 */
export async function bootMaintenanceSweep(): Promise<void> {
  try {
    await autoCleanupCheck();
  } catch (e) {
    console.warn('[maintenance] boot sweep skipped:', e instanceof Error ? e.message : e);
  }
}
