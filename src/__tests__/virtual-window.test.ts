/**
 * Virtual window (page budget gate) tests — roadmap gap #3.
 * Verifies slicing, overscan, padding math, scroll tracking and the
 * render-everything threshold.
 */
import { describe, it, expect } from 'vitest';

import { computeWindow } from '@/lib/useVirtualWindow';

describe('computeWindow', () => {
  it('renders everything below the windowing threshold', () => {
    const w = computeWindow(50, 0, { rowHeight: 44, viewportHeight: 480, overscan: 6 });
    expect(w.isWindowed).toBe(false);
    expect(w.visibleStart).toBe(0);
    expect(w.visibleEnd).toBe(50);
    expect(w.padTop).toBe(0);
    expect(w.padBottom).toBe(0);
  });

  it('slices the visible band with overscan at the top of the list', () => {
    const w = computeWindow(2000, 0, { rowHeight: 44, viewportHeight: 480, overscan: 6 });
    expect(w.isWindowed).toBe(true);
    // scrollTop 0 → firstVisible 0, start clamped to 0, band = ceil(480/44)+12
    expect(w.visibleStart).toBe(0);
    expect(w.visibleEnd).toBe(Math.ceil(480 / 44) + 12);
    expect(w.padTop).toBe(0);
    expect(w.padBottom).toBe((2000 - w.visibleEnd) * 44);
    expect(w.padTop + (w.visibleEnd - w.visibleStart) * 44 + w.padBottom).toBe(2000 * 44);
  });

  it('slices mid-list and clamps to bounds', () => {
    const rowHeight = 44;
    const scrollTop = 1000 * rowHeight; // row 1000
    const w = computeWindow(2000, scrollTop, { rowHeight, viewportHeight: 480, overscan: 6 });
    expect(w.visibleStart).toBe(994); // 1000 - 6 overscan
    expect(w.visibleEnd).toBe(994 + Math.ceil(480 / 44) + 12);
    expect(w.padTop).toBe(994 * rowHeight);
    expect(w.padTop + (w.visibleEnd - w.visibleStart) * rowHeight + w.padBottom).toBe(2000 * rowHeight);
  });

  it('clamps the band at the bottom of the list', () => {
    const w = computeWindow(1000, 999 * 44, { rowHeight: 44, viewportHeight: 480, overscan: 6 });
    expect(w.visibleEnd).toBe(1000);
    expect(w.padBottom).toBe(0);
    expect(w.visibleStart).toBeLessThanOrEqual(1000);
  });

  it('handles empty lists', () => {
    const w = computeWindow(0, 0);
    expect(w.visibleStart).toBe(0);
    expect(w.visibleEnd).toBe(0);
    expect(w.isWindowed).toBe(false);
  });

  it('respects custom row heights', () => {
    const w = computeWindow(500, 20 * 72, { rowHeight: 72, viewportHeight: 720, overscan: 3 });
    expect(w.visibleStart).toBe(17);
    expect(w.visibleEnd).toBe(17 + Math.ceil(720 / 72) + 6);
  });
});
