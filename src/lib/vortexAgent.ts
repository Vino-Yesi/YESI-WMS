/**
 * Vortex AI — Autonomous Agent Engine (ADMIN ONLY)
 *
 * The agent turns Vortex from a Q&A assistant into an operator that can
 * execute whitelisted workflow capabilities end-to-end, independently:
 *
 *   read    → status sweeps, reports, pick-path previews
 *   mutate  → allocation, replenishment task creation, marketplace
 *             pull/push sync, outbox drain, composite missions
 *
 * Security model (enforced here AND in the UI):
 *   • Every entry point re-checks the caller's role — only `admin` may run
 *     any capability. A non-admin call throws VORTEX_FORBIDDEN.
 *   • Mutating capabilities require an explicit operator confirmation before
 *     execution (the UI renders a confirmation dialog; the engine refuses to
 *     run them without `confirmed: true`).
 *   • Every run writes an audit row (VORTEX_AGENT_RUN) with per-step outcomes.
 *   • Capabilities are strictly whitelisted — there is no free-form execution
 *     surface, no eval, no arbitrary command passthrough.
 *   • Step handlers never throw: failures are captured into the run result so
 *     a failed step can never leave the agent half-crashed mid-mission.
 */

import { db, logAction } from './db';
import { autoAllocatePendingOrders } from './allocation';
import { calculatePressureScore, detectPressureScenarios } from './criticalWorkflow';
import { optimizePickPath } from './pickPathOptimizer';
import { runAutomationChecks } from './ozonAutomation';
import { drainLocalOutbox, flushTelemetry, getOutboxCounts } from './supabaseSync';
import { pullMarketplaceOrders, drainMarketplaceEvents } from './marketplace/syncEngine';
import { rateLimiter } from './marketplace/rateLimiter';
import { circuitBreaker } from './marketplace/httpClient';
import { MARKETPLACE_LABELS, type MarketplaceId } from './marketplace/types';

// ─── Types ──────────────────────────────────────────────────────────────────

export type VortexCapabilityId =
  | 'ops_sweep'
  | 'allocate_pending'
  | 'replenish_low_stock'
  | 'marketplace_sync_all'
  | 'drain_outbox'
  | 'pick_path_preview'
  | 'dispatch_report'
  | 'morning_mission';

export type AgentDanger = 'read' | 'mutate';

export interface AgentStep {
  label: string;
  detail: string;
  status: 'ok' | 'warn' | 'error' | 'skipped';
  durationMs: number;
}

export interface AgentRunResult {
  capability: VortexCapabilityId;
  ok: boolean;
  summary: string;
  stats: Record<string, number>;
  steps: AgentStep[];
  errors: string[];
  startedAt: string;
  durationMs: number;
}

export interface VortexCapability {
  id: VortexCapabilityId;
  title: string;
  description: string;
  danger: AgentDanger;
  /** mutating capabilities refuse to run without explicit confirmation */
  plan: string[];
}

export interface AgentStepEvent {
  label: string;
  detail?: string;
  status?: AgentStep['status'];
}

export interface RunOptions {
  operator: string;
  role: string;
  confirmed?: boolean;
  onStep?: (event: AgentStepEvent) => void;
}

// ─── RBAC ───────────────────────────────────────────────────────────────────

export class VortexForbiddenError extends Error {
  constructor(message = 'VORTEX_FORBIDDEN: Vortex AI agent execution is restricted to the admin role.') {
    super(message);
    this.name = 'VortexForbiddenError';
  }
}

function assertAdmin(role: string | undefined): void {
  if (role !== 'admin') {
    throw new VortexForbiddenError();
  }
}

// ─── Capability registry (strict whitelist) ─────────────────────────────────

