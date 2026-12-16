/**
 * Telegram Gateway authentication suite (v3.2).
 *
 * Covers the passwordless phone-number path end to end against a mocked
 * gatewayapi.telegram.org: E.164 normalisation, token sealing, send/verify/
 * revoke, the code-valid-only session rule, rate/attempt handling, the
 * orchestrator's channel choice and the "proven number is not a login" policy.
 */
import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { classifyIdentifier, isPhoneIdentifier, maskDestination, toE164 } from '@/lib/otpChannels';
import {
  activeGatewayRequest,
  clearTelegramGatewayConfig,
  getTelegramGatewayConfig,
  getTelegramGatewayStatus,
  probeGatewayAbility,
  revokeGatewayRequest,
  saveTelegramGatewayConfig,
  sendGatewayVerification,
  verifyGatewayCode,
} from '@/lib/telegram/gateway';
import { pickChannelForUser, requestLoginCode, resolveOtpTarget, verifyGatewayLoginCode } from '@/lib/otpLogin';

const OPERATOR = 'gateway-op';
const PHONE = '+971524468664';

// ─── fetch mock ─────────────────────────────────────────────────────────────

interface GatewayCall {
  method: string;
  body: Record<string, unknown>;
  authorization: string;
}

let calls: GatewayCall[] = [];
/** status the mock checkVerificationStatus should report */
let verificationStatus: 'code_valid' | 'code_invalid' | 'expired' | 'code_max_attempts_exceeded' = 'code_valid';
let sendFails = false;
let transportDown = false;
let nextRequestId = 'req_1';

function mockGatewayFetch() {
  return vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = url.pathname.replace(/^\//, '');
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({
      method,
      body,
      authorization: String((init?.headers as Record<string, string> | undefined)?.Authorization ?? ''),
    });
    const headers = { 'Content-Type': 'application/json' };
    if (transportDown) throw new TypeError('network down');

    if (method === 'sendVerificationMessage') {
      if (sendFails) {
        return new Response(JSON.stringify({ ok: false, error: 'PHONE_NUMBER_NOT_ALLOWED', error_code: 400 }), {
          status: 400,
          headers,
        });
      }
      return new Response(
        JSON.stringify({
          ok: true,
          result: {
            request_id: nextRequestId,
            phone_number: body.phone_number,
            request_cost: 0.01,
            remaining_balance: 9.99,
            delivery_status: { status: 'sent', updated_at: 1 },
          },
        }),
        { status: 200, headers },
      );
    }
    if (method === 'checkVerificationStatus') {
      return new Response(
        JSON.stringify({
          ok: true,
          result: {
            request_id: body.request_id,
            verification_status: { status: verificationStatus, updated_at: 2 },
          },
        }),
        { status: 200, headers },
      );
    }
    if (method === 'revokeVerificationMessage') {
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200, headers });
    }
    if (method === 'checkSendAbility') {
      return new Response(
        JSON.stringify({ ok: true, result: { request_id: 'req_ability', request_cost: 0.01 } }),
        { status: 200, headers },
      );
    }
    return new Response(JSON.stringify({ ok: false, error: 'unknown method' }), { status: 404, headers });
  });
}

beforeEach(async () => {
  const { db } = await import('@/lib/db');
  await Promise.all([db.users.clear(), db.preferences.clear(), db.otpChallenges.clear(), db.auditLogs.clear(), db.telegramLinks.clear()]);
  calls = [];
  verificationStatus = 'code_valid';
  sendFails = false;
  transportDown = false;
  nextRequestId = 'req_1';
  vi.stubGlobal('fetch', mockGatewayFetch());
});

// ─── identifier handling ────────────────────────────────────────────────────

describe('e.164 normalisation', () => {
  it('accepts the shapes operators actually type', () => {
    expect(toE164('+971 52 446 8664')).toBe('+971524468664');
    expect(toE164('+971 (52) 446-8664')).toBe('+971524468664');
    expect(toE164('00971524468664')).toBe('+971524468664');
    expect(toE164('971524468664')).toBe('+971524468664');
  });

  it('rejects numbers that cannot be delivered to', () => {
    expect(toE164('0524468664')).toBeNull(); // national format, no country code
    expect(toE164('+971')).toBeNull();
    expect(toE164('not-a-number')).toBeNull();
    expect(toE164('+0123456789')).toBeNull();
  });

  it('classifies phone vs handle vs e-mail', () => {
    expect(classifyIdentifier(PHONE).kind).toBe('phone');
    expect(isPhoneIdentifier('+971524468664')).toBe(true);
    expect(isPhoneIdentifier('@vino')).toBe(false);
    expect(isPhoneIdentifier('ops@yesi.ae')).toBe(false);
  });

  it('masks a phone destination for the UI', () => {
    expect(maskDestination('gateway', PHONE)).toBe('+•••••664');
  });
});

