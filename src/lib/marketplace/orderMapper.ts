/**
 * Order Mapper — normalized MarketplaceOrder → WMS edge-tier Order (Dexie).
 *
 * Mapping rules:
 *  • vendor status → WMS status (see table below); unknown → 'Pending'
 *  • SKUs are upper-cased and matched against local inventory; unknown SKUs are
 *    kept (never dropped) so the operator can alias them later (Memory module)
 *  • rows carry tenancy stamps (tenantCode/warehouseCode) from the connection
 *  • channel = marketplace id so dashboards can split by vendor
 */

import { db, type Order } from '../db';
import type { MarketplaceOrder, MarketplaceOrderStatus } from './types';
import { runtimeConfig } from '../config';

export function vendorStatusToWmsStatus(status: MarketplaceOrderStatus): Order['status'] {
  switch (status) {
    case 'new':
    case 'awaiting_packaging':
      return 'Pending';
    case 'ready_to_ship':
      return 'ReadyToShip';
    case 'shipped':
      return 'Shipped';
    case 'delivered':
      return 'Shipped';
    case 'cancelled':
      return 'Cancelled';
    case 'returned':
      return 'Returned';
    default:
      return 'Pending';
  }
}

export interface WmsOrderUpsert {
  orderId: string;
  status: Order['status'];
  requiredSkus: string;
  priority: Order['priority'];
  channel: string;
  carrier?: string;
  createdAt: string;
  updatedAt: string;
  tenantCode: string;
  warehouseCode: string;
}

/** Build the WMS upsert row from a normalized marketplace order. */
export function toWmsOrder(
  mo: MarketplaceOrder,
  tenantCode?: string,
  warehouseCode?: string,
): WmsOrderUpsert {
  const skus = mo.items
    .map((i) => `${i.sku.toUpperCase()} x${i.quantity}`)
    .join(', ');
  return {
    orderId: `${mo.marketplace.toUpperCase()}-${mo.marketplaceOrderId}`,
    status: vendorStatusToWmsStatus(mo.status),
    requiredSkus: skus,
    priority: mo.status === 'awaiting_packaging' ? 'high' : 'normal',
    channel: mo.marketplace,
    carrier: mo.deliveryMethod,
    createdAt: mo.createdAt,
    updatedAt: new Date().toISOString(),
    tenantCode: tenantCode ?? runtimeConfig.tenantCode,
    warehouseCode: warehouseCode ?? runtimeConfig.defaultWarehouseCode,
  };
}

export interface MapperResult {
  imported: number;
  updated: number;
  skipped: number;
  errors: string[];
}

/**
 * Upsert a batch of marketplace orders into the local `orders` table.
 * Idempotent: vendor order ids are the natural key; re-pulling the same order
 * updates rather than duplicates.
 */
export async function upsertMarketplaceOrders(
  orders: MarketplaceOrder[],
  tenantCode?: string,
  warehouseCode?: string,
): Promise<MapperResult> {
  const result: MapperResult = { imported: 0, updated: 0, skipped: 0, errors: [] };
  for (const mo of orders) {
    try {
      if (!mo.marketplaceOrderId) {
        result.skipped += 1;
        continue;
      }
      const wmsOrder = toWmsOrder(mo, tenantCode, warehouseCode);
      const existing = await db.orders.where('orderId').equals(wmsOrder.orderId).first();
      if (existing?.id) {
        // never downgrade a local workflow status (Picking/Packed/Shipped) from vendor pulls
        const localFlow = new Set<Order['status']>(['Picking', 'Packed', 'QCHold', 'ReadyToShip']);
        const nextStatus = localFlow.has(existing.status) ? existing.status : wmsOrder.status;
        await db.orders.update(existing.id, {
          status: nextStatus,
          requiredSkus: wmsOrder.requiredSkus,
          updatedAt: wmsOrder.updatedAt,
        } as Partial<Order>);
        result.updated += 1;
      } else {
        await db.orders.add({ ...(wmsOrder as Order), id: undefined });
        result.imported += 1;
      }
    } catch (e) {
      result.errors.push(
        `${mo.marketplace}:${mo.marketplaceOrderId}: ${e instanceof Error ? e.message : 'map error'}`,
      );
    }
  }
  return result;
}

/** Persist the raw normalized order for the marketplace order ledger. */
export async function recordMarketplaceOrders(orders: MarketplaceOrder[]): Promise<void> {
  const table = (db as unknown as { marketplaceOrders: {
    where: (k: string) => { equals: (v: string) => { first: () => Promise<{ id?: number } | undefined> } };
    update: (id: number, v: Record<string, unknown>) => Promise<void>;
    add: (v: Record<string, unknown>) => Promise<void>;
  } }).marketplaceOrders;
  for (const mo of orders) {
    const key = `${mo.connectionId}:${mo.marketplaceOrderId}`;
    const existing = await table.where('recordKey').equals(key).first();
    if (existing?.id) {
      await table.update(existing.id, { status: mo.status, updatedAt: new Date().toISOString() });
    } else {
      await table.add({ recordKey: key, ...mo, updatedAt: new Date().toISOString() });
    }
  }
}
