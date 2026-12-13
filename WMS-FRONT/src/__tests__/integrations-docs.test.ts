/**
 * Integration Security & Marketplace Documents Suite
 *
 * Part 1 — secured integration endpoints: sealed credentials (no plaintext in
 * config JSON), legacy plaintext stripping, transport validation (HTTPS + SSRF),
 * audited reachability probes with redaction.
 *
 * Part 2 — marketplace order documents generated from API-key pulls:
 * posting CSV structure/escaping (RFC 4180), order-labels PDF, assembly list PDF.
 */
import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { db } from '@/lib/db';
import {
  saveEndpointCredentials,
  openEndpointCredentials,
  clearEndpointCredentials,
  readEndpointFingerprints,
  validateEndpointUrl,
  testEndpointConnection,
} from '@/lib/integrations/secureEndpoints';
import {
  generatePostingCsv,
  generateOrderLabelsPdf,
  generateAssemblyListPdf,
} from '@/lib/marketplace/documents';
import type { MarketplaceOrder } from '@/lib/marketplace/types';
import type { IntegrationEndpoint } from '@/lib/db';

async function blobBytes(blob: Blob): Promise<Uint8Array> {
  return new Uint8Array(await blob.arrayBuffer());
}

async function addEndpoint(overrides: Partial<IntegrationEndpoint> = {}): Promise<number> {
  return db.integrationEndpoints.add({
    name: 'Shopify OMS',
    type: 'oms',
    provider: 'Shopify',
    config: JSON.stringify({ endpoint: 'https://oms.example.com/api', authType: 'api_key' }),
    status: 'active',
    syncInterval: 60,
    recordsSynced: 0,
    errorCount: 0,
    createdAt: new Date().toISOString(),
    ...overrides,
  } as IntegrationEndpoint);
}

function sampleOrder(marketplaceOrderId: string, marketplace: MarketplaceOrder['marketplace'] = 'ozon'): MarketplaceOrder {
  return {
    marketplace,
    marketplaceOrderId,
    connectionId: 'conn-docs-1',
    status: 'awaiting_packaging',
    createdAt: '2026-12-01T09:00:00Z',
    shipBy: '2026-12-03T18:00:00Z',
    items: [
      { sku: 'SKU-001', vendorCode: 'SKU-001', name: 'Phone Case Gel', quantity: 2, unitPrice: 1745 },
      { sku: 'SKU-002', name: 'tempered "glass, protector"', quantity: 1 },
    ],
    customer: { city: 'Москва', name: 'Ivan P.' },
    total: 5990,
    currency: 'RUB',
    deliveryMethod: 'OzonCourier',
    vendorStatus: 'awaiting_packaging',
    pulledAt: new Date().toISOString(),
  };
}

