// @vitest-environment happy-dom
import { act, createElement } from "react";
import { beforeEach, describe, expect, it } from "vitest";
import { ConsoleApp } from "./ConsoleApp.js";
import { click, createFakeController, mountReact, type } from "./test-support.js";
import { currentEntityFocus, requestEntityFocus } from "./views/focus.js";
import {
  createActions,
  createDisconnectedModel,
  createReadyModel,
  type ReadyModelOptions,
} from "../views/test-support.js";

const SESSION_PROJECTS = [
  {
    id: "prj_fixture01",
    name: "PM Platform",
    role: "owner" as const,
    revision: 104,
    updatedAt: "2026-11-28T16:20:00.000Z",
  },
  {
    id: "prj_alpha",
    name: "Alpha Delivery",
    role: "contributor" as const,
    revision: 12,
    updatedAt: "2026-11-20T16:20:00.000Z",
  },
];

beforeEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
});

async function render(options: ReadyModelOptions = {}) {
  const { actions, calls } = createActions();
  const controller = createFakeController(createReadyModel(options), actions);
  const { container, unmount } = await mountReact(
    createElement(ConsoleApp, { controller }),
  );
  return { container, controller, calls, unmount };
}

async function renderConnected(options: ReadyModelOptions = {}) {
  return render({
    connection: {
      kind: "console-session",
      displayName: "Lin Qiao",
      sessionExpiresAt: "2026-12-20T00:00:00.000Z",
      projects: SESSION_PROJECTS,
    },
    ...options,
  });
}

function seedWorkspace(workspace: Record<string, unknown>): void {
  localStorage.setItem(
    "pm-platform.console.workspaces",
    JSON.stringify([workspace]),
  );
}

