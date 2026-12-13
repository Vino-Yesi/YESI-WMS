/**
 * Telegram Bot API client (v1.7) — free-cost login-code delivery.
 *
 * - Token is sealed with the AES-GCM-256 vault; only a masked fingerprint is
 *   kept in the clear (mirrors marketplace credential handling).
 * - api.telegram.org supports CORS (`Access-Control-Allow-Origin: *`), so the
 *   browser talks to the Bot API directly: no webhook, no backend, $0/month.
 * - Config carries an HTTPS-only `apiBaseUrl` override (validated through the
 *   integration SSRF guard) so sandbox/mock endpoints can be exercised.
 * - Every sensitive action is audit-logged; error messages never contain the
 *   token (redacted to `••••`).
 */

import { db, logAction, upsertPreferenceByKey, type TelegramLinkRow } from '@/lib/db';
import { sealWithVault, openWithVault, fingerprintSecret } from '@/lib/marketplace/vault';
import { validateEndpointUrl } from '@/lib/integrations/secureEndpoints';
import type {
  BotIdentity,
  DecryptedBotConfig,
  SentMessage,
  TelegramApiResult,
  TelegramBotConfig,
  TelegramBotSecrets,
  TelegramUpdate,
} from './types';

export const TELEGRAM_DEFAULT_API_BASE = 'https://api.telegram.org';
const CONFIG_PREF_KEY = 'telegram_bot_config_v1';
export const OTP_SEND_COOLDOWN_MS = 30_000;
export const OTP_MAX_PER_HOUR = 5;
export const OTP_TTL_MS = 5 * 60_000;
export const OTP_MAX_ATTEMPTS = 5;

// ─── configuration (sealed) ─────────────────────────────────────────────────

export async function saveTelegramBotConfig(input: {
  token: string;
  enforce: boolean;
  apiBaseUrl?: string;
  operator: string;
  /** @handle from the getMe probe — shown to operators on the login screen */
  botUsername?: string;
}): Promise<{ fingerprintMasked: string }> {
  const token = input.token.trim();
  if (!/^\d{6,}:[A-Za-z0-9_-]{20,}$/.test(token)) {
    throw new Error('TELEGRAM_BAD_TOKEN: expected a BotFather token like `123456:AAEx…`.');
  }
  if (input.apiBaseUrl?.trim()) validateEndpointUrl(input.apiBaseUrl.trim());
  const envelope = await sealWithVault({ token } satisfies TelegramBotSecrets);
  const tokenFingerprint = await fingerprintSecret(token);
  const config: TelegramBotConfig = {
    envelope,
    tokenFingerprint,
    enforce: input.enforce,
    apiBaseUrl: input.apiBaseUrl?.trim() || undefined,
    botUsername: input.botUsername?.replace(/^@/, '') || undefined,
    configuredAt: new Date().toISOString(),
    configuredBy: input.operator,
  };
  await upsertPreferenceByKey(CONFIG_PREF_KEY, JSON.stringify(config));
  await logAction('TELEGRAM_BOT_CONFIGURED', `Bot token sealed (${tokenFingerprint.masked}), enforce=${input.enforce}`, input.operator);
  return { fingerprintMasked: tokenFingerprint.masked };
}

export async function getTelegramBotConfig(): Promise<DecryptedBotConfig | null> {
  const pref = await db.preferences.where('key').equals(CONFIG_PREF_KEY).first();
  if (!pref) return null;
  try {
    const stored = JSON.parse(pref.value) as TelegramBotConfig;
    const secrets = await openWithVault<TelegramBotSecrets>(stored.envelope);
    if (!secrets?.token) return null;
    return {
      token: secrets.token,
      enforce: stored.enforce,
      apiBaseUrl: stored.apiBaseUrl || TELEGRAM_DEFAULT_API_BASE,
    };
  } catch {
    return null;
  }
}

export async function getTelegramBotConfigStatus(): Promise<{
  configured: boolean;
  fingerprintMasked?: string;
  enforce?: boolean;
  apiBaseUrl?: string;
  botUsername?: string;
  configuredBy?: string;
  configuredAt?: string;
}> {
  const pref = await db.preferences.where('key').equals(CONFIG_PREF_KEY).first();
  if (!pref) return { configured: false };
  try {
    const stored = JSON.parse(pref.value) as TelegramBotConfig;
    return {
      configured: true,
      fingerprintMasked: stored.tokenFingerprint?.masked,
      enforce: stored.enforce,
      apiBaseUrl: stored.apiBaseUrl || TELEGRAM_DEFAULT_API_BASE,
      botUsername: stored.botUsername,
      configuredBy: stored.configuredBy,
      configuredAt: stored.configuredAt,
    };
  } catch {
    return { configured: false };
  }
}

