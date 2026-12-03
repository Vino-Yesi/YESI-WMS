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
