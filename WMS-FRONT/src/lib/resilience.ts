/**
 * Global resilience net — last line of defense for runtime errors.
 *
 * Installs `window.onerror` + `unhandledrejection` handlers so that:
 *  1. every runtime failure is written to `auditLogs` (action RUNTIME_ERROR)
 *     with a short dedupe window to survive error storms,
 *  2. the UI raises a notification via the `yesi-runtime-error` CustomEvent
 *     (throttled — a crashing effect must not spawn toast storms),
 *  3. the error is still printed to the console for devtools.
 *
 * Pure helpers (`shouldReport`) are exported for unit tests. installResilienceNet
 * is idempotent and never throws: it must be safe to install before the DB opens.
 */

// ─── pure throttle/dedupe logic (unit-tested) ───────────────────────────────

export interface ReportState {
  lastSeenByKey: Map<string, number>;
  reportedThisSession: number;
}

export const DEDUPE_WINDOW_MS = 5_000;
export const MAX_REPORTS_PER_SESSION = 20;

export function newReportState(): ReportState {
  return { lastSeenByKey: new Map(), reportedThisSession: 0 };
}

/**
 * Decide whether an error should be reported right now.
 * Returns 'dedupe' inside the window, 'cap' after 20 reports, else 'report'.
 */
export function shouldReport(state: ReportState, key: string, now: number): 'report' | 'dedupe' | 'cap' {
  if (state.reportedThisSession >= MAX_REPORTS_PER_SESSION) return 'cap';
  const last = state.lastSeenByKey.get(key);
  if (last != null && now - last < DEDUPE_WINDOW_MS) return 'dedupe';
  state.lastSeenByKey.set(key, now);
  state.reportedThisSession += 1;
  return 'report';
}

/** Stable dedupe key: message signature, independent of stack line noise. */
export function errorKeyFrom(message: string): string {
  return message.replace(/\s+/g, ' ').trim().slice(0, 160);
}

// ─── installation ───────────────────────────────────────────────────────────

export const RUNTIME_ERROR_EVENT = 'yesi-runtime-error';

let installed = false;

export function installResilienceNet(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  const state = newReportState();

  const report = (kind: 'uncaught_error' | 'unhandled_rejection', message: string) => {
    const key = `${kind}:${errorKeyFrom(message)}`;
    const verdict = shouldReport(state, key, Date.now());
    if (verdict !== 'report') return;

    const detail = { kind, message: message.slice(0, 400), at: new Date().toISOString() };

    // 1. audit trail (fire-and-forget; the net itself must never throw)
    import('./db')
      .then(({ logAction }) =>
        logAction(kind === 'uncaught_error' ? 'RUNTIME_ERROR' : 'UNHANDLED_REJECTION', detail.message, 'system'),
      )
      .catch(() => undefined);

    // 2. UI notification hook
    try {
      window.dispatchEvent(new CustomEvent(RUNTIME_ERROR_EVENT, { detail }));
    } catch {
      /* noop */
    }

    // 3. console for devtools
    console.error(`[resilience] ${kind}:`, detail.message);
  };

  window.addEventListener('error', (ev) => {
    const msg = ev.message || (ev.error instanceof Error ? ev.error.message : 'unknown window error');
    report('uncaught_error', msg);
  });

  window.addEventListener('unhandledrejection', (ev) => {
    const reason = ev.reason;
    const msg =
      reason instanceof Error
        ? reason.message
        : typeof reason === 'string'
          ? reason
          : JSON.stringify(reason)?.slice(0, 200) || 'unknown promise rejection';
    report('unhandled_rejection', msg);
  });
}