beforeEach(async () => {
  await Promise.all([
    db.integrationEndpoints.clear(),
    db.marketplaceOrders.clear(),
    db.auditLogs.clear(),
  ]);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ═══════════════════════════════════════════════════════════════════════════

describe('secured integration endpoints — vault', () => {
  it('roundtrips credentials through the AES-GCM vault', async () => {
    const id = await addEndpoint();
    await saveEndpointCredentials(id, { apiKey: 'shp_live_key_1234567890', webhookSecret: 'whsec_zz_abcdef0123456789' });
    const opened = await openEndpointCredentials(id);
    expect(opened?.apiKey).toBe('shp_live_key_1234567890');
    expect(opened?.webhookSecret).toBe('whsec_zz_abcdef0123456789');
  });

  it('persists only ciphertext + fingerprints in config — never plaintext secrets', async () => {
    const id = await addEndpoint();
    const secret = 'super_plain_secret_key_99';
    await saveEndpointCredentials(id, { apiKey: secret });
    const row = await db.integrationEndpoints.get(id);
    expect(row).toBeTruthy();
    expect(row!.config).not.toContain(secret);
    expect(row!.config).not.toContain('"apiKey":"');
    const fps = readEndpointFingerprints(row!);
    expect(Object.keys(fps)).toContain('apiKey');
    expect(fps.apiKey?.masked).toBe(`••••${secret.slice(-4)}`);
  });

  it('strips legacy plaintext apiKey fields from historical config JSON', async () => {
    const id = await db.integrationEndpoints.add({
      name: 'Legacy ERP',
      type: 'erp',
      provider: 'Legacy',
      // historical row with a plaintext apiKey inside config
      config: JSON.stringify({ endpoint: 'https://erp.example.com', authType: 'api_key', apiKey: 'old_leaked_key_123' }),
      status: 'active',
      syncInterval: 60,
      recordsSynced: 0,
      errorCount: 0,
      createdAt: new Date().toISOString(),
    } as IntegrationEndpoint);
    await saveEndpointCredentials(id, { apiKey: 'new_sealed_key_456789' });
    const row = await db.integrationEndpoints.get(id);
    expect(row!.config).not.toContain('old_leaked_key_123');
    const opened = await openEndpointCredentials(id);
    expect(opened?.apiKey).toBe('new_sealed_key_456789');
  });

  it('clear wipes the envelope and fingerprints', async () => {
    const id = await addEndpoint();
    await saveEndpointCredentials(id, { apiKey: 'wipe_target_12345678' });
    await clearEndpointCredentials(id);
    expect(await openEndpointCredentials(id)).toBeNull();
    const row = await db.integrationEndpoints.get(id);
    expect(readEndpointFingerprints(row!)).toEqual({});
  });
});

describe('secured integration endpoints — transport validation', () => {
  it('rejects plain http and private hosts at save time', () => {
    expect(() => validateEndpointUrl('http://api.example.com/v1')).toThrow(/HTTPS/);
    expect(() => validateEndpointUrl('https://127.0.0.1/api')).toThrow(/private/i);
    expect(() => validateEndpointUrl('https://10.0.0.9/api')).toThrow(/private/i);
    expect(() => validateEndpointUrl('https://192.168.1.5/api')).toThrow(/private/i);
    expect(() => validateEndpointUrl('https://localhost:8080')).toThrow(/private/i);
    expect(validateEndpointUrl('https://api.example.com/v1')).toBe('https://api.example.com/v1');
    expect(validateEndpointUrl('   ')).toBe('');
  });

  it('probes endpoints with the sealed API key and updates status + audit', async () => {
    const id = await addEndpoint();
    await saveEndpointCredentials(id, { apiKey: 'probe_secret_key_09876' });

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe('https://oms.example.com/api');
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer probe_secret_key_09876');
      return new Response('{"ok":true}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await testEndpointConnection(id, 'admin');
    expect(result.ok).toBe(true);
    expect(result.message).toContain('reachable');
    const row = await db.integrationEndpoints.get(id);
    expect(row?.status).toBe('active');
    const audit = await db.auditLogs.where('action').equals('INTEGRATION_PROBE').toArray();
    expect(audit.some((a) => a.details.includes('reachable'))).toBe(true);
  });

  it('probe failures land on the endpoint with a redacted error', async () => {
    const id = await addEndpoint();
    await saveEndpointCredentials(id, { apiKey: 'bad_key_leak_value_777' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":"bad_key_leak_value_777 invalid"}', { status: 403 })));

    const result = await testEndpointConnection(id, 'admin');
    expect(result.ok).toBe(false);
    expect(result.message).not.toContain('bad_key_leak_value_777');
    const row = await db.integrationEndpoints.get(id);
    expect(row?.status).toBe('error');
  });

  it('probe refuses insecure URLs before any network call', async () => {
    const id = await db.integrationEndpoints.add({
      name: 'Insecure',
      type: 'custom',
      provider: 'X',
      config: JSON.stringify({ endpoint: 'http://insecure.example.com', authType: 'api_key' }),
      status: 'active',
      syncInterval: 60,
      recordsSynced: 0,
      errorCount: 0,
      createdAt: new Date().toISOString(),
    } as IntegrationEndpoint);
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const result = await testEndpointConnection(id, 'admin');
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/HTTPS/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════

describe('posting CSV generation', () => {
  it('produces a manifest-ready CSV with BOM and correct columns', async () => {
    const doc = generatePostingCsv([sampleOrder('47201354-0001-1')], { batchRef: 'POST-2026-1203' });
    expect(doc.mime).toContain('text/csv');
    expect(doc.filename).toMatch(/^posting-.*\.csv$/);
    const raw = await blobBytes(doc.blob);
    expect(raw[0]).toBe(0xEF); // Excel-safe UTF-8 BOM (EF BB BF)
    expect(raw[1]).toBe(0xBB);
    expect(raw[2]).toBe(0xBF);
    const text = new TextDecoder().decode(raw);
    expect(text).toContain('posting_number');
    expect(text).toContain('47201354-0001-1');
    expect(text).toContain('OZON-47201354-0001-1');
    expect(text).toContain('SKU-001 x2; SKU-002 x1');
    expect(text).toContain('POST-2026-1203');
    expect(text).toContain('Москва');
    expect(text).toContain('"2"'); // quoted total_qty
  });

  it('escapes commas and quotes in field values per RFC 4180', async () => {
    const tricky: MarketplaceOrder = {
      ...sampleOrder('CSV-ESC-1', 'wildberries'),
      customer: { city: 'Rostov "on" Don, RUS' },
    };
    const doc = generatePostingCsv([tricky]);
    const text = new TextDecoder().decode(await blobBytes(doc.blob));
    const dataLine = text.split('\r\n').find((l) => l.includes('CSV-ESC-1'));
    expect(dataLine).toBeTruthy();
    // count separators outside double quotes → 16 columns → 15 separators
    const commasOutsideQuotes = (dataLine!.match(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/g) ?? []).length;
    expect(commasOutsideQuotes).toBe(15);
    // embedded quotes doubled + whole field quoted → comma stays inside the field
    expect(dataLine).toContain('""on"" Don, RUS');
  });

  it('includes tracking numbers when provided', async () => {
    const doc = generatePostingCsv([sampleOrder('TRK-1')], { trackingByOrder: { 'TRK-1': 'RU123456789' } });
    const text = new TextDecoder().decode(await blobBytes(doc.blob));
    expect(text).toContain('RU123456789');
  });
});

describe('order labels PDF', () => {
  it('generates a valid PDF blob for pulled orders', async () => {
    const orders = [sampleOrder('LBL-0001-1'), sampleOrder('LBL-0002-1'), sampleOrder('LBL-0003-1')];
    const doc = await generateOrderLabelsPdf(orders, { warehouseCode: 'DXB-FC1', tenantCode: 'YESI-FZCO', generatedBy: 'admin' });
    expect(doc.mime).toBe('application/pdf');
    expect(doc.filename).toMatch(/^order-labels-.*\.pdf$/);
    expect(doc.summary).toContain('3 label(s)');
    const bytes = await blobBytes(doc.blob);
    expect(bytes.length).toBeGreaterThan(1000);
    expect(String.fromCharCode(...bytes.slice(0, 5))).toBe('%PDF-');
    const audit = await db.auditLogs.where('action').equals('MARKETPLACE_LABELS_GENERATED').toArray();
    expect(audit).toHaveLength(1);
  }, 30_000);

  it('handles orders without item lines gracefully', async () => {
    const bare: MarketplaceOrder = { ...sampleOrder('BARE-1'), items: [] };
    const doc = await generateOrderLabelsPdf([bare], { warehouseCode: 'DXB-FC1', tenantCode: 'T', generatedBy: 'admin' });
    const bytes = await blobBytes(doc.blob);
    expect(String.fromCharCode(...bytes.slice(0, 5))).toBe('%PDF-');
    expect(bytes.length).toBeGreaterThan(1000);
  }, 30_000);
});

describe('assembly list PDF', () => {
  it('consolidates SKU totals across orders and emits a valid PDF', async () => {
    const orders = [
      sampleOrder('ASM-1'),
      { ...sampleOrder('ASM-2'), items: [{ sku: 'SKU-001', quantity: 1 }] },
    ];
    const doc = await generateAssemblyListPdf(orders, { warehouseCode: 'DXB-FC1', tenantCode: 'YESI-FZCO', generatedBy: 'admin' });
    expect(doc.summary).toContain('2 order(s)');
    expect(doc.summary).toContain('2 consolidated SKU');
    const bytes = await blobBytes(doc.blob);
    expect(bytes.length).toBeGreaterThan(1000);
    expect(String.fromCharCode(...bytes.slice(0, 5))).toBe('%PDF-');
    const audit = await db.auditLogs.where('action').equals('MARKETPLACE_ASSEMBLY_LIST_GENERATED').toArray();
    expect(audit).toHaveLength(1);
  }, 30_000);

  it('reports SKU-line summary for mixed quantities', async () => {
    const orders: MarketplaceOrder[] = [
      { ...sampleOrder('Q-1'), items: [{ sku: 'SKU-LOW', quantity: 1 }] },
      { ...sampleOrder('Q-2'), items: [{ sku: 'SKU-HIGH', quantity: 9 }] },
    ];
    const doc = await generateAssemblyListPdf(orders, { warehouseCode: 'W', tenantCode: 'T', generatedBy: 'admin' });
    expect(doc.summary).toContain('2 consolidated SKU');
  }, 30_000);
});
