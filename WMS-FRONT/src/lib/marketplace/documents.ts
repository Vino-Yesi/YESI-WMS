/**
 * Marketplace Order Documents — Labels, Assembly Lists & Posting CSV
 *
 * The operator pipeline: pull fresh orders from the connected marketplace
 * clients (sealed API keys → adapters → gateway), then produce the physical
 * paperwork the floor runs on:
 *
 *   • Order labels (PDF)      — 100×150 mm Code128 posting-number labels,
 *                               2 per A4 page, ready for label sheets
 *   • Assembly list (PDF)     — SKU-grouped picking/assembly sheet with
 *                               barcode per SKU + per-order checkoff section
 *   • Posting CSV             — manifest-ready comma-separated file for
 *                               marketplace posting / carrier hand-off
 *
 * Barcodes reuse the same generator engine as the Barcode Generator module
 * (jsbarcode CODE128 + qrcode). Every generation is audit-logged.
 */

import { jsPDF } from 'jspdf';
import Papa from 'papaparse';
import JsBarcode from 'jsbarcode';
import QRCode from 'qrcode';
import { logAction } from '../db';
import type { MarketplaceOrder } from './types';
import { MARKETPLACE_LABELS } from './types';

// ─── barcode engine (shared with LocationBarcodeGenerator) ─────────────────

async function code128DataUrl(text: string, width = 220, height = 64, showText = true): Promise<string> {
  if (!text.trim()) return '';
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  try {
    JsBarcode(canvas, text, {
      format: 'CODE128',
      width: 2,
      height: height - (showText ? 18 : 6),
      displayValue: showText,
      font: 'monospace',
      textMargin: 2,
      fontSize: 12,
      background: '#ffffff',
      lineColor: '#111111',
      margin: 2,
    });
    return canvas.toDataURL('image/png');
  } catch {
    return '';
  }
}

async function qrDataUrl(text: string): Promise<string> {
  try {
    return await QRCode.toDataURL(text, { width: 128, margin: 1, color: { dark: '#111111', light: '#ffffff' } });
  } catch {
    return '';
  }
}

// ─── shared helpers ────────────────────────────────────────────────────────

function fmtDate(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : d.toISOString().slice(0, 16).replace('T', ' ');
}

function orderItemLines(order: MarketplaceOrder, max = 6): string[] {
  const lines = order.items.map((i) => `${i.sku} × ${i.quantity}${i.name ? ` — ${i.name.slice(0, 26)}` : ''}`);
  if (lines.length > max) {
    return [...lines.slice(0, max), `+ ${lines.length - max} more line(s)`];
  }
  return lines.length > 0 ? lines : ['(no item lines)'];
}

export interface GeneratedDocument {
  blob: Blob;
  filename: string;
  mime: string;
  /** human summary for the UI / audit */
  summary: string;
}

function pdfBlob(doc: jsPDF): Blob {
  return doc.output('blob');
}

function timestampTag(): string {
  return new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
}

// ─── 1. Order labels (PDF, 2 × 100×150 mm per A4 page) ──────────────────────

const LABEL_W_MM = 100;
const LABEL_H_MM = 150;
const PAGE_W_MM = 210;
const PAGE_H_MM = 297;

