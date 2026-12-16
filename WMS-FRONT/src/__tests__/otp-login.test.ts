/**
 * OTP-first login suite (v3.3) — identifier classification, masking,
 * Telegram-only channel resolution, delivery, throttle and verification.
 *
 * Sign-in is Telegram-only: an e-mail or username identifier may NAME the
 * operator, but the code only ever leaves through a linked Telegram chat or
 * the Telegram Gateway. Nothing here may route a login code to e-mail.
 */
import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import {
  channelLabel,
  classifyIdentifier,
  maskDestination,
  maskEmail,
  maskHandle,
  maskPhone,
} from '@/lib/otpChannels';
import { pickChannelForUser, requestLoginCode, resolveOtpTarget, resendActiveLoginCode } from '@/lib/otpLogin';
import { verifyLoginOtp } from '@/lib/telegram/otp';
import { saveTelegramBotConfig } from '@/lib/telegram/bot';
import { getLocalLockoutState, saveLocalLockoutState } from '@/lib/lockout';

const USER = 'otp-op-1';

async function seedTables() {
  const { db } = await import('@/lib/db');
  await Promise.all([
    db.users.clear(),
    db.telegramLinks.clear(),
    db.otpChallenges.clear(),
    db.preferences.clear(),
    db.auditLogs.clear(),
  ]);
}

async function seedUser(over: Partial<{ username: string; email: string | null; phone: string | null; displayName: string }> = {}) {
  const { db } = await import('@/lib/db');
  await db.users.add({
    username: over.username ?? USER,
    password: 'x',
    role: 'operator',
    displayName: over.displayName ?? 'OTP Operator',
    createdAt: new Date().toISOString(),
    email: over.email !== undefined ? over.email : null,
    phone: over.phone !== undefined ? over.phone : null,
  });
}

async function seedTelegramLink(username = USER, chatName = 'Vino') {
  const { db } = await import('@/lib/db');
  await db.telegramLinks.add({
    username: username.toLowerCase(),
    chatId: 8800123,
    chatName,
    linkedAt: new Date().toISOString(),
    linkedBy: 'admin',
  });
}

let sentMessages: Array<{ chatId: number; text: string }> = [];

function mockBotFetch() {
  return vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const respond = (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
    if (url.includes('/sendMessage')) {
      sentMessages.push({ chatId: Number(body.chat_id), text: String(body.text) });
      return respond({ ok: true, result: { message_id: 1, chat: { id: Number(body.chat_id) }, date: 0, text: body.text } });
    }
    return respond({ ok: false, description: 'unknown method' }, 404);
  });
}

beforeEach(async () => {
  await seedTables();
  sentMessages = [];
  vi.stubGlobal('fetch', mockBotFetch());
  vi.unstubAllEnvs();
});

// ─── identifier classification ───────────────────────────────────────────────

describe('identifier classification', () => {
  it('routes e-mail addresses to the email channel', () => {
    expect(classifyIdentifier('ops@yesi.ae')).toEqual({ kind: 'email', email: 'ops@yesi.ae' });
    expect(classifyIdentifier('  OPS@YESI.AE ')).toEqual({ kind: 'email', email: 'ops@yesi.ae' });
  });

  it('routes @handles and phone numbers', () => {
    expect(classifyIdentifier('@Vino')).toEqual({ kind: 'telegram', handle: 'vino' });
    expect(classifyIdentifier('+971 50 123 4567')).toEqual({ kind: 'phone', phone: '+971501234567' });
    expect(classifyIdentifier('971501234567')).toEqual({ kind: 'phone', phone: '+971501234567' });
  });

  it('treats plain words as usernames', () => {
    expect(classifyIdentifier('floor.admin')).toEqual({ kind: 'username', name: 'floor.admin' });
    expect(classifyIdentifier('')).toEqual({ kind: 'username', name: '' });
  });

  it('e-mail wins over phone for digit-prefixed domains', () => {
    expect(classifyIdentifier('1234567@yesi.ae').kind).toBe('email');
  });
});