export async function clearTelegramBotConfig(operator: string): Promise<void> {
  await db.preferences.where('key').equals(CONFIG_PREF_KEY).delete();
  await logAction('TELEGRAM_BOT_CLEARED', 'Sealed bot token removed', operator);
}

// ─── Bot API calls ──────────────────────────────────────────────────────────

function redactToken(message: string, token: string): string {
  return message.split(token).join('••••');
}

async function botApiCall<T>(
  method: string,
  payload: Record<string, unknown> | undefined,
  opts?: { timeoutMs?: number; token?: string; apiBaseUrl?: string },
): Promise<TelegramApiResult<T>> {
  let token = opts?.token;
  let base = opts?.apiBaseUrl;
  if (!token || !base) {
    const config = await getTelegramBotConfig();
    if (!config) return { ok: false, description: 'Telegram bot is not configured.', transportError: true };
    token = token ?? config.token;
    base = base ?? config.apiBaseUrl;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts?.timeoutMs ?? 10_000);
  try {
    const resp = await fetch(`${base.replace(/\/+$/, '')}/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload ?? {}),
      signal: controller.signal,
    });
    const data = (await resp.json().catch(() => null)) as TelegramApiResult<T> | null;
    if (!data) {
      return { ok: false, description: `HTTP ${resp.status} (non-JSON response)`, transportError: true };
    }
    if (data.description) data.description = redactToken(data.description, token!);
    return data;
  } catch (e) {
    const message = e instanceof Error ? e.message : 'network error';
    return { ok: false, description: redactToken(message, token!), transportError: true };
  } finally {
    clearTimeout(timer);
  }
}

/** Identity probe — also the "Test" button in the admin panel. */
export async function testTelegramBot(opts?: { token?: string; apiBaseUrl?: string }): Promise<{
  ok: boolean;
  message: string;
  botUsername?: string;
}> {
  const resp = await botApiCall<BotIdentity>('getMe', undefined, {
    timeoutMs: 8_000,
    token: opts?.token,
    apiBaseUrl: opts?.apiBaseUrl,
  });
  if (!resp.ok || !resp.result) {
    return { ok: false, message: resp.description ?? 'Bot API unreachable.' };
  }
  const bot = resp.result;
  await logAction('TELEGRAM_BOT_PROBE', `getMe OK (@${bot.username ?? bot.id})`);
  return { ok: true, message: `Bot @${bot.username ?? bot.id} reachable.`, botUsername: bot.username };
}

export async function sendTelegramMessage(
  chatId: number,
  text: string,
  opts?: { token?: string; apiBaseUrl?: string },
): Promise<TelegramApiResult<SentMessage>> {
  const resp = await botApiCall<SentMessage>(
    'sendMessage',
    { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true },
    opts,
  );
  return resp;
}

// ─── chat linking (server-free, via getUpdates) ─────────────────────────────

const LINK_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I/1/O/0
const LINK_PENDING_PREFIX = 'telegram_link_pending_';
const LINK_TTL_MS = 10 * 60_000;

function randomLinkCode(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => LINK_CODE_ALPHABET[b % LINK_CODE_ALPHABET.length]).join('');
}

/**
 * Generate a one-time link code. The operator sends `/start <CODE>` to the
 * bot in Telegram; pollTelegramLink() then discovers the chat id via getUpdates.
 */
export async function generateTelegramLinkCode(username: string, operator: string): Promise<string> {
  const code = randomLinkCode();
  await upsertPreferenceByKey(
    `${LINK_PENDING_PREFIX}${username.toLowerCase()}`,
    JSON.stringify({ code, expiresAt: Date.now() + LINK_TTL_MS, operator }),
  );
  return code;
}

export async function getTelegramLink(username: string): Promise<TelegramLinkRow | null> {
  const row = await db.telegramLinks.where('username').equals(username.toLowerCase()).first();
  return row ?? null;
}

export async function listTelegramLinks(): Promise<TelegramLinkRow[]> {
  return db.telegramLinks.toArray();
}

export async function unlinkTelegramChat(username: string, operator: string): Promise<void> {
  await db.telegramLinks.where('username').equals(username.toLowerCase()).delete();
  await db.preferences.where('key').equals(`${LINK_PENDING_PREFIX}${username.toLowerCase()}`).delete();
  await logAction('TELEGRAM_CHAT_UNLINKED', `Unlinked Telegram chat for ${username}`, operator);
}

/** Extract `/start <CODE>` (or a bare code) from an update's message text. */
export function extractLinkCode(text: string | undefined): string | null {
  if (!text) return null;
  const startMatch = text.match(/\/start\s+([A-Za-z0-9]{4,12})/i);
  if (startMatch) return startMatch[1].toUpperCase();
  const bare = text.trim().toUpperCase();
  return /^[A-Z0-9]{6}$/.test(bare) ? bare : null;
}

/**
 * Poll getUpdates for a `/start <code>` message matching the pending link.
 * Long-polls (~25 s per call) until `deadlineMs` elapses; returns the linked
 * chat row on success, null on timeout/cancel.
 */
export async function pollTelegramLink(
  username: string,
  operator: string,
  opts?: { deadlineMs?: number; token?: string; apiBaseUrl?: string; isCancelled?: () => boolean },
): Promise<TelegramLinkRow | null> {
  const pendingPref = await db.preferences
    .where('key')
    .equals(`${LINK_PENDING_PREFIX}${username.toLowerCase()}`)
    .first();
  if (!pendingPref) throw new Error('TELEGRAM_NO_PENDING_LINK: generate a link code first.');
  const pending = JSON.parse(pendingPref.value) as { code: string; expiresAt: number; operator: string };
  if (pending.expiresAt < Date.now()) throw new Error('TELEGRAM_LINK_EXPIRED: generate a new code.');

  // v3.2 fix: fail FAST when the bot config cannot be opened. botApiCall marks
  // a missing config as transportError, and the loop below treats transport
  // errors as transient — so a sealed envelope that fails to decrypt (e.g.
  // vault key lost on reload) used to spin silently for the whole deadline:
  // no fetch, no audit, no link. Probe once and refuse loudly instead.
  if (!opts?.token || !opts?.apiBaseUrl) {
    const probeConfig = await getTelegramBotConfig();
    if (!probeConfig) {
      await logAction(
        'TELEGRAM_LINK_POLL_ERROR',
        'Bot config unavailable (sealed envelope unopenable) — link polling refused',
        operator,
      );
      throw new Error('TELEGRAM_NOT_CONFIGURED: seal a bot token before linking a chat.');
    }
  }

  const deadline = Date.now() + (opts?.deadlineMs ?? 90_000);
  let offset = 0;
  const key = username.toLowerCase();

  while (Date.now() < deadline && !opts?.isCancelled?.()) {
    const resp = await botApiCall<TelegramUpdate[]>(
      'getUpdates',
      { offset, timeout: 25, allowed_updates: ['message'] },
      { timeoutMs: 32_000, token: opts?.token, apiBaseUrl: opts?.apiBaseUrl },
    );
    if (!resp.ok || !Array.isArray(resp.result)) {
      if (resp.transportError) continue; // transient — keep polling until deadline
      await logAction('TELEGRAM_LINK_POLL_ERROR', resp.description ?? 'getUpdates failed', operator);
      return null;
    }
    for (const update of resp.result) {
      offset = Math.max(offset, update.update_id + 1);
      const code = extractLinkCode(update.message?.text);
      if (code !== pending.code) continue;
      const chat = update.message!.chat;
      const row: TelegramLinkRow = {
        username: key,
        chatId: chat.id,
        chatName: chat.first_name || chat.username || String(chat.id),
        linkedAt: new Date().toISOString(),
        linkedBy: operator,
      };
      await db.transaction('rw', db.telegramLinks, db.preferences, async () => {
        const existing = await db.telegramLinks.where('username').equals(key).first();
        if (existing?.id != null) await db.telegramLinks.update(existing.id, row);
        else await db.telegramLinks.add(row);
        await db.preferences.where('key').equals(`${LINK_PENDING_PREFIX}${key}`).delete();
      });
      await logAction('TELEGRAM_CHAT_LINKED', `Linked Telegram chat ${row.chatName} (${row.chatId}) for ${username}`, operator);
      return row;
    }
  }
  return null;
}
