import { useEffect, useState } from "react";

/**
 * Mobile-only behaviour for the shell (I034 slice 4a).
 *
 * The breakpoint is the same one the stylesheet uses for the bottom tab bar, so
 * JS and CSS never disagree about what "mobile" means. Nothing here changes the
 * desktop shell: at a desktop width every hook below is a no-op.
 */
export const MOBILE_QUERY = "(max-width: 860px)";

function queryList(): MediaQueryList | null {
  const view: Window | undefined =
    typeof window === "undefined" ? undefined : window;
  if (view === undefined || typeof view.matchMedia !== "function") {
    return null;
  }
  return view.matchMedia(MOBILE_QUERY);
}

let locks = 0;

function apply(): void {
  if (typeof document === "undefined") {
    return;
  }
  const mobile = queryList()?.matches === true;
  // The document is the scroller at this size: `.cx-root` only has a
  // `min-height`, so a full-viewport sheet leaves the page behind it scrollable
  // unless the root itself stops scrolling.
  document.documentElement.style.overflow =
    locks > 0 && mobile ? "hidden" : "";
}

/**
 * Stops the page behind a full-viewport overlay from scrolling while the
 * overlay is open. Overlays are counted, so closing one of two stacked sheets
 * does not unlock the other, and the lock is released whenever the viewport
 * crosses back to the desktop layout.
 */
export function useMobileScrollLock(active: boolean): void {
  useEffect(() => {
    if (!active) {
      return;
    }
    locks += 1;
    apply();
    const list = queryList();
    list?.addEventListener("change", apply);
    return () => {
      list?.removeEventListener("change", apply);
      locks = Math.max(0, locks - 1);
      apply();
    };
  }, [active]);
}

/**
 * True while the viewport is at the mobile breakpoint.
 *
 * The stylesheet already hides the rail and shows the tab bar at this width;
 * this hook lets the shell say the same thing in markup, so the surface that is
 * not the navigation on this device is also removed from the accessibility tree
 * and from the tab order instead of merely being painted away. Without
 * `matchMedia` the answer is "desktop", which is the layout the stylesheet
 * shows by default.
 */
export function useMobileLayout(): boolean {
  const [mobile, setMobile] = useState<boolean>(
    () => queryList()?.matches === true,
  );

  useEffect(() => {
    const list = queryList();
    if (list === null) {
      return;
    }
    const sync = (): void => {
      setMobile(list.matches);
    };
    sync();
    list.addEventListener("change", sync);
    return () => {
      list.removeEventListener("change", sync);
    };
  }, []);

  return mobile;
}