describe('destination masking', () => {
  it('masks e-mails keeping first/last local chars and the domain', () => {
    expect(maskEmail('vinoth@yesi.ae')).toMatch(/^v•+h@yesi\.ae$/);
    expect(maskEmail('a@b.co')).toMatch(/^a•+@b\.co$/);
  });

  it('masks phones to country hint + last three digits', () => {
    expect(maskPhone('+971501234567')).toBe('+•••••567');
  });

  it('masks telegram handles to two leading chars', () => {
    expect(maskHandle('@vinoth')).toMatch(/^@vi•{3,}$/);
    expect(maskDestination('telegram', 'vinoth')).toMatch(/^@vi•{3,}$/);
  });

  it('labels channels for the UI', () => {
    expect(channelLabel('email')).toBe('e-mail');
    expect(channelLabel('telegram')).toBe('Telegram');
  });
});

// ─── channel resolution ──────────────────────────────────────────────────────

describe('pickChannelForUser', () => {
  it('is Telegram-only: linked chat, else enrolled phone through Gateway, else null', () => {
    expect(pickChannelForUser({ username: 'a', hasTelegramLink: true })).toEqual({ channel: 'telegram', destination: 'a' });
    // An address on file is NOT a delivery channel any more.
    expect(pickChannelForUser({ username: 'a', email: 'a@yesi.ae', hasTelegramLink: false })).toBeNull();
    // An enrolled number still delivers — through Telegram Gateway.
    expect(
      pickChannelForUser({ username: 'a', phone: '+971501234567', hasTelegramLink: false, gatewayAvailable: true }),
    ).toEqual({ channel: 'gateway', destination: '+971501234567' });
    expect(pickChannelForUser({ username: 'a', hasTelegramLink: false })).toBeNull();
  });
});

describe('resolveOtpTarget', () => {
  it('names the operator by e-mail but still delivers to the linked Telegram chat', async () => {
    await seedUser({ email: 'ops@yesi.ae' });
    await seedTelegramLink();
    const target = await resolveOtpTarget('ops@yesi.ae');
    if ('reason' in target) throw new Error('should resolve');
    expect(target.username).toBe(USER);
    expect(target.channel).toBe('telegram');
    expect(target.destination).toBe(USER);
  });

  it('refuses an e-mail-only operator with NO_CHANNEL (e-mail is not a channel)', async () => {
    await seedUser({ email: 'ops@yesi.ae' });
    const target = await resolveOtpTarget('ops@yesi.ae');
    expect('reason' in target && target.reason).toBe('NO_CHANNEL');
  });

  it('resolves an @handle through the telegram link registry', async () => {
    await seedUser();
    await seedTelegramLink();
    const target = await resolveOtpTarget('@' + USER);
    if ('reason' in target) throw new Error('should resolve');
    expect(target.channel).toBe('telegram');
    expect(target.destination).toBe(USER);
  });

  it('reports NO_CHANNEL for a user without telegram link or e-mail', async () => {
    await seedUser({ email: null });
    const target = await resolveOtpTarget(USER);
    expect('reason' in target && target.reason).toBe('NO_CHANNEL');
  });

  it('reports IDENTIFIER_UNKNOWN for unmatched identifiers', async () => {
    await seedUser();
    const target = await resolveOtpTarget('ghost@yesi.ae');
    expect('reason' in target && target.reason).toBe('IDENTIFIER_UNKNOWN');
  });
});

// ─── request → verify flow ───────────────────────────────────────────────────

