/**
 * Marketplace Sync Engine — orchestration of pull / push / fetch.
 *
 * Flow per connection:
 *   pull   open vault secrets → (OAuth refresh if needed) → adapter.pullOrders
 *          → record raw normalized orders → upsert WMS orders (idempotent)
 *   push   drain the marketplaceEvents queue (idempotency keys, retry, DLQ)
 *   fetch  adapter.fetchOrder → re-map single order
 *
 * Every connection write is audit-logged via logAction with redacted output.
 */

import { db, logAction, type Order } from '../db';
import { openConnectionSecrets } from './vault';
import { getAdapter, type PullOptions } from './adapters';
import { isTokenExpired, refreshOAuthToken } from './oauth';
import { upsertMarketplaceOrders, recordMarketplaceOrders } from './orderMapper';
import { rateLimiter } from './rateLimiter';
import type {
  ConnectionSecrets,
  MarketplaceEventRecord,
  MarketplaceSyncLogRecord,
  PublicConnection,
  SyncOutcome,
} from './types';

// ─── helpers ────────────────────────────────────────────────────────────────

async function getMeta(connectionId: string) {
  const row = await (db as unknown as {
    marketplaceConnections: {
      where: (k: string) => { equals: (v: string) => { first: () => Promise<Record<string, unknown> | undefined> } };
    };
  }).marketplaceConnections.where('connectionId').equals(connectionId).first();
  if (!row) throw new Error(`Connection ${connectionId} not found.`);
  return row;
}

async function setConnectionStatus(connectionId: string, status: string, lastError?: string): Promise<void> {
  const row = await getMeta(connectionId);
  if (row.id) {
    await db.table('marketplaceConnections').update(row.id as number, {
      status,
      lastError: lastError ?? undefined,
      updatedAt: new Date().toISOString(),
    } as never);
  }
}

async function logSync(entry: Omit<MarketplaceSyncLogRecord, 'id' | 'createdAt'>): Promise<void> {
  await db.table('marketplaceSyncLogs').add({
    ...entry,
    createdAt: new Date().toISOString(),
  } as never);
}

function safeMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Ensure fresh secrets: for OAuth connections refresh the access token when it
 * is (about to be) expired. Secrets are opened in-memory only and immediately
 * re-sealed after refresh; nothing plaintext is persisted elsewhere.
 */
export async function ensureFreshSecrets(connectionId: string): Promise<ConnectionSecrets> {
  const meta = await getMeta(connectionId);
  const secrets = await openConnectionSecrets(connectionId);
  if (!secrets) throw new Error(`No credentials stored for ${connectionId}.`);
  if (meta.marketplace === 'yandex' && isTokenExpired(secrets)) {
    const refresh = await refreshOAuthToken(connectionId, secrets);
    if (!refresh.ok) {
      throw new Error(`OAuth refresh failed: ${refresh.message}`);
    }
    const refreshed = await openConnectionSecrets(connectionId);
    if (refreshed) return refreshed;
  }
  return secrets;
}

// ─── connection test ────────────────────────────────────────────────────────

export async function testMarketplaceConnection(connectionId: string): Promise<{ ok: boolean; message: string }> {
  const meta = await getMeta(connectionId);
  const marketplace = meta.marketplace as PublicConnection['marketplace'];
  await setConnectionStatus(connectionId, 'syncing');
  try {
    const secrets = await ensureFreshSecrets(connectionId);
    const adapter = getAdapter(marketplace);
    const result = await adapter.testConnection(secrets);
    await setConnectionStatus(connectionId, result.ok ? 'connected' : 'error', result.ok ? undefined : result.message);
    await logAction(
      'MARKETPLACE_TEST',
      `${marketplace} ${connectionId}: ${result.ok ? 'reachable' : `failed — ${result.message.slice(0, 120)}`}`,
    );
    return result;
  } catch (e) {
    const msg = safeMessage(e);
    await setConnectionStatus(connectionId, 'error', msg);
    return { ok: false, message: msg };
  }
}

// ─── pull ───────────────────────────────────────────────────────────────────

