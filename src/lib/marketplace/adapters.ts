/**
 * Marketplace Adapters — vendor payload ↔ normalized order mapping.
 *
 * Raw vendor JSON exists ONLY inside these functions. Everything crossing back
 * into the WMS is a `MarketplaceOrder` (or a typed result). Adapters never
 * touch fetch(): they assemble headers/bodies and call `gatewayRequest`.
 */

import { gatewayRequest } from './httpClient';
import type {
  ConnectionSecrets,
  MarketplaceId,
  MarketplaceOrder,
  MarketplaceOrderItem,
  MarketplaceOrderStatus,
} from './types';

// ─── base URLs (production endpoints) ───────────────────────────────────────

export const MARKETPLACE_BASE_URLS: Record<MarketplaceId, string> = {
  ozon: 'https://api-seller.ozon.ru',
  wildberries: 'https://orders-api.wildberries.ru',
  yandex: 'https://api.partner.market.yandex.ru',
};

export function resolveBaseUrl(marketplace: MarketplaceId, secrets: ConnectionSecrets): string {
  const override = secrets.baseUrlOverride?.trim();
  if (override) {
    // gatewayRequest still enforces HTTPS + SSRF rules on the final URL
    if (!/^https:\/\//i.test(override)) {
      throw new Error('baseUrlOverride must start with https://');
    }
    return override.replace(/\/+$/, '');
  }
  return MARKETPLACE_BASE_URLS[marketplace];
}

// ─── vendor status → normalized status ──────────────────────────────────────

export function normalizeOzonStatus(raw: string): MarketplaceOrderStatus {
  switch (raw) {
    case 'awaiting_packaging':
    case 'awaiting_registration':
    case 'awaiting_delivering':
    case 'awaiting_pay':
    case 'validating':
      return 'awaiting_packaging';
    case 'delivering':
      return 'shipped';
    case 'delivered':
      return 'delivered';
    case 'cancelled':
    case 'canceled':
      return 'cancelled';
    case 'returned':
      return 'returned';
    default:
      return 'new';
  }
}

export function normalizeWildberriesStatus(raw: string): MarketplaceOrderStatus {
  switch (raw) {
    case 'new':
    case 'new_or_agency':
      return 'new';
    case 'sold':
      return 'delivered';
    case 'cancel':
      return 'cancelled';
    case 'return':
      return 'returned';
    default:
      return 'new';
  }
}

export function normalizeYandexStatus(raw: string): MarketplaceOrderStatus {
  switch (raw) {
    case 'PLACING':
    case 'UNPAID':
      return 'new';
    case 'PROCESSING':
    case 'PENDING':
      return 'awaiting_packaging';
    case 'SHIPPED':
      return 'shipped';
    case 'DELIVERED':
      return 'delivered';
    case 'CANCELLED':
    case 'CANCELLATION':
      return 'cancelled';
    case 'RETURNED':
    case 'PARTIALLY_RETURNED':
      return 'returned';
    default:
      return 'new';
  }
}

// ─── adapter interface ──────────────────────────────────────────────────────

export interface PullOptions {
  /** ISO date or unix seconds depending on vendor; adapters normalize */
  since?: string;
  limit?: number;
  /** vendor pagination cursor */
  cursor?: string;
  /** vendor status filter, normalized upstream */
  statuses?: MarketplaceOrderStatus[];
  campaignId?: string;
}

export interface PullResult {
  ok: boolean;
  orders: MarketplaceOrder[];
  nextCursor?: string;
  message?: string;
}

export interface PushOp {
  op: 'ship_posting' | 'set_tracking' | 'attach_supply' | 'set_status';
  connectionId: string;
  payload: Record<string, unknown>;
}

export interface PushResult {
  ok: boolean;
  message: string;
  /** vendor response data for troubleshooting (already sanitized) */
  data?: unknown;
}

export interface TestConnectionResult {
  ok: boolean;
  message: string;
  details?: Record<string, unknown>;
}

export interface MarketplaceAdapter {
  id: MarketplaceId;
  authMethod: 'api_key' | 'oauth2';
  testConnection(secrets: ConnectionSecrets): Promise<TestConnectionResult>;
  pullOrders(secrets: ConnectionSecrets, opts: PullOptions): Promise<PullResult>;
  fetchOrder(secrets: ConnectionSecrets, vendorOrderId: string, opts?: { campaignId?: string }): Promise<MarketplaceOrder | null>;
  pushUpdate(secrets: ConnectionSecrets, pushOp: PushOp): Promise<PushResult>;
}

