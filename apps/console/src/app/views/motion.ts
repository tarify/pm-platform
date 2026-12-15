import { useSyncExternalStore } from "react";

/**
 * Motion gate (I034 slice 3, Console).
 *
 * This module is the only place that decides whether motion may run. Two
 * signals feed it: the `prefers-reduced-motion` media query and the page
 * visibility. Both are read through a single module-level store, so a runtime
 * change of either flips every consumer without a remount, and no component
 * has to know where the decision came from.
 *
 * Two rules keep the surfaces safe when motion is off:
 *
 * 1. Every animated class hook is applied from JS only while `shouldAnimate()`
 *    is true, so a reduced-motion session never carries an animation class at
 *    all — the stylesheet's `prefers-reduced-motion` block is the second line
 *    of defence, not the only one.
 * 2. Nothing here depends on `animationend`/`transitionend`. Every element is
 *    visible and interactive in its resting state; animations only travel
 *    towards that state.
 */

export const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

interface MotionState {
  readonly reduced: boolean;
  readonly hidden: boolean;
}

const listeners = new Set<() => void>();
let snapshot: MotionState | null = null;
let attached: MediaQueryList | null = null;

function queryList(): MediaQueryList | null {
  const view: Window | undefined =
    typeof window === "undefined" ? undefined : window;
  if (view === undefined || typeof view.matchMedia !== "function") {
    return null;
  }
  return view.matchMedia(REDUCED_MOTION_QUERY);
}

function readState(): MotionState {
  const list = queryList();
  const doc: Document | undefined =
    typeof document === "undefined" ? undefined : document;
  return {
    reduced: list !== null && list.matches,
    hidden: doc !== undefined && doc.visibilityState === "hidden",
  };
}

/** Cached so `useSyncExternalStore` sees a stable value between events. */
function getState(): MotionState {
  if (snapshot === null) {
    snapshot = readState();
  }
  return snapshot;
}

function emit(): void {
  const next = readState();
  const current = snapshot;
  if (
    current !== null &&
    current.reduced === next.reduced &&
    current.hidden === next.hidden
  ) {
    return;
  }
  snapshot = next;
  for (const listener of [...listeners]) {
    listener();
  }
}

function attach(): void {
  attached = queryList();
  attached?.addEventListener("change", emit);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", emit);
  }
}

function detach(): void {
  attached?.removeEventListener("change", emit);
  attached = null;
  if (typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", emit);
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    // Re-read on the first subscriber: the query may have changed while
    // nothing was mounted.
    snapshot = readState();
    attach();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      detach();
      snapshot = null;
    }
  };
}

const getReduced = (): boolean => getState().reduced;
const getHidden = (): boolean => getState().hidden;

/** True when the user asked the system to reduce motion. */
export function useReducedMotion(): boolean {
  return useSyncExternalStore(subscribe, getReduced, getReduced);
}

/**
 * True when motion may actually run: the system allows it and the tab is
 * visible. A hidden tab stops the ambient loops instead of burning frames
 * nobody sees.
 */
export function useMotionEnabled(): boolean {
  const reduced = useSyncExternalStore(subscribe, getReduced, getReduced);
  const hidden = useSyncExternalStore(subscribe, getHidden, getHidden);
  return !reduced && !hidden;
}

/** Imperative twin of {@link useMotionEnabled}, for one-off checks. */
export function shouldAnimate(): boolean {
  const state = getState();
  return !state.reduced && !state.hidden;
}
