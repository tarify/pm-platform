// @vitest-environment happy-dom
import { act, createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppShell } from "./AppShell.js";
import { MOBILE_QUERY } from "./mobile.js";
import { click, mountReact } from "./test-support.js";
import {
  PROJECT_ID,
  createActions,
  createReadyModel,
} from "../views/test-support.js";

const mounted: Array<() => Promise<void>> = [];
const originalMatchMedia = window.matchMedia.bind(window);

afterEach(async () => {
  for (const unmount of mounted.splice(0)) {
    await unmount();
  }
  document.body.replaceChildren();
  document.documentElement.style.overflow = "";
  Object.defineProperty(window, "matchMedia", {
    value: originalMatchMedia,
    configurable: true,
    writable: true,
  });
});

/**
 * The shell asks `matchMedia` which layout is in force, so the tests answer it
 * instead of relying on happy-dom's own (layout-free) evaluation.
 */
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

function setup(options: Parameters<typeof createReadyModel>[0] = {}) {
  const { actions, calls } = createActions();
  const model = createReadyModel(options);
  const children = createElement("div", null, "workspace");
  const onOpenCommand = vi.fn();
  const onOpenSwitcher = vi.fn();
  const onOpenAdmin = vi.fn();
  return {
    actions,
    calls,
    model,
    children,
    onOpenCommand,
    onOpenSwitcher,
    onOpenAdmin,
  };
}

async function render(
  options: Parameters<typeof createReadyModel>[0] & {
    readonly mobile?: boolean;
    readonly adminVisible?: boolean;
  } = {},
): Promise<ReturnType<typeof setup> & { container: HTMLElement }> {
  const { mobile = false, adminVisible = true, ...modelOptions } = options;
  stubViewport(mobile);
  const context = setup(modelOptions);
  const { container, unmount } = await mountReact(
    createElement(AppShell, {
      model: context.model,
      actions: context.actions,
      children: context.children,
      onOpenCommand: context.onOpenCommand,
      onOpenSwitcher: context.onOpenSwitcher,
      adminVisible,
      onOpenAdmin: context.onOpenAdmin,
    }),
  );
  mounted.push(unmount);
  return { ...context, container };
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
      new KeyboardEvent("keydown", {
        key,
        shiftKey,
        bubbles: true,
        cancelable: true,
      }),
    );
    await Promise.resolve();
  });
}

const ALL_SECTIONS = [
  "overview",
  "briefs",
  "items",
  "milestones",
  "releases",
  "activity",
  "decisions",
  "members",
  "audit",
  "agents",
] as const;

const PRIMARY_TABS = [
  "overview",
  "items",
  "milestones",
  "releases",
  "activity",
] as const;