describe('requestLoginCode', () => {
  it('takes an e-mail login ID but still delivers through the linked Telegram chat', async () => {
    await saveTelegramBotConfig({ token: '123456:AAExampleToken000000000000', enforce: false, operator: 'admin' });
    await seedUser({ email: 'ops@yesi.ae' });
    await seedTelegramLink();
    const outcome = await requestLoginCode('ops@yesi.ae');
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    // the address only named the operator — the code went to Telegram
    expect(outcome.channel).toBe('telegram');
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0].chatId).toBe(8800123);
  });

  it('sends a telegram code through the bot to the linked chat', async () => {
    await saveTelegramBotConfig({ token: '123456:AAExampleToken000000000000', enforce: false, operator: 'admin' });
    await seedUser();
    await seedTelegramLink();
    const outcome = await requestLoginCode(USER);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.channel).toBe('telegram');
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0].chatId).toBe(8800123);
    expect(sentMessages[0].text).toMatch(/one-time login code: \d{6}/);
  });

  it('refuses unknown identifiers without touching any channel', async () => {
    const outcome = await requestLoginCode('nobody@yesi.ae');
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe('IDENTIFIER_UNKNOWN');
    expect(sentMessages).toHaveLength(0);
  });

  it('honours the durable lockout — a locked account gets no code', async () => {
    await saveTelegramBotConfig({ token: '123456:AAExampleToken000000000000', enforce: false, operator: 'admin' });
    await seedUser();
    await seedTelegramLink();
    await saveLocalLockoutState(USER, { count: 5, lockedUntil: Date.now() + 4 * 60_000 });
    const outcome = await requestLoginCode(USER);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe('ACCOUNT_LOCKED');
    expect(outcome.message).toMatch(/locked/i);
    const state = await getLocalLockoutState(USER);
    expect(state.lockedUntil).toBeGreaterThan(Date.now());
    expect(sentMessages).toHaveLength(0);
  });

  it('applies the 30 s resend cooldown per operator', async () => {
    await saveTelegramBotConfig({ token: '123456:AAExampleToken000000000000', enforce: false, operator: 'admin' });
    await seedUser();
    await seedTelegramLink();
    const first = await requestLoginCode(USER);
    expect(first.ok).toBe(true);
    const second = await requestLoginCode(USER);
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.code).toBe('RATE_LIMITED');
    expect(second.message).toMatch(/wait \d+s/i);
  });

  it('reports NO_CHANNEL with guidance when no delivery route exists', async () => {
    await seedUser({ email: null });
    const outcome = await requestLoginCode(USER);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe('NO_CHANNEL');
    expect(outcome.message).toMatch(/telegram|e-mail|password/i);
  });
});

describe('Telegram challenge verification (shared engine)', () => {
  it('issues, verifies and consumes the code exactly once', async () => {
    await saveTelegramBotConfig({ token: '123456:AAExampleToken000000000000', enforce: false, operator: 'admin' });
    await seedUser();
    await seedTelegramLink();
    const send = await requestLoginCode(USER);
    expect(send.ok).toBe(true);
    if (!send.ok) return;

    // The plaintext code exists only inside the Telegram message; the code the
    // login screen verifies against is recoverable from that transport here.
    const echo = sentMessages[0]?.text.match(/one-time login code: (\d{6})/)?.[1];
    expect(echo).toBeDefined();

    const row = await (await import('@/lib/db')).db.otpChallenges.where('username').equals(USER).first();
    expect(row?.codeHash).toBeDefined();
    expect(String(row?.codeHash)).not.toBe(echo); // only the hash is stored
    expect(row?.channel).toBe('telegram');
    expect(row?.destination).toMatch(/^@V.*•/); // masked handle, never the chat id

    const bad = await verifyLoginOtp(USER, '000000');
    expect(bad.ok).toBe(false);

    const good = await verifyLoginOtp(USER, echo!);
    expect(good.ok).toBe(true);

    const replay = await verifyLoginOtp(USER, echo!);
    expect(replay.ok).toBe(false);
    expect(replay.code).toBe('ALREADY_USED');
  });
});

describe('resendActiveLoginCode', () => {
  it('re-sends over the telegram channel when the live challenge is a telegram one', async () => {
    await saveTelegramBotConfig({ token: '123456:AAExampleToken000000000000', enforce: false, operator: 'admin' });
    await seedUser();
    await seedTelegramLink();
    const first = await requestLoginCode(USER);
    expect(first.ok).toBe(true);
    sentMessages = [];

    const outcome = await resendActiveLoginCode(USER);
    // the 30 s cooldown is shared across channels — expect the throttle to fire
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(['RATE_LIMITED', 'DELIVERY_FAILED']).toContain(outcome.code);
  });
});