export const VORTEX_CAPABILITIES: VortexCapability[] = [
  {
    id: 'morning_mission',
    title: 'Morning Operations Mission',
    description: 'Full autonomous shift-opening sweep: marketplace pulls, automation checks, allocation of pending orders, replenishment tasks, outbox drain and a dispatch-ready report — in one run.',
    danger: 'mutate',
    plan: [
      'Pull marketplace orders (all connected vendors)',
      'Drain marketplace push queues (vendor ship ops)',
      'Run operations sweep (pressure + alerts + autopull)',
      'Allocate all pending orders (FEFO)',
      'Create replenishment tasks for low stock',
      'Drain edge outbox + flush telemetry',
      'Compile dispatch-ready report',
    ],
  },
  {
    id: 'marketplace_sync_all',
    title: 'Marketplace Sync (All Vendors)',
    description: 'Pull fresh orders from every connected marketplace (Ozon / Wildberries / Yandex) and drain their push queues with retry + dead-letter handling.',
    danger: 'mutate',
    plan: [
      'List connected marketplace connections',
      'Pull orders per connection (idempotent upsert)',
      'Drain push queues (ship/tracking ops)',
      'Report per-vendor results',
    ],
  },
  {
    id: 'allocate_pending',
    title: 'Allocate All Pending Orders',
    description: 'Run FEFO allocation across every pending order in the active warehouse. Shortfalls are recorded as conflicts — nothing is partially reserved.',
    danger: 'mutate',
    plan: [
      'Load pending orders',
      'FEFO allocation per order',
      'Record conflicts for short-stock orders',
    ],
  },
  {
    id: 'replenish_low_stock',
    title: 'Generate Replenishment Tasks',
    description: 'Scan inventory against reorder points and velocity, then create deduplicated replenishment tasks (high priority for stockouts).',
    danger: 'mutate',
    plan: [
      'Scan low-stock + stockout SKUs',
      'Deduplicate against existing pending tasks',
      'Create tasks with velocity-based quantities',
    ],
  },
  {
    id: 'ops_sweep',
    title: 'Operations Sweep',
    description: 'Guardian pressure analysis, anomaly scenarios, low-stock alerts, pending-volume advisory and due marketplace autopulls (the full automation loop).',
    danger: 'mutate',
    plan: [
      'Run the automation loop checks',
      'Detect pressure scenarios',
      'Summarize alerts by severity',
    ],
  },
  {
    id: 'drain_outbox',
    title: 'Drain Edge Outbox',
    description: 'Lease-drain pending outbox events to the cloud and flush batched telemetry. Offline-safe: reports remaining counts when disconnected.',
    danger: 'mutate',
    plan: [
      'Drain local outbox (leased batch)',
      'Flush telemetry events',
      'Report remaining + dead-letter counts',
    ],
  },
  {
    id: 'dispatch_report',
    title: 'Dispatch-Ready Report',
    description: 'Read-only snapshot: packed orders awaiting carrier by channel, outbox posture, marketplace connection health and rate/breaker state.',
    danger: 'read',
    plan: [
      'Collect packed + ready-to-ship orders',
      'Check outbox + marketplace posture',
      'Compile report',
    ],
  },
  {
    id: 'pick_path_preview',
    title: 'Optimized Pick Path Preview',
    description: 'Read-only: build the optimized pick path across pending orders (zones, stops, distance, estimated time).',
    danger: 'read',
    plan: [
      'Collect pending order SKUs',
      'Optimize stop sequence',
      'Report distance/time/zones',
    ],
  },
];

export function getCapability(id: VortexCapabilityId): VortexCapability {
  const cap = VORTEX_CAPABILITIES.find((c) => c.id === id);
  if (!cap) throw new Error(`VORTEX_UNKNOWN_CAPABILITY: ${id}`);
  return cap;
}

// ─── engine plumbing ────────────────────────────────────────────────────────

class RunContext {
  readonly steps: AgentStep[] = [];
  readonly errors: string[] = [];
  readonly stats: Record<string, number> = {};
  private lastTick = Date.now();

  async step(label: string, fn: () => Promise<string>, onStep?: (e: AgentStepEvent) => void): Promise<void> {
    const startedAt = Date.now();
    onStep?.({ label });
    try {
      const detail = await fn();
      const durationMs = Date.now() - startedAt;
      const status: AgentStep['status'] = /no |none |skip/i.test(detail) && detail.length < 64 ? 'skipped' : 'ok';
      this.steps.push({ label, detail, status, durationMs });
      onStep?.({ label, detail, status });
    } catch (e) {
      const durationMs = Date.now() - startedAt;
      const detail = e instanceof Error ? e.message : 'step failed';
      this.steps.push({ label, detail, status: 'error', durationMs });
      this.errors.push(`${label}: ${detail}`);
      onStep?.({ label, detail, status: 'error' });
    } finally {
      this.lastTick = Date.now();
    }
  }

  addStat(key: string, value: number): void {
    this.stats[key] = value;
  }

  bumpStat(key: string, by = 1): void {
    this.stats[key] = (this.stats[key] ?? 0) + by;
  }

  finish(capability: VortexCapabilityId, startedAtIso: string): AgentRunResult {
    const failed = this.steps.filter((s) => s.status === 'error').length;
    return {
      capability,
      ok: failed === 0,
      summary: failed === 0
        ? `${this.steps.length} step(s) completed`
        : `${this.steps.length - failed}/${this.steps.length} steps completed, ${failed} failed`,
      stats: this.stats,
      steps: this.steps,
      errors: this.errors,
      startedAt: startedAtIso,
      durationMs: Date.now() - new Date(startedAtIso).getTime(),
    };
  }
}

