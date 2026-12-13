/**
 * YESI-WMS Marketplace Integration — Unified Types
 *
 * A single credential + sync model for the three RU-marketplace APIs:
 *   • Ozon Seller API          — static API key (Client-Id + Api-Key headers)
 *   • Wildberries Seller API   — static bearer token
 *   • Yandex Market Partner API— OAuth 2.0 (Yandex OAuth, bearer + refresh)
 *
 * SECURITY INVARIANTS
 *  1. Secrets (api keys, client secrets, access/refresh tokens) NEVER leave the
 *     encrypted vault in plaintext — not in Dexie, not in localStorage, not in logs.
 *  2. Every credential use is audit-logged with a redacted fingerprint only.
 *  3. Every remote call goes through the resilient gateway (rate limit, retry,
 *     circuit breaker) — adapters never call fetch() directly.
 */

export type MarketplaceId = 'ozon' | 'wildberries' | 'yandex';

export type AuthMethod = 'api_key' | 'oauth2';

export type ConnectionStatus = 'disconnected' | 'connected' | 'error' | 'syncing';

export type SyncDirection = 'pull' | 'push' | 'fetch';

/** Fingerprint of a secret — safe to display & log (never reversible). */
export interface SecretFingerprint {
  /** Last 4 chars only, e.g. "••••7f3a" */
  masked: string;
  sha256: string;
  length: number;
  updatedAt: string;
}

/** What the UI is allowed to see for a stored connection. */
export interface PublicConnection {
  id: number;
  connectionId: string;
  marketplace: MarketplaceId;
  authMethod: AuthMethod;
  name: string;
  status: ConnectionStatus;
  lastError?: string;
  lastSync?: string;
  // Ozon: numeric client identifier — NOT a secret, shown in full
  clientIdentifier?: string;
  // Yandex: OAuth client id — public value, shown in full
  oauthClientId?: string;
  // Which campaign/warehouse identifiers this connection targets
  scopes: string[];
  tenantCode: string;
  warehouseCode: string;
  autoPull: boolean;
  pullIntervalMinutes: number;
  // Token health (OAuth)
  tokenExpiresAt?: string;
  tokenRefreshing?: boolean;
  // Circuit breaker / gateway posture
  circuitState?: CircuitState;
  createdAt: string;
  updatedAt: string;
  // fingerprints of stored secrets (for audit display only)
  secretFingerprints: Record<string, SecretFingerprint>;
}

export type CircuitState = 'closed' | 'open' | 'half_open';

export interface ConnectionSecrets {
  /** Ozon Api-Key / Wildberries token — opaque secret string */
  apiKey?: string;
  /** Ozon Client-Id (also mirrored on PublicConnection for display) */
  clientId?: string;
  /** OAuth 2.0 client credentials (Yandex) */
  clientSecret?: string;
  /** OAuth 2.0 tokens (Yandex) */
  accessToken?: string;
  refreshToken?: string;
  /** OAuth token expiry (epoch ms) */
  accessTokenExpiresAt?: number;
  /** Optional webhook HMAC secret configured on the marketplace side */
  webhookSecret?: string;
  /** Optional base-url override (must be https) */
  baseUrlOverride?: string;
}

export interface MarketplaceConnectionRecord {
  id?: number;
  connectionId: string;
  marketplace: MarketplaceId;
  authMethod: AuthMethod;
  name: string;
  status: ConnectionStatus;
  lastError?: string;
  lastSync?: string;
  clientIdentifier?: string;
  oauthClientId?: string;
  scopes: string[];
  tenantCode: string;
  warehouseCode: string;
  autoPull: boolean;
  pullIntervalMinutes: number;
  createdAt: string;
  updatedAt: string;
}

// ─── Normalized orders ──────────────────────────────────────────────────────

/**
 * Marketplace order normalized to ONE shape before it touches the WMS edge
 * tier. Adapters are the only place raw vendor payloads exist.
 */
