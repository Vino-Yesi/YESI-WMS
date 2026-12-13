/**
 * Ghost-posting detection (roadmap gap #10).
 *
 * A "ghost posting" is a stock movement the app happily wrote locally that the
 * wider system (cloud ledger / marketplace) cannot reconcile — inventory that
 * exists on paper only. Left undetected it surfaces weeks later as a broken
 * traceability chain, a phantom pick at a bin, or a marketplace oversell.
 *
 * Three offline checks run BEFORE/alongside every manual stock posting:
 *  1. negative_on_missing_dimension — a NEGATIVE delta aimed at a bin/lot that
 *     has no stockBalance row. Subtracting from nothing creates the ghost.
 *  2. no_receipt_provenance — a NEGATIVE delta at a dimension that has no
 *     positive inflow (receipt/putaway/return/transfer) in the lookback window.
 *     The stock came from nowhere.
 *  3. unsynced_prior_movements — earlier stock_movements for the SKU are still
 *     pending in the cloud outbox past the staleness threshold, so this new
 *     posting will diverge from whatever the cloud/marketplace believes.
 *
 * Detection never blocks the posting (floor work continues offline); it flags
 * via the UI banner and writes an audit event (`INVENTORY_GHOST_POSTING_SUSPECTED`)
 * so supervisors see it in the audit trail.
 */
import { db, logAction } from './db';

export interface GhostPostingSignal {
  tenantCode: string;
  warehouseCode: string;
  sku: string;
  location: string;
  lotNumber?: string | null;
  stockStatus?: string;
  qtyDelta: number;
  transactionType: string;
  note?: string;
}

export type GhostPostingKind =
  | 'negative_on_missing_dimension'
  | 'no_receipt_provenance'
  | 'unsynced_prior_movements';

export interface GhostPostingFinding {
  kind: GhostPostingKind;
  severity: 'high' | 'medium';
  detail: string;
}

/** How far back a positive inflow proves provenance (7 days). */
export const GHOST_RECEIPT_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
/** Outbox entries older than this still pending = cloud divergence risk (5 min). */
export const GHOST_SYNC_STALENESS_MS = 5 * 60 * 1000;

const AUDIT_CODE = 'INVENTORY_GHOST_POSTING_SUSPECTED';

const POSITIVE_INFLOW_TYPES: ReadonlySet<string> = new Set([
  'inbound',
  'putaway',
  'return',
  'transfer',
  'cycle_count',
]);

function normalizeLot(lot?: string | null): string {
  const trimmed = (lot ?? '').trim();
  return trimmed.length > 0 ? trimmed.toUpperCase() : 'DEFAULT';
}

function sameLot(a: string | null | undefined, b: string | null | undefined): boolean {
  return normalizeLot(a) === normalizeLot(b);
}

/** Dimension key used across all checks (bin + lot, case-normalized). */
export function dimensionKey(signal: Pick<GhostPostingSignal, 'location' | 'lotNumber'>): string {
  return `${(signal.location ?? '').trim().toUpperCase()}/${normalizeLot(signal.lotNumber)}`;
}

/** Check 1 — subtracting stock from a bin/lot that does not exist. */
export async function detectMissingDimension(
  signal: GhostPostingSignal,
): Promise<GhostPostingFinding | null> {
  if (signal.qtyDelta >= 0) return null;
  const balances = await db.stockBalances
    .where('[tenantCode+warehouseCode]')
    .equals([signal.tenantCode, signal.warehouseCode])
    .toArray();
  const hit = balances.find(
    (b) =>
      b.sku === signal.sku &&
      b.location.trim().toUpperCase() === signal.location.trim().toUpperCase() &&
      sameLot(b.lotNumber, signal.lotNumber),
  );
  if (hit) return null;
  return {
    kind: 'negative_on_missing_dimension',
    severity: 'high',
    detail: `Negative delta ${signal.qtyDelta} for ${signal.sku} at ${dimensionKey(signal)} but no stock balance row exists there — posting would create inventory out of thin air (ghost).`,
  };
}

