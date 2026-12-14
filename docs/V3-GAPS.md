# v3.0 Roadmap Gap Closure

Six of the twelve roadmap gaps needed building (the other six — resilience net,
marketplace retention/boot sweep, cross-tab session sync, bundle budget, release
script, wear-leveling retention — already shipped in d88916e / af44536). This
document maps each remaining gap to its implementation and usage.

## Gap 3 — Page budget gate / pagination

Oversized tables were the top jank source once real warehouse volumes land.
`WMS-FRONT/src/lib/useVirtualWindow.ts` provides `useVirtualWindow(totalRows, opts)` and a
pure `computeWindow()` (unit-tested): a fixed-row-height windowing hook that
keeps the DOM at ~dozens of rows regardless of data size.

- Applied to the **traceability** and **expiry** tables in Inventory Hub
  (480 px scroll viewport, 44 px rows, overscan 6, threshold: ≤ 60 rows render all).
- Windowed footers show `Showing X–Y of Z rows` (i18n key `trace.window`).
- New heavy tables should reuse the hook rather than `.map()`-ing the full list.

## Gap 7 — i18n / RTL layer

`WMS-FRONT/src/lib/i18n.tsx`: three-language dictionary (EN default, RU, AR), `t()`
translation with `{{var}}` interpolation, English fallback (missing key →
English → key, never blank), and `I18nProvider` mirroring `<html lang>` +
`<html dir>` so Arabic operators get a true RTL document.

- Language persists under `yesi_lang_v1` (BCP-47-ish values accepted, `ar-AE` → `ar`).
- RTL languages registry: `RTL_LANGUAGES` (currently only `ar`).
- `useI18n()` is safe outside the provider (falls back to English) — existing
  pages keep working while strings migrate key by key.
- React components read `const { t, dir, isRtl, language, setLanguage } = useI18n()`.

## Gap 8 — Reduced-motion audit

Two layers, both shipped:

1. **CSS kill-switch** (`WMS-FRONT/src/index.css`): the standard
   `@media (prefers-reduced-motion: reduce)` block zeroes every
   animation/transition duration app-wide, plus the same block keyed on
   `html[data-reduced-motion='on']` for the explicit override.
2. **JS layer** (`WMS-FRONT/src/lib/motion.tsx`): `ReducedMotionProvider` subscribes live
   to the OS media query, honors the stored override `yesi_reduced_motion_v1`
   (`system|on|off`), mirrors state to `<html data-reduced-motion>`, and
   provides `useReducedMotion()`, `motionDuration(reduced, base)` and the
   `Fade` / `SlideUp` primitives that snap instead of animating.

New motion code should call `useReducedMotion()` (or use the primitives) rather
than hard-coding transitions.

## Gap 9 — Barcode-first navigation

`WMS-FRONT/src/lib/barcodeNavigate.ts`: warehouse HID scanners "type" codes and usually
finish with Enter. One global listener (installed in `Layout.tsx`) buffers
keystrokes **outside form fields**, recognizes the code, and routes the operator
straight to the owning work surface:

| Scan | Route |
| --- | --- |
| `1005026-0001` (Ozon posting) / `ORD:` / `ORDER-` | `/pick-pack?order=…` |
| `SKU-…` / `SKU:…` | `/inventory?q=…` |
| `LOC:…` / zone shape `A-01-3` | `/putaway?location=…` |
| `LOT-…` | `/inventory?tab=traceability&lot=…` |
| 15-digit IMEI / `IMEI:` / `SER-` | `/serial-tracking?q=…` |
| `GRN-` / `PO-` | `/inbound?…` |
| `ASN…` | `/dock?asn=…` |
| `RMA:` | `/returns?rma=…` |
| `PICK-` / `WAVE ` | `/batch-pick?wave=…` |
| `QC…` / `QCH…` | `/qc?code=…` |

Safety: URL-shaped scans (`https://`, `javascript:`, `data:`) are never routed;
identical re-scans within 1.5 s are deduped; the listener stands down on
`/barcode-scanner` and while any input/textarea/select/contentEditable has
focus. A toast (`code → destination`) confirms each routed scan.

## Gap 10 — Ghost-posting detection

`WMS-FRONT/src/lib/ghostPosting.ts` runs three offline checks around every manual stock
posting in Inventory Hub (inline correction + bin/lot adjustment dialog):

1. `negative_on_missing_dimension` — negative delta at a bin/lot with no stock
   balance row (high severity).
2. `no_receipt_provenance` — negative delta with no positive inflow
   (receipt/putaway/return/transfer) in the last 7 days (medium).
3. `unsynced_prior_movements` — earlier `stock_movement` entries for the SKU
   stuck in the cloud outbox > 5 min (medium).

Detection **flags, never blocks**: findings render in an amber banner
(dismissable) and the flow writes `INVENTORY_GHOST_POSTING_SUSPECTED` to the
audit trail. Constants: `GHOST_RECEIPT_LOOKBACK_MS` (7 d),
`GHOST_SYNC_STALENESS_MS` (5 min).

## Gap 11 — Edge cache warming

`scripts/warm-edge-cache.mjs` (`npm run warm:edge`): after a deploy, crawls the
published app like a browser — fetches `/`, extracts every script/stylesheet/
preload/icon URL from the HTML (plus `WARM_PATHS` extras), then warms each
asset with bounded concurrency, reporting per-URL status, latency, and the
edge-cache header (`x-vercel-cache` / `cf-cache-status` / `age`).

```bash
BASE_URL=https://yesi-wms.vercel.app npm run warm:edge
# options: --concurrency 6 --timeout 15000 --retries 2  (env WARM_PATHS="a,b")
```

Exit 0 = warm and healthy; 2 = failures. `sw.js` is deliberately never warmed —
the service worker must stay no-store so rollouts are never pinned stale.
Wire it into CI/CD as a post-deploy step (e.g. after Vercel production promotion).

## Tests

- `WMS-FRONT/src/__tests__/i18n.test.ts` — language resolution, direction, fallbacks, interpolation.
- `WMS-FRONT/src/__tests__/motion.test.tsx` — preference parsing, duration clamping, provider mirroring, primitive snapping.
- `WMS-FRONT/src/__tests__/barcode-navigate.test.ts` — recognizer table, safety guards, buffer core, DOM listener.
- `WMS-FRONT/src/__tests__/ghost-posting.test.ts` — all three detectors against a seeded ledger + audit trail.
- `WMS-FRONT/src/__tests__/virtual-window.test.ts` — window math (slicing, overscan, padding invariants).
