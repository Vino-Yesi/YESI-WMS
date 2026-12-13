/**
 * Barcode-first navigation (roadmap gap #9).
 *
 * Warehouse scanners work as HID keyboards: they "type" the code at high speed
 * and usually terminate with Enter. This module installs ONE global key
 * listener that buffers keystrokes outside form fields, recognizes the code
 * against the route map, and jumps the operator straight to the right work
 * surface — the workflow starts from the scan, not from hunting menus.
 *
 * Design constraints:
 *  - Never hijack typing: if the focus is in an input/textarea/select or a
 *    contentEditable field, keystrokes pass through untouched.
 *  - The dedicated /barcode-scanner page suppresses the router (it owns
 *    scanning UX) — pass suppress via opts when the route is active.
 *  - Same code within dedupeMs is ignored (double-fire from jittery guns).
 *  - Only in-app routes are ever navigated to; free-form URLs are rejected.
 *
 * The buffer/recognizer core (`createScanBuffer`) is pure and unit-tested;
 * `installBarcodeNavigateListener` wires it to real KeyboardEvents.
 */

export type ScanKind =
  | 'order'
  | 'sku'
  | 'location'
  | 'lot'
  | 'serial'
  | 'grn'
  | 'asn'
  | 'po'
  | 'rma'
  | 'pick'
  | 'qc'
  | 'unknown';

export interface BarcodeTarget {
  kind: ScanKind;
  code: string;
  /** Destination route with query params, or null when unrecognized. */
  route: string | null;
  label: string;
}

interface RouteMapEntry {
  route: (code: string) => string;
  label: string;
}

/**
 * Code-prefix → route map. `code` is the matched payload (prefix stripped,
 * whitespace normalized). Routes mirror App.tsx GuardedPage paths.
 */
export const BARCODE_ROUTE_MAP: Record<Exclude<ScanKind, 'unknown'>, RouteMapEntry> = {
  order: {
    // Ozon posting numbers (1005026-0001), explicit ORD/ORDER prefixes.
    route: (code) => `/pick-pack?order=${encodeURIComponent(code)}`,
    label: 'Pick & Pack',
  },
  sku: {
    route: (code) => `/inventory?q=${encodeURIComponent(code)}`,
    label: 'Inventory Hub',
  },
  location: {
    route: (code) => `/putaway?location=${encodeURIComponent(code)}`,
    label: 'Directed Putaway',
  },
  lot: {
    route: (code) => `/inventory?tab=traceability&lot=${encodeURIComponent(code)}`,
    label: 'Lot Traceability',
  },
  serial: {
    route: (code) => `/serial-tracking?q=${encodeURIComponent(code)}`,
    label: 'Serial & IMEI Traceability',
  },
  grn: {
    route: (code) => `/inbound?grn=${encodeURIComponent(code)}`,
    label: 'Inbound Receiving',
  },
  asn: {
    route: (code) => `/dock?asn=${encodeURIComponent(code)}`,
    label: 'Dock & ASN',
  },
  po: {
    route: (code) => `/inbound?po=${encodeURIComponent(code)}`,
    label: 'Inbound Receiving',
  },
  rma: {
    route: (code) => `/returns?rma=${encodeURIComponent(code)}`,
    label: 'RMA & Returns',
  },
  pick: {
    route: (code) => `/batch-pick?wave=${encodeURIComponent(code)}`,
    label: 'Batch Pick Center',
  },
  qc: {
    route: (code) => `/qc?code=${encodeURIComponent(code)}`,
    label: 'QC Holds',
  },
};