// ─── Ozon Seller API ────────────────────────────────────────────────────────

export const ozonAdapter: MarketplaceAdapter = {
  id: 'ozon',
  authMethod: 'api_key',

  async testConnection(secrets) {
    if (!secrets.apiKey || !secrets.clientId) {
      return { ok: false, message: 'Ozon requires both Client-Id and Api-Key.' };
    }
    const resp = await gatewayRequest({
      marketplace: 'ozon',
      method: 'POST',
      url: `${resolveBaseUrl('ozon', secrets)}/v1/warehouse/list`,
      headers: ozonHeaders(secrets),
      body: JSON.stringify({}),
      redact: [secrets.apiKey],
    });
    if (!resp.ok) return { ok: false, message: resp.error ?? `HTTP ${resp.status}` };
    return { ok: true, message: 'Ozon Seller API reachable.', details: { warehouses: countArray(resp.data) } };
  },

  async pullOrders(secrets, opts) {
    const since = opts.since ?? new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
    const until = new Date().toISOString();
    const body = {
      dir: 'ASC',
      filter: { since, to: until, status: '' },
      limit: Math.min(opts.limit ?? 200, 1000),
      last_id: Number(opts.cursor ?? 0) || 0,
    };
    const resp = await gatewayRequest<{ result?: { postings?: unknown[]; last_id?: number } }>({
      marketplace: 'ozon',
      method: 'POST',
      url: `${resolveBaseUrl('ozon', secrets)}/v3/posting/fbs/list`,
      headers: ozonHeaders(secrets),
      body: JSON.stringify(body),
      redact: [secrets.apiKey],
    });
    if (!resp.ok) return { ok: false, orders: [], message: resp.error };
    const postings = resp.data?.result?.postings ?? [];
    return {
      ok: true,
      orders: postings.map((p) => mapOzonPosting(p as Record<string, unknown>, '')),
      nextCursor: resp.data?.result?.last_id ? String(resp.data.result.last_id) : undefined,
    };
  },

  async fetchOrder(secrets, vendorOrderId) {
    const resp = await gatewayRequest({
      marketplace: 'ozon',
      method: 'POST',
      url: `${resolveBaseUrl('ozon', secrets)}/v3/posting/fbs/get`,
      headers: ozonHeaders(secrets),
      body: JSON.stringify({ posting_number: vendorOrderId, with: { products: true } }),
      redact: [secrets.apiKey],
    });
    if (!resp.ok) return null;
    const root = resp.data as Record<string, unknown> | null;
    const posting = (root?.result ?? root) as Record<string, unknown> | undefined;
    if (!posting) return null;
    return mapOzonPosting(posting, '');
  },

  async pushUpdate(secrets, pushOp) {
    if (pushOp.op === 'ship_posting') {
      const resp = await gatewayRequest({
        marketplace: 'ozon',
        method: 'POST',
        url: `${resolveBaseUrl('ozon', secrets)}/v4/posting/fbs/ship`,
        headers: ozonHeaders(secrets),
        body: JSON.stringify(pushOp.payload),
        redact: [secrets.apiKey],
      });
      return resp.ok
        ? { ok: true, message: 'Posting shipped (assembly confirmed).', data: resp.data }
        : { ok: false, message: resp.error ?? `HTTP ${resp.status}` };
    }
    if (pushOp.op === 'set_tracking') {
      const resp = await gatewayRequest({
        marketplace: 'ozon',
        method: 'POST',
        url: `${resolveBaseUrl('ozon', secrets)}/v1/posting/fbs/set-tracking-number`,
        headers: ozonHeaders(secrets),
        body: JSON.stringify(pushOp.payload),
        redact: [secrets.apiKey],
      });
      return resp.ok
        ? { ok: true, message: 'Tracking number pushed.', data: resp.data }
        : { ok: false, message: resp.error ?? `HTTP ${resp.status}` };
    }
    return { ok: false, message: `Unsupported Ozon push op: ${pushOp.op}` };
  },
};

function ozonHeaders(secrets: ConnectionSecrets): Record<string, string> {
  return {
    'Client-Id': secrets.clientId ?? '',
    'Api-Key': secrets.apiKey ?? '',
    'Content-Type': 'application/json',
  };
}