async function auditRun(capability: VortexCapabilityId, result: AgentRunResult, operator: string): Promise<void> {
  const statLine = Object.entries(result.stats)
    .filter(([, v]) => v > 0)
    .map(([k, v]) => `${k}=${v}`)
    .join(', ');
  await logAction(
    'VORTEX_AGENT_RUN',
    `${capability} by ${operator}: ${result.summary}${statLine ? ` (${statLine})` : ''}${result.errors.length ? ` · errors: ${result.errors.slice(0, 3).join(' | ').slice(0, 200)}` : ''}`,
    operator,
  );
}

// ─── capability implementations ─────────────────────────────────────────────

async function runMarketplaceSyncAll(ctx: RunContext, operator: string, onStep?: (e: AgentStepEvent) => void): Promise<void> {
  const connections = await db.marketplaceConnections.toArray();
  const connected = connections.filter((c) => c.status === 'connected' || c.status === 'disconnected');
  if (connected.length === 0) {
    ctx.addStat('connections', 0);
    await ctx.step('List marketplace connections', async () => 'No marketplace connections configured', onStep);
    return;
  }
  await ctx.step('List marketplace connections', async () =>
    `${connections.length} connection(s), ${connected.length} eligible`, onStep);

  for (const conn of connected) {
    const label = `${MARKETPLACE_LABELS[conn.marketplace as MarketplaceId]} · ${conn.name}`;
    await ctx.step(`Pull ${label}`, async () => {
      const outcome = await pullMarketplaceOrders(conn.connectionId, operator);
      ctx.bumpStat('pulled', outcome.pulled ?? 0);
      ctx.bumpStat('imported', outcome.imported ?? 0);
      ctx.bumpStat('updated', outcome.updated ?? 0);
      if (outcome.errors.length > 0) {
        ctx.errors.push(`pull ${conn.connectionId}: ${outcome.errors[0]}`);
        return `${outcome.pulled ?? 0} pulled (+${outcome.imported ?? 0} new) · issues: ${outcome.errors[0].slice(0, 80)}`;
      }
      return `${outcome.pulled ?? 0} pulled · +${outcome.imported ?? 0} new · ~${outcome.updated ?? 0} updated`;
    }, onStep);

    await ctx.step(`Push queue ${label}`, async () => {
      const drained = await drainMarketplaceEvents(conn.connectionId, operator);
      ctx.bumpStat('pushed', drained.pushed);
      ctx.bumpStat('pushFailed', drained.failed);
      ctx.bumpStat('pushDead', drained.dead);
      return `${drained.pushed} pushed · ${drained.failed} retrying · ${drained.dead} dead`;
    }, onStep);
  }
}

async function runOpsSweep(ctx: RunContext, operator: string, onStep?: (e: AgentStepEvent) => void): Promise<void> {
  await ctx.step('Automation checks', async () => {
    const alerts = await runAutomationChecks(operator);
    ctx.addStat('alerts', alerts.length);
    return alerts.length > 0 ? `${alerts.length} alert(s): ${alerts.slice(0, 3).join(' · ').slice(0, 140)}` : 'No alerts raised';
  }, onStep);

  await ctx.step('Pressure scenarios', async () => {
    const [pressure, scenarios] = await Promise.all([calculatePressureScore(), detectPressureScenarios()]);
    ctx.addStat('pressureScore', pressure.score);
    ctx.addStat('scenarios', scenarios.length);
    const critical = scenarios.filter((s) => s.level === 'critical' || s.level === 'emergency').length;
    return `pressure ${pressure.level} (${pressure.score}/100), ${scenarios.length} scenario(s), ${critical} critical`;
  }, onStep);
}

async function runAllocatePending(ctx: RunContext, operator: string, onStep?: (e: AgentStepEvent) => void): Promise<void> {
  await ctx.step('FEFO allocation', async () => {
    const pending = await db.orders.where('status').equals('Pending').count();
    if (pending === 0) return 'No pending orders to allocate';
    const result = await autoAllocatePendingOrders(operator);
    ctx.addStat('allocated', result.allocated);
    ctx.addStat('allocFailed', result.failed);
    ctx.addStat('conflicts', result.conflicts.length);
    if (result.conflicts.length > 0) {
      ctx.errors.push(`allocation conflicts: ${result.conflicts.slice(0, 3).join(', ')}`);
    }
    return `${result.allocated} allocated · ${result.failed} failed · ${result.conflicts.length} conflict(s) (of ${pending} pending)`;
  }, onStep);
}

