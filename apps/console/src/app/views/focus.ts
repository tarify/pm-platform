import { useLayoutEffect, useRef, useSyncExternalStore } from "react";

/**
 * Cross-view entity focus channel (I031 AC02).
 *
 * The hash router only deep-links `items`; briefs, milestones and releases are
 * section routes. To let a table cell or a lineage node jump to a *specific*
 * entity without changing the router or the controller contract, the intent is
 * carried here as pure view state: the link navigates to the owning section and
 * records which entity the destination view must open.
 *
 * It never leaves the browser and never reaches the server (Console).
 */

export type EntityRef =
  | { readonly type: "brief"; readonly id: string }
  | { readonly type: "item"; readonly id: string }
  | { readonly type: "milestone"; readonly id: string }
  | { readonly type: "release"; readonly id: string }
  | { readonly type: "decision"; readonly id: string };

export type EntityType = EntityRef["type"];

export interface FocusRequest {
  readonly ref: EntityRef;
  readonly sequence: number;
}

let pending: FocusRequest | null = null;
let sequence = 0;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) {
    listener();
  }
}

/** Records which entity the next destination view must open. */
export function requestEntityFocus(ref: EntityRef): void {
  sequence += 1;
  pending = { ref, sequence };
  emit();
}

/** Current request without consuming it; a stable snapshot for React. */
export function currentEntityFocus(): FocusRequest | null {
  return pending;
}

/** Consumes the pending request when it targets `type`; otherwise returns null. */
export function takeEntityFocus(type: EntityType): string | null {
  if (pending === null || pending.ref.type !== type) {
    return null;
  }
  const id = pending.ref.id;
  pending = null;
  emit();
  return id;
}

export function clearEntityFocus(): void {
  if (pending === null) {
    return;
  }
  pending = null;
  emit();
}

export function subscribeEntityFocus(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Subscribes a destination view to the channel and applies the requested
 * entity exactly once. The request survives a section change, so a link clicked
 * in one view is still honoured after the destination view mounts.
 */
export function useEntityFocus(
  type: EntityType,
  apply: (id: string) => void,
): void {
  const request = useSyncExternalStore(
    subscribeEntityFocus,
    currentEntityFocus,
    currentEntityFocus,
  );
  const applyRef = useRef(apply);
  const wanted =
    request !== null && request.ref.type === type ? request.ref.id : null;

  useLayoutEffect(() => {
    applyRef.current = apply;
  });

  useLayoutEffect(() => {
    if (wanted === null) {
      return;
    }
    if (takeEntityFocus(type) === null) {
      return;
    }
    applyRef.current(wanted);
  }, [wanted, type]);
}