// ─── sealing ────────────────────────────────────────────────────────────────

describe('gateway credential sealing', () => {
  it('seals the token and keeps only a masked fingerprint', async () => {
    const { fingerprintMasked, senderUsername } = await saveTelegramGatewayConfig({
      token: 'AAEFAAAAQKI_mDsJppSEQRr3kLOz9SatBxq48BgQLSHLRv',
      senderUsername: '@yesi_ae',
      operator: 'admin',
    });
    expect(fingerprintMasked).toMatch(/•/);
    expect(senderUsername).toBe('yesi_ae');

    const { db } = await import('@/lib/db');
    const pref = await db.preferences.where('key').equals('telegram_gateway_config_v1').first();
    expect(pref?.value).not.toContain('AAEFAAAAQKI');

    const opened = await getTelegramGatewayConfig();
    expect(opened?.token).toBe('AAEFAAAAQKI_mDsJppSEQRr3kLOz9SatBxq48BgQLSHLRv');
    expect(opened?.apiBaseUrl).toBe('https://gatewayapi.telegram.org');

    const status = await getTelegramGatewayStatus();
    expect(status.configured).toBe(true);
    expect(status.senderUsername).toBe('yesi_ae');
    expect(JSON.stringify(status)).not.toContain('AAEFAAAAQKI');
  });

  it('rejects malformed tokens and sender handles', async () => {
    await expect(saveTelegramGatewayConfig({ token: 'short', operator: 'admin' })).rejects.toThrow(
      /BAD_TOKEN/,
    );
    await expect(
      saveTelegramGatewayConfig({ token: 'A'.repeat(32), senderUsername: '@bad handle!', operator: 'admin' }),
    ).rejects.toThrow(/BAD_SENDER/);
  });

  it('wipes the sealed token', async () => {
    await saveTelegramGatewayConfig({ token: 'B'.repeat(32), operator: 'admin' });
    await clearTelegramGatewayConfig('admin');
    expect((await getTelegramGatewayStatus()).configured).toBe(false);
    expect(await getTelegramGatewayConfig()).toBeNull();
  });
});

// ─── send / verify ──────────────────────────────────────────────────────────