describe("React application shell", () => {
  it("groups navigation, marks the active section and enables built sections", async () => {
    const { container, model } = await render({ routeSection: "items" });

    expect(container.querySelector('[data-testid="app-shell"]')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="nav-items"]')?.getAttribute("aria-current"),
    ).toBe("page");
    expect(
      container.querySelector('[data-testid="nav-overview"]')?.getAttribute("aria-current"),
    ).toBeNull();
    expect(
      container.querySelector<HTMLButtonElement>('[data-testid="nav-decisions"]')?.disabled,
    ).toBe(false);
    expect(
      container.querySelector<HTMLButtonElement>('[data-testid="nav-audit"]')?.disabled,
    ).toBe(false);
    expect(container.textContent).toContain("交付");
    expect(container.textContent).toContain("治理");
    expect(container.textContent).toContain("设置");
    expect(
      container.querySelector('[data-testid="project-revision"]')?.textContent,
    ).toContain(String(model.snapshot?.revision));
    expect(container.textContent).toContain("workspace");
  });

  it("navigates through the controller instead of mutating the hash", async () => {
    const { container, calls } = await render();
    await click(container.querySelector('[data-testid="nav-briefs"]'));
    expect(calls.navigate).toEqual([[`#/projects/${PROJECT_ID}/briefs`]]);
  });

  it("navigates to the audit view while manage access is unknown", async () => {
    const { container, calls } = await render();
    await click(container.querySelector('[data-testid="nav-audit"]'));
    expect(calls.navigate).toEqual([[`#/projects/${PROJECT_ID}/audit`]]);
  });

  it("navigates to the members view", async () => {
    const { container, calls } = await render();
    const entry = container.querySelector<HTMLButtonElement>(
      '[data-testid="nav-members"]',
    );
    expect(entry?.disabled).toBe(false);
    expect(entry?.textContent).not.toContain("待接入");
    await click(entry);
    expect(calls.navigate).toEqual([[`#/projects/${PROJECT_ID}/members`]]);
  });

  it("no longer offers a 本机设置 entry or a 本机 group", async () => {
    // connection profiles: the local-settings surface went away with the desktop shell.
    const { container } = await render();
    expect(
      container.querySelector('[data-testid="nav-local-settings"]'),
    ).toBeNull();
    expect(container.textContent).not.toContain("本机设置");
    expect(container.textContent).not.toContain("本机");
  });

  it("hides the management entries once the server denied membership management", async () => {
    const { container } = await render({ manageAccess: "denied" });
    expect(container.querySelector('[data-testid="nav-members"]')).toBeNull();
    expect(container.querySelector('[data-testid="nav-audit"]')).toBeNull();
    expect(container.querySelector('[data-testid="nav-repos"]')).toBeNull();
    // Agent 接入 is self-service, so the settings group itself survives.
    expect(container.querySelector('[data-testid="nav-agents"]')).not.toBeNull();
    expect(container.textContent).toContain("设置");
    // The delivery and governance groups stay untouched.
    expect(container.querySelector('[data-testid="nav-items"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="nav-decisions"]')).not.toBeNull();
  });

  it("opens the command panel, the workspace switcher and disconnects", async () => {
    const { container, calls, onOpenCommand, onOpenSwitcher } = await render();
    await click(container.querySelector('[data-testid="open-command"]'));
    expect(onOpenCommand).toHaveBeenCalledTimes(1);
    await click(container.querySelector('[data-testid="workspace-switcher"]'));
    expect(onOpenSwitcher).toHaveBeenCalledTimes(1);
    await click(container.querySelector('[data-testid="account-menu"]'));
    await click(container.querySelector('[data-testid="disconnect"]'));
    expect(calls.disconnect).toHaveLength(1);
  });

  it("keeps the full search sentence as the accessible name of the trigger", async () => {
    const { container } = await render({ mobile: true });
    expect(
      container
        .querySelector('[data-testid="open-command"]')
        ?.getAttribute("aria-label"),
    ).toBe("搜索工作项、前置资产、里程碑或动作");
  });

  it("refreshes from the top bar", async () => {
    const { container, calls } = await render();
    await click(container.querySelector('[data-testid="global-refresh"]'));
    expect(calls.refresh).toHaveLength(1);
  });

  it("renders entity text as inert text", async () => {
    const { container } = await render({
      snapshot: {
        project: {
          id: PROJECT_ID,
          tenantId: "tnt_fixture",
          name: "<img src=x onerror=alert(1)>",
          objective: null,
          createdAt: "2026-11-01T09:00:00.000Z",
          updatedAt: "2026-11-28T16:20:00.000Z",
        },
        revision: 104,
      },
    });
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector('[data-testid="project-title"]')?.textContent).toBe(
      "<img src=x onerror=alert(1)>",
    );
  });
});

