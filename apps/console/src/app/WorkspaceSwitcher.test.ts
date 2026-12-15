// @vitest-environment happy-dom
import { act, createElement } from "react";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { WorkspaceSwitcher } from "./WorkspaceSwitcher.js";
import { click, mountReact, type } from "./test-support.js";
import type { WorkspaceEntry } from "../application/workspace-ports.js";
import type { ApiConsoleSessionProject } from "@pm-platform/sdk";

const mounted: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const unmount of mounted.splice(0)) {
    await unmount();
  }
  document.body.replaceChildren();
});

async function submitForm(container: HTMLElement): Promise<void> {
  await act(async () => {
    container
      .querySelector("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
}

/**
 * Submits the project-creation form (the panel's first form is the workspace
 * one, so the create form is addressed by its test id rather than by tag).
 */
async function submitCreateProject(container: HTMLElement): Promise<void> {
  const form = container.querySelector(
    '[data-testid="workspace-create-project-form"]',
  );
  if (form === null) {
    throw new Error("the project creation form is missing");
  }
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
}

function workspace(overrides: Partial<WorkspaceEntry> = {}): WorkspaceEntry {
  return {
    id: "ws_local",
    label: "本地开发",
    origin: "http://127.0.0.1:3000",
    kind: "loopback",
    recentProjectIds: [],
    lastUsedAt: "2026-12-08T16:00:00.000Z",
    ...overrides,
  };
}

function project(
  overrides: Partial<ApiConsoleSessionProject> &
    Pick<ApiConsoleSessionProject, "id" | "name">,
): ApiConsoleSessionProject {
  return {
    role: "contributor",
    revision: 7,
    updatedAt: "2026-12-08T16:00:00.000Z",
    ...overrides,
  };
}

interface Handlers {
  readonly onSelect: Mock<(id: string) => void>;
  readonly onRemove: Mock<(id: string) => void>;
  readonly onAdd: Mock<(input: { label: string; origin: string }) => void>;
  readonly onOpenProject: Mock<(projectId: string) => void>;
  readonly onBootstrapProject: Mock<
    (draft: { readonly name: string; readonly objective: string }) => void
  >;
  readonly onClose: Mock<() => void>;
}

async function render(
  options: {
    readonly workspaces?: readonly WorkspaceEntry[];
    readonly activeId?: string | null;
    readonly projects?: readonly ApiConsoleSessionProject[];
    readonly recentProjectIds?: readonly string[];
    readonly busy?: boolean;
    readonly projectId?: string | null;
    readonly switchMode?: "reconnect" | "navigate";
    readonly allowRemoteOrigins?: boolean;
    readonly canManage?: boolean;
    readonly switchError?: string | null;
  } = {},
): Promise<{ container: HTMLElement; handlers: Handlers }> {
  const handlers: Handlers = {
    onSelect: vi.fn<(id: string) => void>(),
    onRemove: vi.fn<(id: string) => void>(),
    onAdd: vi.fn<(input: { label: string; origin: string }) => void>(),
    onOpenProject: vi.fn<(projectId: string) => void>(),
    onBootstrapProject:
      vi.fn<(draft: { readonly name: string; readonly objective: string }) => void>(),
    onClose: vi.fn<() => void>(),
  };
  const { container, unmount } = await mountReact(
    createElement(WorkspaceSwitcher, {
      workspaces: options.workspaces ?? [workspace()],
      activeId: options.activeId === undefined ? "ws_local" : options.activeId,
      current: {
        origin: "http://127.0.0.1:3000",
        projectId: options.projectId === undefined ? "prj_one" : options.projectId,
        projectName: "PM Platform",
      },
      projects: options.projects ?? [],
      recentProjectIds: options.recentProjectIds ?? [],
      busy: options.busy ?? false,
      switchMode: options.switchMode ?? "reconnect",
      allowRemoteOrigins: options.allowRemoteOrigins ?? true,
      canManage: options.canManage ?? true,
      switchError: options.switchError ?? null,
      ...handlers,
    }),
  );
  mounted.push(unmount);
  return { container, handlers };
}

describe("workspace switcher", () => {
  it("states both layers instead of leaving the switch implicit", async () => {
    const { container } = await render();
    expect(container.textContent).toContain("切换工作区或项目");
    expect(container.textContent).toContain("工作区是一个服务地址");
    expect(
      container.querySelector('[data-testid="workspace-current"]')?.textContent,
    ).toContain("PM Platform");
    // The current workspace offers no switch button, only its state.
    expect(
      container.querySelector('[data-testid="switch-workspace-ws_local"]'),
    ).toBeNull();
    expect(container.querySelector('[data-testid="workspace-row-ws_local"]')?.textContent)
      .toContain("当前");
  });

  it("asks before switching and names the destination", async () => {
    const other = workspace({
      id: "ws_team",
      label: "团队环境",
      origin: "https://pm.example.com",
      kind: "web",
    });
    const { container, handlers } = await render({
      workspaces: [workspace(), other],
    });

    await click(container.querySelector('[data-testid="switch-workspace-ws_team"]'));
    const confirm = container.querySelector('[data-testid="workspace-confirm"]');
    expect(confirm?.textContent).toContain("https://pm.example.com");
    expect(confirm?.textContent).toContain("登录页");
    expect(handlers.onSelect).not.toHaveBeenCalled();

    await click(container.querySelector('[data-testid="confirm-workspace-ws_team"]'));
    expect(handlers.onSelect).toHaveBeenCalledWith("ws_team");
  });

  it("names the whole-page load and the re-login when the host can navigate", async () => {
    const other = workspace({ id: "ws_team", origin: "http://127.0.0.1:3100" });
    const { container, handlers } = await render({
      workspaces: [workspace(), other],
      switchMode: "navigate",
      allowRemoteOrigins: false,
    });

    await click(container.querySelector('[data-testid="switch-workspace-ws_team"]'));
    const confirm = container.querySelector('[data-testid="workspace-confirm"]');
    expect(confirm?.textContent).toContain("整页加载");
    expect(confirm?.textContent).toContain("重新登录");
    expect(confirm?.textContent).toContain("不会带过去");
    // The confirm button states what actually happens, not a generic switch.
    expect(
      container.querySelector('[data-testid="confirm-workspace-ws_team"]')?.textContent,
    ).toContain("检查并切换");
    await click(container.querySelector('[data-testid="confirm-workspace-ws_team"]'));
    expect(handlers.onSelect).toHaveBeenCalledWith("ws_team");
  });

  it("shows the sanitized switch failure inline", async () => {
    const { container } = await render({
      switchError: "目标服务的产品版本或接口契约不兼容，已保持当前位置。",
    });
    const alert = container.querySelector('[data-testid="workspace-switch-error"]');
    expect(alert?.textContent).toContain("已保持当前位置");
  });

  it("cancels a pending switch without changing anything", async () => {
    const other = workspace({ id: "ws_team", origin: "https://pm.example.com" });
    const { container, handlers } = await render({
      workspaces: [workspace(), other],
    });
    await click(container.querySelector('[data-testid="switch-workspace-ws_team"]'));
    await click(container.querySelector('[data-testid="workspace-cancel"]'));
    expect(handlers.onSelect).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="workspace-confirm"]')).toBeNull();
  });

  it("opens a project in place and marks the one already open", async () => {
    const { container, handlers } = await render({
      projects: [
        project({ id: "prj_one", name: "PM Platform", role: "owner" }),
        project({ id: "prj_two", name: "Alpha Delivery" }),
      ],
      recentProjectIds: ["prj_two"],
    });

    expect(
      container.querySelector('[data-testid="open-project-prj_one"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="workspace-project-prj_one"]')?.textContent,
    ).toContain("已打开");
    expect(
      container.querySelector('[data-testid="workspace-project-prj_two"]')?.textContent,
    ).toContain("最近打开");

    await click(container.querySelector('[data-testid="open-project-prj_two"]'));
    expect(handlers.onOpenProject).toHaveBeenCalledWith("prj_two");
    // Opening a project never goes through the workspace switch path.
    expect(handlers.onSelect).not.toHaveBeenCalled();
  });

  it("creates a project without leaving the workspace", async () => {
    const { container, handlers } = await render({
      projects: [project({ id: "prj_one", name: "PM Platform", role: "owner" })],
    });

    // The form lives with the projects, not behind 管理工作区: creating a
    // project is a project-level action, not a workspace-catalog edit.
    expect(
      container.querySelector('[data-testid="workspace-create-project-form"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-testid="add-workspace"]')).toBeNull();

    await type(
      container.querySelector<HTMLInputElement>(
        '[data-testid="workspace-create-project-name"]',
      ) as HTMLInputElement,
      "  交付工坊  ",
    );
    await type(
      container.querySelector<HTMLInputElement>(
        '[data-testid="workspace-create-project-objective"]',
      ) as HTMLInputElement,
      " 交付一套审慎的项目流程。 ",
    );
    await submitCreateProject(container);

    expect(handlers.onBootstrapProject).toHaveBeenCalledWith({
      name: "交付工坊",
      objective: "交付一套审慎的项目流程。",
    });
    // Creating a project never re-authenticates and never switches workspace.
    expect(handlers.onSelect).not.toHaveBeenCalled();
    expect(handlers.onAdd).not.toHaveBeenCalled();
  });

  it("refuses an unnamed project locally instead of sending a request", async () => {
    const { container, handlers } = await render();
    await type(
      container.querySelector<HTMLInputElement>(
        '[data-testid="workspace-create-project-name"]',
      ) as HTMLInputElement,
      "   ",
    );
    await submitCreateProject(container);

    expect(handlers.onBootstrapProject).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="workspace-create-project-form"]')
        ?.textContent,
    ).toContain("请为项目命名");
  });

  it("keeps creation disabled while a write is in flight", async () => {
    const { container, handlers } = await render({ busy: true });
    const input = container.querySelector<HTMLInputElement>(
      '[data-testid="workspace-create-project-name"]',
    );
    expect(input?.disabled).toBe(true);
    expect(
      container.querySelector('[data-testid="workspace-create-project-submit"]')
        ?.hasAttribute("disabled"),
    ).toBe(true);
    await submitCreateProject(container);
    expect(handlers.onBootstrapProject).not.toHaveBeenCalled();
  });

  it("sorts recent projects first and filters by name or id", async () => {
    const { container } = await render({
      projects: [
        project({ id: "prj_a", name: "Alpha" }),
        project({ id: "prj_b", name: "Beta" }),
        project({ id: "prj_c", name: "Gamma" }),
        project({ id: "prj_d", name: "Delta" }),
        project({ id: "prj_e", name: "Epsilon" }),
        project({ id: "prj_f", name: "Zeta" }),
        project({ id: "prj_g", name: "Eta" }),
      ],
      recentProjectIds: ["prj_g"],
    });

    const names = Array.from(
      container.querySelectorAll('[data-testid^="workspace-project-"]'),
    ).map((row) => row.getAttribute("data-testid"));
    expect(names[0]).toBe("workspace-project-prj_g");

    const search = container.querySelector<HTMLInputElement>(
      '[data-testid="workspace-projects-search"]',
    );
    expect(search).not.toBeNull();
    if (search !== null) {
      await type(search, "prj_c");
    }
    const visible = Array.from(
      container.querySelectorAll('[data-testid^="workspace-project-"]'),
    );
    expect(visible).toHaveLength(1);
    expect(visible[0]?.getAttribute("data-testid")).toBe("workspace-project-prj_c");
  });

  it("keeps add and remove out of the switch view", async () => {
    const { container, handlers } = await render({
      workspaces: [
        workspace(),
        workspace({ id: "ws_team", origin: "https://pm.example.com" }),
      ],
    });
    expect(container.querySelector('[data-testid="add-workspace"]')).toBeNull();
    expect(container.querySelector('[data-testid="remove-workspace-ws_team"]')).toBeNull();

    await click(container.querySelector('[data-testid="manage-workspaces"]'));
    expect(container.querySelector('[data-testid="add-workspace"]')).not.toBeNull();
    await click(container.querySelector('[data-testid="remove-workspace-ws_team"]'));
    expect(handlers.onRemove).toHaveBeenCalledWith("ws_team");

    await click(container.querySelector('[data-testid="manage-back"]'));
    expect(container.querySelector('[data-testid="add-workspace"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="switch-workspace-ws_team"]'),
    ).not.toBeNull();
  });

  it("locks the installation's managed local entry in place", async () => {
    const { container } = await render({
      workspaces: [
        workspace({ id: "managed-local", label: "本机服务", kind: "managed-local" }),
      ],
      activeId: null,
    });
    await click(container.querySelector('[data-testid="manage-workspaces"]'));
    expect(
      container.querySelector('[data-testid="remove-workspace-managed-local"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="workspace-managed-locked"]')?.textContent,
    ).toContain("不可移除");
  });

  it("rejects an already saved address instead of silently ignoring it", async () => {
    const { container, handlers } = await render();
    await click(container.querySelector('[data-testid="manage-workspaces"]'));
    const url = container.querySelector<HTMLInputElement>("#workspace-origin");
    if (url !== null) {
      await type(url, "http://127.0.0.1:3000");
    }
    await submitForm(container);
    expect(handlers.onAdd).not.toHaveBeenCalled();
    expect(container.textContent).toContain("已经保存过了");
  });

  it("adds a normalized workspace and clears the form", async () => {
    const { container, handlers } = await render();
    await click(container.querySelector('[data-testid="manage-workspaces"]'));
    const url = container.querySelector<HTMLInputElement>("#workspace-origin");
    if (url !== null) {
      await type(url, " https://pm.example.com/ ");
    }
    await submitForm(container);
    expect(handlers.onAdd).toHaveBeenCalledWith({
      label: "",
      origin: "https://pm.example.com",
    });
    expect(url?.value).toBe("");
  });

  it("accepts loopback HTTP and remote HTTPS but rejects the rest on desktop", async () => {
    const { container, handlers } = await render({
      allowRemoteOrigins: false,
      switchMode: "navigate",
    });
    await click(container.querySelector('[data-testid="manage-workspaces"]'));
    const url = container.querySelector<HTMLInputElement>("#workspace-origin");
    if (url === null) {
      throw new Error("origin input is missing");
    }

    for (const rejected of [
      "http://[::1]:3000",
      "http://127.0.0.1:3000/path",
      "http://evil.example:3000",
      "https://*.example.com",
      "https://pm.example.com/path",
      "https://user:pass@pm.example.com",
    ]) {
      await type(url, rejected);
      await submitForm(container);
      expect(handlers.onAdd).not.toHaveBeenCalled();
    }

    await type(url, "http://localhost:3100");
    await submitForm(container);
    expect(handlers.onAdd).toHaveBeenCalledWith({
      label: "",
      origin: "http://localhost:3100",
    });

    await type(url, " https://pm.example.com:8443/ ");
    await submitForm(container);
    expect(handlers.onAdd).toHaveBeenCalledWith({
      label: "",
      origin: "https://pm.example.com:8443",
    });
  });

  it("hides the catalog management entrance on non-managed pages", async () => {
    const { container } = await render({
      workspaces: [workspace(), workspace({ id: "ws_team", origin: "https://pm.example.com" })],
      canManage: false,
      allowRemoteOrigins: false,
      switchMode: "navigate",
    });
    expect(container.querySelector('[data-testid="manage-workspaces"]')).toBeNull();
    expect(container.querySelector('[data-testid="add-workspace"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="manage-unavailable"]')?.textContent,
    ).toContain("目录增删");
    // Switching stays available: loopback and remote pages may still switch.
    expect(
      container.querySelector('[data-testid="switch-workspace-ws_team"]'),
    ).not.toBeNull();
  });

  it("closes on Escape and on the footer button", async () => {
    const { container, handlers } = await render();
    const panel = container.querySelector<HTMLElement>('[role="dialog"]');
    await act(async () => {
      panel?.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
    });
    expect(handlers.onClose).toHaveBeenCalledTimes(1);
    await click(container.querySelector('[data-testid="workspace-close"]'));
    expect(handlers.onClose).toHaveBeenCalledTimes(2);
  });
});
