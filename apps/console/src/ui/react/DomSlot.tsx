import { useLayoutEffect, useRef } from "react";

interface FocusSnapshot {
  readonly testId: string | null;
  readonly id: string | null;
  readonly start: number | null;
  readonly end: number | null;
  readonly direction: "forward" | "backward" | "none" | null;
}

function hasSelection(
  element: HTMLElement,
): element is HTMLInputElement | HTMLTextAreaElement {
  return (
    element instanceof HTMLTextAreaElement ||
    (element instanceof HTMLInputElement &&
      new Set([
        "text",
        "search",
        "url",
        "tel",
        "password",
        "email",
      ]).has(element.type))
  );
}

/**
 * The DOM projections rebuild their whole tree on every controller change.
 * Without this snapshot, an input would be replaced after each keystroke and
 * lose focus and caret, which makes the drawer forms unusable inside React.
 */
function captureFocus(host: HTMLElement): FocusSnapshot | null {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !host.contains(active)) {
    return null;
  }
  const testId = active.getAttribute("data-testid");
  const id = active.id.length > 0 ? active.id : null;
  if (testId === null && id === null) {
    return null;
  }
  if (!hasSelection(active)) {
    return { testId, id, start: null, end: null, direction: null };
  }
  return {
    testId,
    id,
    start: active.selectionStart,
    end: active.selectionEnd,
    direction: active.selectionDirection,
  };
}

function findElement(host: HTMLElement, snapshot: FocusSnapshot): HTMLElement | null {
  if (snapshot.testId !== null) {
    for (const candidate of host.querySelectorAll<HTMLElement>("[data-testid]")) {
      if (candidate.getAttribute("data-testid") === snapshot.testId) {
        return candidate;
      }
    }
  }
  if (snapshot.id !== null) {
    for (const candidate of host.querySelectorAll<HTMLElement>("[id]")) {
      if (candidate.id === snapshot.id) {
        return candidate;
      }
    }
  }
  return null;
}

function restoreFocus(host: HTMLElement, snapshot: FocusSnapshot): void {
  const target = findElement(host, snapshot);
  if (target === null) {
    return;
  }
  target.focus();
  if (
    snapshot.start === null ||
    snapshot.end === null ||
    !hasSelection(target)
  ) {
    return;
  }
  const length = target.value.length;
  const start = Math.min(snapshot.start, length);
  const end = Math.min(snapshot.end, length);
  target.setSelectionRange(
    start,
    end,
    snapshot.direction ?? undefined,
  );
}

/**
 * Hosts a DOM node produced outside React while a view has not been migrated
 * yet (Console). The node is replaced whenever the projection changes, which
 * matches the previous whole-shell re-render behaviour; focus and caret are
 * restored afterwards so a drawer form stays typable.
 */
export function DomSlot({ element }: { element: HTMLElement }) {
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const host = ref.current;
    if (host === null) {
      return;
    }
    const focus = captureFocus(host);
    host.replaceChildren(element);
    if (focus !== null) {
      // The rebuilt drawer queues its own initial focus in a microtask while
      // it is constructed; this one is queued later and therefore wins.
      queueMicrotask(() => {
        if (host.isConnected) {
          restoreFocus(host, focus);
        }
      });
    }
  }, [element]);

  useLayoutEffect(() => {
    return () => {
      ref.current?.replaceChildren();
    };
  }, []);

  return <div ref={ref} className="cx-slot" />;
}
