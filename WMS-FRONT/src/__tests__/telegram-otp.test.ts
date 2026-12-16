/**
 * Telegram Bot 2FA suite (v1.7) — OTP engine, chat linking, bot client, config sealing.
 * Covers the TS-WMS-style one-time login code flow end to end (offline, mocked fetch).
 */
import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import {
  generateOtp,
  requestLoginOtp,
  verifyLoginOtp,
  isOtpRateLimited,
  otpHoldDecision,
  telegramOtpRequiredFor,
} from '@/lib/telegram/otp';
import {
  saveTelegramBotConfig,
  getTelegramBotConfig,
  getTelegramBotConfigStatus,
  clearTelegramBotConfig,
  testTelegramBot,
  generateTelegramLinkCode,
  pollTelegramLink,
  unlinkTelegramChat,
  getTelegramLink,
  extractLinkCode,
  TELEGRAM_DEFAULT_API_BASE,
} from '@/lib/telegram/bot';
import type { TelegramUpdate } from '@/lib/telegram/types';

// sha256Hex needs WebCrypto — happy-dom provides crypto.subtle in vitest env.
const USER = 'tg-op-1';

async function seedConfig(over: { enforce?: boolean; apiBaseUrl?: string } = {}) {
  await saveTelegramBotConfig({ token: '123456:AAExampleToken000000000000', enforce: over.enforce ?? false, apiBaseUrl: over.apiBaseUrl, operator: 'admin' });
}

async function seedLink(chatId = 555001) {
  // link directly through the row path (bot-side discovery is tested separately)
  const { db } = await import('@/lib/db');
  await db.telegramLinks.add({
    username: USER,
    chatId,
    chatName: 'Test Chat',
    linkedAt: new Date().toISOString(),
    linkedBy: 'admin',
  });
}

// ─── fetch mock plumbing ────────────────────────────────────────────────────

let sentMessages: Array<{ chatId: number; text: string }> = [];
let updatesQueue: TelegramUpdate[] = [];
let nextUpdateId = 100;

function mockBotFetch() {
  return vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const respond = (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });

    if (url.includes('/getMe')) {
      return respond({ ok: true, result: { id: 7, username: 'yesi_wms_test_bot', first_name: 'YESI WMS' } });
    }
    if (url.includes('/sendMessage')) {
      sentMessages.push({ chatId: Number(body.chat_id), text: String(body.text) });
      return respond({ ok: true, result: { message_id: 1, chat: { id: Number(body.chat_id) }, date: 0, text: body.text } });
    }
    if (url.includes('/getUpdates')) {
      const batch = updatesQueue;
      updatesQueue = [];
      return respond({ ok: true, result: batch });
    }
    return respond({ ok: false, description: 'unknown method' }, 404);
  });
}

beforeEach(async () => {
  const { db } = await import('@/lib/db');
  await Promise.all([
    db.telegramLinks.clear(),
    db.otpChallenges.clear(),
    db.preferences.clear(),
    db.auditLogs.clear(),
  ]);
  sentMessages = [];
  updatesQueue = [];
  vi.stubGlobal('fetch', mockBotFetch());
});

// ─── OTP engine ─────────────────────────────────────────────────────────────

