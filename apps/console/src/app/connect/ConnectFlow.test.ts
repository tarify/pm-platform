// @vitest-environment happy-dom
import { act, createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { click, mountReact, type } from "../test-support.js";
import {
  createActions,
  createDisconnectedModel,
} from "../../views/test-support.js";
import type { WorkspaceEntry } from "../../application/workspace-ports.js";
import { ConnectFlow } from "./ConnectFlow.js";

afterEach(() => {
  document.body.replaceChildren();
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
  Reflect.deleteProperty(navigator, "clipboard");
});

const WORKSPACE: WorkspaceEntry = {
  id: "ws_local",
  label: "本地开发",
  origin: "http://127.0.0.1:3000",
  kind: "loopback",
  recentProjectIds: ["prj_recent01"],
  lastUsedAt: "2026-12-04T09:00:00.000Z",
};

const CONNECTION = {
  kind: "console-session" as const,
  displayName: "Local Owner",
  sessionExpiresAt: "2026-12-05T20:00:00.000Z",
  projects: [
    {
      id: "prj_alpha",
      name: "Alpha 项目",
      role: "owner" as const,
      revision: 12,
      updatedAt: "2026-12-05T08:00:00.000Z",
    },
  ],
};

async function render(
  options: {
    connected?: boolean;
    workspaces?: readonly WorkspaceEntry[];
    activeWorkspaceId?: string | null;
    issue?: string;
    apiBaseUrl?: string;
    allowRemoteOrigins?: boolean;
    deploymentProfile?: "team" | "solo";
    projects?: typeof CONNECTION.projects;
  } = {},
) {
  const { actions, calls } = createActions();
  const model = createDisconnectedModel({
    ...(options.connected === true
      ? {
          connected: true,
          phase: "ready",
          connection: {
            ...CONNECTION,
            projects: options.projects ?? CONNECTION.projects,
          },
        }
      : {}),
    ...(options.apiBaseUrl === undefined ? {} : { apiBaseUrl: options.apiBaseUrl }),
    ...(options.deploymentProfile === undefined
      ? {}
      : { deploymentProfile: options.deploymentProfile }),
    ...(options.issue === undefined
      ? {}
      : {
          issue: {
            code: "UNAUTHORIZED",
            message: options.issue,
            status: 401,
            requestId: null,
            expectedRevision: null,
            actualRevision: null,
          },
        }),
  });
  const onSelectWorkspace = vi.fn();
  const onRemoveWorkspace = vi.fn();
  const mounted = await mountReact(
    createElement(ConnectFlow, {
      model,
      actions,
      workspaces: options.workspaces ?? [],
      activeWorkspaceId: options.activeWorkspaceId ?? null,
      allowRemoteOrigins: options.allowRemoteOrigins ?? true,
      canManageCatalog: true,
      onSelectWorkspace,
      onRemoveWorkspace,
    }),
  );
  return { ...mounted, calls, onSelectWorkspace, onRemoveWorkspace };
}

function field(container: HTMLElement, testId: string): HTMLInputElement {
  const element = container.querySelector<HTMLInputElement>(
    `[data-testid="${testId}"]`,
  );
  if (element === null) {
    throw new Error(`[data-testid="${testId}"] is missing.`);
  }
  return element;
}

async function submitConnectForm(container: HTMLElement): Promise<void> {
  const form = container.querySelector<HTMLFormElement>(
    '[data-testid="connect-form"]',
  );
  if (form === null) {
    throw new Error("connect-form is missing.");
  }
  await act(async () => {
    form.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );
    await Promise.resolve();
  });
}

async function fillPairingCode(
  container: HTMLElement,
  code: string,
): Promise<void> {
  const cells = container.querySelectorAll<HTMLInputElement>(
    ".cx-conn-code__cell",
  );
  for (let index = 0; index < code.length; index += 1) {
    const cell = cells[index];
    if (cell === undefined) {
      throw new Error("pairing cell is missing.");
    }
    await type(cell, code[index] ?? "");
  }
}

async function openOtherMethods(container: HTMLElement): Promise<void> {
  const toggle = container.querySelector(
    '[data-testid="other-methods-toggle"]',
  );
  if (toggle !== null) {
    await click(toggle);
  }
}

