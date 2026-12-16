/**
 * End-to-end phone sign-in flow (v3.2).
 *
 * Renders the real login page against a mocked Telegram Gateway and asserts the
 * whole journey: phone entry → code request → six-digit entry → verified
 * session, with the audit trail proving the channel that was used. Runs in the
 * offline/edge deployment (no Supabase project), which is the path that keeps a
 * warehouse signing in when the cloud link is down.
 */
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { AuthProvider } from '@/lib/auth';
import Login from '@/pages/Login';
import { saveTelegramGatewayConfig } from '@/lib/telegram/gateway';
import { clearSafeStorage } from '@/lib/safeStorage';

/**
 * The journey under test is authentication, not animation. happy-dom's Web
 * Animations shim rejects the cancelation of every WAAPI animation when a root
 * unmounts (`AbortError: The animation was canceled`), and Vitest turns those
 * into *unhandled* errors that fail the suite on a CI runner even though all
 * assertions pass. Rendering the motion primitives as their plain DOM
 * equivalents removes the animation layer while keeping the real markup,
 * classes and handlers, so the assertions below still exercise the shipped
 * login page.
 */
vi.mock('framer-motion', async () => {
  const React = await import('react');
  const cache = new Map<string, unknown>();
  const asTag = (tag: string) => {
    if (!cache.has(tag)) {
      const Component = React.forwardRef(function MotionShim(
        props: Record<string, unknown>,
        ref: unknown,
      ) {
        const {
          children,
          initial: _initial,
          animate: _animate,
          exit: _exit,
          transition: _transition,
          variants: _variants,
          whileHover: _whileHover,
          whileTap: _whileTap,
          layout: _layout,
          layoutId: _layoutId,
          ...rest
        } = props;
        return React.createElement(tag, { ...rest, ref }, children as React.ReactNode);
      });
      cache.set(tag, Component);
    }
    return cache.get(tag);
  };
  return {
    motion: new Proxy({}, { get: (_target, tag: string) => asTag(tag) }),
    AnimatePresence: ({ children }: { children?: React.ReactNode }) => children ?? null,
  };
});

const PHONE = '+971 52 446 8664';
const E164 = '+971524468664';
const CODE = '592536';

const roots: Array<ReturnType<typeof createRoot>> = [];
const gatewayCalls: string[] = [];

function mockFetch() {
  return vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = url.pathname.replace(/^\//, '').split('/')[0];
    gatewayCalls.push(method);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const headers = { 'Content-Type': 'application/json' };

    if (method === 'sendVerificationMessage') {
      return new Response(
        JSON.stringify({
          ok: true,
          result: {
            request_id: 'req_flow_1',
            phone_number: body.phone_number,
            request_cost: 0.01,
            delivery_status: { status: 'sent', updated_at: 1 },
          },
        }),
        { status: 200, headers },
      );
    }
    if (method === 'checkVerificationStatus') {
      const valid = String(body.code) === CODE;
      return new Response(
        JSON.stringify({
          ok: true,
          result: {
            request_id: body.request_id,
            verification_status: { status: valid ? 'code_valid' : 'code_invalid', updated_at: 2 },
          },
        }),
        { status: 200, headers },
      );
    }
    return new Response(JSON.stringify({ ok: false, error: 'unexpected' }), { status: 404, headers });
  });
}

async function renderLogin(): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  root.render(
    createElement(
      MemoryRouter,
      { initialEntries: ['/login'] },
      createElement(AuthProvider, null, createElement(Login)),
    ),
  );
  for (
    let attempt = 0;
    attempt < 500 && !container.querySelector('input[placeholder="Login ID (username, @handle or phone)"]');
    attempt++
  ) {
    await new Promise((r) => setTimeout(r, 10));
  }
  return container;
}

function typeInto(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

async function settle(ms = 80) {
  await new Promise((r) => setTimeout(r, ms));
}

beforeEach(async () => {
  // a session persisted by the previous case would sign this one straight in
  clearSafeStorage();
  const { db } = await import('@/lib/db');
  await Promise.all([
    db.users.clear(),
    db.preferences.clear(),
    db.telegramLinks.clear(),
    db.otpChallenges.clear(),
    db.auditLogs.clear(),
  ]);
  gatewayCalls.length = 0;
  vi.stubGlobal('fetch', mockFetch());

  await db.users.add({
    username: 'pilot.admin',
    password: 'x',
    role: 'admin',
    displayName: 'Pilot Administrator',
    createdAt: new Date().toISOString(),
    phone: E164,
    email: null,
  });
  await saveTelegramGatewayConfig({ token: 'G'.repeat(32), operator: 'admin' });
});

afterEach(async () => {
  for (const root of roots.splice(0)) root.unmount();
  document.body.innerHTML = '';
  clearSafeStorage();
});

describe('phone sign-in end to end', () => {
  it('sends a Gateway code to an enrolled number and signs the operator in', async () => {
    const el = await renderLogin();

    const input = el.querySelector<HTMLInputElement>('input[placeholder="Login ID (username, @handle or phone)"]')!;
    typeInto(input, PHONE);
    await settle(20);

    // the caption switches to the Gateway promise once a phone number is typed
    expect(el.textContent).toContain('Telegram Gateway will deliver the code');

    el.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    await settle(120);

    expect(gatewayCalls).toContain('sendVerificationMessage');
    expect(el.textContent).toContain('Code sent via Telegram Gateway');
    expect(el.textContent).toContain('+•••••664');

    const send = vi.mocked(fetch).mock.calls.find(([u]) => String(u).includes('sendVerificationMessage'))!;
    const sendBody = JSON.parse(String((send[1] as RequestInit).body)) as Record<string, unknown>;
    expect(sendBody.phone_number).toBe(E164);
    expect(sendBody.code).toBeUndefined();

    // paste the six digits into the first box — the component distributes them
    const boxes = el.querySelectorAll<HTMLInputElement>('input[inputmode="numeric"]');
    expect(boxes).toHaveLength(6);
    typeInto(boxes[0], CODE);
    await settle(40);

    const verify = el.querySelector<HTMLButtonElement>('form button[type="submit"]')!;
    verify.click();
    await settle(200);

    expect(gatewayCalls).toContain('checkVerificationStatus');

    const { db } = await import('@/lib/db');
    const logs = await db.auditLogs.toArray();
    const actions = logs.map((l) => l.action);
    expect(actions).toContain('TELEGRAM_GATEWAY_CODE_SENT');
    expect(actions).toContain('TELEGRAM_GATEWAY_VERIFIED');
    expect(actions).toContain('LOGIN_OTP_SUCCESS');

    // the session was minted: the sign-in surface is gone (Navigate to "/")
    expect(el.querySelector('input[placeholder="Login ID (username, @handle or phone)"]')).toBeNull();
  });

  it('rejects a wrong code without minting a session', async () => {
    const el = await renderLogin();
    typeInto(el.querySelector<HTMLInputElement>('input[placeholder="Login ID (username, @handle or phone)"]')!, PHONE);
    await settle(20);
    el.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    await settle(120);

    typeInto(el.querySelectorAll<HTMLInputElement>('input[inputmode="numeric"]')[0], '000000');
    await settle(30);
    el.querySelector<HTMLButtonElement>('form button[type="submit"]')!.click();
    await settle(200);

    const { db } = await import('@/lib/db');
    const actions = (await db.auditLogs.toArray()).map((l) => l.action);
    expect(actions).not.toContain('LOGIN_OTP_SUCCESS');
    expect(el.textContent).toMatch(/Wrong code/i);
  });
});
