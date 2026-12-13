/**
 * Offline document exporter (opt-in): regenerates the three marketplace documents
 * from a canned 3-order pull and writes them to exports/.
 *
 *   EXPORT_DOCS=1 npx vitest run src/__tests__/zz-export-documents.test.ts
 *
 * Without EXPORT_DOCS the test skips so the standard suite stays side-effect free.
 */
import { describe, it } from 'vitest';
import { writeFileSync, mkdirSync } from 'node:fs';
import {
  generateOrderLabelsPdf,
  generateAssemblyListPdf,
  generatePostingCsv,
} from '../lib/marketplace/documents';
import type { MarketplaceOrder } from '../lib/marketplace/types';

const orders: MarketplaceOrder[] = [
  {
    marketplace: 'ozon',
    marketplaceOrderId: '1005026-0001-1',
    connectionId: 'mock',
    displayNumber: '226001001',
    status: 'awaiting_packaging',
    vendorStatus: 'awaiting_packaging',
    createdAt: '2026-12-01T08:12:00Z',
    shipBy: '2026-12-04T10:00:00Z',
    customer: { name: 'Amina Al Suwaidi', city: 'Dubai', address: 'Marina Plaza, Tower 2, Apt 1401' },
    items: [
      { sku: 'SKU-PHOON-CASE', name: 'Tempered glass case, Phantom X2', quantity: 2, unitPrice: 185 },
      { sku: 'SKU-CABLE-C', name: 'USB-C braided cable 2m', quantity: 1, unitPrice: 375 },
    ],
    total: 745,
    currency: 'AED',
    deliveryMethod: 'Courier • Ozon DXB',
    pulledAt: '2026-12-03T03:17:19Z',
  },
  {
    marketplace: 'ozon',
    marketplaceOrderId: '1005026-0002-1',
    connectionId: 'mock',
    displayNumber: '226001002',
    status: 'awaiting_packaging',
    vendorStatus: 'awaiting_packaging',
    createdAt: '2026-12-01T11:47:00Z',
    shipBy: '2026-12-04T10:00:00Z',
    customer: { name: 'Rashid Kareem', city: 'Abu Dhabi', address: 'Corniche Rd, Bldg 14, Floor 6' },
    items: [
      { sku: 'SKU-TRIPOD-9', name: 'Aluminium tripod T9', quantity: 1, unitPrice: 248 },
      { sku: 'SKU-LENS-KIT', name: 'Lens cleaning kit', quantity: 2, unitPrice: 89 },
      { sku: 'SKU-SD-256', name: 'SD card 256GB V30', quantity: 1, unitPrice: 206.5 },
    ],
    total: 632.5,
    currency: 'AED',
    deliveryMethod: 'Pickup point • AD-014',
    pulledAt: '2026-12-03T03:17:19Z',
  },
  {
    marketplace: 'ozon',
    marketplaceOrderId: '1005026-0003-1',
    connectionId: 'mock',
    displayNumber: '226001003',
    status: 'awaiting_packaging',
    vendorStatus: 'awaiting_packaging',
    createdAt: '2026-12-02T09:05:00Z',
    shipBy: '2026-12-05T10:00:00Z',
    customer: { name: 'Layla Hassan', city: 'Sharjah', address: 'Al Khan Lagoon, Villa 22' },
    items: [{ sku: 'SKU-CABLE-C', name: 'USB-C braided cable 2m', quantity: 1, unitPrice: 375 }],
    total: 375,
    currency: 'AED',
    deliveryMethod: 'Courier • Ozon SHJ',
    pulledAt: '2026-12-03T03:17:19Z',
  },
];

describe('export marketplace documents', () => {
  it.skipIf(!process.env.EXPORT_DOCS)('writes labels pdf, assembly pdf and posting csv to exports/', async () => {
    mkdirSync('exports', { recursive: true });
    const meta = { warehouseCode: 'DXB-FC1', tenantCode: 'YESI-FZCO', generatedBy: 'admin' };

    const labels = await generateOrderLabelsPdf(orders, meta);
    writeFileSync(`exports/${labels.filename}`, Buffer.from(await labels.blob.arrayBuffer()));

    const assembly = await generateAssemblyListPdf(orders, meta);
    writeFileSync(`exports/${assembly.filename}`, Buffer.from(await assembly.blob.arrayBuffer()));

    const csv = generatePostingCsv(orders, { batchRef: 'POST-2026-1203' });
    writeFileSync(`exports/${csv.filename}`, Buffer.from(await csv.blob.arrayBuffer()));

    console.log('EXPORTED:', [labels.filename, assembly.filename, csv.filename].join(', '),
      '| summaries:', JSON.stringify([labels.summary, assembly.summary, csv.summary]));
  });
});
