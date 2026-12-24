/**
 * Warehouse-scope helpers.
 *
 * The product invariant is one warehouse at a time: operational screens must
 * never sum or mutate another site's rows. Legacy IndexedDB rows written before
 * tenancy stamps existed have empty tenant/warehouse fields; those stay visible
 * on the device that created them so an upgrade cannot hide live floor data.
 */

import type { StockScope } from './stockBalances';

export function matchesActiveScope(row: object, scope: StockScope): boolean {
  const scoped = row as { tenantCode?: string | null; warehouseCode?: string | null };
  const tenant = (scoped.tenantCode ?? '').trim().toUpperCase();
  const warehouse = (scoped.warehouseCode ?? '').trim().toUpperCase();
  if (!tenant && !warehouse) return true;
  if (tenant && tenant !== scope.tenantCode) return false;
  if (warehouse && warehouse !== scope.warehouseCode) return false;
  return true;
}

export function inventoryOnHand(item: { stock?: number | null; quantity?: number | null }): number {
  if (typeof item.stock === 'number' && Number.isFinite(item.stock)) return item.stock;
  if (typeof item.quantity === 'number' && Number.isFinite(item.quantity)) return item.quantity;
  return 0;
}

export function inventoryUnitCost(item: { costPerUnit?: number | null; unitCost?: number | null; unitPrice?: number | null }): number {
  if (typeof item.costPerUnit === 'number' && Number.isFinite(item.costPerUnit)) return item.costPerUnit;
  if (typeof item.unitCost === 'number' && Number.isFinite(item.unitCost)) return item.unitCost;
  if (typeof item.unitPrice === 'number' && Number.isFinite(item.unitPrice)) return item.unitPrice;
  return 0;
}