describe('gateway send + verify', () => {
  beforeEach(async () => {
    await saveTelegramGatewayConfig({ token: 'C'.repeat(32), operator: 'admin' });
  });

  it('sends with Telegram-generated codes (no client-side code)', async () => {
    const result = await sendGatewayVerification({ username: OPERATOR, phone: PHONE });
    expect(result.sent).toBe(true);
    expect(result.requestId).toBe('req_1');
    expect(result.generatedByTelegram).toBe(true);
    expect(result.deliveryStatus).toBe('sent');
    expect(result.requestCost).toBe(0.01);

    const send = calls.find((c) => c.method === 'sendVerificationMessage')!;
    expect(send.body.phone_number).toBe(PHONE);
    expect(send.body.code).toBeUndefined(); // never dictate the code
    expect(send.body.code_length).toBe(6);
    expect(send.body.ttl).toBe(300);
    expect(send.authorization).toMatch(/^Bearer /);
    expect(send.body.payload).toBe(`yesi-wms:login:${OPERATOR}`);
  });

  it('records the request id and never the code', async () => {
    await sendGatewayVerification({ username: OPERATOR, phone: PHONE });
    const active = await activeGatewayRequest(OPERATOR);
    expect(active?.requestId).toBe('req_1');
    expect(active?.destination).toBe('+•••••664');

    const { db } = await import('@/lib/db');
    const row = await db.otpChallenges.where('username').equals(OPERATOR).first();
    expect(row?.channel).toBe('gateway');
    expect(row?.codeHash).toBe('gateway:req_1');
  });

  it('refuses an unusable number before spending a request', async () => {
    const result = await sendGatewayVerification({ username: OPERATOR, phone: '0524468664' });
    expect(result.sent).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('surfaces a Gateway refusal verbatim', async () => {
    sendFails = true;
    const result = await sendGatewayVerification({ username: OPERATOR, phone: PHONE });
    expect(result.sent).toBe(false);
    expect(result.message).toContain('PHONE_NUMBER_NOT_ALLOWED');
    const { db } = await import('@/lib/db');
    const logs = await db.auditLogs.toArray();
    expect(logs.some((l) => l.action === 'TELEGRAM_GATEWAY_SEND_FAILED')).toBe(true);
  });

  it('authenticates only on code_valid', async () => {
    await sendGatewayVerification({ username: OPERATOR, phone: PHONE });
    const ok = await verifyGatewayCode({ username: OPERATOR, requestId: 'req_1', code: '592536' });
    expect(ok.ok).toBe(true);
    expect(ok.status).toBe('code_valid');

    const check = calls.find((c) => c.method === 'checkVerificationStatus')!;
    expect(check.body).toEqual({ request_id: 'req_1', code: '592536' });
    // the live request is closed once Telegram says it is valid
    expect(await activeGatewayRequest(OPERATOR)).toBeNull();
  });

  it('rejects an invalid code, an expired code and exhausted attempts', async () => {
    for (const status of ['code_invalid', 'expired', 'code_max_attempts_exceeded'] as const) {
      verificationStatus = status;
      const outcome = await verifyGatewayCode({ username: OPERATOR, requestId: 'req_x', code: '111111' });
      expect(outcome.ok).toBe(false);
      expect(outcome.status).toBe(status);
    }
  });

  it('never treats a transport failure as success', async () => {
    transportDown = true;
    const outcome = await verifyGatewayCode({ username: OPERATOR, requestId: 'req_1', code: '592536' });
    expect(outcome.ok).toBe(false);
    expect(outcome.status).toBe('error');
  });

  it('refuses to verify without a live request', async () => {
    const outcome = await verifyGatewayLoginCode('nobody', '123456');
    expect(outcome.ok).toBe(false);
    expect(outcome.message).toMatch(/request a new code/i);
  });

  it('revokes a request', async () => {
    expect(await revokeGatewayRequest('req_9')).toBe(true);
    expect(calls.at(-1)?.method).toBe('revokeVerificationMessage');
  });

  it('probes delivery ability for the admin panel', async () => {
    const probe = await probeGatewayAbility({ phone: '0524468664' });
    expect(probe.ok).toBe(false); // invalid E.164 first
    const good = await probeGatewayAbility({ phone: PHONE, token: 'D'.repeat(32) });
    expect(good.ok).toBe(true);
    expect(good.requestId).toBe('req_ability');
  });
});

// ─── orchestrator ───────────────────────────────────────────────────────────

describe('orchestrator channel choice', () => {
  it('prefers bot chat, then gateway, and never e-mail (Telegram-only)', () => {
    expect(
      pickChannelForUser({ username: 'a', hasTelegramLink: true, email: 'a@x.ae', phone: PHONE, gatewayAvailable: true }),
    ).toEqual({ channel: 'telegram', destination: 'a' });
    // An address on file is not a delivery channel in v3.3.
    expect(
      pickChannelForUser({ username: 'a', hasTelegramLink: false, email: 'a@x.ae', phone: null, gatewayAvailable: true }),
    ).toBeNull();
    expect(
      pickChannelForUser({ username: 'a', hasTelegramLink: false, email: 'a@x.ae', phone: PHONE, gatewayAvailable: true }),
    ).toEqual({ channel: 'gateway', destination: PHONE });
    expect(
      pickChannelForUser({ username: 'a', hasTelegramLink: false, email: null, phone: PHONE, gatewayAvailable: true }),
    ).toEqual({ channel: 'gateway', destination: PHONE });
    expect(
      pickChannelForUser({ username: 'a', hasTelegramLink: false, email: null, phone: PHONE, gatewayAvailable: false }),
    ).toBeNull();
  });

  async function seedOperator(over: Partial<{ phone: string | null; email: string | null }> = {}) {
    const { db } = await import('@/lib/db');
    await db.users.add({
      username: OPERATOR,
      password: 'x',
      role: 'operator',
      displayName: 'Gateway Operator',
      createdAt: new Date().toISOString(),
      email: over.email !== undefined ? over.email : null,
      phone: over.phone !== undefined ? over.phone : PHONE,
    });
  }

  it('routes an enrolled phone number to the gateway channel', async () => {
    await saveTelegramGatewayConfig({ token: 'E'.repeat(32), operator: 'admin' });
    await seedOperator();

    const target = await resolveOtpTarget('+971 52 446 8664');
    expect('channel' in target && target.channel).toBe('gateway');

    const outcome = await requestLoginCode('+971 52 446 8664');
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.channel).toBe('gateway');
      expect(outcome.gatewayRequestId).toBe('req_1');
      expect(outcome.codeIssuedByTelegram).toBe(true);
    }
  });

  it('refuses a proven-but-unenrolled number instead of minting a login', async () => {
    await saveTelegramGatewayConfig({ token: 'F'.repeat(32), operator: 'admin' });
    const resolved = await resolveOtpTarget('+971500000001');
    expect('reason' in resolved && resolved.reason).toBe('PHONE_NOT_ENROLLED');

    const outcome = await requestLoginCode('+971500000001');
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.code).toBe('PHONE_NOT_ENROLLED');
      expect(outcome.message).toMatch(/administrator/i);
    }
    expect(calls.some((c) => c.method === 'sendVerificationMessage')).toBe(false);
  });
});
