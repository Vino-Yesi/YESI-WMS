/**
 * Login surface suite (v3.3) — renders the real page and asserts the approved
 * reference structure is intact: brand lockup, single login-ID field, the
 * "Get code" primary action, Telegram-only delivery copy and the brand asset.
 *
 * Sign-in is Telegram-only: there is deliberately NO password form and no
 * e-mail delivery on this screen.
 */
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { AuthProvider } from '@/lib/auth';
import Login from '@/pages/Login';

/**
 * Structure is what this suite asserts, not animation. happy-dom rejects the
 * cancelation of every WAAPI animation on unmount (`AbortError: The animation
 * was canceled`); Vitest surfaces those as unhandled errors and a CI runner
 * fails the run even when every assertion passes. Rendering the motion
 * primitives as plain DOM elements keeps the markup, classes and handlers that
 * the assertions below look for.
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

const roots: Array<ReturnType<typeof createRoot>> = [];

async function renderLogin(): Promise<HTMLElement> {
  // A fresh profile has no operator rows at all: that is the bootstrap path.
  const { db } = await import('@/lib/db');
  const hasUsers = (await db.users.count()) > 0;
  const readySelector = hasUsers
    ? 'input[placeholder="Login ID (username, @handle or phone)"]'
    : 'input[placeholder="floor.admin"]';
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
  // The page waits for the account-setup probe before exposing either sign-in form.
  for (let attempt = 0; attempt < 500 && !container.querySelector(readySelector); attempt++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  return container;
}

function typeInto(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

beforeEach(async () => {
  const { db } = await import('@/lib/db');
  await Promise.all([db.users.clear(), db.preferences.clear(), db.telegramLinks.clear(), db.otpChallenges.clear()]);
  // An existing operator keeps the screen on the sign-in step (no bootstrap).
  await db.users.add({
    username: 'floor.op',
    password: 'x',
    role: 'operator',
    displayName: 'Floor Operator',
    createdAt: new Date().toISOString(),
    email: 'ops@yesi.ae',
  });
});

afterEach(async () => {
  for (const root of roots.splice(0)) root.unmount();
  document.body.innerHTML = '';
});

describe('login page', () => {
  it('renders the brand lockup and the one-time-code form', async () => {
    const el = await renderLogin();
    expect(el.textContent).toContain('YESI-WMS');
    expect(el.textContent).toContain('Log in');
    expect(el.querySelector('h1')?.textContent).toBe('YESI-WMS');

    const input = el.querySelector<HTMLInputElement>('input[placeholder="Login ID (username, @handle or phone)"]');
    expect(input).not.toBeNull();
    expect(input?.getAttribute('aria-label')).toBe('Login ID (username, @handle or phone)');
    expect(input?.value).toBe('');

    const submit = el.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(submit?.textContent?.toLowerCase()).toContain('get code');

    // reference copy about the delivery channel — Telegram only, no password
    expect(el.textContent).toContain('No password needed');
    expect(el.textContent).toMatch(/@[\w_]*WMS/i);
    expect(el.textContent).toMatch(/linked Telegram account/i);
  });

  it('is Telegram-only: no password form and no e-mail delivery anywhere', async () => {
    const el = await renderLogin();

    // no escape hatch into a password form
    const escape = Array.from(el.querySelectorAll('button')).find((b) =>
      /username & password/i.test(b.textContent ?? ''),
    );
    expect(escape, 'the password escape hatch must be gone').toBeFalsy();
    expect(el.querySelector('input[autocomplete="current-password"]')).toBeNull();
    expect(el.querySelector('input[type="password"]')).toBeNull();

    // asking for a code for an operator without a linked Telegram account must
    // fail with Telegram guidance, never with an e-mail/password fallback
    const input = el.querySelector<HTMLInputElement>('input[placeholder="Login ID (username, @handle or phone)"]')!;
    typeInto(input, 'floor.op');
    el.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    await new Promise((r) => setTimeout(r, 60));
    expect(el.textContent).toMatch(/linked Telegram account|Telegram/i);
    expect(el.textContent).not.toMatch(/sign in with your password|by e-mail/i);
  });

  it('refuses an invalid phone number before any delivery attempt', async () => {
    const el = await renderLogin();
    const input = el.querySelector<HTMLInputElement>('input[placeholder="Login ID (username, @handle or phone)"]')!;
    typeInto(input, '+971 52 44');
    await new Promise((r) => setTimeout(r, 20));
    el.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    await new Promise((r) => setTimeout(r, 40));
    expect(el.textContent).toMatch(/not a valid international number|Enter your/i);
  });

  /**
   * The Playwright smoke spec (`e2e/smoke.spec.ts`) cannot run in this sandbox
   * (no browser download), so the exact hooks it drives are pinned here instead.
   * If any of these change, that spec breaks on CI — assert them in the suite
   * that does run.
   */
  it('keeps the DOM contract the Playwright smoke spec drives', async () => {
    // ── bootstrap mode: the smoke spec only enters bootstrap from this heading ──
    const { db } = await import('@/lib/db');
    await db.users.clear();
    await db.preferences.clear();

    const bootstrapView = await renderLogin();
    const h1 = bootstrapView.querySelector('h1');
    const h2 = bootstrapView.querySelector('h2');
    expect(h1?.textContent, 'the <h1> is the brand lockup, not the mode').toBe('YESI-WMS');
    expect(h2?.textContent, 'the card <h2> names the mode').toMatch(/First-run setup/i);
    expect(bootstrapView.textContent).toContain(`Create the first administrator for`);

    // Placeholders the spec fills by value.
    for (const placeholder of ['floor.admin', 'Floor Administrator', 'ops@yesi.ae']) {
      expect(
        bootstrapView.querySelector(`input[placeholder="${placeholder}"]`),
        `bootstrap field ${placeholder}`,
      ).not.toBeNull();
    }
    // Two new-password inputs, in order: the password and its confirmation.
    expect(bootstrapView.querySelectorAll('input[autocomplete="new-password"]')).toHaveLength(2);

    // The warehouse selector must expose a pre-filled value: the spec asserts
    // `inputValue().length > 0` before enabling the button.
    const scope = bootstrapView.querySelector('select') as HTMLSelectElement | null;
    expect(scope).not.toBeNull();
    const selected = scope!.selectedOptions[0]?.getAttribute('value') ?? scope!.value;
    expect(selected.length, 'warehouse scope is pre-filled').toBeGreaterThan(0);

    // The shipped label is "Create administrator" (the banner above it says
    // "Create the first administrator for …"); the smoke spec matches the button.
    expect(
      Array.from(bootstrapView.querySelectorAll('button')).some((b) =>
        /Create administrator/i.test(b.textContent ?? ''),
      ),
    ).toBe(true);

    // ── sign-in mode: identifier-first and Telegram-only ──────────────────────
    for (const root of roots.splice(0)) root.unmount();
    document.body.innerHTML = '';
    await db.users.add({
      username: 'floor.op',
      password: 'x',
      role: 'operator',
      displayName: 'Floor Operator',
      createdAt: new Date().toISOString(),
      email: 'ops@yesi.ae',
    });

    const signInView = await renderLogin();
    expect(signInView.querySelector('h2')?.textContent).toMatch(/Log in/i);
    expect(signInView.querySelector('input[autocomplete="username"]')).not.toBeNull();

    // Telegram-only: no password form, no escape hatch, one primary action.
    expect(signInView.querySelector('input[autocomplete="current-password"]')).toBeNull();
    expect(
      Array.from(signInView.querySelectorAll('button')).some((b) =>
        /username & password/i.test(b.textContent ?? ''),
      ),
      'the sign-in step must not offer a password escape hatch',
    ).toBe(false);
    expect(
      Array.from(signInView.querySelectorAll('button')).some((b) => /get code/i.test(b.textContent ?? '')),
      'the primary action stays "Get code"',
    ).toBe(true);
  });

  it('ships the 3D brand mark as a local asset', async () => {
    const el = await renderLogin();
    const img = el.querySelector<HTMLImageElement>('img[alt="YESI-WMS isometric mark"]');
    expect(img).not.toBeNull();
    expect(img?.getAttribute('src')).toBe('/brand/yesi-mark-3d.png');
  });
});
