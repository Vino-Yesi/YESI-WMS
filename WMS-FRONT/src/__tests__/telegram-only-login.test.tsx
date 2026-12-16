/**
 * Telegram-only sign-in regression suite (v3.3).
 *
 * Pins the two defects that used to break login after the password form was
 * removed:
 *
 *  1. A FAILED resend returned `code: 'OTP_REQUIRED'` — the same code a
 *     successful resend returns — so the login screen showed "a new code was
 *     sent" (and restarted the cooldown) while nothing was delivered.
 *  2. A mandatory rotation reached through a verified Telegram code demanded
 *     the CURRENT password the operator never had, dead-ending on
 *     "Current password is incorrect".
 */
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AuthProvider, useAuth } from '@/lib/auth';
import { saveTelegramBotConfig } from '@/lib/telegram/bot';

type AuthApi = ReturnType<typeof useAuth>;

let root: Root | null = null;
/** Mutable box: the lint-safe way to expose the provider's latest context. */
const apiRef: { current: AuthApi | null } = { current: null };

function Probe() {
  apiRef.current = useAuth();
  return null;
}

/** Let React flush the provider state produced by the previous await. */
const tick = () => new Promise((r) => setTimeout(r, 20));

/** Always read the LATEST context value: closures such as `verifyOtpLogin`
 *  capture `pendingOtpLogin` / `pendingRotation`, which change per step. */
function auth(): AuthApi {
  if (!apiRef.current) throw new Error('auth provider not mounted');
  return apiRef.current;
}

async function mountAuth(): Promise<void> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  root.render(createElement(AuthProvider, null, createElement(Probe)));
  for (let i = 0; i < 300 && (!apiRef.current || apiRef.current.loading); i++) {
    await tick();
  }
  if (!apiRef.current || apiRef.current.loading) throw new Error('auth provider did not finish loading');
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

async function seedOperator(over: { mustChangePassword?: boolean } = {}) {
  const { db } = await import('@/lib/db');
  await Promise.all([
    db.users.clear(),
    db.telegramLinks.clear(),
    db.otpChallenges.clear(),
    db.preferences.clear(),
    db.auditLogs.clear(),
  ]);
  await db.users.add({
    username: 'tg.op',
    password: 'x',
    role: 'operator',
    displayName: 'Telegram Operator',
    createdAt: new Date().toISOString(),
    email: null,
    phone: null,
    mustChangePassword: over.mustChangePassword ?? false,
  });
  await db.telegramLinks.add({
    username: 'tg.op',
    chatId: 424242,
    chatName: 'TG Op',
    linkedAt: new Date().toISOString(),
    linkedBy: 'admin',
  });
  await saveTelegramBotConfig({
    token: '123456:AAExampleToken000000000000',
    enforce: false,
    operator: 'admin',
    botUsername: 'Yesi_WMSBot',
  });
}

/** Request a code and return the 6-digit value the bot was asked to deliver. */
async function requestCode(): Promise<string> {
  const outcome = await auth().requestOtpLogin('tg.op');
  expect(outcome.ok, outcome.ok ? '' : outcome.message).toBe(true);
  await tick();
  const code = sentMessages.at(-1)?.text.match(/one-time login code: (\d{6})/)?.[1];
  expect(code).toBeDefined();
  return code!;
}

beforeEach(async () => {
  sentMessages = [];
  apiRef.current = null;
  vi.stubGlobal('fetch', mockBotFetch());
});

afterEach(() => {
  root?.unmount();
  root = null;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('resend reports failures as failures', () => {
  it('returns RATE_LIMITED (not OTP_REQUIRED) when the cooldown is still running', async () => {
    await seedOperator();
    await mountAuth();

    const first = await auth().requestOtpLogin('tg.op');
    expect(first.ok).toBe(true);
    await tick();
    expect(sentMessages).toHaveLength(1);

    // A resend inside the 30 s cooldown is refused by the throttle — before the
    // fix it came back as OTP_REQUIRED and the screen reported "a new code was
    // sent" while nothing was delivered.
    const resend = await auth().resendOtpLogin();
    expect(resend.ok).toBe(false);
    expect(resend.code).toBe('RATE_LIMITED');
    expect(resend.message).toMatch(/wait \d+s/i);
    expect(sentMessages, 'no second message may leave the bot').toHaveLength(1);
  });

  it('still returns OTP_REQUIRED when a resend really goes out', async () => {
    await seedOperator();
    await mountAuth();
    await requestCode();

    // Blow past the per-operator cooldown so the resend actually sends.
    const { db } = await import('@/lib/db');
    const pref = await db.preferences.where('key').startsWith('telegram_otp_throttle_').first();
    expect(pref, 'the first send must have written a throttle row').toBeTruthy();
    await db.preferences.update(pref!.id!, {
      value: JSON.stringify({ lastSentAt: 0, hourStart: 0, hourCount: 0 }),
    });

    const resend = await auth().resendOtpLogin();
    expect(resend.code).toBe('OTP_REQUIRED');
    expect(resend.message).toMatch(/code sent/i);
    expect(sentMessages).toHaveLength(2);
  });
});

describe('mandatory rotation after a Telegram code', () => {
  it('completes without a current password and clears the local flag', async () => {
    await seedOperator({ mustChangePassword: true });
    await mountAuth();

    const code = await requestCode();
    const outcome = await auth().verifyOtpLogin(code);
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe('PASSWORD_CHANGE_REQUIRED');
    expect(outcome.message).toMatch(/new password/i);
    await tick();

    // The screen hides "Current password" for this branch, so nothing is sent.
    const rotated = await auth().rotatePassword({
      username: 'tg.op',
      currentPassword: '',
      newPassword: 'Telegram!Code2026',
    });
    expect(rotated.ok, rotated.ok ? '' : rotated.message).toBe(true);
    await tick();

    const { db } = await import('@/lib/db');
    const user = await db.users.where('username').equals('tg.op').first();
    expect(user?.mustChangePassword).toBe(false);
    expect(auth().mustChangePassword).toBe(false);
  });

  it('still refuses a weak replacement password', async () => {
    await seedOperator({ mustChangePassword: true });
    await mountAuth();

    const code = await requestCode();
    await auth().verifyOtpLogin(code);
    await tick();

    const weak = await auth().rotatePassword({ username: 'tg.op', currentPassword: '', newPassword: 'short' });
    expect(weak.ok).toBe(false);
    expect(weak.message).toMatch(/10 characters|at least/i);
  });
});
