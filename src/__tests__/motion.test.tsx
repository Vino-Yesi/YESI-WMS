/**
 * Reduced-motion audit tests (roadmap gap #8).
 * Pure-core coverage: preference parsing, duration clamping, OS media-query
 * detection via safeMatchMedia, and live <html> data-attribute mirroring +
 * primitive snapping through the provider (happy-dom + react-dom/client).
 */
import 'fake-indexeddb/auto';
import { describe, it, expect, afterEach } from 'vitest';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import {
  parseReducedMotionPreference,
  motionDuration,
  prefersReducedMotion,
  REDUCED_MOTION_KEY,
  REDUCED_MOTION_MEDIA,
  ReducedMotionProvider,
  Fade,
  SlideUp,
} from '@/lib/motion';
import { safeLocalStorage } from '@/lib/safeStorage';

/** Roots mounted during the test — unmounted in afterEach for clean effects. */
const mountedRoots: Array<ReturnType<typeof createRoot>> = [];

/** Minimal react-dom render helper (no extra test deps needed). Awaits
 *  rAF + a timer so React 19's post-paint effects (the provider's
 *  data-attribute mirroring) have flushed before assertions run. */
async function renderElement(node: React.ReactNode): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.push(root);
  root.render(node);
  await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
  await new Promise((resolve) => setTimeout(resolve, 10));
  return container;
}

/** Poll until `cond` is true (React 19 post-paint effects can land late on
 *  the first mount in happy-dom). Throws after the deadline. */
async function waitFor(cond: () => boolean, deadlineMs = 1000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > deadlineMs) throw new Error('waitFor: deadline exceeded');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

afterEach(() => {
  for (const root of mountedRoots) root.unmount();
  mountedRoots.length = 0;
  document.body.innerHTML = '';
  safeLocalStorage.removeItem(REDUCED_MOTION_KEY);
  delete document.documentElement.dataset.reducedMotion;
});

describe('parseReducedMotionPreference', () => {
  it('defaults to system for null/junk', () => {
    expect(parseReducedMotionPreference(null)).toBe('system');
    expect(parseReducedMotionPreference(undefined)).toBe('system');
    expect(parseReducedMotionPreference('bogus')).toBe('system');
    expect(parseReducedMotionPreference('')).toBe('system');
  });

  it('parses on/off (and legacy boolean strings), case-insensitive', () => {
    expect(parseReducedMotionPreference('on')).toBe('on');
    expect(parseReducedMotionPreference('ON')).toBe('on');
    expect(parseReducedMotionPreference('true')).toBe('on');
    expect(parseReducedMotionPreference('off')).toBe('off');
    expect(parseReducedMotionPreference('False')).toBe('off');
  });
});

describe('motionDuration', () => {
  it('collapses to 0 when reduced motion is active', () => {
    expect(motionDuration(true, 180)).toBe(0);
    expect(motionDuration(true, 0)).toBe(0);
  });

  it('passes the base duration through when motion is allowed', () => {
    expect(motionDuration(false, 180)).toBe(180);
    expect(motionDuration(false, 0)).toBe(0);
  });
});

describe('prefersReducedMotion', () => {
  it('reads the OS media query without throwing when matchMedia is missing', () => {
    expect(typeof prefersReducedMotion()).toBe('boolean');
  });

  it('REDUCED_MOTION_MEDIA is the canonical prefers-reduced-motion query', () => {
    expect(REDUCED_MOTION_MEDIA).toBe('(prefers-reduced-motion: reduce)');
  });
});

describe('ReducedMotionProvider', () => {
  it('mirrors the resolved state onto <html data-reduced-motion>', async () => {
    await renderElement(
      createElement(ReducedMotionProvider, null, createElement('div', null, 'x')),
    );
    await waitFor(() => document.documentElement.dataset.reducedMotion !== undefined);
    const attr = document.documentElement.dataset.reducedMotion;
    expect(attr === 'on' || attr === 'off').toBe(true);
  });

  it('Fade snaps (opacity 1, no transition) when the override is "on"', async () => {
    safeLocalStorage.removeItem(REDUCED_MOTION_KEY);
    safeLocalStorage.setItem(REDUCED_MOTION_KEY, 'on');
    const container = await renderElement(
      createElement(
        ReducedMotionProvider,
        null,
        createElement(Fade, { show: true, children: 'content' }),
      ),
    );
    const el = container.firstElementChild as HTMLElement;
    expect(el).toBeTruthy();
    expect(el.style.opacity).toBe('1');
    expect(el.style.transition).toBe('');
    await waitFor(() => document.documentElement.dataset.reducedMotion === 'on');
    expect(document.documentElement.dataset.reducedMotion).toBe('on');
  });

  it('SlideUp animates with the base duration when the override is "off"', async () => {
    safeLocalStorage.removeItem(REDUCED_MOTION_KEY);
    safeLocalStorage.setItem(REDUCED_MOTION_KEY, 'off');
    const container = await renderElement(
      createElement(
        ReducedMotionProvider,
        null,
        createElement(SlideUp, { show: true, children: 'content' }),
      ),
    );
    const el = container.firstElementChild as HTMLElement;
    expect(el).toBeTruthy();
    expect(el.style.transition).toContain('opacity 200ms ease');
    expect(el.style.transition).toContain('transform 200ms ease');
    expect(el.style.transform).toBe('translateY(0)');
    await waitFor(() => document.documentElement.dataset.reducedMotion === 'off');
    expect(document.documentElement.dataset.reducedMotion).toBe('off');
  });
});
