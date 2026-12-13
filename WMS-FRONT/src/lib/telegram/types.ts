/**
 * Telegram Bot 2FA types (v1.7).
 *
 * The bot token lives ONLY inside the AES-GCM-256 vault (same envelope as
 * marketplace credentials); preferences keep a masked fingerprint. Delivery
 * uses the free Telegram Bot API straight from the browser (api.telegram.org
 * sends `Access-Control-Allow-Origin: *`), so no server or webhook is needed —
 * $0/month, matching the TS-WMS one-time-code bot flow.
 */

export interface TelegramBotSecrets {
  /** bot token from @BotFather, format `123456:AA…` */
  token: string;
}

export interface TelegramBotConfig {
  /** sealed {token} — never stored in the clear */
  envelope: import('@/lib/marketplace/vault').VaultEnvelope;
  tokenFingerprint: import('@/lib/marketplace/types').SecretFingerprint;
  /** when true, a failed code delivery BLOCKS login instead of failing open */
  enforce: boolean;
  /** HTTPS-only override (sandbox/mock endpoints); default https://api.telegram.org */
  apiBaseUrl?: string;
  /** @handle learned from getMe at seal time (shown on the login screen) */
  botUsername?: string;
  configuredAt: string;
  configuredBy: string;
}

export interface DecryptedBotConfig {
  token: string;
  enforce: boolean;
  apiBaseUrl: string;
}

export interface TelegramApiResult<T = Record<string, unknown>> {
  ok: boolean;
  result?: T;
  description?: string;
  /** network/transport failure (offline, timeout, non-JSON) */
  transportError?: boolean;
}

export interface BotIdentity {
  id: number;
  username?: string;
  first_name?: string;
}

export interface SentMessage {
  message_id: number;
  chat: { id: number };
  date: number;
  text?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    date: number;
    text?: string;
    chat: { id: number; first_name?: string; username?: string; type?: string };
    from?: { id: number; first_name?: string; username?: string };
  };
}

// ─── Telegram Gateway API (v3.2 — phone-number sign-in) ─────────────────────

/** RequestStatus object returned by the Gateway API (subset we consume). */
export interface GatewayRequestStatus {
  request_id: string;
  phone_number?: string;
  request_cost?: number;
  is_refunded?: boolean;
  remaining_balance?: number;
  delivery_status?: {
    status: 'sent' | 'delivered' | 'read' | 'expired' | 'revoked';
    updated_at: number;
  };
  verification_status?: {
    status: 'code_valid' | 'code_invalid' | 'code_max_attempts_exceeded' | 'expired';
    updated_at: number;
    code_entered?: string;
  };
  payload?: string;
}

/** Sealed Gateway credential (preferences) — only a fingerprint is readable. */
export interface SealedGatewayConfig {
  envelope: import('@/lib/marketplace/vault').VaultEnvelope;
  tokenFingerprint: import('@/lib/marketplace/types').SecretFingerprint;
  /** HTTPS-only override, default https://gatewayapi.telegram.org */
  apiBaseUrl?: string;
  /** optional verified channel used as the visible sender */
  senderUsername?: string;
  configuredAt: string;
  configuredBy: string;
}

/** Decrypted Gateway config — exists in memory for one call only. */
export interface TelegramGatewayConfig {
  token: string;
  apiBaseUrl: string;
  senderUsername?: string;
}

export type GatewayDeliveryStatus = 'sent' | 'delivered' | 'read' | 'expired' | 'revoked';

export interface GatewaySendResult {
  sent: boolean;
  message: string;
  /** true when Telegram generated the code (the only mode we can verify) */
  generatedByTelegram?: boolean;
  deliveryStatus?: GatewayDeliveryStatus;
  /** reported by Gateway on a charged request — never estimated here */
  requestCost?: number;
  remainingBalance?: number;
}

export interface GatewayVerificationOutcome {
  ok: boolean;
  status: 'code_valid' | 'code_invalid' | 'code_max_attempts_exceeded' | 'expired' | 'error';
  message: string;
}
