/**
 * Barcode-first navigation tests (roadmap gap #9).
 * Covers the pure recognizer (parseBarcodeScan), the scan buffer core
 * (createScanBuffer: suffix + idle flush, dedupe, length guards) and the
 * DOM listener wiring (typing-field guard, suppression, no-URL navigation).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import {
  parseBarcodeScan,
  createScanBuffer,
  installBarcodeNavigateListener,
  BARCODE_ROUTE_MAP,
} from '@/lib/barcodeNavigate';

describe('parseBarcodeScan — prefix rules', () => {
  it('routes explicit SKU prefixes to Inventory Hub search', () => {
    expect(parseBarcodeScan('SKU:SKU-PHOON-CASE')).toEqual({
      kind: 'sku',
      code: 'SKU-PHOON-CASE',
      route: '/inventory?q=SKU-PHOON-CASE',
      label: 'Inventory Hub',
    });
    expect(parseBarcodeScan('SKU-CABLE-C').kind).toBe('sku');
  });

  it('routes Ozon posting numbers (1005026-0001) to Pick & Pack', () => {
    const target = parseBarcodeScan('1005026-0001');
    expect(target.kind).toBe('order');
    expect(target.route).toBe('/pick-pack?order=1005026-0001');
    expect(target.label).toBe('Pick & Pack');
  });

  it('routes ORD/ORDER prefixes to Pick & Pack', () => {
    expect(parseBarcodeScan('ORD:1005026-0002').kind).toBe('order');
    expect(parseBarcodeScan('ORDER-99').kind).toBe('order');
  });

  it('routes LOT prefixes to lot traceability', () => {
    expect(parseBarcodeScan('LOT-20260301-A').route).toBe('/inventory?tab=traceability&lot=20260301-A');
  });

  it('routes LOC prefixes and zone-shaped codes to Directed Putaway', () => {
    expect(parseBarcodeScan('LOC:A-01-3').route).toBe('/putaway?location=A-01-3');
    expect(parseBarcodeScan('A-01-3').kind).toBe('location');
  });

  it('routes 15-digit IMEIs and SER prefixes to serial traceability', () => {
    expect(parseBarcodeScan('356938035643809')).toEqual({
      kind: 'serial',
      code: '356938035643809',
      route: '/serial-tracking?q=356938035643809',
      label: 'Serial & IMEI Traceability',
    });
    expect(parseBarcodeScan('IMEI:356938035643809').kind).toBe('serial');
    expect(parseBarcodeScan('SER-AB12').kind).toBe('serial');
  });

  it('routes GRN / ASN / PO / RMA / PICK / QC prefixes to their hubs', () => {
    expect(parseBarcodeScan('GRN-014').route).toBe('/inbound?grn=014');
    expect(parseBarcodeScan('ASN77').route).toBe('/dock?asn=77');
    expect(parseBarcodeScan('PO-9').route).toBe('/inbound?po=9');
    expect(parseBarcodeScan('RMA:5').route).toBe('/returns?rma=5');
    expect(parseBarcodeScan('PICK-42').route).toBe('/batch-pick?wave=42');
    expect(parseBarcodeScan('WAVE 7').route).toBe('/batch-pick?wave=7');
    expect(parseBarcodeScan('QCH-3').route).toBe('/qc?code=3');
  });

  it('normalizes lowercase and padded input', () => {
    const target = parseBarcodeScan('  sku:phon-case-x  ');
    expect(target.kind).toBe('sku');
    expect(target.code).toBe('PHON-CASE-X');
  });
});

describe('parseBarcodeScan — safety guards', () => {
  it('never routes URLs or URI schemes (no open-redirect surface)', () => {
    expect(parseBarcodeScan('https://evil.example/payload').route).toBeNull();
    expect(parseBarcodeScan('javascript:alert(1)').route).toBeNull();
    expect(parseBarcodeScan('data:text/html,hi').route).toBeNull();
  });

  it('rejects too-short and absurdly long scans', () => {
    expect(parseBarcodeScan('ab').kind).toBe('unknown');
    expect(parseBarcodeScan('').kind).toBe('unknown');
    expect(parseBarcodeScan('x'.repeat(65)).kind).toBe('unknown');
  });

  it('unknown free-form text does not navigate', () => {
    expect(parseBarcodeScan('just some words here').route).toBeNull();
    expect(parseBarcodeScan('1234567890123').route).toBeNull(); // 13 digits, not IMEI/posting
  });
});

describe('BARCODE_ROUTE_MAP integrity', () => {
  it('every mapped route prefix exists in App.tsx route table', () => {
    const knownPrefixes = [
      '/pick-pack', '/inventory', '/putaway', '/serial-tracking', '/inbound',
      '/dock', '/returns', '/batch-pick', '/qc',
    ];
    for (const entry of Object.values(BARCODE_ROUTE_MAP)) {
      const route = entry.route('PROBE');
      expect(knownPrefixes.some((p) => route.startsWith(p))).toBe(true);
      expect(entry.label.length).toBeGreaterThan(0);
    }
  });
});

describe('createScanBuffer', () => {
  it('assembles keystrokes and flushes on Enter (suffix-mode scanners)', () => {
    const buf = createScanBuffer({ now: () => 1000 });
    for (const ch of 'ORD:1005026-0001') buf.feed(ch);
    expect(buf.text()).toBe('ORD:1005026-0001');
    const result = buf.flush();
    expect(result.accepted?.kind).toBe('order');
    expect(result.accepted?.route).toBe('/pick-pack?order=1005026-0001');
    expect(buf.text()).toBe('');
  });

  it('ignores duplicates within the dedupe window (jittery guns double-fire)', () => {
    let t = 1000;
    const buf = createScanBuffer({ now: () => t });
    for (const ch of 'SKU-A') buf.feed(ch);
    const first = buf.flush();
    expect(first.accepted?.kind).toBe('sku');
    for (const ch of 'SKU-A') buf.feed(ch);
    const dup = buf.flush();
    expect(dup.accepted).toBeNull();
    expect(dup.ignored).toBe('duplicate');
    t += 2000; // outside the 1500 ms window → accepted again
    for (const ch of 'SKU-A') buf.feed(ch);
    expect(buf.flush().accepted?.kind).toBe('sku');
  });

  it('flags too-short buffers and clears them', () => {
    const buf = createScanBuffer();
    buf.feed('a');
    buf.feed('b');
    const result = buf.flush();
    expect(result.accepted).toBeNull();
    expect(result.ignored).toBe('too_short');
    expect(buf.text()).toBe('');
  });

  it('empty flush is a silent no-op (Enter with nothing buffered)', () => {
    const buf = createScanBuffer();
    const result = buf.flush();
    expect(result.accepted).toBeNull();
    expect(result.ignored).toBeUndefined();
  });

  it('unrecognized-but-long scans report ignored=unrecognized', () => {
    const buf = createScanBuffer();
    for (const ch of 'just some words') buf.feed(ch);
    expect(buf.flush().ignored).toBe('unrecognized');
  });

  it('keeps only the tail when a pathological scan exceeds max length', () => {
    const buf = createScanBuffer({ maxCodeLength: 8 });
    for (const ch of 'ABCDEFGHIJKLMN') buf.feed(ch);
    expect(buf.text()).toBe('GHIJKLMN');
  });
});

describe('installBarcodeNavigateListener', () => {
  let cleanup: (() => void) | null = null;

  afterEach(() => {
    cleanup?.();
    cleanup = null;
  });

  function typeText(text: string): void {
    for (const ch of text) {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: ch, bubbles: true }));
    }
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  }

  beforeEach(() => {
    (document.activeElement as HTMLElement | null)?.blur?.();
  });

  it('navigates on a full scan + Enter when focus is on the body', () => {
    const navigate = vi.fn();
    cleanup = installBarcodeNavigateListener({ navigate });
    typeText('1005026-0001');
    expect(navigate).toHaveBeenCalledOnce();
    expect(navigate).toHaveBeenCalledWith('/pick-pack?order=1005026-0001');
  });

  it('passes keystrokes through when typing into an input (no hijack)', () => {
    const navigate = vi.fn();
    cleanup = installBarcodeNavigateListener({ navigate });
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();
    typeText('1005026-0001');
    expect(navigate).not.toHaveBeenCalled();
    input.remove();
  });

  it('is fully suspended while the dedicated scanner page is active', () => {
    const navigate = vi.fn();
    cleanup = installBarcodeNavigateListener({ navigate, isSuppressed: () => true });
    typeText('1005026-0001');
    expect(navigate).not.toHaveBeenCalled();
  });

  it('never navigates for unknown scans and still fires onScan feedback', () => {
    const navigate = vi.fn();
    const onScan = vi.fn();
    cleanup = installBarcodeNavigateListener({ navigate, onScan });
    typeText('https://evil.example');
    expect(navigate).not.toHaveBeenCalled();
    expect(onScan).toHaveBeenCalledWith(expect.objectContaining({ kind: 'unknown' }), 'url');
  });

  it('removes the listener on cleanup (no navigation after dispose)', () => {
    const navigate = vi.fn();
    const dispose = installBarcodeNavigateListener({ navigate });
    dispose();
    typeText('1005026-0001');
    expect(navigate).not.toHaveBeenCalled();
  });
});