describe("desktop navigation rail", () => {
  it("lists every section of all groups, so the tab bar is never the only route", async () => {
    const { container } = await render();
    const rail = container.querySelector(".cx-rail");
    expect(rail).not.toBeNull();
    expect(rail?.hasAttribute("hidden")).toBe(false);
    for (const section of ALL_SECTIONS) {
      expect(
        rail?.querySelector(`[data-testid="nav-${section}"]`),
      ).not.toBeNull();
    }
    const labels = Array.from(
      rail?.querySelectorAll(".cx-group__label") ?? [],
    ).map((node) => node.textContent);
    expect(labels).toEqual(["交付", "治理", "设置", "租户"]);
    expect(rail?.querySelector('[data-testid="admin-nav"]')).not.toBeNull();
  });

  it("opens the tenant admin surface from the rail entry", async () => {
    const { container, onOpenAdmin } = await render();
    await click(container.querySelector('[data-testid="admin-nav"]'));
    expect(onOpenAdmin).toHaveBeenCalledTimes(1);
  });

  it("hides the tenant group once the server denies tenant administration", async () => {
    const { container } = await render({ adminVisible: false });
    expect(container.querySelector('[data-testid="admin-nav"]')).toBeNull();
    const labels = Array.from(
      container.querySelectorAll(".cx-rail .cx-group__label"),
    ).map((node) => node.textContent);
    expect(labels).toEqual(["交付", "治理", "设置"]);
  });

  it("keeps the rail and the top bar and shows no bottom tab bar", async () => {
    const { container } = await render({ routeSection: "items" });
    expect(container.querySelector(".cx-rail")?.hasAttribute("hidden")).toBe(
      false,
    );
    expect(container.querySelector(".cx-topbar")).not.toBeNull();
    expect(container.querySelector(".cx-tabbar")?.hasAttribute("hidden")).toBe(
      true,
    );
    // On desktop the notice lives in the rail foot, so the frame-level copy
    // stays hidden by the stylesheet.
    expect(container.querySelector(".cx-rail__foot")?.textContent).toContain(
      "令牌仅存于内存",
    );
  });

  it("shows project health and the active account in the rail foot", async () => {
    const { container } = await render({
      connection: {
        kind: "console-session",
        displayName: "Lin Qiao",
        sessionExpiresAt: "2026-12-20T00:00:00.000Z",
        projects: [],
      },
    });
    const status = container.querySelector('[data-testid="project-status"]');
    expect(status?.textContent).toContain("更新于");
    expect(status?.textContent).toContain("2026年11月28日");
    expect(
      container.querySelector('[data-testid="copy-project-id"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="account-menu"]')?.textContent,
    ).toContain("Lin Qiao");
  });

  it("copies the active project id without exposing an onboarding command", async () => {
    const writeText = vi
      .fn<(text: string) => Promise<void>>()
      .mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const { container } = await render();
    expect(container.querySelector('[data-testid="copy-onboard-command"]')).toBeNull();
    const button = container.querySelector<HTMLElement>(
      '[data-testid="copy-project-id"]',
    );
    await click(button);
    expect(writeText).toHaveBeenCalledWith(PROJECT_ID);
    await act(async () => {
      await Promise.resolve();
    });
    expect(button?.textContent).toContain("已复制");
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("falls back to execCommand when the desktop clipboard write is denied", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: vi.fn().mockRejectedValue(new DOMException("denied", "NotAllowedError")),
      },
      configurable: true,
    });
    const execCommand = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, "execCommand", {
      value: execCommand,
      configurable: true,
    });
    const { container } = await render();
    const button = container.querySelector<HTMLElement>(
      '[data-testid="copy-project-id"]',
    );
    await click(button);
    await act(async () => {
      await Promise.resolve();
    });
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(button?.textContent).toContain("已复制");
    expect(
      container.querySelector('[data-testid="copy-project-id-error"]'),
    ).toBeNull();
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("shows an explicit error instead of failing silently when copy is unavailable", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: vi.fn().mockRejectedValue(new DOMException("denied", "NotAllowedError")),
      },
      configurable: true,
    });
    Object.defineProperty(document, "execCommand", {
      value: vi.fn().mockReturnValue(false),
      configurable: true,
    });
    const { container } = await render();
    const button = container.querySelector<HTMLElement>(
      '[data-testid="copy-project-id"]',
    );
    await click(button);
    await act(async () => {
      await Promise.resolve();
    });
    expect(button?.textContent).not.toContain("已复制");
    const alert = container.querySelector('[data-testid="copy-project-id-error"]');
    expect(alert?.getAttribute("role")).toBe("alert");
    expect(alert?.textContent).toContain("复制失败");
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("opens account details, keeps focus, and returns it on Escape", async () => {
    const { container } = await render({
      connection: {
        kind: "console-session",
        displayName: "Lin Qiao",
        sessionExpiresAt: "2026-12-20T00:00:00.000Z",
        projects: [],
      },
    });
    const trigger = container.querySelector<HTMLElement>(
      '[data-testid="account-menu"]',
    );
    trigger?.focus();
    await click(trigger);
    const panel = container.querySelector<HTMLElement>(
      '[data-testid="account-menu-panel"]',
    );
    expect(panel?.textContent).toContain("Lin Qiao");
    expect(panel?.textContent).toContain("控制台会话");
    expect(panel?.textContent).toContain("有效至");
    expect(
      panel?.querySelector('[data-testid="account-switch-workspace"]'),
    ).not.toBeNull();
    expect(document.activeElement).toBe(panel);
    await pressKey(panel, "Escape");
    expect(
      container.querySelector('[data-testid="account-menu-panel"]'),
    ).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});

