// @vitest-environment happy-dom
import { act, createElement } from "react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppShell } from "../AppShell.js";
import { CommandPanel } from "../CommandPanel.js";
import { MOBILE_QUERY } from "../mobile.js";
import { click, mountReact, type MountedReact } from "../test-support.js";
import { createActions, createReadyModel } from "../../views/test-support.js";
import { DecisionsView } from "./DecisionsView.js";
import { clearEntityFocus } from "./focus.js";
import { resetViewState } from "./view-state.js";

/**
 * I034 slice 4b-2 — the accessibility contract, DOM half.
 *
 * happy-dom has no layout engine and no real hit testing, so what is pinned
 * here is behaviour rather than pixels: where focus is, what a key press does
 * to it, and whether every control carries a name. The visible focus ring is a
 * stylesheet fact and is pinned by `tests/contract/console-responsive-tables.test.ts`;
 * the rendering itself is verified in a real browser.
 */

const mounted: MountedReact[] = [];
const originalMatchMedia = window.matchMedia.bind(window);

async function mount(node: ReactNode): Promise<MountedReact> {
  const instance = await mountReact(node);
  mounted.push(instance);
  return instance;
}

beforeEach(() => {
  resetViewState();
  clearEntityFocus();
  localStorage.clear();
});

afterEach(async () => {
  for (const instance of mounted.splice(0)) {
    await instance.unmount();
  }
  document.body.replaceChildren();
  document.documentElement.style.overflow = "";
  Object.defineProperty(window, "matchMedia", {
    value: originalMatchMedia,
    configurable: true,
    writable: true,
  });
});

/** The shell asks `matchMedia` which layout is in force; answer it. */
function stubViewport(mobile: boolean): void {
  const handlers = new Set<(event: MediaQueryListEvent) => void>();
  const list = {
    matches: mobile,
    media: MOBILE_QUERY,
    onchange: null,
    addEventListener: (
      _type: string,
      handler: (event: MediaQueryListEvent) => void,
    ) => {
      handlers.add(handler);
    },
    removeEventListener: (
      _type: string,
      handler: (event: MediaQueryListEvent) => void,
    ) => {
      handlers.delete(handler);
    },
    dispatchEvent: () => true,
  };
  Object.defineProperty(window, "matchMedia", {
    value: () => list,
    configurable: true,
    writable: true,
  });
}

async function pressKey(
  target: Element | null,
  key: string,
  shiftKey = false,
): Promise<void> {
  if (target === null) {
    throw new Error("key target is missing.");
  }
  await act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }),
    );
    await Promise.resolve();
  });
}

const INTERACTIVE =
  'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])';

/**
 * Accessible-name computation, narrowed to what the console actually uses:
 * `aria-label`, `aria-labelledby`, a wrapping `<label>`, an explicit `<label
 * for>` and the element's own text.
 */
function accessibleName(element: HTMLElement): string {
  const labelledBy = element.getAttribute("aria-labelledby");
  if (labelledBy !== null && labelledBy !== "") {
    return labelledBy
      .split(/\s+/u)
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ")
      .trim();
  }
  const ariaLabel = element.getAttribute("aria-label");
  if (ariaLabel !== null && ariaLabel.trim() !== "") {
    return ariaLabel.trim();
  }
  if (
    element instanceof HTMLInputElement ||
    element instanceof HTMLSelectElement ||
    element instanceof HTMLTextAreaElement
  ) {
    const wrapping = element.closest("label");
    if (wrapping !== null) {
      return wrapping.textContent?.trim() ?? "";
    }
    const id = element.getAttribute("id");
    if (id !== null) {
      const explicit = document.querySelector(`label[for="${id}"]`);
      if (explicit !== null) {
        return explicit.textContent?.trim() ?? "";
      }
    }
    const title = element.getAttribute("title");
    return title?.trim() ?? "";
  }
  return element.textContent?.trim() ?? "";
}

