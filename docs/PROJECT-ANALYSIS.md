# YESI-WMS — Deep Project Analysis (v1.4 baseline, commit `aab50cf`)

*Scope: 163 TS/TSX source files, 52,505 lines, 35 pages, 10 lib packages, 182 tests, PWA + Docker + CI. Audited 2026-12-03.*

---

## 1. What is already strong (pros)

| # | Area | Evidence |
|---|------|----------|
| P1 | **Offline-first correctness** | Outbox with per-command idempotency keys, DLQ after 5 failed attempts, `navigator.locks` cross-tab drain lock, transactional migration of the legacy JSON queue |
| P2 | **Security posture** | AES-GCM-256 sealed credentials + masked fingerprints, HTTPS/SSRF URL validation on two layers, RBAC route keys, forced credential rotation, gitleaks + custom secret gate in CI (pinned binary, not the flaky action) |
| P3 | **Test discipline** | 182 tests, no `console.log` left, only 4 TODOs, 8 `any` annotations across 52 kLOC — unusually clean |
| P4 | **Code splitting** | Route-level `React.lazy` on all 35 pages + 5-way `manualChunks` vendor split (pdf / scanner / supabase / ui / react) |
| P5 | **Resilient delivery** | Multi-stage Dockerfile with HEALTHCHECK, nginx SPA fallback + immutable asset caching + no-cache service worker, PWA precache |
| P6 | **CI/CD** | Secret scan → quality → build → release-dist pipeline, scheduled full-history secret audit |
| P7 | **UX thoughtfulness** | Command palette, draggable Vortex AI orb, notification center, error boundaries per route |
| P8 | **Operability** | Prometheus/Grafana compose profile, `/healthz`, bootstrap admin + telemetry actions |

**Out-of-the-box observation:** the architecture is closer to a *local-first edge application* than a classic web app — that is its moat. The strategic framing should be "the warehouse keeps running when the internet doesn't," and every future feature should be judged against that bar.

---

## 2. Weaknesses found (cons), ranked by risk

### Tier 1 — stability & data integrity

- **C1. No global runtime-error net.** Zero `unhandledrejection` / `window.onerror` handlers. A rejected promise inside a `useEffect` silently vanishes; the operator sees a dead panel with no log, and edge deployments have no telemetry trail. *Highest value fix.*
- **C2. New marketplace tables are unbounded.** `maintenance.ts` prunes audit logs/movements/tasks/QC — but `marketplaceSyncLogs`, `webhookEvents` and `marketplaceEvents` (added in v1.3) grow forever. On a kiosk running 6 months this is GBs of IndexedDB and degrading `useLiveQuery` scans. Also: cleanup only runs when someone *opens the Guardian dashboard* — a boot-time sweep is needed.
- **C3. Pagination is ad-hoc.** InventoryHub paginates its main table, but the traceability tbody and several other pages `.map()` over the full filtered array. With 50 k+ SKUs, render cost spikes. No shared virtualization primitive exists.

### Tier 2 — workflow & product gaps

- **C4. Cross-tab session coherence is partial.** `BroadcastChannel` is used in 2 stores, but a logout in tab A does not deterministically invalidate tab B.
- **C5. No bundle budget gate.** `chunkSizeWarningLimit: 1600` warns, nothing fails. Over months, vendor creep silently re-bloats the PWA precache — and the precache *is* the product on edge devices.
- **C6. Release process is manual.** CI exists, but versioning, changelog, tagging and the deploy sequence depend on tribal knowledge.
- **C7. Single-region storage.** IndexedDB + optional Supabase: last-writer-wins at row level. Two editors on one SKU row can lose writes silently. (Documented limitation; CRDT or per-field merge is the long-term answer.)

### Tier 3 — polish

- **C8.** 54 `useMemo`s but no `React.memo` on heavy row components; re-renders on filter typing re-render whole tables.
- **C9.** No i18n layer; English-only floor UI in a Dubai/MENA deployment context (Arabic RTL is the obvious next market step).
- **C10.** No `prefers-reduced-motion` audit — framer-motion animations run for motion-sensitive operators.

---

## 3. Out-of-the-box ideas (beyond the obvious)

1. **Ship-mode deterministic replay.** The outbox already replays commands with idempotency keys — extend that into a *replayable ledger*: a `simulatedAt` flag lets ops replay yesterday's 200 postings into a sandbox DB to test lifecycle changes against real history ("time-travel QA").
2. **Breaker UI as floor signal.** The circuit breaker state currently lives in logs — surface it as a traffic-light in the header (green/amber/red per marketplace). Operators learn *why* pulls are paused without reading a console.
3. **Barcode-first navigation.** The app has a scanner page; go further — make any barcode the command line: scanning `MENU-INVENTORY` navigates, `SKU-…` opens the SKU. On a floor with gloves, this beats Ctrl+K.
4. **Edge cache warming.** On login, prefetch tomorrow's pick waves into IndexedDB during idle time (`requestIdleCallback`) — wave start becomes instant, network-free.
5. **Wear-leveling awareness.** Kiosks write IndexedDB heavily (audit logs). Aggressive retention (C2 fix) is not just space — it extends eMMC lifespan on cheap floor tablets.
6. **Ghost-posting detection.** Compare posting CSV batch refs against Ozon's `last_id` cursor; if the warehouse printed labels for postings the marketplace no longer lists, raise a "ghost posting" anomaly before pickers waste a walk.

---

## 4. Enhancement pass implemented in this commit (v1.5)

| ID | Fix | Files |
|----|-----|-------|
| F-C1 | **Global resilience net** — `window.onerror` + `unhandledrejection` capture, 5-second dedupe, per-session cap, each event written to `auditLogs` and broadcast as a UI notification | `src/lib/resilience.ts`, `src/main.tsx`, `src/App.tsx` |
| F-C2 | **Marketplace log retention + boot-time sweep** — `marketplaceSyncLogs` / `webhookEvents` / `marketplaceEvents` pruned (30-day default), sweep auto-runs once per 24 h at boot, not only from Guardian | `src/lib/maintenance.ts`, `src/main.tsx` |
| F-C5 | **Bundle budget gate** — `npm run check:bundle` fails the build when any JS chunk or the total exceeds budget; wired into CI after both build steps | `scripts/check-bundle.mjs`, `.github/workflows/ci-cd.yml` |
| F-C6 | **Release script + runbook** — one-command versioned release (gates → bump → tag → deploy commands); full deployment runbook | `scripts/release.sh`, `docs/DEPLOYMENT-RUNBOOK.md` |

Deferred (tracked): C3 shared virtualization hook (needs a page-by-page render audit), C4 full cross-tab session revocation, C7 field-level merge, C9 i18n/RTL.

---

## 5. Verdict

The project is production-credible: the failure paths that matter offline (outbox, breaker, secrets, rotation) are engineered, not declared. The remaining risk is **time** — unbounded tables, unguarded global errors, and vendor creep are all slow-motion failures that only appear on real floor devices after months. This pass closes three of them and makes releases repeatable.