const PREFIX_RULES: Array<{ kind: Exclude<ScanKind, 'unknown'>; pattern: RegExp }> = [
  { kind: 'order', pattern: /^(?:ORD(?:ER)?[:\s-]+)(.+)$/i },
  { kind: 'sku', pattern: /^(?:SKU[:\s-]+)(.+)$/i },
  { kind: 'location', pattern: /^(?:LOC(?:ATION)?[:\s-]+)(.+)$/i },
  { kind: 'lot', pattern: /^(?:LOT[:\s-]+)(.+)$/i },
  { kind: 'serial', pattern: /^(?:IMEI[:\s-]+|SER[:\s-]*)(.+)$/i },
  { kind: 'grn', pattern: /^(?:GRN[:\s-]*)(.+)$/i },
  { kind: 'asn', pattern: /^(?:ASN[:\s-]*)(.+)$/i },
  { kind: 'po', pattern: /^(?:PO[:\s-]*)(.+)$/i },
  { kind: 'rma', pattern: /^(?:RMA[:\s-]*)(.+)$/i },
  { kind: 'pick', pattern: /^(?:PICK[:\s-]*|WAVE[:\s-]*)(.+)$/i },
  { kind: 'qc', pattern: /^(?:QCH(?:OLD)?|QC)[:\s-]*(.+)$/i },
];

/** Ozon-style posting number: 7+ digits, dash, 3-4 digits. */
const POSTING_NUMBER = /^\d{6,9}-\d{3,4}$/;
/** Bare 15-digit numeric code → IMEI/serial. */
const IMEI_15 = /^\d{15}$/;
/** Zone/bin shape like A-01-3 or AA012 — treated as a location. */
const LOCATION_SHAPE = /^[A-Z]{1,2}-\d{1,3}(?:-\d{1,3})?$/;

/**
 * Recognize a scanned code and map it to an in-app route. Returns
 * kind 'unknown' with route null for anything that does not match — unknown
 * scans must never navigate (no surprises, no open-redirect surface).
 */
export function parseBarcodeScan(raw: string): BarcodeTarget {
  const code = (raw ?? '').trim();
  if (code.length < 4 || code.length > 64) return { kind: 'unknown', code, route: null, label: '' };
  // Reject anything URL-shaped before it can become navigation input.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(code) || code.startsWith('javascript:') || code.startsWith('data:')) {
    return { kind: 'unknown', code, route: null, label: '' };
  }

  for (const rule of PREFIX_RULES) {
    const match = code.match(rule.pattern);
    if (match) {
      const payload = match[1].trim().toUpperCase();
      if (!payload) break;
      const entry = BARCODE_ROUTE_MAP[rule.kind];
      return { kind: rule.kind, code: payload, route: entry.route(payload), label: entry.label };
    }
  }

  if (POSTING_NUMBER.test(code)) {
    return { kind: 'order', code: code.toUpperCase(), route: BARCODE_ROUTE_MAP.order.route(code), label: BARCODE_ROUTE_MAP.order.label };
  }
  if (IMEI_15.test(code)) {
    return { kind: 'serial', code, route: BARCODE_ROUTE_MAP.serial.route(code), label: BARCODE_ROUTE_MAP.serial.label };
  }
  if (LOCATION_SHAPE.test(code.toUpperCase())) {
    const loc = code.toUpperCase();
    return { kind: 'location', code: loc, route: BARCODE_ROUTE_MAP.location.route(loc), label: BARCODE_ROUTE_MAP.location.label };
  }
  if (/^SKU[-_]/i.test(code)) {
    const sku = code.toUpperCase();
    return { kind: 'sku', code: sku, route: BARCODE_ROUTE_MAP.sku.route(sku), label: BARCODE_ROUTE_MAP.sku.label };
  }
  return { kind: 'unknown', code, route: null, label: '' };
}

export interface ScanBufferOptions {
  minCodeLength?: number;
  maxCodeLength?: number;
  /** Re-scanning the identical code within this window is ignored (ms). */
  dedupeMs?: number;
  /** Auto-flush after this idle gap — scanners without an Enter suffix. */
  idleFlushMs?: number;
  now?: () => number;
}

export interface ScanBufferState {
  buffer: string;
  lastCode: string;
  lastAcceptedAt: number;
}

export interface ScanBufferResult {
  accepted: BarcodeTarget | null;
  state: ScanBufferState;
  /** Human-readable reason when a scan was rejected/ignored. */
  ignored?: 'too_short' | 'duplicate' | 'unrecognized' | 'url';
}

/**
 * Pure scan-buffer core. Feed printable characters, call `flush()` on Enter or
 * idle timeout; get back a recognized target plus the next state. Keeps the
 * DOM listener dumb and the logic fully testable.
 */