interface OzonProductLine {
  sku?: number | string;
  article?: string;
  offer_id?: string;
  quantity?: number;
  price?: string | number;
  name?: string;
}

export function mapOzonPosting(p: Record<string, unknown>, connectionId: string): MarketplaceOrder {
  const rawProducts = (p.products as OzonProductLine[] | undefined) ?? [];
  const items: MarketplaceOrderItem[] = rawProducts.map((prod) => ({
    sku: String(prod.offer_id ?? prod.article ?? prod.sku ?? ''),
    vendorCode: prod.offer_id,
    name: prod.name,
    quantity: Number(prod.quantity ?? 1),
    unitPrice: prod.price != null ? Number(prod.price) : undefined,
  }));
  return {
    marketplace: 'ozon',
    marketplaceOrderId: String(p.posting_number ?? ''),
    connectionId,
    displayNumber: p.order_number ? String(p.order_number) : undefined,
    status: normalizeOzonStatus(String(p.status ?? '')),
    createdAt: String(p.in_process_at ?? p.created_at ?? new Date().toISOString()),
    shipBy: p.shipment_date ? String(p.shipment_date) : undefined,
    items,
    customer: {
      name: p.customer ? String(p.customer) : undefined,
      city: p.city ? String(p.city) : undefined,
      address: p.address ? String(p.address) : undefined,
    },
    total: p.price != null ? Number(p.price) : undefined,
    currency: p.currency_code ? String(p.currency_code) : undefined,
    deliveryMethod: (p.delivery_method as { name?: string } | undefined)?.name
      ? String((p.delivery_method as { name?: string }).name)
      : undefined,
    vendorStatus: String(p.status ?? ''),
    pulledAt: new Date().toISOString(),
  };
}

// ─── Wildberries Seller API ─────────────────────────────────────────────────

export const wildberriesAdapter: MarketplaceAdapter = {
  id: 'wildberries',
  authMethod: 'api_key',

  async testConnection(secrets) {
    if (!secrets.apiKey) {
      return { ok: false, message: 'Wildberries requires an API token (Authorization header).' };
    }
    const resp = await gatewayRequest({
      marketplace: 'wildberries',
      method: 'GET',
      url: 'https://marketplace-api.wildberries.ru/api/v3/marketplaces',
      headers: wbHeaders(secrets),
      redact: [secrets.apiKey],
    });
    if (!resp.ok) return { ok: false, message: resp.error ?? `HTTP ${resp.status}` };
    return { ok: true, message: 'Wildberries API reachable.', details: { warehouses: countArray(resp.data) } };
  },

  async pullOrders(secrets, opts) {
    const dateFrom = Math.floor(
      (opts.since ? new Date(opts.since).getTime() : Date.now() - 7 * 24 * 3600 * 1000) / 1000,
    );
    const params = new URLSearchParams({
      limit: String(Math.min(opts.limit ?? 1000, 1000)),
      dateFrom: String(dateFrom),
    });
    if (opts.cursor) params.set('nextCursor', opts.cursor);
    const resp = await gatewayRequest<{ orders?: unknown[]; nextCursor?: string }>({
      marketplace: 'wildberries',
      method: 'GET',
      url: `${resolveBaseUrl('wildberries', secrets)}/api/v3/orders?${params.toString()}`,
      headers: wbHeaders(secrets),
      redact: [secrets.apiKey],
    });
    if (!resp.ok) return { ok: false, orders: [], message: resp.error };
    const orders = resp.data?.orders ?? [];
    return {
      ok: true,
      orders: orders.map((o) => mapWildberriesOrder(o as Record<string, unknown>, '')),
      nextCursor: resp.data?.nextCursor ?? undefined,
    };
  },

  async fetchOrder(secrets, vendorOrderId) {
    // WB v3 has no single-order GET; pull a recent window and match
    const pull = await this.pullOrders(secrets, { since: new Date(Date.now() - 14 * 24 * 3600 * 1000).toISOString() });
    if (!pull.ok) return null;
    return pull.orders.find((o) => o.marketplaceOrderId === vendorOrderId) ?? null;
  },

  async pushUpdate(secrets, pushOp) {
    if (pushOp.op === 'attach_supply') {
      const supplyId = pushOp.payload.supplyId as string | undefined;
      const orderIds = (pushOp.payload.orderIds as string[]) ?? [];
      if (!supplyId || orderIds.length === 0) {
        return { ok: false, message: 'attach_supply requires supplyId and orderIds.' };
      }
      const resp = await gatewayRequest({
        marketplace: 'wildberries',
        method: 'PATCH',
        url: `https://marketplace-api.wildberries.ru/api/v3/supplies/${encodeURIComponent(supplyId)}/orders`,
        headers: wbHeaders(secrets),
        body: JSON.stringify({ orders: orderIds }),
        redact: [secrets.apiKey],
      });
      return resp.ok
        ? { ok: true, message: `${orderIds.length} order(s) attached to supply ${supplyId}.`, data: resp.data }
        : { ok: false, message: resp.error ?? `HTTP ${resp.status}` };
    }
    return { ok: false, message: `Unsupported Wildberries push op: ${pushOp.op}` };
  },
};