export async function pullMarketplaceOrders(
  connectionId: string,
  operator: string,
  opts: PullOptions = {},
): Promise<SyncOutcome> {
  const startedAt = new Date().toISOString();
  const start = Date.now();
  const meta = await getMeta(connectionId);
  const marketplace = meta.marketplace as PublicConnection['marketplace'];
  const outcome: SyncOutcome = { direction: 'pull', marketplace, connectionId, errors: [], startedAt, durationMs: 0 };
  await setConnectionStatus(connectionId, 'syncing');
  try {
    const secrets = await ensureFreshSecrets(connectionId);
    const adapter = getAdapter(marketplace);
    const pullOpts: PullOptions = { ...opts };
    if (marketplace === 'yandex' && !pullOpts.campaignId) {
      const scopes = (meta.scopes as string[] | undefined) ?? [];
      if (scopes.length > 0) pullOpts.campaignId = scopes[0];
    }
    const pull = await adapter.pullOrders(secrets, pullOpts);
    if (!pull.ok) {
      outcome.errors.push(pull.message ?? 'Pull failed');
      outcome.durationMs = Date.now() - start;
      await setConnectionStatus(connectionId, 'error', pull.message);
      await logSync({
        connectionId, marketplace, direction: 'pull', status: 'error',
        message: pull.message ?? 'Pull failed', operator, durationMs: outcome.durationMs,
      });
      return outcome;
    }
    const stamped = pull.orders.map((o) => ({ ...o, connectionId }));
    recordMarketplaceOrders(stamped).catch(() => undefined);
    const mapped = await upsertMarketplaceOrders(stamped, meta.tenantCode as string, meta.warehouseCode as string);
    outcome.pulled = stamped.length;
    outcome.imported = mapped.imported;
    outcome.updated = mapped.updated;
    outcome.skipped = mapped.skipped;
    outcome.errors = mapped.errors;
    outcome.nextCursor = pull.nextCursor;
    outcome.durationMs = Date.now() - start;

    const row = await getMeta(connectionId);
    if (row.id) {
      await db.table('marketplaceConnections').update(row.id as number, {
        status: 'connected',
        lastError: undefined,
        lastSync: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as never);
    }
    await logSync({
      connectionId, marketplace, direction: 'pull',
      status: mapped.errors.length ? 'partial' : 'success',
      message: `pulled ${stamped.length}, imported ${mapped.imported}, updated ${mapped.updated}`,
      pulled: stamped.length, imported: mapped.imported, updated: mapped.updated,
      skipped: mapped.skipped, operator, durationMs: outcome.durationMs,
    });
    await logAction(
      'MARKETPLACE_PULL',
      `${marketplace} ${connectionId}: pulled ${stamped.length} orders (+${mapped.imported} new) by ${operator}`,
    );
    return outcome;
  } catch (e) {
    outcome.errors.push(safeMessage(e));
    outcome.durationMs = Date.now() - start;
    await setConnectionStatus(connectionId, 'error', safeMessage(e));
    await logSync({
      connectionId, marketplace, direction: 'pull', status: 'error',
      message: safeMessage(e), operator, durationMs: outcome.durationMs,
    });
    return outcome;
  }
}

// ─── push queue ─────────────────────────────────────────────────────────────

export function pushIdempotencyKey(connectionId: string, op: string, vendorOrderId: string): string {
  return `${connectionId}:${op}:${vendorOrderId}`;
}

/** Enqueue an outbound status change (deduplicated by idempotency key). */
export async function queuePushEvent(
  connectionId: string,
  marketplace: PublicConnection['marketplace'],
  op: string,
  payload: Record<string, unknown>,
): Promise<{ queued: boolean; eventId: string }> {
  const vendorOrderId = String(payload.orderId ?? payload.posting_number ?? '');
  const idempotencyKey = pushIdempotencyKey(connectionId, op, vendorOrderId);
  const existing = await (db as unknown as {
    marketplaceEvents: {
      where: (k: string) => { equals: (v: string) => { first: () => Promise<MarketplaceEventRecord | undefined> } };
    };
  }).marketplaceEvents.where('idempotencyKey').equals(idempotencyKey).first();
  if (existing && existing.status !== 'dead') {
    return { queued: false, eventId: existing.eventId };
  }
  const eventId = `mev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const now = new Date().toISOString();
  await db.table('marketplaceEvents').add({
    eventId,
    idempotencyKey,
    connectionId,
    marketplace,
    direction: 'push',
    op,
    payload,
    status: 'queued',
    attempts: 0,
    createdAt: now,
    updatedAt: now,
  } as never);
  return { queued: true, eventId };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Drain queued push events for one connection. Retry policy: exponential
 * backoff (2^n minutes, capped 60 min); after 5 attempts → dead-letter.
 */
export async function drainMarketplaceEvents(
  connectionId: string,
  operator: string,
): Promise<{ pushed: number; failed: number; dead: number }> {
  const meta = await getMeta(connectionId);
  const marketplace = meta.marketplace as PublicConnection['marketplace'];
  const table = db.table('marketplaceEvents');
  const eventsTable = db as unknown as {
    marketplaceEvents: {
      where: (k: string) => { equals: (v: string) => { toArray: () => Promise<MarketplaceEventRecord[]> } };
    };
  };
  const queued = await eventsTable.marketplaceEvents.where('connectionId').equals(connectionId).toArray();
  const pending = queued.filter((ev) => ev.status === 'queued' || ev.status === 'in_flight');
  let pushed = 0;
  let failed = 0;
  let dead = 0;

  const secrets = await ensureFreshSecrets(connectionId).catch(() => null);
  if (!secrets) return { pushed, failed, dead };

  const adapter = getAdapter(marketplace);
  for (const ev of pending) {
    const row = await table.get(ev.id!);
    if (!row || (row as MarketplaceEventRecord).status === 'done') continue;
    await table.update(ev.id!, { status: 'in_flight', updatedAt: new Date().toISOString() } as never);
    try {
      const result = await adapter.pushUpdate(secrets, {
        op: ev.op as never,
        connectionId,
        payload: ev.payload,
      });
      if (result.ok) {
        await table.update(ev.id!, { status: 'done', updatedAt: new Date().toISOString(), lastError: undefined } as never);
        pushed += 1;
      } else {
        const attempts = ev.attempts + 1;
        if (attempts >= 5) {
          await table.update(ev.id!, {
            status: 'dead', attempts, lastError: result.message, updatedAt: new Date().toISOString(),
          } as never);
          dead += 1;
        } else {
          const backoff = Math.min(60, 2 ** attempts) * 60_000;
          await table.update(ev.id!, {
            status: 'queued', attempts, lastError: result.message,
            nextRetryAt: Date.now() + backoff, updatedAt: new Date().toISOString(),
          } as never);
          failed += 1;
        }
      }
    } catch (e) {
      const attempts = ev.attempts + 1;
      await table.update(ev.id!, {
        status: attempts >= 5 ? 'dead' : 'queued',
        attempts,
        lastError: safeMessage(e),
        nextRetryAt: Date.now() + Math.min(60, 2 ** attempts) * 60_000,
        updatedAt: new Date().toISOString(),
      } as never);
      if (attempts >= 5) dead += 1; else failed += 1;
    }
    await sleep(50);
  }

  if (pushed || failed || dead) {
    await logSync({
      connectionId, marketplace, direction: 'push',
      status: dead > 0 ? 'partial' : failed > 0 ? 'partial' : 'success',
      message: `pushed ${pushed}, retried ${failed}, dead-lettered ${dead}`,
      pushed, operator, durationMs: 0,
    });
  }
  return { pushed, failed, dead };
}

/**
 * React to a WMS lifecycle change: when an order reaches 'Packed' → enqueue
 * the vendor ship/confirm; when 'Shipped' with a tracking number → push it.
 */
export async function onWmsOrderStatusChange(order: Order, operator: string): Promise<void> {
  const channel = (order.channel ?? '').toLowerCase() as PublicConnection['marketplace'] | '';
  if (!['ozon', 'wildberries', 'yandex'].includes(channel)) return;
  const connection = await (db as unknown as {
    marketplaceConnections: {
      where: (k: string) => { equals: (v: string) => { toArray: () => Promise<Array<Record<string, unknown>>> } };
    };
  }).marketplaceConnections.where('marketplace').equals(channel).toArray();
  const active = connection.find((c) => c.status === 'connected');
  if (!active) return;
  const connectionId = String(active.connectionId);
  const vendorOrderId = order.orderId.replace(new RegExp(`^${channel.toUpperCase()}-`), '');

  if (order.status === 'Packed') {
    if (channel === 'ozon') {
      await queuePushEvent(connectionId, channel, 'ship_posting', {
        posting_number: vendorOrderId,
        products: [],
      });
    } else if (channel === 'yandex') {
      const campaignId = ((active.scopes as string[] | undefined) ?? [])[0];
      await queuePushEvent(connectionId, channel, 'set_status', {
        campaignId, orderId: vendorOrderId, status: 'SHIPPED',
      });
    } else if (channel === 'wildberries') {
      await queuePushEvent(connectionId, channel, 'attach_supply', {
        supplyId: '', // operator selects the open supply in Marketplace Hub
        orderIds: [vendorOrderId],
      });
    }
  }
  if (order.status === 'Shipped' && order.trackingNumber && channel === 'ozon') {
    await queuePushEvent(connectionId, channel, 'set_tracking', {
      posting_number: vendorOrderId,
      tracking_number: order.trackingNumber,
    });
  }
  if (order.status === 'Cancelled') {
    await logAction('MARKETPLACE_CANCEL_NOTICE', `${channel}:${vendorOrderId} cancelled in WMS by ${operator} (vendor push skipped — manual reconciliation required)`);
  }
  await drainMarketplaceEvents(connectionId, operator).catch(() => undefined);
}

// ─── fetch single ───────────────────────────────────────────────────────────

export async function fetchMarketplaceOrder(
  connectionId: string,
  vendorOrderId: string,
  operator: string,
): Promise<{ ok: boolean; message: string; imported?: boolean }> {
  const start = Date.now();
  const meta = await getMeta(connectionId);
  const marketplace = meta.marketplace as PublicConnection['marketplace'];
  try {
    const secrets = await ensureFreshSecrets(connectionId);
    const adapter = getAdapter(marketplace);
    const scopes = (meta.scopes as string[] | undefined) ?? [];
    const order = await adapter.fetchOrder(secrets, vendorOrderId, { campaignId: scopes[0] });
    if (!order) {
      await logSync({
        connectionId, marketplace, direction: 'fetch', status: 'error',
        message: `Order ${vendorOrderId} not found`, operator, durationMs: Date.now() - start,
      });
      return { ok: false, message: `Order ${vendorOrderId} not found on ${marketplace}.` };
    }
    const stamped = { ...order, connectionId };
    recordMarketplaceOrders([stamped]).catch(() => undefined);
    const mapped = await upsertMarketplaceOrders([stamped], meta.tenantCode as string, meta.warehouseCode as string);
    await logSync({
      connectionId, marketplace, direction: 'fetch',
      status: mapped.errors.length ? 'partial' : 'success',
      message: `fetched ${vendorOrderId} (imported ${mapped.imported})`,
      fetched: 1, operator, durationMs: Date.now() - start,
    });
    return { ok: true, message: `Fetched ${vendorOrderId}.`, imported: mapped.imported > 0 };
  } catch (e) {
    const msg = safeMessage(e);
    await logSync({
      connectionId, marketplace, direction: 'fetch', status: 'error',
      message: msg, operator, durationMs: Date.now() - start,
    });
    return { ok: false, message: msg };
  }
}

// ─── scheduled autopull ─────────────────────────────────────────────────────

export async function runDueAutoPulls(operator: string): Promise<string[]> {
  const eventsTable = db as unknown as {
    marketplaceConnections: {
      where: (k: string) => { equals: (v: number) => { toArray: () => Promise<Array<Record<string, unknown>>> } };
    };
  };
  const connections = await eventsTable.marketplaceConnections.where('autoPull').equals(1).toArray();
  const due: string[] = [];
  for (const c of connections) {
    const lastSync = c.lastSync ? new Date(c.lastSync as string).getTime() : 0;
    const interval = (Number(c.pullIntervalMinutes) || 15) * 60_000;
    if (Date.now() - lastSync >= interval && c.status === 'connected') {
      const outcome = await pullMarketplaceOrders(String(c.connectionId), operator).catch(() => null);
      if (outcome && (outcome.imported ?? 0) + (outcome.updated ?? 0) > 0) {
        due.push(`${c.marketplace}: +${outcome.imported} new, ~${outcome.updated} updated`);
      }
    }
  }
  return due;
}

export { rateLimiter };
