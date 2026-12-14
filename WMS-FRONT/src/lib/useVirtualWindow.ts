/**
 * Page budget gate (roadmap gap #3).
 *
 * Heavy pages were the #1 reported jank source: tables that render every row
 * (traceability, expiry, long pick lists) blow the render budget once real
 * warehouse volumes land — hundreds to thousands of lots. `useVirtualWindow`
 * makes windowing a one-liner: it tracks scroll offset over a fixed row height
 * and yields only the visible slice (plus overscan) with padding rows, so the
 * DOM stays ~dozens of nodes regardless of data size.
 *
 * Pattern (see InventoryHub traceability tab):
 *   const vw = useVirtualWindow(rows.length);
 *   <div style={{maxHeight: 480, overflowY: 'auto'}} onScroll={vw.onScroll}>
 *     <tbody>
 *       <tr style={{height: vw.padTop}} />
 *       {rows.slice(vw.visibleStart, vw.visibleEnd).map(renderRow)}
 *       <tr style={{height: vw.padBottom}} />
 *     </tbody>
 *   </div>
 */
import { useCallback, useMemo, useState } from 'react';

export interface VirtualWindowOptions {
  /** Fixed row height in px. Default 44 (matches InventoryHub ROW_HEIGHT). */
  rowHeight?: number;
  /** Scroll viewport height in px. Default 480. */
  viewportHeight?: number;
  /** Extra rows rendered above/below the visible band. Default 6. */
  overscan?: number;
}

export interface VirtualWindow {
  /** Attach to the scroll container's onScroll. */
  onScroll: (event: { currentTarget: { scrollTop: number } }) => void;
  /** First data index to render (>= 0, overscan-adjusted). */
  visibleStart: number;
  /** One past the last data index to render (<= totalRows). */
  visibleEnd: number;
  /** Padding above the slice, in px. */
  padTop: number;
  /** Padding below the slice, in px. */
  padBottom: number;
  /** Whether the window is actually clipping (total > rendered band). */
  isWindowed: boolean;
  /** Current scroll offset (px). */
  scrollTop: number;
}

/** Reset threshold: below this many rows render everything (cheaper than state churn). */
const WINDOW_MIN_ROWS = 60;

/**
 * Pure window math (unit-tested): given total rows and current scroll offset,
 * return the visible slice + padding rows so padTop + band + padBottom always
 * equals totalRows * rowHeight.
 */
export function computeWindow(
  totalRows: number,
  scrollTop: number,
  opts: VirtualWindowOptions = {},
): VirtualWindow {
  const rowHeight = opts.rowHeight ?? 44;
  const viewportHeight = opts.viewportHeight ?? 480;
  const overscan = opts.overscan ?? 6;
  if (totalRows <= WINDOW_MIN_ROWS) {
    return {
      onScroll: () => undefined,
      visibleStart: 0,
      visibleEnd: totalRows,
      padTop: 0,
      padBottom: 0,
      isWindowed: false,
      scrollTop,
    };
  }
  const firstVisible = Math.floor(Math.max(0, scrollTop) / rowHeight);
  const visibleStart = Math.min(totalRows, Math.max(0, firstVisible - overscan));
  const visibleCount = Math.ceil(viewportHeight / rowHeight) + overscan * 2;
  const visibleEnd = Math.min(totalRows, visibleStart + visibleCount);
  return {
    onScroll: () => undefined,
    visibleStart,
    visibleEnd,
    padTop: visibleStart * rowHeight,
    padBottom: Math.max(0, (totalRows - visibleEnd) * rowHeight),
    isWindowed: true,
    scrollTop,
  };
}

export function useVirtualWindow(
  totalRows: number,
  opts: VirtualWindowOptions = {},
): VirtualWindow {
  const [scrollTop, setScrollTop] = useState(0);
  const rowHeight = opts.rowHeight ?? 44;
  const viewportHeight = opts.viewportHeight ?? 480;
  const overscan = opts.overscan ?? 6;

  const onScroll = useCallback((event: { currentTarget: { scrollTop: number } }) => {
    setScrollTop(event.currentTarget.scrollTop);
  }, []);

  return useMemo(
    () => ({
      ...computeWindow(totalRows, scrollTop, { rowHeight, viewportHeight, overscan }),
      onScroll,
    }),
    [totalRows, scrollTop, rowHeight, viewportHeight, overscan, onScroll],
  );
}
