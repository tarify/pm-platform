import { useEffect, useRef } from "react";
import type { RefObject } from "react";

const FOCUSABLE =
  'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])';

function focusableWithin(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (element) =>
      !element.hasAttribute("disabled") &&
      element.getAttribute("aria-hidden") !== "true" &&
      element.closest("[hidden]") === null,
  );
}

/**
 * Dialog behaviour for the React drawers (I031 AC03): the drawer takes focus on
 * open, Tab stays inside it, Escape closes it, and focus returns to whatever
 * opened it — so closing a drawer or jumping along the lineage never drops the
 * keyboard user back at the top of the document.
 */
export function useDrawerFocus(
  containerRef: RefObject<HTMLElement | null>,
  onClose: () => void,
): void {
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });

  // Read during the first render, before React commits this container and
  // before any `autoFocus` inside it runs. Reading it in the effect would see
  // whatever the surface itself just focused, and closing would then try to
  // return focus to an element that no longer exists.
  const triggerRef = useRef<HTMLElement | null>(
    typeof document !== "undefined" &&
      document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );

  useEffect(() => {
    const node = containerRef.current;
    if (node === null) {
      return;
    }
    const previouslyFocused = triggerRef.current;
    // A surface that already focused one of its own controls (the command
    // panel's search field) keeps that focus; every other surface takes focus
    // on its container as before.
    const current = document.activeElement;
    if (!(current instanceof HTMLElement) || !node.contains(current)) {
      node.focus();
    }

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") {
        return;
      }
      const items = focusableWithin(node);
      const first = items[0];
      const last = items[items.length - 1];
      if (first === undefined || last === undefined) {
        event.preventDefault();
        return;
      }
      const active = document.activeElement;
      const inside = active !== null && node.contains(active);
      // A surface that takes focus on its own container (`tabIndex={-1}`) or on
      // a `tabIndex={-1}` heading is inside the dialog but is not one of the
      // tabbable items. Letting the browser move from there would step out of
      // the dialog — backwards into whatever precedes it, or forwards past the
      // last element — so the trap wraps from any position it does not own.
      const owned =
        inside && active instanceof HTMLElement && items.includes(active);
      if (event.shiftKey) {
        if (!owned || active === first) {
          event.preventDefault();
          last.focus();
        }
        return;
      }
      if (!owned || active === last) {
        event.preventDefault();
        first.focus();
      }
    };

    node.addEventListener("keydown", handleKeyDown);
    return () => {
      node.removeEventListener("keydown", handleKeyDown);
      previouslyFocused?.focus();
    };
  }, [containerRef]);
}