describe('otp engine', () => {
  it('generates 6-digit codes from a secure RNG', () => {
    const codes = new Set(Array.from({ length: 20 }, () => generateOtp()));
    expect(codes.size).toBeGreaterThan(1); // not constant
    for (const c of codes) {
      expect(c).toMatch(/^\d{6}$/);
    }
  });

  it('sends the code to the linked chat and stores only its hash', async () => {
    await seedConfig();
    await seedLink();
    const result = await requestLoginOtp(USER, 'Test Operator');
    expect(result.sent).toBe(true);
    expect(result.chatName).toBe('Test Chat');
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0].chatId).toBe(555001);
    expect(sentMessages[0].text).toMatch(/one-time login code: \d{6}/);

    const { db } = await import('@/lib/db');
    const row = await db.otpChallenges.where('username').equals(USER).first();
    expect(row?.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row?.consumedAt).toBeNull();
  });

  it('verifies the correct code (single use) and rejects reuse', async () => {
    await seedConfig();
    await seedLink();
    await requestLoginOtp(USER);
    const code = sentMessages[0].text.match(/code: (\d{6})/)![1];

    const first = await verifyLoginOtp(USER, code);
    expect(first.ok).toBe(true);

    const second = await verifyLoginOtp(USER, code);
    expect(second.ok).toBe(false);
    expect(second.code).toBe('ALREADY_USED');
  });

  it('counts wrong attempts and locks after the limit', async () => {
    await seedConfig();
    await seedLink();
    await requestLoginOtp(USER);
    for (let i = 1; i <= 6; i++) {
      const res = await verifyLoginOtp(USER, '000000');
      expect(res.ok).toBe(false);
      // 5 verify tries allowed; the 6th is refused without comparing again
      expect(res.code).toBe(i <= 5 ? 'INVALID_CODE' : 'TOO_MANY_ATTEMPTS');
    }
    // even the CORRECT code is now refused — request a fresh one instead
    const { db } = await import('@/lib/db');
    await db.preferences.where('key').equals(`telegram_otp_throttle_${USER}`).delete();
    const fresh = await requestLoginOtp(USER);
    expect(fresh.sent).toBe(true);
    const code = sentMessages[1].text.match(/code: (\d{6})/)![1];
    const ok = await verifyLoginOtp(USER, code);
    expect(ok.ok).toBe(true);
  });

  it('refuses verification with no challenge', async () => {
    const res = await verifyLoginOtp('nobody-here', '123456');
    expect(res.ok).toBe(false);
    expect(res.code).toBe('NO_CHALLENGE');
  });

  it('throttles resends (30 s cooldown, 5/hour)', async () => {
    await seedConfig();
    await seedLink();
    await requestLoginOtp(USER);
    const limited = await isOtpRateLimited(USER);
    expect(limited.limited).toBe(true);
    expect(limited.waitMs).toBeGreaterThan(0);
    expect(limited.hourlyBlocked).toBe(false);

    const blocked = await requestLoginOtp(USER);
    expect(blocked.sent).toBe(false);
    expect(blocked.message).toMatch(/wait \d+s/i);
    expect(sentMessages).toHaveLength(1); // no second message actually sent
  });

  it('refuses a code send when the operator has no linked chat', async () => {
    await seedConfig();
    const res = await requestLoginOtp(USER);
    expect(res.sent).toBe(false);
    expect(res.message).toMatch(/no telegram chat is linked/i);
    expect(res.message).toMatch(/link chat/i); // tells the operator what to do
  });

  it('refuses a code send when the bot token is not sealed on this device', async () => {
    // beforeEach clears preferences, so no bot token is sealed here
    const res = await requestLoginOtp(USER);
    expect(res.sent).toBe(false);
    expect(res.message).toMatch(/not configured on this device/i);
  });
});

// ─── 2FA policy (auth branch) ───────────────────────────────────────────────

describe('otpHoldDecision (pure policy)', () => {
  const sent = { sent: true, message: 'ok' };
  const failed = { sent: false, message: 'delivery failed' };

  it('no 2FA → none', () => {
    expect(otpHoldDecision(false, sent, true)).toBe('none');
    expect(otpHoldDecision(true, null, true)).toBe('none');
  });
  it('delivered → otp hold', () => {
    expect(otpHoldDecision(true, sent, false)).toBe('otp');
  });
  it('delivery failed + enforce → hard block on the otp screen', () => {
    expect(otpHoldDecision(true, failed, true)).toBe('otp_delivery_failed');
  });
  it('delivery failed without enforce → fail open (audited)', () => {
    expect(otpHoldDecision(true, failed, false)).toBe('fail_open');
  });
});

describe('telegramOtpRequiredFor', () => {
  it('false without bot config, false without link, true when both exist', async () => {
    expect(await telegramOtpRequiredFor(USER)).toBe(false);
    await seedConfig();
    expect(await telegramOtpRequiredFor(USER)).toBe(false);
    await seedLink();
    expect(await telegramOtpRequiredFor(USER)).toBe(true);
  });
});

// ─── chat linking ───────────────────────────────────────────────────────────