function wbHeaders(secrets: ConnectionSecrets): Record<string, string> {
  // WB expects the raw token in Authorization (no "Bearer" prefix)
  return {
    Authorization: secrets.apiKey ?? '',
    'Content-Type': 'application/json',
  };
}

export function mapWildberriesOrder(o: Record<string, unknown>, connectionId: string): MarketplaceOrder {
  const createdUnix = Number(o.createdAt ?? o.date ?? 0);
  const items: MarketplaceOrderItem[] = [
    {
      sku: String(o.article ?? o.supplierArticle ?? o.nmId ?? ''),
      vendorCode: o.supplierArticle ? String(o.supplierArticle) : undefined,
      name: o.warehouseName ? String(o.warehouseName) : undefined,
      quantity: 1,
      unitPrice: o.price != null ? Number(o.price) / 100 : undefined,
    },
  ];
  return {
    marketplace: 'wildberries',
    marketplaceOrderId: String(o.id ?? ''),
    connectionId,
    status: normalizeWildberriesStatus(String(o.status ?? 'new')),
    createdAt: createdUnix
      ? new Date(createdUnix * (createdUnix > 1e11 ? 1 : 1000)).toISOString()
      : new Date().toISOString(),
    items,
    deliveryMethod: o.warehouseName ? String(o.warehouseName) : undefined,
    vendorStatus: String(o.status ?? 'new'),
    pulledAt: new Date().toISOString(),
  };
}

// ─── Yandex Market Partner API ──────────────────────────────────────────────

export const yandexAdapter: MarketplaceAdapter = {
  id: 'yandex',
  authMethod: 'oauth2',

  async testConnection(secrets) {
    if (!secrets.accessToken) {
      return { ok: false, message: 'Yandex Market requires an OAuth 2.0 access token. Run the authorization flow.' };
    }
    const resp = await gatewayRequest({
      marketplace: 'yandex',
      method: 'GET',
      url: `${resolveBaseUrl('yandex', secrets)}/v2/campaigns`,
      headers: yandexHeaders(secrets),
      redact: [secrets.accessToken],
    });
    if (!resp.ok) return { ok: false, message: resp.error ?? `HTTP ${resp.status}` };
    return { ok: true, message: 'Yandex Market API reachable.', details: { campaigns: countArray(resp.data) } };
  },

  async pullOrders(secrets, opts) {
    if (!secrets.accessToken) return { ok: false, orders: [], message: 'Not authorized (no access token).' };
    const campaignId = opts.campaignId ?? secrets.clientId ?? '';
    if (!campaignId) return { ok: false, orders: [], message: 'campaignId is required (store under connection scopes).' };
    const params = new URLSearchParams({ pageSize: String(Math.min(opts.limit ?? 200, 200)) });
    if (opts.since) params.set('fromDate', opts.since.slice(0, 10));
    if (opts.cursor) params.set('page_token', opts.cursor);
    const resp = await gatewayRequest<{ orders?: unknown[]; paging?: { nextPageToken?: string } }>({
      marketplace: 'yandex',
      method: 'GET',
      url: `${resolveBaseUrl('yandex', secrets)}/v2/campaigns/${encodeURIComponent(campaignId)}/orders?${params.toString()}`,
      headers: yandexHeaders(secrets),
      redact: [secrets.accessToken],
    });
    if (!resp.ok) return { ok: false, orders: [], message: resp.error };
    return {
      ok: true,
      orders: (resp.data?.orders ?? []).map((o) => mapYandexOrder(o as Record<string, unknown>, '')),
      nextCursor: resp.data?.paging?.nextPageToken,
    };
  },

  async fetchOrder(secrets, vendorOrderId, opts) {
    const campaignId = opts?.campaignId ?? secrets.clientId ?? '';
    if (!campaignId) return null;
    const resp = await gatewayRequest<{ order?: Record<string, unknown> }>({
      marketplace: 'yandex',
      method: 'GET',
      url: `${resolveBaseUrl('yandex', secrets)}/v2/campaigns/${encodeURIComponent(campaignId)}/orders/${encodeURIComponent(vendorOrderId)}`,
      headers: yandexHeaders(secrets),
      redact: [secrets.accessToken],
    });
    if (!resp.ok) return null;
    const order = (resp.data?.order ?? resp.data) as Record<string, unknown> | undefined;
    return order ? mapYandexOrder(order, '') : null;
  },

  async pushUpdate(secrets, pushOp) {
    if (pushOp.op !== 'set_status') {
      return { ok: false, message: `Unsupported Yandex push op: ${pushOp.op}` };
    }
    const campaignId = (pushOp.payload.campaignId as string) ?? secrets.clientId ?? '';
    const orderId = pushOp.payload.orderId as string;
    const status = pushOp.payload.status as string;
    if (!campaignId || !orderId || !status) {
      return { ok: false, message: 'set_status requires campaignId, orderId and status.' };
    }
    const resp = await gatewayRequest({
      marketplace: 'yandex',
      method: 'PUT',
      url: `${resolveBaseUrl('yandex', secrets)}/v2/campaigns/${encodeURIComponent(campaignId)}/orders/${encodeURIComponent(orderId)}/status`,
      headers: yandexHeaders(secrets),
      body: JSON.stringify({ status }),
      redact: [secrets.accessToken],
    });
    return resp.ok
      ? { ok: true, message: `Yandex order ${orderId} → ${status}.`, data: resp.data }
      : { ok: false, message: resp.error ?? `HTTP ${resp.status}` };
  },
};