async function runReplenish(ctx: RunContext, _operator: string, onStep?: (e: AgentStepEvent) => void): Promise<void> {
  await ctx.step('Scan low stock', async () => {
    const inventory = await db.inventory.toArray();
    const burn = { high: 8, medium: 4, low: 1 } as const;
    const low = inventory.filter((i) => i.reorderPoint != null && (i.stock ?? 0) <= (i.reorderPoint as number));
    if (low.length === 0) return 'No SKUs below reorder point';

    const existing = await db.replenishmentTasks.where('status').equals('pending').toArray();
    const pendingSkus = new Set(existing.map((t) => t.sku));
    let created = 0;
    let stockouts = 0;
    for (const item of low) {
      if (pendingSkus.has(item.sku)) continue;
      if ((item.stock ?? 0) === 0) stockouts += 1;
      const velocity = (item.velocity || 'low') as keyof typeof burn;
      const reorderQty = Math.max(item.reorderPoint as number, burn[velocity] * 3);
      await db.replenishmentTasks.add({
        sku: item.sku,
        fromLocation: 'OVERSTOCK',
        toLocation: item.location || 'A1-01',
        quantity: reorderQty,
        status: 'pending',
        priority: (item.stock ?? 0) === 0 ? 'high' : 'normal',
        createdAt: new Date().toISOString(),
        triggeredBy: 'auto',
      });
      created += 1;
    }
    ctx.addStat('replenTasks', created);
    ctx.addStat('stockouts', stockouts);
    return created > 0
      ? `${created} task(s) created (${stockouts} stockout-priority) · ${low.length - created} already queued`
      : `All ${low.length} low SKUs already have pending tasks`;
  }, onStep);
}

async function runDrainOutbox(ctx: RunContext, _operator: string, onStep?: (e: AgentStepEvent) => void): Promise<void> {
  await ctx.step('Drain outbox', async () => {
    const before = await getOutboxCounts();
    ctx.addStat('outboxDead', before.deadLetter);
    const drained = await drainLocalOutbox();
    ctx.bumpStat('outboxProcessed', drained.processed);
    return drained.processed > 0
      ? `${drained.processed} event(s) replayed · ${drained.remaining} remaining`
      : `Nothing to replay · ${drained.remaining} pending (cloud ${drained.skippedLock ? 'locked' : 'state unchanged'})`;
  }, onStep);

  await ctx.step('Flush telemetry', async () => {
    const flushed = await flushTelemetry();
    ctx.addStat('telemetryFlushed', flushed);
    return `${flushed} telemetry event(s) flushed`;
  }, onStep);
}

async function runDispatchReport(ctx: RunContext, _operator: string, onStep?: (e: AgentStepEvent) => void): Promise<void> {
  await ctx.step('Dispatch-ready orders', async () => {
    const orders = await db.orders.toArray();
    const packed = orders.filter((o) => o.status === 'Packed');
    const ready = orders.filter((o) => o.status === 'ReadyToShip');
    ctx.addStat('packed', packed.length);
    ctx.addStat('readyToShip', ready.length);
    const byChannel: Record<string, number> = {};
    for (const o of [...packed, ...ready]) {
      const ch = o.channel || 'manual';
      byChannel[ch] = (byChannel[ch] ?? 0) + 1;
    }
    const channelLine = Object.entries(byChannel).map(([k, v]) => `${k}:${v}`).join(' · ') || 'none';
    return `${packed.length} packed + ${ready.length} ready (${channelLine})`;
  }, onStep);

  await ctx.step('Outbox posture', async () => {
    const counts = await getOutboxCounts();
    ctx.addStat('outboxPending', counts.pending);
    ctx.addStat('outboxDead', counts.deadLetter);
    return `${counts.pending} pending · ${counts.processing} in-flight · ${counts.failed} failed · ${counts.deadLetter} dead`;
  }, onStep);

  await ctx.step('Marketplace posture', async () => {
    const connections = await db.marketplaceConnections.toArray();
    ctx.addStat('mpConnected', connections.filter((c) => c.status === 'connected').length);
    const lines = connections.map((c) =>
      `${c.marketplace}(${c.status}, sync ${c.lastSync ? new Date(c.lastSync).toLocaleTimeString() : '—'})`);
    const ozonRl = rateLimiter.status('ozon');
    const breaker = circuitBreaker.state('ozon');
    return connections.length > 0
      ? `${lines.join(' · ')} · ozon bucket ${Math.floor(ozonRl.available)}/${ozonRl.burst}, breaker ${breaker.state}`
      : 'No marketplace connections';
  }, onStep);
}