export async function generateOrderLabelsPdf(
  orders: MarketplaceOrder[],
  meta: { warehouseCode: string; tenantCode: string; generatedBy: string },
): Promise<GeneratedDocument> {
  const doc = new jsPDF({ unit: 'mm', format: 'a4', orientation: 'portrait' });
  const perPage = 2;
  let page = 0;
  let indexInPage = 0;

  for (let i = 0; i < orders.length; i++) {
    const order = orders[i];
    if (indexInPage === 0 && i > 0) {
      doc.addPage();
      page += 1;
    }
    const col = indexInPage % 2;
    const row = Math.floor(indexInPage / 2) % 2;
    const x = 5 + col * (LABEL_W_MM + 5);
    const y = 5 + row * (LABEL_H_MM + 5) + page * 0; // rows stack vertically, 2/page
    void row; // 2-per-page layout: left/right columns on one row per page

    // frame
    doc.setDrawColor(30, 30, 30);
    doc.setLineWidth(0.4);
    doc.rect(x, y, LABEL_W_MM, LABEL_H_MM);

    // header band
    doc.setFillColor(12, 26, 51);
    doc.rect(x, y, LABEL_W_MM, 12, 'F');
    doc.setTextColor(255, 255, 255);
    doc.setFontSize(11);
    doc.setFont('helvetica', 'bold');
    doc.text(MARKETPLACE_LABELS[order.marketplace], x + 3, y + 8);
    doc.setFontSize(7);
    doc.setFont('helvetica', 'normal');
    doc.text(`${meta.warehouseCode} · ${meta.tenantCode}`, x + LABEL_W_MM - 3, y + 8, { align: 'right' });

    // posting number barcode (the scan key)
    doc.setTextColor(20, 20, 20);
    doc.setFontSize(8);
    doc.setFont('helvetica', 'bold');
    doc.text('POSTING / ORDER BARCODE', x + 3, y + 19);
    const barcode = await code128DataUrl(order.marketplaceOrderId, 200, 58, true);
    if (barcode) {
      doc.addImage(barcode, 'PNG', x + 8, y + 21, LABEL_W_MM - 16, 22);
    } else {
      doc.setFontSize(12);
      doc.text(order.marketplaceOrderId, x + 8, y + 32);
    }

    // order meta
    doc.setFontSize(8.5);
    doc.setFont('helvetica', 'normal');
    const metaY = y + 50;
    doc.text(`Order: ${order.marketplaceOrderId}`, x + 3, metaY);
    doc.text(`Vendor status: ${order.vendorStatus ?? order.status}`, x + 3, metaY + 5);
    doc.text(`Placed: ${fmtDate(order.createdAt)}`, x + 3, metaY + 10);
    doc.text(`Ship by: ${fmtDate(order.shipBy)}`, x + 3, metaY + 15);
    if (order.deliveryMethod) doc.text(`Delivery: ${order.deliveryMethod}`, x + 3, metaY + 20);
    if (order.customer?.city) doc.text(`City: ${order.customer.city}`, x + 3, metaY + 25);

    // QR with full order id for fast re-scan
    const qr = await qrDataUrl(`${order.marketplace}:${order.marketplaceOrderId}`);
    if (qr) {
      doc.addImage(qr, 'PNG', x + LABEL_W_MM - 30, metaY - 2, 26, 26);
    }

    // items box
    const itemsY = metaY + 32;
    doc.setDrawColor(120, 120, 120);
    doc.setLineWidth(0.2);
    doc.rect(x + 3, itemsY, LABEL_W_MM - 6, 42);
    doc.setFontSize(8);
    doc.setFont('helvetica', 'bold');
    doc.text('ITEMS', x + 5, itemsY + 5);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    const lines = orderItemLines(order, 6);
    lines.forEach((line, li) => doc.text(line.slice(0, 46), x + 5, itemsY + 11 + li * 4.6));

    // footer
    doc.setFontSize(6.5);
    doc.setTextColor(110, 110, 110);
    doc.text(`YESI-WMS label · generated ${fmtDate(new Date().toISOString())} by ${meta.generatedBy} · ${i + 1}/${orders.length}`, x + 3, y + LABEL_H_MM - 4);

    indexInPage += 1;
    if (indexInPage === perPage) indexInPage = 0;
  }

  // single-order edge case: ensure at least the header band exists (handled above)
  await logAction(
    'MARKETPLACE_LABELS_GENERATED',
    `${orders.length} order label(s) PDF generated for ${meta.warehouseCode} by ${meta.generatedBy}`,
    meta.generatedBy,
  );

  return {
    blob: pdfBlob(doc),
    filename: `order-labels-${timestampTag()}.pdf`,
    mime: 'application/pdf',
    summary: `${orders.length} label(s) across ${Math.ceil(orders.length / perPage)} A4 page(s)`,
  };
}