function yandexHeaders(secrets: ConnectionSecrets): Record<string, string> {
  return {
    Authorization: `Bearer ${secrets.accessToken ?? ''}`,
    'Content-Type': 'application/json',
  };
}

export function mapYandexOrder(o: Record<string, unknown>, connectionId: string): MarketplaceOrder {
  interface YandexItem {
    offerId?: string;
    offerName?: string;
    count?: number;
    price?: number;
  }
  const rawItems = (o.items as YandexItem[] | undefined) ?? [];
  const items: MarketplaceOrderItem[] = rawItems.map((item) => ({
    sku: String(item.offerId ?? ''),
    name: item.offerName,
    quantity: Number(item.count ?? 1),
    unitPrice: item.price,
  }));
  return {
    marketplace: 'yandex',
    marketplaceOrderId: String(o.id ?? ''),
    connectionId,
    displayNumber: o.fakeOrderId != null ? String(o.fakeOrderId) : undefined,
    status: normalizeYandexStatus(String(o.status ?? '')),
    createdAt: o.creationDate ? new Date(String(o.creationDate)).toISOString() : new Date().toISOString(),
    shipBy: o.shipmentDate ? String(o.shipmentDate) : undefined,
    items,
    customer: {
      city: (o.delivery as { region?: { name?: string } } | undefined)?.region?.name
        ? String((o.delivery as { region?: { name?: string } }).region!.name)
        : undefined,
    },
    total: o.itemsTotal != null ? Number(o.itemsTotal) : undefined,
    currency: o.currency ? String(o.currency) : undefined,
    deliveryMethod: (o.delivery as { deliveryService?: string } | undefined)?.deliveryService
      ? String((o.delivery as { deliveryService?: string }).deliveryService)
      : undefined,
    vendorStatus: String(o.status ?? ''),
    pulledAt: new Date().toISOString(),
  };
}

// ─── registry ───────────────────────────────────────────────────────────────

const ADAPTERS: Record<MarketplaceId, MarketplaceAdapter> = {
  ozon: ozonAdapter,
  wildberries: wildberriesAdapter,
  yandex: yandexAdapter,
};

export function getAdapter(marketplace: MarketplaceId): MarketplaceAdapter {
  return ADAPTERS[marketplace];
}

function countArray(data: unknown): number {
  if (Array.isArray(data)) return data.length;
  if (data && typeof data === 'object') {
    for (const value of Object.values(data as Record<string, unknown>)) {
      if (Array.isArray(value)) return value.length;
    }
  }
  return 0;
}