describe('chat linking via getUpdates', () => {
  it('extracts /start codes and bare codes only', () => {
    expect(extractLinkCode('/start AB12CD')).toBe('AB12CD');
    expect(extractLinkCode('/start ab12cd')).toBe('AB12CD');
    expect(extractLinkCode('AB12CD')).toBe('AB12CD');
    expect(extractLinkCode('hello world')).toBeNull();
    expect(extractLinkCode(undefined)).toBeNull();
    expect(extractLinkCode('/start')).toBeNull();
  });

  it('links the chat when the matching /start message arrives', async () => {
    await seedConfig();
    const code = await generateTelegramLinkCode(USER, 'admin');
    updatesQueue = [
      { update_id: nextUpdateId++, message: { message_id: 1, date: 0, text: 'random chatter', chat: { id: 1 } } },
      { update_id: nextUpdateId++, message: { message_id: 2, date: 0, text: `/start ${code.toLowerCase()}`, chat: { id: 42, first_name: 'Amina' } } },
    ];
    const row = await pollTelegramLink(USER, 'admin', { deadlineMs: 5000 });
    expect(row).not.toBeNull();
    expect(row!.chatId).toBe(42);
    expect(row!.chatName).toBe('Amina');
    expect(row!.username).toBe(USER);
    const link = await getTelegramLink(USER);
    expect(link?.chatId).toBe(42);
  });

  it('returns null when nothing matches before the deadline', async () => {
    await seedConfig();
    await generateTelegramLinkCode(USER, 'admin');
    const row = await pollTelegramLink(USER, 'admin', { deadlineMs: 1500 });
    expect(row).toBeNull();
  });

  it('unlinks the chat', async () => {
    await seedConfig();
    await seedLink();
    await unlinkTelegramChat(USER, 'admin');
    expect(await getTelegramLink(USER)).toBeNull();
  });
});

// ─── bot client & config sealing ────────────────────────────────────────────

describe('bot config & client', () => {
  it('seals the token, exposes only the fingerprint, and roundtrips', async () => {
    await seedConfig({ enforce: true, apiBaseUrl: 'https://tg-mock.example.com' });
    const status = await getTelegramBotConfigStatus();
    expect(status.configured).toBe(true);
    expect(status.fingerprintMasked).toMatch(/^••••/);
    expect(status.enforce).toBe(true);
    expect(status.apiBaseUrl).toBe('https://tg-mock.example.com');

    const decrypted = await getTelegramBotConfig();
    expect(decrypted?.token).toBe('123456:AAExampleToken000000000000');

    // plaintext token must not appear anywhere in preferences
    const { db } = await import('@/lib/db');
    const prefs = await db.preferences.toArray();
    expect(prefs.some((p) => p.value.includes('AAExampleToken'))).toBe(false);
  });

  it('rejects malformed tokens and insecure API base URLs', async () => {
    await expect(
      saveTelegramBotConfig({ token: 'not-a-token', enforce: false, operator: 'admin' }),
    ).rejects.toThrow(/TELEGRAM_BAD_TOKEN/);
    await expect(
      saveTelegramBotConfig({ token: '123456:AAExampleToken000000000000', enforce: false, apiBaseUrl: 'http://evil.example.com', operator: 'admin' }),
    ).rejects.toThrow(/ENDPOINT_INSECURE_URL/);
  });

  it('probes getMe and reports reachable bots', async () => {
    await seedConfig();
    const probe = await testTelegramBot();
    expect(probe.ok).toBe(true);
    expect(probe.botUsername).toBe('yesi_wms_test_bot');
  });

  it('never leaks the token in transport error messages', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('boom bot123456:AAExampleToken000000000000 leak');
      }),
    );
    await seedConfig();
    const probe = await testTelegramBot();
    expect(probe.ok).toBe(false);
    expect(probe.message).not.toContain('AAExampleToken');
    expect(probe.message).toContain('••••');
  });

  it('uses the default api base (api.telegram.org) unless overridden', async () => {
    let seenUrl = '';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        seenUrl = String(input);
        return new Response(JSON.stringify({ ok: true, result: { id: 1, username: 'x' } }), {
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );
    await seedConfig();
    await testTelegramBot();
    expect(seenUrl).toBe(`${TELEGRAM_DEFAULT_API_BASE}/bot123456:AAExampleToken000000000000/getMe`);
  });

  it('wipes the config', async () => {
    await seedConfig();
    await clearTelegramBotConfig('admin');
    expect((await getTelegramBotConfig()) === null).toBe(true);
  });
});