describe("console application", () => {
  it("mounts the React shell around the workspace projection", async () => {
    const { container } = await render();
    expect(container.querySelector('[data-testid="app-shell"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="delivery-thread"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="toast-region"]')).not.toBeNull();
  });

  it("re-renders the workspace when the controller notifies", async () => {
    const { container, controller } = await render();
    await act(async () => {
      controller.emit(createReadyModel({ routeSection: "items" }));
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="item-row-item_item01"]')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="nav-items"]')?.getAttribute("aria-current"),
    ).toBe("page");
  });

  it("switches to the connect page when the session ends", async () => {
    const { container, controller } = await render();
    await act(async () => {
      controller.emit(createDisconnectedModel());
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="app-shell"]')).toBeNull();
    expect(container.querySelector('[data-testid="connect-flow"]')).not.toBeNull();
  });

  it("opens the command panel with the keyboard shortcut", async () => {
    const { container } = await render();
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }),
      );
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="command-input"]')).not.toBeNull();
  });

  it("disconnects only after the switch is confirmed for another workspace", async () => {
    seedWorkspace({
      id: "ws_other",
      label: "团队环境",
      baseUrl: "https://pm.example.com",
      recentProjectIds: [],
      lastUsedAt: "",
    });
    const { container, controller, calls } = await render();
    await click(container.querySelector('[data-testid="workspace-switcher"]'));

    // Rows are inert until asked: nothing switches on a stray click.
    expect(container.querySelector('[data-testid="workspace-row-ws_other"]')).not.toBeNull();
    expect(calls.disconnect).toHaveLength(0);

    await click(container.querySelector('[data-testid="switch-workspace-ws_other"]'));
    expect(calls.disconnect).toHaveLength(0);
    expect(
      container.querySelector('[data-testid="workspace-confirm"]')?.textContent,
    ).toContain("https://pm.example.com");

    await click(container.querySelector('[data-testid="workspace-cancel"]'));
    expect(calls.disconnect).toHaveLength(0);
    expect(container.querySelector('[data-testid="workspace-confirm"]')).toBeNull();

    await click(container.querySelector('[data-testid="switch-workspace-ws_other"]'));
    await click(container.querySelector('[data-testid="confirm-workspace-ws_other"]'));
    expect(calls.disconnect).toHaveLength(1);
    await act(async () => {
      controller.emit(createDisconnectedModel());
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="connect-flow"]')).not.toBeNull();
  });

  it("opens a project from the switcher without ending the session", async () => {
    const { container, calls } = await renderConnected();
    await click(container.querySelector('[data-testid="workspace-switcher"]'));
    await click(container.querySelector('[data-testid="open-project-prj_alpha"]'));
    expect(calls.openProject).toEqual([["prj_alpha"]]);
    expect(calls.disconnect).toHaveLength(0);
    expect(container.querySelector('[data-testid="workspace-confirm"]')).toBeNull();
    // The panel closes on a project open: the project itself is the feedback.
    expect(container.querySelector('[data-testid="workspace-current"]')).toBeNull();
  });

  it("states the current workspace and project in one line", async () => {
    const { container } = await renderConnected();
    await click(container.querySelector('[data-testid="workspace-switcher"]'));
    const now = container.querySelector('[data-testid="workspace-current"]');
    expect(now?.textContent).toContain("http://127.0.0.1:3000");
    expect(now?.textContent).toContain("PM Platform");
    // The current workspace is stated, never offered as a switch target.
    expect(container.querySelector('[data-testid^="switch-workspace-"]')).toBeNull();
    // The open project is marked instead of being offered again.
    expect(container.querySelector('[data-testid="open-project-prj_fixture01"]')).toBeNull();
  });

  it("keeps workspace management in its own view", async () => {
    seedWorkspace({
      id: "ws_other",
      label: "团队环境",
      baseUrl: "https://pm.example.com",
      recentProjectIds: [],
      lastUsedAt: "",
    });
    const { container, calls } = await renderConnected();
    await click(container.querySelector('[data-testid="workspace-switcher"]'));
    expect(container.querySelector('[data-testid="add-workspace"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="switch-workspace-ws_other"]'),
    ).not.toBeNull();
    await click(container.querySelector('[data-testid="manage-workspaces"]'));
    expect(container.querySelector('[data-testid="add-workspace"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="switch-workspace-ws_other"]')).toBeNull();
    await click(container.querySelector('[data-testid="manage-back"]'));
    expect(container.querySelector('[data-testid="add-workspace"]')).toBeNull();
    expect(calls.disconnect).toHaveLength(0);
  });

  it("creates a project from the switcher and closes the panel first", async () => {
    const { container, calls } = await renderConnected();
    await click(container.querySelector('[data-testid="workspace-switcher"]'));

    const name = container.querySelector<HTMLInputElement>(
      '[data-testid="workspace-create-project-name"]',
    );
    expect(name).not.toBeNull();
    await type(name as HTMLInputElement, "交付工坊");

    await act(async () => {
      container
        .querySelector('[data-testid="workspace-create-project-form"]')
        ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    expect(calls.bootstrapProject).toEqual([
      [{ name: "交付工坊", objective: "" }],
    ]);
    // The new project is the feedback; leaving the panel open would hide it.
    expect(container.querySelector('[data-testid="workspace-current"]')).toBeNull();
    expect(calls.disconnect).toHaveLength(0);
    expect(calls.openProject).toHaveLength(0);
  });

  it("remembers the opened project against the workspace base URL", async () => {
    await render();
    const stored = localStorage.getItem("pm-platform.console.workspaces");
    expect(stored).not.toBeNull();
    expect(stored).toContain("http://127.0.0.1:3000");
    expect(stored).toContain("prj_fixture01");
  });

  it("drops a pending entity jump when the project changes", async () => {
    const { controller } = await render();
    requestEntityFocus({ type: "milestone", id: "ms_from_other_project" });
    expect(currentEntityFocus()).not.toBeNull();

    await act(async () => {
      controller.emit(createReadyModel({ projectId: "prj_other" }));
      await Promise.resolve();
    });

    // A jump requested in one project must never be consumed by the next one.
    expect(currentEntityFocus()).toBeNull();
  });
});