describe("mobile bottom tab bar", () => {
  it("is the navigation surface at a phone width and the rail is not", async () => {
    const { container } = await render({ mobile: true, routeSection: "items" });
    expect(container.querySelector(".cx-rail")?.hasAttribute("hidden")).toBe(
      true,
    );
    const bar = container.querySelector(".cx-tabbar");
    expect(bar?.hasAttribute("hidden")).toBe(false);
    expect(bar?.getAttribute("aria-label")).toBe("底部导航");
  });

  it("exposes a stable mnav id per primary destination plus 更多", async () => {
    const { container } = await render({ mobile: true, routeSection: "items" });
    const bar = container.querySelector(".cx-tabbar");

    for (const key of PRIMARY_TABS) {
      const tab = bar?.querySelector(`[data-testid="mnav-${key}"]`);
      expect(tab).not.toBeNull();
      expect(tab?.textContent).not.toBe("");
    }
    const more = bar?.querySelector('[data-testid="mnav-more"]');
    expect(more).not.toBeNull();
    expect(more?.getAttribute("aria-haspopup")).toBe("dialog");
    expect(more?.getAttribute("aria-expanded")).toBe("false");

    const current = Array.from(
      bar?.querySelectorAll("[aria-current]") ?? [],
    ).map((node) => node.getAttribute("data-testid"));
    expect(current).toEqual(["mnav-items"]);
  });

  it("keeps the desktop nav ids in the DOM while the mobile ids are the live ones", async () => {
    const { container } = await render({ mobile: true });
    for (const section of ALL_SECTIONS) {
      expect(
        container.querySelector(`[data-testid="nav-${section}"]`),
      ).not.toBeNull();
    }
    // No id is shared between the two surfaces, so the E2E selectors stay unique.
    const ids = Array.from(container.querySelectorAll("[data-testid]")).map(
      (node) => node.getAttribute("data-testid"),
    );
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("navigates through the controller from a tab", async () => {
    const { container, calls } = await render({ mobile: true });
    await click(container.querySelector('[data-testid="mnav-milestones"]'));
    expect(calls.navigate).toEqual([[`#/projects/${PROJECT_ID}/milestones`]]);
  });

  it("marks 更多 instead of a tab when the current section has no tab of its own", async () => {
    const { container } = await render({ mobile: true, routeSection: "briefs" });
    const bar = container.querySelector(".cx-tabbar");
    expect(bar?.querySelectorAll("[aria-current]")).toHaveLength(0);
    expect(
      bar?.querySelector('[data-testid="mnav-more"]')?.className,
    ).toContain("is-active");
  });

  it("leaves no section reachable only on desktop", async () => {
    const { container } = await render({ mobile: true });
    await click(container.querySelector('[data-testid="mnav-more"]'));
    const sheet = container.querySelector('[data-testid="mnav-sheet"]');
    for (const section of ALL_SECTIONS) {
      const reachable =
        container.querySelector(`[data-testid="mnav-${section}"]`) !== null ||
        sheet?.querySelector(`[data-testid="mnav-sheet-${section}"]`) !== null;
      expect(reachable).toBe(true);
    }
  });
});

describe("mobile 更多 sheet", () => {
  it("lists every section of all groups and marks the current one", async () => {
    const { container } = await render({
      mobile: true,
      routeSection: "decisions",
    });
    await click(container.querySelector('[data-testid="mnav-more"]'));

    const sheet = container.querySelector('[data-testid="mnav-sheet"]');
    expect(sheet).not.toBeNull();
    expect(sheet?.getAttribute("role")).toBe("dialog");
    expect(sheet?.getAttribute("aria-modal")).toBe("true");

    for (const section of ALL_SECTIONS) {
      expect(
        sheet?.querySelector(`[data-testid="mnav-sheet-${section}"]`),
      ).not.toBeNull();
    }
    const labels = Array.from(
      sheet?.querySelectorAll(".cx-group__label") ?? [],
    ).map((node) => node.textContent);
    expect(labels).toEqual(["交付", "治理", "设置", "租户"]);
    expect(
      sheet?.querySelector('[data-testid="mnav-sheet-admin"]'),
    ).not.toBeNull();

    const current = Array.from(
      sheet?.querySelectorAll("[aria-current]") ?? [],
    ).map((node) => node.getAttribute("data-testid"));
    expect(current).toEqual(["mnav-sheet-decisions"]);

    // The rail is hidden on a phone, so the sheet is also where the workspace
    // switcher and the disconnect action live.
    expect(sheet?.querySelector('[data-testid="mnav-sheet-workspace"]')).not.toBeNull();
    expect(sheet?.querySelector('[data-testid="mnav-sheet-disconnect"]')).not.toBeNull();
    expect(sheet?.textContent).toContain("令牌仅存于内存");
  });

  it("shows the same counts the rail shows", async () => {
    const { container, model } = await render({ mobile: true });
    await click(container.querySelector('[data-testid="mnav-more"]'));
    const count = container.querySelector(
      '[data-testid="mnav-sheet-items"] .cx-nav__count',
    )?.textContent;
    expect(count).toBe(String(model.items.records.length));
  });

  it("navigates to the right hash and closes the sheet", async () => {
    const { container, calls } = await render({ mobile: true });
    await click(container.querySelector('[data-testid="mnav-more"]'));
    await click(container.querySelector('[data-testid="mnav-sheet-briefs"]'));
    expect(calls.navigate).toEqual([[`#/projects/${PROJECT_ID}/briefs`]]);
    expect(container.querySelector('[data-testid="mnav-sheet"]')).toBeNull();
  });

  it("opens the workspace switcher from the sheet", async () => {
    const { container, onOpenSwitcher } = await render({ mobile: true });
    await click(container.querySelector('[data-testid="mnav-more"]'));
    await click(container.querySelector('[data-testid="mnav-sheet-workspace"]'));
    expect(onOpenSwitcher).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="mnav-sheet"]')).toBeNull();
  });

  it("closes on a backdrop tap", async () => {
    const { container } = await render({ mobile: true });
    await click(container.querySelector('[data-testid="mnav-more"]'));
    await click(container.querySelector(".cx-sheet__scrim"));
    expect(container.querySelector('[data-testid="mnav-sheet"]')).toBeNull();
  });

  it("closes on the close control", async () => {
    const { container } = await render({ mobile: true });
    await click(container.querySelector('[data-testid="mnav-more"]'));
    await click(container.querySelector('[data-testid="mnav-sheet-close"]'));
    expect(container.querySelector('[data-testid="mnav-sheet"]')).toBeNull();
  });

  it("takes focus, closes on Escape and returns focus to 更多", async () => {
    const { container } = await render({ mobile: true });
    const more = container.querySelector<HTMLElement>('[data-testid="mnav-more"]');
    more?.focus();
    await click(more);

    const sheet = container.querySelector<HTMLElement>('[data-testid="mnav-sheet"]');
    expect(document.activeElement).toBe(sheet);

    await pressKey(sheet, "Escape");
    expect(container.querySelector('[data-testid="mnav-sheet"]')).toBeNull();
    expect(document.activeElement).toBe(more);
  });

  it("returns focus to 更多 even when the activation never focused it", async () => {
    const { container } = await render({ mobile: true });
    const more = container.querySelector<HTMLElement>('[data-testid="mnav-more"]');
    // A tap does not move focus on every platform, so the trigger takes focus
    // itself; without that, closing would drop the user at the document root.
    await click(more);
    const sheet = container.querySelector<HTMLElement>('[data-testid="mnav-sheet"]');
    expect(document.activeElement).toBe(sheet);

    await pressKey(sheet, "Escape");
    expect(document.activeElement).toBe(more);
  });

  it("keeps Tab inside the sheet", async () => {
    const { container } = await render({ mobile: true });
    await click(container.querySelector('[data-testid="mnav-more"]'));
    const sheet = container.querySelector<HTMLElement>('[data-testid="mnav-sheet"]');
    if (sheet === null) {
      throw new Error("sheet is missing.");
    }
    const focusable = Array.from(
      sheet.querySelectorAll<HTMLElement>("button:not([disabled])"),
    );
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    expect(first).toBeDefined();
    expect(last).toBeDefined();

    last?.focus();
    await pressKey(sheet, "Tab");
    expect(document.activeElement).toBe(first);

    first?.focus();
    await pressKey(sheet, "Tab", true);
    expect(document.activeElement).toBe(last);
  });

  it("stops the page behind it from scrolling while it is open", async () => {
    const { container } = await render({ mobile: true });
    expect(document.documentElement.style.overflow).toBe("");
    await click(container.querySelector('[data-testid="mnav-more"]'));
    expect(document.documentElement.style.overflow).toBe("hidden");
    await pressKey(container.querySelector('[data-testid="mnav-sheet"]'), "Escape");
    expect(document.documentElement.style.overflow).toBe("");
  });

  it("never lists a manager-only entry once access is denied", async () => {
    const { container } = await render({ mobile: true, manageAccess: "denied" });
    await click(container.querySelector('[data-testid="mnav-more"]'));
    const sheet = container.querySelector('[data-testid="mnav-sheet"]');
    expect(sheet?.querySelector('[data-testid="mnav-sheet-members"]')).toBeNull();
    expect(sheet?.querySelector('[data-testid="mnav-sheet-audit"]')).toBeNull();
    expect(sheet?.querySelector('[data-testid="mnav-sheet-repos"]')).toBeNull();
    // Agent 接入 is self-service, so the settings group itself survives.
    expect(sheet?.querySelector('[data-testid="mnav-sheet-agents"]')).not.toBeNull();
    expect(sheet?.textContent).toContain("设置");
    // The delivery and governance groups stay complete.
    expect(sheet?.querySelector('[data-testid="mnav-sheet-items"]')).not.toBeNull();
    expect(sheet?.querySelector('[data-testid="mnav-sheet-decisions"]')).not.toBeNull();
  });
});

describe("mobile frame", () => {
  it("keeps the token notice and 断开连接 reachable without the rail", async () => {
    const { container, calls } = await render({ mobile: true });
    const note = container.querySelector(".cx-token-note");
    expect(note?.textContent).toBe("令牌仅存于内存 · 仅限本次会话");

    await click(container.querySelector('[data-testid="mnav-more"]'));
    await click(container.querySelector('[data-testid="mnav-sheet-disconnect"]'));
    expect(calls.disconnect).toHaveLength(1);
  });

  it("keeps the project crumb, the revision chip and the refresh control", async () => {
    const { container, model, calls } = await render({ mobile: true });
    expect(container.querySelector('[data-testid="project-title"]')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="project-revision"]')?.textContent,
    ).toContain(String(model.snapshot?.revision));
    await click(container.querySelector('[data-testid="global-refresh"]'));
    expect(calls.refresh).toHaveLength(1);
  });
});