describe("connect flow", () => {
  it("shows the normal unselected state with zero projects and never auto-opens or creates one", async () => {
    const { container, calls } = await render({
      connected: true,
      projects: [],
      deploymentProfile: "solo",
    });
    expect(container.textContent ?? "").toContain("未选择项目");
    expect(container.textContent ?? "").toContain("还没有可见项目");
    expect(container.textContent ?? "").not.toContain("PROJECT_NOT_BOUND");
    expect(container.textContent ?? "").not.toContain("错误");
    expect(calls.openProject).toHaveLength(0);
    expect(calls.bootstrapProject).toHaveLength(0);
    expect(container.querySelector('[data-testid^="project-option-"]')).toBeNull();
  });

  it("starts on the service step and checks the base URL before authorizing", async () => {
    const { container, calls } = await render();
    await type(field(container, "api-base-url"), "http://127.0.0.1:3100");
    await click(container.querySelector('[data-testid="connect-continue"]'));
    expect(
      container.querySelector('[data-testid="connect-form"]'),
    ).not.toBeNull();
    expect(calls.connect).toHaveLength(0);
  });

  it("never asks for an account in the solo profile", async () => {
    const { container } = await render({ deploymentProfile: "solo" });
    expect(
      container.querySelector('[data-testid="solo-session-recovery"]'),
    ).not.toBeNull();
    expect(container.textContent ?? "").not.toContain("账号登录");
    expect(container.querySelector('[data-testid="connect-form"]')).toBeNull();
    expect(container.querySelector('input[type="password"]')).toBeNull();
  });

  it("offers no logout in the solo profile", async () => {
    const { container } = await render({
      connected: true,
      deploymentProfile: "solo",
    });
    expect(container.textContent ?? "").not.toContain("退出");
    expect(container.textContent ?? "").not.toContain("登录完成");
  });

  it("accepts an explicit HTTPS origin on the desktop service step", async () => {
    const { container } = await render({
      workspaces: [WORKSPACE],
      allowRemoteOrigins: false,
    });
    await click(container.querySelector('[data-testid="new-service-toggle"]'));
    await type(field(container, "api-base-url"), "https://pm.example.test:8443");
    await click(container.querySelector('[data-testid="connect-continue"]'));
    expect(
      container.querySelector('[data-testid="connect-form"] .cx-conn-servicebar__url')
        ?.textContent,
    ).toBe("https://pm.example.test:8443");
  });

  it("submits a complete pairing code", async () => {
    window.history.replaceState(null, "", "/#/welcome?pair=7K3F-9Q2M");
    const { container, calls } = await render();
    await click(container.querySelector('[data-testid="connect-continue"]'));
    await fillPairingCode(container, "7K3F9Q2M");
    await submitConnectForm(container);
    expect(calls.connect).toEqual([
      [
        {
          apiBaseUrl: "http://127.0.0.1:3000",
          pairingCode: "7K3F9Q2M",
          rememberDevice: false,
        },
      ],
    ]);
    expect(window.location.hash).toBe("#/welcome");
  });

  it("keeps the token fallback as a password field and clears it on submit", async () => {
    const { container, calls } = await render();
    await click(container.querySelector('[data-testid="connect-continue"]'));
    await openOtherMethods(container);
    await click(
      container.querySelector('[data-testid="token-fallback-toggle"]'),
    );
    const token = field(container, "access-token");
    expect(token.type).toBe("password");
    await type(token, "owner-token-for-test");
    await submitConnectForm(container);
    expect(calls.connect).toEqual([
      [
        {
          apiBaseUrl: "http://127.0.0.1:3000",
          token: "owner-token-for-test",
          rememberDevice: false,
        },
      ],
    ]);
    expect(field(container, "access-token").value).toBe("");
  });

  it("submits account credentials as the primary method and clears the password", async () => {
    const { container, calls } = await render();
    await click(container.querySelector('[data-testid="connect-continue"]'));
    await type(field(container, "login-name"), "Alice@Example.com");
    const password = field(container, "login-password");
    expect(password.type).toBe("password");
    await type(password, "correct-horse-battery-staple");
    await submitConnectForm(container);
    expect(calls.connect).toEqual([
      [
        {
          apiBaseUrl: "http://127.0.0.1:3000",
          loginName: "Alice@Example.com",
          password: "correct-horse-battery-staple",
          rememberDevice: false,
        },
      ],
    ]);
    expect(field(container, "login-password").value).toBe("");
  });

  it("keeps account credentials on the loaded remote origin when the active id is stale", async () => {
    const remote: WorkspaceEntry = {
      id: "ws_remote",
      label: "远程服务",
      origin: "https://pm.example.test:8443",
      kind: "remote-https",
      recentProjectIds: [],
      lastUsedAt: "",
    };
    const { container, calls } = await render({
      workspaces: [WORKSPACE, remote],
      activeWorkspaceId: WORKSPACE.id,
      apiBaseUrl: remote.origin,
    });
    expect(
      container.querySelector('[data-testid="connect-form"] .cx-conn-servicebar__url')
        ?.textContent,
    ).toBe(remote.origin);
    await type(field(container, "login-name"), "remote@example.test");
    await type(field(container, "login-password"), "remote-password-for-test");
    await submitConnectForm(container);
    expect(calls.connect).toEqual([
      [
        {
          apiBaseUrl: remote.origin,
          loginName: "remote@example.test",
          password: "remote-password-for-test",
          rememberDevice: false,
        },
      ],
    ]);
  });

  it("exchanges a one-time invitation code and clears both secrets", async () => {
    const { container, calls } = await render();
    await click(container.querySelector('[data-testid="connect-continue"]'));
    await click(container.querySelector('[data-testid="invite-code-toggle"]'));
    const invitation = field(container, "invitation-code");
    expect(invitation.type).toBe("text");
    expect(container.querySelector('[data-testid="login-name"]')).toBeNull();
    await type(invitation, "7K3F-9Q2M");
    const password = field(container, "login-password");
    await type(password, "invitation-passphrase-1");
    await submitConnectForm(container);
    expect(calls.connect).toEqual([
      [
        {
          apiBaseUrl: "http://127.0.0.1:3000",
          invitationCode: "7K3F9Q2M",
          password: "invitation-passphrase-1",
          rememberDevice: false,
        },
      ],
    ]);
    expect(field(container, "invitation-code").value).toBe("");
    expect(field(container, "login-password").value).toBe("");
  });

  it("prompts before submitting an incomplete invitation code", async () => {
    const { container, calls } = await render();
    await click(container.querySelector('[data-testid="connect-continue"]'));
    await click(container.querySelector('[data-testid="invite-code-toggle"]'));
    await type(field(container, "invitation-code"), "7K3F");
    await type(field(container, "login-password"), "invitation-passphrase-1");
    await submitConnectForm(container);
    expect(calls.connect).toHaveLength(0);
    expect(container.textContent).toContain("请输入完整的 8 位邀请码");
  });

  it("passes rememberDevice when the device is trusted", async () => {
    const { container, calls } = await render();
    await click(container.querySelector('[data-testid="connect-continue"]'));
    await openOtherMethods(container);
    await click(container.querySelector('[data-testid="pairing-mode-toggle"]'));
    await fillPairingCode(container, "7K3F9Q2M");
    await click(container.querySelector('[data-testid="remember-device"]'));
    await submitConnectForm(container);
    expect(calls.connect).toEqual([
      [
        {
          apiBaseUrl: "http://127.0.0.1:3000",
          pairingCode: "7K3F9Q2M",
          rememberDevice: true,
        },
      ],
    ]);
  });

  it("prompts before connecting without a complete code", async () => {
    const { container, calls } = await render();
    await click(container.querySelector('[data-testid="connect-continue"]'));
    await openOtherMethods(container);
    await click(container.querySelector('[data-testid="pairing-mode-toggle"]'));
    await fillPairingCode(container, "7K3F");
    await submitConnectForm(container);
    expect(calls.connect).toHaveLength(0);
    expect(container.textContent).toContain("请输入完整的 8 位配对码");
  });

  it("copies the pairing command or reports a visible failure", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const { container } = await render();
    await click(container.querySelector('[data-testid="connect-continue"]'));
    await openOtherMethods(container);
    await click(container.querySelector('[data-testid="pairing-mode-toggle"]'));
    const copyButton = container.querySelector<HTMLButtonElement>(
      ".cx-conn-cmd__copy",
    );
    await click(copyButton);
    await act(async () => {
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith("pnpm console:pair");
    expect(copyButton?.textContent).toContain("已复制");

    writeText.mockRejectedValue(new DOMException("denied", "NotAllowedError"));
    Object.defineProperty(document, "execCommand", {
      value: vi.fn().mockReturnValue(false),
      configurable: true,
    });
    await click(copyButton);
    await act(async () => {
      await Promise.resolve();
    });
    expect(copyButton?.textContent).not.toContain("已复制");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "复制失败",
    );
  });

  it("collapses the service picker after a workspace is chosen", async () => {
    const { container, onSelectWorkspace } = await render({
      workspaces: [WORKSPACE],
      activeWorkspaceId: "ws_local",
    });
    expect(
      container.querySelector('[data-testid="connect-form"]'),
    ).not.toBeNull();
    await click(container.querySelector('[data-testid="service-change"]'));
    await click(container.querySelector('[data-testid="workspace-ws_local"]'));
    expect(onSelectWorkspace).toHaveBeenCalledWith("ws_local");
    expect(container.textContent).toContain("本地开发");
  });

  it("shows the session identity and visible projects after connecting", async () => {
    const { container, calls } = await render({ connected: true });
    const identity = container.querySelector('[data-testid="session-identity"]');
    expect(identity?.textContent).toContain("已连接 · Local Owner");
    expect(identity?.textContent).toContain("会话约");
    expect(container.textContent).not.toContain("2026-12-05T20:00:00.000Z");
    await click(
      container.querySelector('[data-testid="project-option-prj_alpha"]'),
    );
    expect(calls.openProject).toEqual([["prj_alpha"]]);
  });

  it("renders the server issue on the login step", async () => {
    window.history.replaceState(null, "", "/#/welcome?pair=7K3F-9Q2M");
    const { container } = await render({
      issue: "配对码无效、已过期或已被使用。请在终端重新生成。",
    });
    await click(container.querySelector('[data-testid="connect-continue"]'));
    expect(container.textContent).toContain("配对码无效");
  });
});
