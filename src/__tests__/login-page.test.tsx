/**
 * Login surface suite (v3.2) — renders the real page and asserts the approved
 * reference structure is intact: brand lockup, single identifier field, the
 * "Get code" primary action, the password escape hatch and the brand asset.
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
  // let the auth provider's async bootstrap probe settle
  await new Promise((r) => setTimeout(r, 60));
  return container;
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

    const input = el.querySelector<HTMLInputElement>('input[placeholder="Email, Telegram or phone number"]');
    expect(input).not.toBeNull();
    expect(input?.getAttribute('aria-label')).toBe('Email, Telegram or phone number');

    const submit = el.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(submit?.textContent?.toLowerCase()).toContain('get code');

    // reference copy about the delivery channel
    expect(el.textContent).toContain('No password needed');
    expect(el.textContent).toMatch(/@[\w_]*WMS/i);
  });

  it('offers the username & password escape hatch and switches to it', async () => {
    const el = await renderLogin();
    const escape = Array.from(el.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('username & password'),
    );
    expect(escape).toBeTruthy();
    escape!.click();
    await new Promise((r) => setTimeout(r, 30));
    const passwordInput = el.querySelector<HTMLInputElement>('input[autocomplete="current-password"]');
    expect(passwordInput).not.toBeNull();
    expect(el.querySelector('select')).not.toBeNull(); // warehouse scope
  });

  it('refuses an invalid phone number before any delivery attempt', async () => {
    const el = await renderLogin();
    const input = el.querySelector<HTMLInputElement>('input[placeholder="Email, Telegram or phone number"]')!;
    input.value = '+971 5';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    el.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    await new Promise((r) => setTimeout(r, 40));
    expect(el.textContent).toMatch(/not a valid international number|Enter your/i);
  });

  it('ships the 3D brand mark as a local asset', async () => {
    const el = await renderLogin();
    const img = el.querySelector<HTMLImageElement>('img[alt="YESI-WMS isometric mark"]');
    expect(img).not.toBeNull();
    expect(img?.getAttribute('src')).toBe('/brand/yesi-mark-3d.png');
  });
});
