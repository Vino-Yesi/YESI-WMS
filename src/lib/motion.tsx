/**
 * Reduced-motion audit layer (roadmap gap #8).
 *
 * Two halves:
 *  1. `ReducedMotionProvider` — reads the OS `prefers-reduced-motion` media
 *     query (live, reacting to changes) plus an explicit user override stored
 *     under REDUCED_MOTION_KEY ('on' | 'off' | 'system'), exposes it via
 *     context, and mirrors it onto <html data-reduced-motion="on|off"> so CSS
 *     can hook the state too.
 *  2. Minimal motion primitives (`Fade`, `SlideUp`) that snap instead of
 *     animating when reduced motion is active, and `motionDuration()` for
 *     inline transitions.
 *
 * The global stylesheet (src/index.css) additionally carries the standard
 * `@media (prefers-reduced-motion: reduce)` kill-switch that zeroes all CSS
 * animation/transition durations — the provider covers JS-driven motion, the
 * media query covers every existing Tailwind/Framer transition.
 */
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { safeLocalStorage, safeMatchMedia } from './safeStorage';

export type ReducedMotionPreference = 'system' | 'on' | 'off';

/** Persisted override key ('system' | 'on' | 'off'). */
export const REDUCED_MOTION_KEY = 'yesi_reduced_motion_v1';

export const REDUCED_MOTION_MEDIA = '(prefers-reduced-motion: reduce)';

/** Parse a stored preference, tolerating junk. */
export function parseReducedMotionPreference(saved: string | null | undefined): ReducedMotionPreference {
  switch ((saved ?? '').trim().toLowerCase()) {
    case 'on':
    case 'true':
      return 'on';
    case 'off':
    case 'false':
      return 'off';
    default:
      return 'system';
  }
}

/** Synchronous OS-level check (no subscription). Safe where matchMedia is absent. */
export function prefersReducedMotion(): boolean {
  return safeMatchMedia(REDUCED_MOTION_MEDIA);
}

/** Duration the motion system should use: 0 when reduced, otherwise `base` ms. */
export function motionDuration(reduced: boolean, base: number): number {
  return reduced ? 0 : base;
}

interface ReducedMotionContextValue {
  reduced: boolean;
  preference: ReducedMotionPreference;
  setPreference: (pref: ReducedMotionPreference) => void;
}

const ReducedMotionContext = createContext<ReducedMotionContextValue>({
  reduced: prefersReducedMotion(),
  preference: 'system',
  setPreference: () => undefined,
});

function systemPrefers(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia(REDUCED_MOTION_MEDIA).matches;
  } catch {
    return false;
  }
}

function readPreference(): ReducedMotionPreference {
  return parseReducedMotionPreference(safeLocalStorage.getItem(REDUCED_MOTION_KEY));
}

/** Notify same-tab listeners (provider instances) that the override changed. */
function broadcastPreferenceChange(): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  try {
    window.dispatchEvent(new Event('yesi-reduced-motion-change'));
  } catch {
    // Environment without Event/EventTarget — ignore.
  }
}

/** Update the stored override at runtime (exported for a settings toggle). */
export function setStoredReducedMotionPreference(pref: ReducedMotionPreference): void {
  safeLocalStorage.setItem(REDUCED_MOTION_KEY, pref);
  broadcastPreferenceChange();
}

export function ReducedMotionProvider({ children }: { children: ReactNode }) {
  const [preference, setPreferenceState] = useState<ReducedMotionPreference>(readPreference);
  const [systemReduced, setSystemReduced] = useState<boolean>(systemPrefers);

  // Live-subscribe to OS-level changes (user flips the switch mid-session).
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    let mql: MediaQueryList | null = null;
    try {
      mql = window.matchMedia(REDUCED_MOTION_MEDIA);
    } catch {
      return;
    }
    const onChange = (e: MediaQueryListEvent) => setSystemReduced(e.matches);
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => mql?.removeEventListener('change', onChange);
    }
    // Legacy Safari 13-style API.
    mql.addListener(onChange);
    return () => mql?.removeListener(onChange);
  }, []);

  // Cross-tab / in-tab override updates.
  useEffect(() => {
    const sync = () => setPreferenceState(readPreference());
    window.addEventListener('yesi-reduced-motion-change', sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener('yesi-reduced-motion-change', sync);
      window.removeEventListener('storage', sync);
    };
  }, []);

  const reduced =
    preference === 'on' ? true : preference === 'off' ? false : systemReduced;

  useEffect(() => {
    document.documentElement.dataset.reducedMotion = reduced ? 'on' : 'off';
    return () => {
      delete document.documentElement.dataset.reducedMotion;
    };
  }, [reduced]);

  const value = useMemo<ReducedMotionContextValue>(
    () => ({
      reduced,
      preference,
      setPreference: (pref) => {
        setPreferenceState(pref);
        setStoredReducedMotionPreference(pref);
      },
    }),
    [reduced, preference],
  );

  return <ReducedMotionContext.Provider value={value}>{children}</ReducedMotionContext.Provider>;
}

/** Current reduced-motion state (OS setting + explicit override). */
export function useReducedMotion(): boolean {
  return useContext(ReducedMotionContext).reduced;
}

export function useReducedMotionControl(): ReducedMotionContextValue {
  return useContext(ReducedMotionContext);
}

interface FadeProps {
  show: boolean;
  children: ReactNode;
  /** Transition length in ms when motion is allowed. Default 180. */
  duration?: number;
  className?: string;
  style?: CSSProperties;
}

/**
 * Opacity fade that respects reduced motion: when reduced, `show` toggles
 * instantly (duration 0) instead of animating.
 */
export function Fade({ show, children, duration = 180, className, style }: FadeProps) {
  const reduced = useReducedMotion();
  const ms = motionDuration(reduced, duration);
  return (
    <div
      className={className}
      style={{
        ...style,
        opacity: show ? 1 : 0,
        transition: ms > 0 ? `opacity ${ms}ms ease` : undefined,
        pointerEvents: show ? undefined : 'none',
      }}
    >
      {children}
    </div>
  );
}

interface SlideUpProps extends FadeProps {
  /** Vertical offset in px when hidden. Default 12. */
  offset?: number;
}

/** Translate+fade entrance that snaps when reduced motion is active. */
export function SlideUp({ show, children, duration = 200, offset = 12, className, style }: SlideUpProps) {
  const reduced = useReducedMotion();
  const ms = motionDuration(reduced, duration);
  return (
    <div
      className={className}
      style={{
        ...style,
        opacity: show ? 1 : 0,
        transform: show ? 'translateY(0)' : `translateY(${offset}px)`,
        transition:
          ms > 0 ? `opacity ${ms}ms ease, transform ${ms}ms ease` : undefined,
        pointerEvents: show ? undefined : 'none',
      }}
    >
      {children}
    </div>
  );
}
