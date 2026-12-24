import { describe, expect, it } from 'vitest';
import { inventoryOnHand, inventoryUnitCost, matchesActiveScope } from '@/lib/scope';
import { gatewayEdgeRequestHeaders } from '@/lib/telegram/gateway';
import { WMS_DEFAULT_WAREHOUSE, WMS_TENANT_CODE } from '@/lib/supabase';

const SCOPE = { tenantCode: 'YESI-FZCO', warehouseCode: 'DXB-FC1' };

describe('warehouse scope helpers', () => {
  it('keeps legacy unstamped rows visible on the device that created them', () => {
    expect(matchesActiveScope({}, SCOPE)).toBe(true);
  });

  it('accepts rows stamped for the active tenant and warehouse', () => {
    expect(matchesActiveScope({ tenantCode: 'YESI-FZCO', warehouseCode: 'DXB-FC1' }, SCOPE)).toBe(true);
  });

  it('rejects rows that belong to another warehouse', () => {
    expect(matchesActiveScope({ tenantCode: 'YESI-FZCO', warehouseCode: 'SHJ-HUB2' }, SCOPE)).toBe(false);
  });

  it('reads on-hand quantity from the inventory rollup field', () => {
    expect(inventoryOnHand({ stock: 12 })).toBe(12);
    expect(inventoryOnHand({ quantity: 4 })).toBe(4);
    expect(inventoryOnHand({})).toBe(0);
  });

  it('reads unit cost from costPerUnit before legacy aliases', () => {
    expect(inventoryUnitCost({ costPerUnit: 19.5 })).toBe(19.5);
    expect(inventoryUnitCost({ unitCost: 8 })).toBe(8);
    expect(inventoryUnitCost({})).toBe(0);
  });
});

describe('Telegram Gateway edge request contract', () => {
  it('sends both tenant and warehouse scope headers required by wms-api POSTs', () => {
    const headers = gatewayEdgeRequestHeaders();
    expect(headers['x-tenant-code']).toBe(WMS_TENANT_CODE);
    expect(headers['x-warehouse-code']).toBe(WMS_DEFAULT_WAREHOUSE);
    expect(headers['x-warehouse-code'].length).toBeGreaterThan(0);
  });
});