// ─── 2. Assembly list (PDF, A4 picking sheet) ───────────────────────────────

export async function generateAssemblyListPdf(
  orders: MarketplaceOrder[],
  meta: { warehouseCode: string; tenantCode: string; generatedBy: string },
): Promise<GeneratedDocument> {
  const doc = new jsPDF({ unit: 'mm', format: 'a4', orientation: 'portrait' });
  const W = PAGE_W_MM - 20;
  let y = 14;

  // header
  doc.setFillColor(12, 26, 51);
  doc.rect(10, 10, W, 14, 'F');
  doc.setTextColor(255, 255, 255);
  doc.setFontSize(13);
  doc.setFont('helvetica', 'bold');
  doc.text('ASSEMBLY / PICKING LIST', 13, 17.5);
  doc.setFontSize(8);
  doc.setFont('helvetica', 'normal');
  doc.text(`${meta.tenantCode} · ${meta.warehouseCode} · generated ${fmtDate(new Date().toISOString())} by ${meta.generatedBy}`, 13, 21.5);

  y = 30;
  doc.setTextColor(30, 30, 30);
  doc.setFontSize(10);
  doc.setFont('helvetica', 'bold');
  doc.text(`Orders: ${orders.length} · Lines: ${orders.reduce((s, o) => s + o.items.length, 0)}`, 12, y);
  y += 4;

  // SKU consolidation (group by sku, sum qty)
  const bySku = new Map<string, { qty: number; name?: string; orders: string[] }>();
  for (const o of orders) {
    for (const item of o.items) {
      const key = item.sku.toUpperCase();
      const entry = bySku.get(key) ?? { qty: 0, name: item.name, orders: [] };
      entry.qty += item.quantity;
      if (entry.orders.length < 12) entry.orders.push(o.marketplaceOrderId);
      bySku.set(key, entry);
    }
  }

  doc.setFontSize(9);
  doc.setFont('helvetica', 'bold');
  doc.text('SECTION A — CONSOLIDATED BY SKU (total to pick)', 12, y);
  y += 3;
  doc.setDrawColor(30, 30, 30);
  doc.setLineWidth(0.3);
  doc.line(12, y, 12 + W, y);
  y += 5;

  const skuEntries = [...bySku.entries()].sort((a, b) => b[1].qty - a[1].qty);
  for (const [sku, entry] of skuEntries) {
    if (y > PAGE_H_MM - 30) {
      doc.addPage();
      y = 16;
    }
    // checkbox
    doc.setDrawColor(30, 30, 30);
    doc.rect(12, y - 3.5, 4.5, 4.5);
    // sku barcode (small)
    const bc = await code128DataUrl(sku, 160, 34, false);
    if (bc) {
      doc.addImage(bc, 'PNG', 19, y - 2, 30, 7);
    }
    doc.setFontSize(8.5);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(30, 30, 30);
    doc.text(`${sku}`, 52, y + 1.5);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    if (entry.name) doc.text(entry.name.slice(0, 44), 52, y + 5.5);
    doc.setFontSize(10);
    doc.setFont('helvetica', 'bold');
    doc.text(`× ${entry.qty}`, PAGE_W_MM - 20 - 18, y + 1.5, { align: 'right' });
    doc.setFontSize(6.5);
    doc.setFont('helvetica', 'normal');
    doc.text(entry.orders.join(', ').slice(0, 58), PAGE_W_MM - 20 - 62, y + 1.5, { align: 'right' });
    y += 11;
  }

  // per-order checkoff section
  doc.addPage();
  y = 16;
  doc.setFontSize(10);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(30, 30, 30);
  doc.text('SECTION B — PER-ORDER ASSEMBLY CHECKOFF', 12, y);
  y += 3;
  doc.setLineWidth(0.3);
  doc.line(12, y, 12 + W, y);
  y += 6;

  for (const order of orders) {
    if (y > PAGE_H_MM - 34) {
      doc.addPage();
      y = 16;
    }
    doc.setDrawColor(30, 30, 30);
    doc.rect(12, y - 3.5, 4.5, 4.5);
    const obc = await code128DataUrl(order.marketplaceOrderId, 160, 34, false);
    if (obc) {
      doc.addImage(obc, 'PNG', 19, y - 2.4, 36, 8);
    }
    doc.setFontSize(8);
    doc.setFont('helvetica', 'bold');
    doc.text(`${MARKETPLACE_LABELS[order.marketplace]} · ${order.marketplaceOrderId}`, 58, y + 1);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7);
    const lines = orderItemLines(order, 5);
    lines.forEach((line, li) => doc.text(line.slice(0, 52), 58, y + 5 + li * 4));
    y += 6 + lines.length * 4 + 3;
  }

  await logAction(
    'MARKETPLACE_ASSEMBLY_LIST_GENERATED',
    `Assembly list PDF for ${orders.length} order(s), ${skuEntries.length} SKU(s) generated by ${meta.generatedBy}`,
    meta.generatedBy,
  );

  return {
    blob: pdfBlob(doc),
    filename: `assembly-list-${timestampTag()}.pdf`,
    mime: 'application/pdf',
    summary: `${orders.length} order(s) · ${skuEntries.length} consolidated SKU line(s)`,
  };
}