export function createScanBuffer(opts: ScanBufferOptions = {}) {
  const minCodeLength = opts.minCodeLength ?? 4;
  const maxCodeLength = opts.maxCodeLength ?? 64;
  const dedupeMs = opts.dedupeMs ?? 1500;
  const idleFlushMs = opts.idleFlushMs ?? 120;
  const now = opts.now ?? (() => Date.now());


  let state: ScanBufferState = { buffer: '', lastCode: '', lastAcceptedAt: 0 };

  const reset = (): ScanBufferState => ({ ...state, buffer: '' });

  /** Feed one keystroke. Modifier combos and non-printables are skipped. */
  function feed(key: string): void {
    if (key.length !== 1) return;
    state = { ...state, buffer: (state.buffer + key).slice(-maxCodeLength) };
  }

  /** Current buffered text. */
  function text(): string {
    return state.buffer;
  }

  /** Try to recognize + dispatch the buffer. Always clears the buffer. */
  function flush(): ScanBufferResult {
    const raw = state.buffer;
    state = reset();
    const target = parseBarcodeScan(raw);

    if (target.kind === 'unknown') {
      if (raw.trim().length > 0 && raw.trim().length < minCodeLength) {
        return { accepted: null, state, ignored: 'too_short' };
      }
      if (raw.trim().length === 0) return { accepted: null, state };
      if (target.route === null && /^\S*:\/\/\S*/.test(raw.trim())) {
        return { accepted: null, state, ignored: 'url' };
      }
      return { accepted: null, state, ignored: 'unrecognized' };
    }

    const ts = now();
    if (target.code === state.lastCode && ts - state.lastAcceptedAt < dedupeMs) {
      return { accepted: null, state: { ...state, buffer: '' }, ignored: 'duplicate' };
    }
    state = { ...state, lastCode: target.code, lastAcceptedAt: ts };
    return { accepted: target, state };
  }

  return { feed, flush, text, idleFlushMs };
}

export interface InstallBarcodeNavigateOptions {
  navigate: (route: string) => void;
  /** Return true to suppress routing for this keystroke (e.g. focus in a field). */
  isTypingTarget?: (el: Element | null) => boolean;
  /** Return true to fully suspend routing (e.g. /barcode-scanner active). */
  isSuppressed?: () => boolean;
  /** Fires for every recognized scan (routed or not) for UI feedback. */
  onScan?: (target: BarcodeTarget, ignored?: ScanBufferResult['ignored']) => void;
  buffer?: ScanBufferOptions;
}

function defaultIsTypingTarget(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    (el instanceof HTMLElement && el.isContentEditable)
  );
}

/**
 * Global HID-scanner listener. Returns a cleanup function. The listener reads
 * suppression/typing predicates dynamically so route changes do not require a
 * re-install.
 */
export function installBarcodeNavigateListener(opts: InstallBarcodeNavigateOptions): () => void {
  const isTypingTarget = opts.isTypingTarget ?? defaultIsTypingTarget;
  const scanBuffer = createScanBuffer(opts.buffer);
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  const clearIdle = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const dispatch = () => {
    const result = scanBuffer.flush();
    if (result.accepted) {
      opts.navigate(result.accepted.route as string);
      opts.onScan?.(result.accepted);
    } else if (result.ignored && result.ignored !== 'too_short') {
      opts.onScan?.(
        { kind: 'unknown', code: '', route: null, label: '' },
        result.ignored,
      );
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (opts.isSuppressed?.()) return;
    if (isTypingTarget(document.activeElement)) return;

    if (event.key === 'Enter') {
      clearIdle();
      dispatch();
      return;
    }
    if (event.key.length === 1 && !event.ctrlKey) {
      scanBuffer.feed(event.key);
      clearIdle();
      idleTimer = setTimeout(dispatch, scanBuffer.idleFlushMs);
    }
  };

  // Non-printable keys that should never reach the buffer reset nothing — the
  // idle timer still flushes whatever is pending.
  window.addEventListener('keydown', onKeyDown);
  return () => {
    window.removeEventListener('keydown', onKeyDown);
    clearIdle();
  };
}