describe("drawer focus management", () => {
  it("moves focus into a drawer on open and returns it to the trigger on close", async () => {
    const { actions } = createActions();
    const model = createReadyModel({ routeSection: "decisions" });
    const { container } = await mount(createElement(DecisionsView, { model, actions }));

    const trigger = container.querySelector<HTMLElement>(
      '[data-testid="decision-open-dec_01"]',
    );
    expect(trigger).not.toBeNull();
    await click(trigger);

    const drawer = container.querySelector<HTMLElement>('[data-testid="decision-detail"]');
    expect(drawer).not.toBeNull();
    expect(drawer?.getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement).toBe(drawer);

    await pressKey(drawer, "Escape");
    expect(container.querySelector('[data-testid="decision-detail"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("opens a drawer from the keyboard alone", async () => {
    const { actions } = createActions();
    const model = createReadyModel({ routeSection: "decisions" });
    const { container } = await mount(createElement(DecisionsView, { model, actions }));

    // The row itself is a pointer affordance; the row title is the control a
    // keyboard user reaches, so a keyboard-only path must exist and must be a
    // real focusable element rather than a click handler on a `<tr>`.
    const trigger = container.querySelector<HTMLElement>(
      '[data-testid="decision-open-dec_01"]',
    );
    expect(trigger?.tagName).toBe("BUTTON");
    expect(accessibleName(trigger as HTMLElement)).not.toBe("");

    await click(trigger);
    expect(container.querySelector('[data-testid="decision-detail"]')).not.toBeNull();
  });

  it("does not let Tab or Shift+Tab leave the dialog from its own container", async () => {
    const { actions } = createActions();
    const model = createReadyModel({ routeSection: "decisions" });
    const { container } = await mount(createElement(DecisionsView, { model, actions }));

    await click(container.querySelector('[data-testid="decision-open-dec_01"]'));
    const drawer = container.querySelector<HTMLElement>('[data-testid="decision-detail"]');
    if (drawer === null) {
      throw new Error("drawer is missing.");
    }
    const focusable = [...drawer.querySelectorAll<HTMLElement>(INTERACTIVE)];
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    expect(first).toBeDefined();
    expect(last).toBeDefined();

    // The dialog takes focus on its own container, which is not one of the
    // tabbable items. Backwards from there must wrap inside, not step out.
    drawer.focus();
    await pressKey(drawer, "Tab", true);
    expect(document.activeElement).toBe(last);
    expect(drawer.contains(document.activeElement)).toBe(true);

    drawer.focus();
    await pressKey(drawer, "Tab");
    expect(document.activeElement).toBe(first);
    expect(drawer.contains(document.activeElement)).toBe(true);
  });

  it("keeps a stacked overlay from stranding focus", async () => {
    const { actions } = createActions();
    const model = createReadyModel({ routeSection: "decisions" });
    const { container } = await mount(createElement(DecisionsView, { model, actions }));

    await click(container.querySelector('[data-testid="decision-open-dec_01"]'));
    const supersede = container.querySelector<HTMLElement>(
      '[data-testid="decision-supersede-dec_01"]',
    );
    expect(supersede).not.toBeNull();
    await click(supersede);

    const dialog = container.querySelector<HTMLElement>(
      '[data-testid="decision-supersede"]',
    );
    expect(dialog).not.toBeNull();
    expect(document.activeElement).toBe(dialog);

    await pressKey(dialog, "Escape");
    expect(container.querySelector('[data-testid="decision-supersede"]')).toBeNull();
    // The drawer underneath is still open and owns focus again; nothing is left
    // on a removed element or on the document body.
    expect(container.querySelector('[data-testid="decision-detail"]')).not.toBeNull();
    expect(document.activeElement).toBe(supersede);
  });
});

describe("mobile 更多 sheet", () => {
  async function openSheet(): Promise<{
    container: HTMLElement;
    sheet: HTMLElement;
    more: HTMLElement;
  }> {
    stubViewport(true);
    const { actions } = createActions();
    const model = createReadyModel({ routeSection: "items" });
    const { container } = await mount(
      createElement(AppShell, {
        model,
        actions,
        children: createElement("div", null, "workspace"),
        onOpenCommand: vi.fn(),
        onOpenSwitcher: vi.fn(),
        adminVisible: true,
        onOpenAdmin: vi.fn(),
      }),
    );
    const more = container.querySelector<HTMLElement>('[data-testid="mnav-more"]');
    if (more === null) {
      throw new Error("更多 is missing.");
    }
    await click(more);
    const sheet = container.querySelector<HTMLElement>('[data-testid="mnav-sheet"]');
    if (sheet === null) {
      throw new Error("sheet is missing.");
    }
    return { container, sheet, more };
  }

  it("is fully operable from the keyboard", async () => {
    const { container, sheet, more } = await openSheet();
    expect(document.activeElement).toBe(sheet);

    const focusable = [...sheet.querySelectorAll<HTMLElement>(INTERACTIVE)];
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    expect(first).toBeDefined();
    expect(last).toBeDefined();

    // Backwards from the container the sheet took focus on must stay inside.
    sheet.focus();
    await pressKey(sheet, "Tab", true);
    expect(document.activeElement).toBe(last);

    last?.focus();
    await pressKey(sheet, "Tab");
    expect(document.activeElement).toBe(first);

    // Escape closes it and focus returns to the trigger.
    await pressKey(sheet, "Escape");
    expect(container.querySelector('[data-testid="mnav-sheet"]')).toBeNull();
    expect(document.activeElement).toBe(more);
  });
});

describe("command panel", () => {
  async function renderPanel(): Promise<{
    container: HTMLElement;
    panel: HTMLElement;
    input: HTMLInputElement;
    calls: ReturnType<typeof createActions>["calls"];
    onClose: ReturnType<typeof vi.fn>;
  }> {
    const { actions, calls } = createActions();
    const model = createReadyModel();
    const onClose = vi.fn();
    const { container } = await mount(
      createElement(CommandPanel, { model, actions, onClose }),
    );
    const panel = container.querySelector<HTMLElement>(".cx-panel");
    const input = container.querySelector<HTMLInputElement>(
      '[data-testid="command-input"]',
    );
    if (panel === null || input === null) {
      throw new Error("command panel is missing.");
    }
    return { container, panel, input, calls, onClose };
  }

  it("keeps Tab inside the panel", async () => {
    const { panel } = await renderPanel();
    const focusable = [...panel.querySelectorAll<HTMLElement>(INTERACTIVE)];
    const first = focusable[0];
    const last = focusable[focusable.length - 1];

    last?.focus();
    await pressKey(panel, "Tab");
    expect(document.activeElement).toBe(first);

    first?.focus();
    await pressKey(panel, "Tab", true);
    expect(document.activeElement).toBe(last);
  });

  it("moves the highlight with the arrow keys from anywhere inside the panel", async () => {
    const { panel, input, calls } = await renderPanel();
    const second = panel.querySelector<HTMLElement>(
      '[data-testid="command-item-view-briefs"]',
    );
    expect(second).not.toBeNull();

    // Focus is on a result, not on the search field: the arrows must still move
    // the highlight, otherwise the panel is only half operable from the keyboard.
    second?.focus();
    await pressKey(panel, "ArrowDown");
    await pressKey(input, "Enter");
    expect(calls.navigate).toEqual([[`#/projects/prj_fixture01/briefs`]]);
  });

  it("does not run a second entry when Enter activates a focused result", async () => {
    const { panel, calls } = await renderPanel();
    const first = panel.querySelector<HTMLElement>(
      '[data-testid="command-item-view-items"]',
    );
    first?.focus();
    await pressKey(panel, "Enter");
    // The button's own activation is a click, which this suite does not send;
    // what must never happen is the panel also running the highlighted entry on
    // top of it.
    expect(calls.navigate).toHaveLength(0);
  });

  it("names the search field and every result", async () => {
    const { panel } = await renderPanel();
    for (const element of [...panel.querySelectorAll<HTMLElement>(INTERACTIVE)]) {
      expect(
        accessibleName(element),
        `${element.tagName.toLowerCase()} ${element.getAttribute("data-testid") ?? ""}`,
      ).not.toBe("");
    }
  });
});

describe("accessible names", () => {
  it("names every interactive element of the shell on desktop and on a phone", async () => {
    for (const mobile of [false, true]) {
      stubViewport(mobile);
      const { actions } = createActions();
      const model = createReadyModel({ routeSection: "items" });
      const { container } = await mount(
        createElement(AppShell, {
          model,
          actions,
          children: createElement("div", null, "workspace"),
          onOpenCommand: vi.fn(),
          onOpenSwitcher: vi.fn(),
          adminVisible: true,
          onOpenAdmin: vi.fn(),
        }),
      );

      if (mobile) {
        await click(container.querySelector('[data-testid="mnav-more"]'));
      }

      const interactive = [...container.querySelectorAll<HTMLElement>(INTERACTIVE)];
      expect(interactive.length).toBeGreaterThan(0);
      for (const element of interactive) {
        const name = accessibleName(element);
        expect(
          name,
          `${element.tagName.toLowerCase()} ${element.getAttribute("data-testid") ?? ""} (mobile=${String(mobile)})`,
        ).not.toBe("");
      }
    }
  });

  it("names every control of a governance view, including the ones a drawer adds", async () => {
    const { actions } = createActions();
    const model = createReadyModel({ routeSection: "members" });
    const { container } = await mount(createElement(DecisionsView, { model, actions }));

    await click(container.querySelector('[data-testid="new-decision"]'));
    const interactive = [...container.querySelectorAll<HTMLElement>(INTERACTIVE)];
    expect(interactive.length).toBeGreaterThan(0);
    for (const element of interactive) {
      expect(
        accessibleName(element),
        `${element.tagName.toLowerCase()} ${element.getAttribute("data-testid") ?? ""}`,
      ).not.toBe("");
    }
  });
});