// ─── 3. Posting CSV (manifest / posting file) ──────────────────────────────

export interface PostingCsvOptions {
  /** carrier-level tracking numbers, keyed by vendor order id (optional) */
  trackingByOrder?: Record<string, string>;
  /** posting batch reference written into every row */
  batchRef?: string;
}

export function generatePostingCsv(
  orders: MarketplaceOrder[],
  options: PostingCsvOptions = {},
): GeneratedDocument {
  const rows = orders.map((o) => {
    const totalQty = o.items.reduce((s, i) => s + i.quantity, 0);
    return {
      posting_number: o.marketplaceOrderId,
      marketplace: o.marketplace,
      marketplace_name: MARKETPLACE_LABELS[o.marketplace],
      wms_order_id: `${o.marketplace.toUpperCase()}-${o.marketplaceOrderId}`,
      status: o.vendorStatus ?? o.status,
      order_date: fmtDate(o.createdAt),
      ship_by: fmtDate(o.shipBy),
      delivery_method: o.deliveryMethod ?? '',
      customer_city: o.customer?.city ?? '',
      items: o.items.map((i) => `${i.sku} x${i.quantity}`).join('; '),
      sku_count: String(o.items.length),
      total_qty: String(totalQty),
      tracking_number: options.trackingByOrder?.[o.marketplaceOrderId] ?? '',
      batch_ref: options.batchRef ?? '',
      currency: o.currency ?? '',
      total_amount: o.total != null ? String(o.total) : '',
    };
  });

  const csv = Papa.unparse(rows, {
    quotes: true,
    delimiter: ',',
    newline: '\r\n',
  });
  const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' }); // BOM for Excel RU locale

  void logAction(
    'MARKETPLACE_POSTING_CSV_GENERATED',
    `Posting CSV for ${orders.length} order(s) (batch ${options.batchRef ?? 'adhoc'}) generated`,
  ).catch(() => undefined);

  return {
    blob,
    filename: `posting-${timestampTag()}.csv`,
    mime: 'text/csv;charset=utf-8',
    summary: `${rows.length} posting row(s), 16 columns`,
  };
}

// ─── download helper ────────────────────────────────────────────────────────

export function downloadDocument(doc: GeneratedDocument): void {
  const url = URL.createObjectURL(doc.blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = doc.filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