export interface MarketplaceOrder {
  marketplace: MarketplaceId;
  /** Vendor's immutable order/posting id */
  marketplaceOrderId: string;
  /** connection that pulled it */
  connectionId: string;
  /** Human-facing number shown in seller cabinets */
  displayNumber?: string;
  status: MarketplaceOrderStatus;
  createdAt: string;
  /** Vendor promise date / ship-by */
  shipBy?: string;
  items: MarketplaceOrderItem[];
  customer?: {
    name?: string;
    phone?: string;
    city?: string;
    address?: string;
  };
  /** Financial summary in the account currency */
  total?: number;
  currency?: string;
  /** Delivery method as reported by the marketplace */
  deliveryMethod?: string;
  /** Raw status string from vendor (kept for troubleshooting) */
  vendorStatus?: string;
  pulledAt: string;
}

export type MarketplaceOrderStatus =
  | 'new'
  | 'awaiting_packaging'
  | 'ready_to_ship'
  | 'shipped'
  | 'delivered'
  | 'cancelled'
  | 'returned';

export interface MarketplaceOrderItem {
  sku: string;
  /** vendor article / offer id */
  vendorCode?: string;
  name?: string;
  quantity: number;
  unitPrice?: number;
}

// ─── Sync results ───────────────────────────────────────────────────────────

export interface SyncOutcome {
  direction: SyncDirection;
  marketplace: MarketplaceId;
  connectionId: string;
  pulled?: number;
  pushed?: number;
  fetched?: number;
  imported?: number;
  updated?: number;
  nextCursor?: string;
  skipped?: number;
  errors: string[];
  startedAt: string;
  durationMs: number;
}

export interface MarketplaceSyncLogRecord {
  id?: number;
  connectionId: string;
  marketplace: MarketplaceId;
  direction: SyncDirection;
  status: 'success' | 'partial' | 'error';
  message: string;
  pulled?: number;
  pushed?: number;
  fetched?: number;
  imported?: number;
  updated?: number;
  skipped?: number;
  operator: string;
  durationMs: number;
  createdAt: string;
}

/** Queued outbound status change (ship / cancel / tracking) with idempotency. */
export interface MarketplaceEventRecord {
  id?: number;
  eventId: string;
  idempotencyKey: string;
  connectionId: string;
  marketplace: MarketplaceId;
  direction: 'push';
  /** logical operation, e.g. 'ship_posting' | 'set_tracking' | 'set_status' */
  op: string;
  payload: Record<string, unknown>;
  status: 'queued' | 'in_flight' | 'done' | 'dead';
  attempts: number;
  nextRetryAt?: number;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

// ─── Gateway posture ────────────────────────────────────────────────────────

export interface RateLimitConfig {
  /** max requests allowed in the window */
  burst: number;
  /** window length in ms */
  windowMs: number;
}

export interface GatewayAuditEntry {
  ts: string;
  marketplace: MarketplaceId;
  method: string;
  path: string;
  httpStatus?: number;
  ok: boolean;
  durationMs: number;
  attempt: number;
  /** machine-readable failure class, e.g. rate_limited | auth_failed | network */
  outcome: string;
}

export const MARKETPLACE_LABELS: Record<MarketplaceId, string> = {
  ozon: 'Ozon Seller',
  wildberries: 'Wildberries',
  yandex: 'Yandex Market',
};

export const MARKETPLACE_AUTH_LABELS: Record<AuthMethod, string> = {
  api_key: 'Static API key',
  oauth2: 'OAuth 2.0',
};

/**
 * Documented public rate limits (requests per window). Conservative defaults;
 * operators can tighten per connection. Sources:
 *  • Ozon Seller API — per-method limits; global safe ceiling used here.
 *  • Wildberries     — per-method limits; safe ceiling used here.
 *  • Yandex Market   — per-campaign call budget; safe ceiling used here.
 */
export const DEFAULT_RATE_LIMITS: Record<MarketplaceId, RateLimitConfig> = {
  ozon: { burst: 50, windowMs: 10_000 },
  wildberries: { burst: 60, windowMs: 10_000 },
  yandex: { burst: 30, windowMs: 10_000 },
};
