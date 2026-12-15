import { useCallback, useLayoutEffect, useSyncExternalStore } from "react";

/**
 * Persistent view state (I031 AC03).
 *
 * Filters, keywords, density and the selected entity are pure view state
 * (Console): they are never written to the server and never leave the
 * browser. They do have to outlive a view's React lifetime, because opening a
 * detail drawer, jumping along the delivery lineage and coming back must not
 * reset what the user had narrowed down.
 *
 * Keeping them in a module store — instead of `useState` inside a view — is
 * what makes "close or jump, then return" lossless.
 */

const store = new Map<string, unknown>();
/**
 * Declared next to `store` rather than with the scroll helpers below, because
 * `resetViewState` reads it and must never hit a temporal dead zone.
 */
const scrollOffsets = new Map<string, number>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) {
    listener();
  }
}

export function readViewState<T>(key: string, defaults: T): T {
  const existing = store.get(key);
  if (existing !== undefined) {
    return existing as T;
  }
  // Seed on first read: `useSyncExternalStore` compares snapshots by identity,
  // so the stored object has to be the one every later read returns.
  store.set(key, defaults);
  return defaults;
}

export function writeViewState<T>(key: string, next: T): void {
  if (store.get(key) === next) {
    return;
  }
  store.set(key, next);
  emit();
}

export function patchViewState<T extends object>(
  key: string,
  defaults: T,
  patch: Partial<T>,
): T {
  const next = { ...readViewState(key, defaults), ...patch };
  writeViewState(key, next);
  return next;
}

/** Drops one key, or every key when no key is given. */
export function resetViewState(key?: string): void {
  if (key === undefined) {
    if (store.size === 0 && scrollOffsets.size === 0) {
      return;
    }
    store.clear();
    scrollOffsets.clear();
    emit();
    return;
  }
  const hadOffset = scrollOffsets.delete(key);
  if (!store.delete(key) && !hadOffset) {
    return;
  }
  emit();
}

export function subscribeViewState(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export type ViewStatePatch<T> = Partial<T> | ((previous: T) => T);

/**
 * Subscribes a view to its own slice of the store. The first read seeds the
 * key with `defaults`, so the snapshot identity only changes on a real write.
 */
export function useViewState<T extends object>(
  key: string,
  defaults: T,
): readonly [T, (patch: ViewStatePatch<T>) => void] {
  const state = useSyncExternalStore(
    subscribeViewState,
    () => readViewState(key, defaults),
    () => readViewState(key, defaults),
  );

  const patch = useCallback(
    (next: ViewStatePatch<T>): void => {
      const current = readViewState(key, defaults);
      const value = typeof next === "function" ? next(current) : { ...current, ...next };
      writeViewState(key, value);
    },
    [key, defaults],
  );

  return [state, patch] as const;
}

/** Project-scoped key so one project's filters never leak into another. */
export function viewStateKey(projectId: string, view: string): string {
  return `${projectId}::${view}`;
}

/* Scroll offsets ------------------------------------------------------------- */

/**
 * Scroll offsets are the other half of "close or jump, then return" (AC03).
 * The document is the single scroller, so without this a view that the user had
 * scrolled comes back at the top — and a shorter intermediate page clamps the
 * shared offset to 0 before the return even happens.
 *
 * The offsets are captured when a view unmounts and replayed when it mounts
 * again, so nothing is written while a view is live and no scroll listener is
 * installed.
 */
export function readScrollOffset(key: string): number {
  return scrollOffsets.get(key) ?? 0;
}

export function writeScrollOffset(key: string, offset: number): void {
  scrollOffsets.set(key, Math.max(0, Math.round(offset)));
}

/**
 * Restores this view's scroll offset on mount and records the live offset when
 * the view goes away. A view that stays mounted across a route change — the
 * items view while the item drawer opens and closes — is left untouched, since
 * the document offset never moved.
 */
export function useScrollMemory(key: string): void {
  useLayoutEffect(() => {
    const target = readScrollOffset(key);
    if (typeof window !== "undefined" && window.scrollY !== target) {
      window.scrollTo(0, target);
    }
    return () => {
      if (typeof window !== "undefined") {
        writeScrollOffset(key, window.scrollY);
      }
    };
  }, [key]);
}