async function runPickPathPreview(ctx: RunContext, _operator: string, onStep?: (e: AgentStepEvent) => void): Promise<void> {
  await ctx.step('Optimize pick path', async () => {
    const pending = await db.orders.where('status').equals('Pending').limit(10).toArray();
    if (pending.length === 0) return 'No pending orders to optimize';
    const skus = pending.flatMap((o) => o.requiredSkus.split(',').map((s) => s.trim()));
    const path = await optimizePickPath(skus, pending.map((o) => o.orderId));
    ctx.addStat('pickStops', path.stops.length);
    ctx.addStat('pickDistanceM', Math.round(path.totalDistance));
    return `${pending.length} order(s) · ${path.stops.length} stops · ${Math.round(path.totalDistance)}m · ~${path.estimatedTime} min · route: ${path.stops.slice(0, 6).map((s) => s.location).join(' → ')}`;
  }, onStep);
}

// ─── entry point ────────────────────────────────────────────────────────────

export interface AgentRunSummary {
  ok: boolean;
  summary: string;
  stats: Record<string, number>;
  steps: AgentStep[];
  errors: string[];
}

/**
 * Execute a whitelisted capability. ADMIN-ONLY.
 *
 * @throws VortexForbiddenError when role !== 'admin'
 * @throws Error when a mutating capability is invoked without `confirmed`
 */
export async function runVortexCapability(
  id: VortexCapabilityId,
  options: RunOptions,
): Promise<AgentRunSummary> {
  assertAdmin(options.role);
  const cap = getCapability(id);
  if (cap.danger === 'mutate' && !options.confirmed) {
    throw new Error(
      `VORTEX_CONFIRMATION_REQUIRED: "${cap.title}" mutates warehouse state — run again with confirmed=true after operator approval.`,
    );
  }

  const startedAtIso = new Date().toISOString();
  const ctx = new RunContext();

  switch (id) {
    case 'morning_mission':
      await runMarketplaceSyncAll(ctx, options.operator, options.onStep);
      await runOpsSweep(ctx, options.operator, options.onStep);
      await runAllocatePending(ctx, options.operator, options.onStep);
      await runReplenish(ctx, options.operator, options.onStep);
      await runDrainOutbox(ctx, options.operator, options.onStep);
      await runDispatchReport(ctx, options.operator, options.onStep);
      break;
    case 'marketplace_sync_all':
      await runMarketplaceSyncAll(ctx, options.operator, options.onStep);
      break;
    case 'ops_sweep':
      await runOpsSweep(ctx, options.operator, options.onStep);
      break;
    case 'allocate_pending':
      await runAllocatePending(ctx, options.operator, options.onStep);
      break;
    case 'replenish_low_stock':
      await runReplenish(ctx, options.operator, options.onStep);
      break;
    case 'drain_outbox':
      await runDrainOutbox(ctx, options.operator, options.onStep);
      break;
    case 'dispatch_report':
      await runDispatchReport(ctx, options.operator, options.onStep);
      break;
    case 'pick_path_preview':
      await runPickPathPreview(ctx, options.operator, options.onStep);
      break;
    default: {
      const exhaustive: never = id;
      throw new Error(`VORTEX_UNKNOWN_CAPABILITY: ${String(exhaustive)}`);
    }
  }

  const result = ctx.finish(id, startedAtIso);
  await auditRun(id, result, options.operator).catch(() => undefined);
  return {
    ok: result.ok,
    summary: result.summary,
    stats: result.stats,
    steps: result.steps,
    errors: result.errors,
  };
}

/** One-line live posture used by the orb badge + greeting. */
export async function vortexPosture(): Promise<{
  pressureScore: number;
  pressureLevel: string;
  pendingOrders: number;
  outboxPending: number;
  deadLetters: number;
  marketplaceAlerts: number;
}> {
  const [pressure, pendingOrders, outbox] = await Promise.all([
    calculatePressureScore(),
    db.orders.where('status').equals('Pending').count(),
    getOutboxCounts(),
  ]);
  const connections = await db.marketplaceConnections.toArray();
  return {
    pressureScore: pressure.score,
    pressureLevel: pressure.level,
    pendingOrders,
    outboxPending: outbox.pending,
    deadLetters: outbox.deadLetter,
    marketplaceAlerts: connections.filter((c) => c.status === 'error').length,
  };
}