/** Check 2 — negative delta with no positive inflow in the lookback window. */
export async function detectNoReceiptProvenance(
  signal: GhostPostingSignal,
): Promise<GhostPostingFinding | null> {
  if (signal.qtyDelta >= 0) return null;
  const cutoff = Date.now() - GHOST_RECEIPT_LOOKBACK_MS;
  const movements = await db.inventoryMovements
    .where('[tenantCode+warehouseCode]')
    .equals([signal.tenantCode, signal.warehouseCode])
    .toArray();
  const inflow = movements.find((m) => {
    if (m.sku !== signal.sku) return false;
    if ((m.quantity ?? 0) <= 0) return false;
    if (!POSITIVE_INFLOW_TYPES.has(m.type)) return false;
    if (!sameLot(m.lotNumber, signal.lotNumber)) return false;
    const touched = (m.toLocation ?? m.fromLocation ?? '').trim().toUpperCase();
    if (touched !== signal.location.trim().toUpperCase()) return false;
    const ts = Date.parse(m.timestamp);
    return Number.isFinite(ts) && ts >= cutoff;
  });
  if (inflow) return null;
  return {
    kind: 'no_receipt_provenance',
    severity: 'medium',
    detail: `Negative delta ${signal.qtyDelta} for ${signal.sku} at ${dimensionKey(signal)} has no positive inflow (receipt/putaway/return/transfer) in the last ${GHOST_RECEIPT_LOOKBACK_MS / 86_400_000} days — provenance gap.`,
  };
}

/** Check 3 — earlier postings for the SKU still stuck in the cloud outbox. */
export async function detectUnsyncedPriorMovements(
  signal: GhostPostingSignal,
): Promise<GhostPostingFinding | null> {
  const cutoff = Date.now() - GHOST_SYNC_STALENESS_MS;
  const stale = await db.outboxEvents
    .filter(
      (e) =>
        e.command === 'stock_movement' &&
        e.tenantCode === signal.tenantCode &&
        e.warehouseCode === signal.warehouseCode &&
        (e.status === 'pending' || e.status === 'processing' || e.status === 'failed') &&
        (e.payload as Record<string, unknown> | null)?.sku === signal.sku &&
        Date.parse(e.createdAt) < cutoff,
    )
    .count();
  if (stale === 0) return null;
  return {
    kind: 'unsynced_prior_movements',
    severity: 'medium',
    detail: `${stale} earlier stock movement(s) for ${signal.sku} are still unsynced in the cloud outbox (>${GHOST_SYNC_STALENESS_MS / 60_000} min) — this posting may diverge from the cloud/marketplace ledger (ghost posting).`,
  };
}

/** Run every applicable check; returns findings in deterministic order. */
export async function checkGhostPosting(signal: GhostPostingSignal): Promise<GhostPostingFinding[]> {
  const findings: GhostPostingFinding[] = [];
  const missing = await detectMissingDimension(signal);
  if (missing) findings.push(missing);
  if (!missing) {
    const provenance = await detectNoReceiptProvenance(signal);
    if (provenance) findings.push(provenance);
  }
  const stale = await detectUnsyncedPriorMovements(signal);
  if (stale) findings.push(stale);
  return findings;
}

/** Single-line human description for banners/audit detail. */
export function describeGhostFinding(finding: GhostPostingFinding): string {
  return `[${finding.severity.toUpperCase()}] ${finding.kind}: ${finding.detail}`;
}

/**
 * Write the audit trail entry. Best-effort: audit failures must never break
 * the underlying posting.
 */
export async function auditGhostPosting(
  signal: GhostPostingSignal,
  findings: GhostPostingFinding[],
  operator?: string,
): Promise<void> {
  if (findings.length === 0) return;
  try {
    await logAction(
      AUDIT_CODE,
      `${signal.sku} @ ${dimensionKey(signal)} (${signal.qtyDelta > 0 ? '+' : ''}${signal.qtyDelta} ${signal.transactionType}) — ${findings.map(describeGhostFinding).join(' | ')}`,
      operator ?? 'system',
    );
  } catch {
    // Audit sink unavailable — the findings still rendered in the UI banner.
  }
}
