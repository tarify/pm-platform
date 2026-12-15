// @vitest-environment happy-dom
import { act, createElement } from "react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { click, mountReact, type, type MountedReact } from "../test-support.js";
import {
  createActions,
  createReadyModel,
  SAMPLE_AGENTS,
  SAMPLE_AGENT_APPLICATIONS,
  SAMPLE_USER_CREDENTIALS,
} from "../../views/test-support.js";
import { AgentsView } from "./AgentsView.js";
import { resetViewState } from "./view-state.js";

const mounted: MountedReact[] = [];

async function mount(node: ReactNode): Promise<MountedReact> {
  const instance = await mountReact(node);
  mounted.push(instance);
  return instance;
}

beforeEach(() => {
  resetViewState();
  document.body.replaceChildren();
});

afterEach(async () => {
  for (const instance of mounted.splice(0)) {
    await instance.unmount();
  }
  document.body.replaceChildren();
  Reflect.deleteProperty(navigator, "clipboard");
});

function readyAgentModel(overrides: Parameters<typeof createReadyModel>[0] = {}) {
  return createReadyModel({
    routeSection: "agents",
    agents: { records: SAMPLE_AGENTS, status: "ready" },
    ...overrides,
  });
}

describe("agents view", () => {
  it("loads the roster and renders one labelled row per agent", async () => {
    const { actions, calls } = createActions();
    const { container } = await mount(
      createElement(AgentsView, { model: readyAgentModel(), actions }),
    );

    expect(calls.loadAgents).toEqual([1]);
    expect(container.querySelector("table caption")?.textContent).toBe(
      "我的 Agent",
    );
    expect(
      [...container.querySelectorAll("th[scope=col]")].map((header) =>
        header.textContent?.trim(),
      ),
    ).toEqual(["显示名", "Agent 标识", "创建时间", "凭据状态", "操作"]);

    const rows = container.querySelectorAll<HTMLTableRowElement>("tr[data-agent-id]");
    expect(rows).toHaveLength(SAMPLE_AGENTS.length);
    for (const cell of container.querySelectorAll<HTMLTableCellElement>("td")) {
      expect(cell.getAttribute("data-label")).not.toBe("");
    }
    expect(
      rows[0]?.querySelector('[data-testid="agent-issue-agent_sample01"]')
        ?.textContent,
    ).toBe("轮换凭据");
    expect(
      rows[1]?.querySelector('[data-testid="agent-issue-agent_dsh02"]')
        ?.textContent,
    ).toBe("签发凭据");
  });

  it("creates an agent from the drawer with a trimmed name", async () => {
    const { actions, calls } = createActions();
    const { container } = await mount(
      createElement(AgentsView, { model: readyAgentModel(), actions }),
    );

    await click(container.querySelector('[data-testid="agents-create-open"]'));
    const field = container.querySelector<HTMLInputElement>(
      '[data-testid="agents-create-name"]',
    );
    await type(field as HTMLInputElement, "  新代理  ");
    await click(container.querySelector('[data-testid="agents-create-submit"]'));

    expect(calls.createAgent).toEqual([["新代理"]]);
  });

  it("keeps an empty display name local and sends nothing", async () => {
    const { actions, calls } = createActions();
    const { container } = await mount(
      createElement(AgentsView, { model: readyAgentModel(), actions }),
    );

    await click(container.querySelector('[data-testid="agents-create-open"]'));
    await click(container.querySelector('[data-testid="agents-create-submit"]'));

    expect(calls.createAgent).toHaveLength(0);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "请填写显示名",
    );
  });

  it("issues or rotates a credential from the row action", async () => {
    const { actions, calls } = createActions();
    const { container } = await mount(
      createElement(AgentsView, { model: readyAgentModel(), actions }),
    );

    await click(container.querySelector('[data-testid="agent-issue-agent_sample01"]'));
    expect(calls.issueAgentCredential).toEqual([["agent_sample01"]]);
  });

  it("revokes a credential only after confirmation", async () => {
    const { actions, calls } = createActions();
    const { container } = await mount(
      createElement(AgentsView, { model: readyAgentModel(), actions }),
    );

    await click(container.querySelector('[data-testid="agent-revoke-agt-cred-2"]'));
    expect(container.querySelector('[data-testid="agent-credential-revoke"]')).not.toBeNull();
    expect(calls.revokeAgentCredential).toHaveLength(0);

    await click(
      container.querySelector('[data-testid="agent-credential-revoke-confirm"]'),
    );
    expect(calls.revokeAgentCredential).toEqual([["agent_sample01", "agt-cred-2"]]);
  });

  it("shows the one-time token and copies token or env snippet", async () => {
    const written: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: (text: string) => {
          written.push(text);
          return Promise.resolve();
        },
      },
    });
    const { actions, calls } = createActions();
    const token = "agt-cred-9_secret";
    const model = readyAgentModel({
      issuedCredential: {
        agentId: "agent_sample01",
        agentName: "我的 Agent",
        token,
        expiresAt: "2027-03-01T00:00:00.000Z",
        rotated: false,
      },
    });
    const { container } = await mount(
      createElement(AgentsView, { model, actions }),
    );

    const dialog = container.querySelector('[data-testid="agent-credential-issued"]');
    expect(dialog).not.toBeNull();
    expect(
      dialog?.querySelector('[data-testid="agent-credential-token"]')?.textContent,
    ).toBe(token);
    expect(
      dialog?.querySelector('[data-testid="agent-credential-env"]')?.textContent,
    ).toContain(`PM_AGENT_TOKEN=${token}`);

    await click(container.querySelector('[data-testid="agent-credential-copy"]'));
    expect(written).toEqual([token]);
    await click(container.querySelector('[data-testid="agent-env-copy"]'));
    expect(written[1]).toContain(`PM_AGENT_TOKEN=${token}`);
    expect(written[1]).toContain("PM_SERVER_URL=");

    await click(container.querySelector('[data-testid="agent-credential-done"]'));
    expect(calls.dismissIssuedCredential).toEqual([1]);
  });

  it("does not claim success when clipboard writes fail", async () => {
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
    const { actions } = createActions();
    const { container } = await mount(
      createElement(AgentsView, {
        model: readyAgentModel({
          agents: { records: [], status: "ready" },
          issuedCredential: {
            agentId: "agent_fixture01",
            agentName: "CI 代理",
            token: "agt-once_plaintext",
            expiresAt: "2027-01-01T00:00:00.000Z",
            rotated: false,
          },
        }),
        actions,
      }),
    );
    const copyButton = container.querySelector('[data-testid="agent-credential-copy"]');
    await click(copyButton);
    await act(async () => {
      await Promise.resolve();
    });
    expect(copyButton?.textContent).not.toContain("已复制凭据");
    const alert = container.querySelector('[data-testid="agent-credential-copy-error"]');
    expect(alert?.getAttribute("role")).toBe("alert");
    expect(alert?.textContent).toContain("复制失败");
  });

  it("expands the credential history with per-credential revoke", async () => {
    const { actions } = createActions();
    const { container } = await mount(
      createElement(AgentsView, { model: readyAgentModel(), actions }),
    );

    await click(container.querySelector('[data-testid="agent-toggle-agent_sample01"]'));
    const history = container.querySelector(
      '[data-testid="agent-credentials-agent_sample01"]',
    );
    expect(history?.textContent).toContain("agt-cred-1");
    expect(history?.textContent).toContain("agt-cred-2");
    expect(
      history?.querySelector('[data-testid="agent-credential-revoke-agt-cred-1"]'),
    ).toBeNull();
  });

  it("states forbidden and failed rosters instead of an empty list", async () => {
    const { actions, calls } = createActions();
    const forbidden = await mount(
      createElement(AgentsView, {
        model: createReadyModel({
          routeSection: "agents",
          agents: { records: [], status: "forbidden" },
        }),
        actions,
      }),
    );
    expect(
      forbidden.container.querySelector('[data-testid="agents-forbidden"]'),
    ).not.toBeNull();

    const failed = await mount(
      createElement(AgentsView, {
        model: createReadyModel({
          routeSection: "agents",
          agents: { records: [], status: "failed" },
        }),
        actions,
      }),
    );
    await click(failed.container.querySelector('[data-testid="agents-retry"]'));
    // One load per mount plus the explicit retry.
    expect(calls.loadAgents).toHaveLength(3);
  });

  it("marks frozen agents and freezes or unfreezes from the row action", async () => {
    const { actions, calls } = createActions();
    const frozenAt = "2026-12-01T00:00:00.000Z";
    const records = SAMPLE_AGENTS.map((entry, index) =>
      index === 0 ? { ...entry, frozenAt } : entry,
    );
    const { container } = await mount(
      createElement(AgentsView, {
        model: readyAgentModel({ agents: { records, status: "ready" } }),
        actions,
      }),
    );

    const frozenRow = container.querySelector("tr[data-agent-id=agent_sample01]");
    expect(frozenRow?.textContent).toContain("已冻结");
    expect(frozenRow?.textContent).toContain("冻结于");

    await click(
      container.querySelector('[data-testid="agent-unfreeze-agent_sample01"]'),
    );
    expect(calls.setAgentFrozen).toEqual([["agent_sample01", false]]);

    await click(
      container.querySelector('[data-testid="agent-freeze-agent_dsh02"]'),
    );
    expect(calls.setAgentFrozen).toEqual([
      ["agent_sample01", false],
      ["agent_dsh02", true],
    ]);
  });

  it("loads and renders the caller's user credentials", async () => {
    const { actions, calls } = createActions();
    const { container } = await mount(
      createElement(AgentsView, {
        model: readyAgentModel({
          userCredentials: { records: SAMPLE_USER_CREDENTIALS, status: "ready" },
        }),
        actions,
      }),
    );

    expect(calls.loadUserCredentials).toEqual([1]);
    const table = container.querySelector(
      '[data-testid="user-credentials-table"]',
    );
    expect(
      [...(table?.querySelectorAll("th[scope=col]") ?? [])].map((header) =>
        header.textContent?.trim(),
      ),
    ).toEqual(["设备标签", "状态", "创建时间", "最近使用", "操作"]);
    expect(table?.textContent).toContain("公司笔记本");
    expect(
      table?.querySelector('[data-testid="user-credential-rotate-ucr_laptop01"]'),
    ).not.toBeNull();
    expect(
      table?.querySelector('[data-testid="user-credential-rotate-ucr_old02"]'),
    ).toBeNull();

    await click(
      container.querySelector('[data-testid="user-credential-rotate-ucr_laptop01"]'),
    );
    expect(calls.rotateUserCredential).toEqual([["ucr_laptop01", undefined]]);

    await click(
      container.querySelector('[data-testid="user-credential-revoke-ucr_laptop01"]'),
    );
    expect(container.querySelector('[data-testid="user-credential-revoke"]')).not.toBeNull();
    expect(calls.revokeUserCredential).toHaveLength(0);
    await click(
      container.querySelector('[data-testid="user-credential-revoke-confirm"]'),
    );
    expect(calls.revokeUserCredential).toEqual([["ucr_laptop01"]]);
  });

  it("issues a user credential from the drawer with a trimmed label", async () => {
    const { actions, calls } = createActions();
    const { container } = await mount(
      createElement(AgentsView, {
        model: readyAgentModel({
          userCredentials: { records: SAMPLE_USER_CREDENTIALS, status: "ready" },
        }),
        actions,
      }),
    );

    await click(
      container.querySelector('[data-testid="user-credentials-issue-open"]'),
    );
    await type(
      container.querySelector('[data-testid="user-credential-label"]') as HTMLInputElement,
      "  公司笔记本  ",
    );
    await click(
      container.querySelector('[data-testid="user-credential-issue-submit"]'),
    );
    expect(calls.issueUserCredential).toEqual([["公司笔记本"]]);
  });

  it("keeps an empty device label local and sends nothing", async () => {
    const { actions, calls } = createActions();
    const { container } = await mount(
      createElement(AgentsView, {
        model: readyAgentModel({
          userCredentials: { records: SAMPLE_USER_CREDENTIALS, status: "ready" },
        }),
        actions,
      }),
    );

    await click(
      container.querySelector('[data-testid="user-credentials-issue-open"]'),
    );
    await click(
      container.querySelector('[data-testid="user-credential-issue-submit"]'),
    );
    expect(calls.issueUserCredential).toHaveLength(0);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "请填写设备标签",
    );
  });

  it("shows the one-time user token with the PM_USER_TOKEN env snippet", async () => {
    const written: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: (text: string) => {
          written.push(text);
          return Promise.resolve();
        },
      },
    });
    const { actions, calls } = createActions();
    const token = "uat-ucr_1_secret";
    const { container } = await mount(
      createElement(AgentsView, {
        model: readyAgentModel({
          issuedUserCredential: {
            credentialId: "ucr_1",
            label: "公司笔记本",
            token,
            expiresAt: "2027-03-01T00:00:00.000Z",
            rotated: false,
          },
        }),
        actions,
      }),
    );

    const dialog = container.querySelector(
      '[data-testid="user-credential-issued"]',
    );
    expect(dialog).not.toBeNull();
    expect(
      dialog?.querySelector('[data-testid="user-credential-token"]')?.textContent,
    ).toBe(token);
    const env = dialog?.querySelector('[data-testid="user-credential-env"]');
    expect(env?.textContent).toContain(`PM_USER_TOKEN=${token}`);
    expect(env?.textContent).toContain("PM_AGENT_ID=");

    await click(container.querySelector('[data-testid="user-credential-copy"]'));
    expect(written).toEqual([token]);
    await click(
      container.querySelector('[data-testid="user-credential-env-copy"]'),
    );
    expect(written[1]).toContain(`PM_USER_TOKEN=${token}`);
    expect(written[1]).toContain("PM_AGENT_ID=");

    await click(container.querySelector('[data-testid="user-credential-done"]'));
    expect(calls.dismissIssuedUserCredential).toEqual([1]);
  });

  it("states forbidden and failed user credential lists", async () => {
    const { actions, calls } = createActions();
    const forbidden = await mount(
      createElement(AgentsView, {
        model: readyAgentModel({
          userCredentials: { records: [], status: "forbidden" },
        }),
        actions,
      }),
    );
    expect(
      forbidden.container.querySelector(
        '[data-testid="user-credentials-forbidden"]',
      ),
    ).not.toBeNull();

    const failed = await mount(
      createElement(AgentsView, {
        model: readyAgentModel({
          userCredentials: { records: [], status: "failed" },
        }),
        actions,
      }),
    );
    await click(
      failed.container.querySelector('[data-testid="user-credentials-retry"]'),
    );
    expect(calls.loadUserCredentials).toEqual([1, 1, 1]);
  });

  it("hides tenant governance from non-admins", async () => {
    const { actions, calls } = createActions();
    const { container } = await mount(
      createElement(AgentsView, { model: readyAgentModel(), actions }),
    );

    expect(
      container.querySelector('[data-testid="agent-governance-section"]'),
    ).toBeNull();
    expect(calls.loadAgentGovernance).toHaveLength(0);
  });

  it("lets a tenant admin switch the policy and decide applications", async () => {
    const { actions, calls } = createActions();
    const { container } = await mount(
      createElement(AgentsView, {
        model: readyAgentModel({
          tenantAdmin: "granted",
          agentGovernance: {
            policy: "review",
            applications: SAMPLE_AGENT_APPLICATIONS,
            status: "ready",
          },
        }),
        actions,
      }),
    );

    expect(calls.loadAgentGovernance).toEqual([1]);
    const section = container.querySelector(
      '[data-testid="agent-governance-section"]',
    );
    expect(section).not.toBeNull();
    expect(
      section?.querySelector('[data-testid="agent-policy-review"]')?.hasAttribute(
        "disabled",
      ),
    ).toBe(true);

    await click(
      section?.querySelector('[data-testid="agent-policy-auto"]') ?? null,
    );
    expect(calls.updateAgentPolicy).toEqual([["auto"]]);

    const table = section?.querySelector(
      '[data-testid="agent-applications-table"]',
    );
    expect(table?.textContent).toContain("CI 审查代理");
    await click(
      table?.querySelector(
        '[data-testid="agent-application-approve-app_fixture01"]',
      ) ?? null,
    );
    expect(calls.decideAgentApplication).toEqual([["app_fixture01", "approve"]]);
    await click(
      table?.querySelector(
        '[data-testid="agent-application-reject-app_fixture01"]',
      ) ?? null,
    );
    expect(calls.decideAgentApplication).toEqual([
      ["app_fixture01", "approve"],
      ["app_fixture01", "reject"],
    ]);
  });

  it("states a forbidden governance endpoint in place", async () => {
    const { actions } = createActions();
    const { container } = await mount(
      createElement(AgentsView, {
        model: readyAgentModel({
          tenantAdmin: "granted",
          agentGovernance: {
            policy: null,
            applications: [],
            status: "forbidden",
          },
        }),
        actions,
      }),
    );
    expect(
      container.querySelector('[data-testid="agent-governance-forbidden"]'),
    ).not.toBeNull();
  });
});

describe("签发对话框（B042/I138）", () => {
  function stubClipboard(): { writeText: ReturnType<typeof vi.fn> } {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    return { writeText };
  }

  it("agt- 凭据只显示一次，并给出可直接落盘的本机凭据文件内容", async () => {
    const clipboard = stubClipboard();
    const { actions, calls } = createActions();
    const { container } = await mount(
      createElement(AgentsView, {
        model: readyAgentModel({
          agents: { records: [], status: "ready" },
          issuedCredential: {
            agentId: "agent_fixture01",
            agentName: "CI 代理",
            token: "agt-once_plaintext",
            expiresAt: "2027-01-01T00:00:00.000Z",
            rotated: false,
          },
        }),
        actions,
      }),
    );

    expect(
      container.querySelector('[data-testid="agent-credential-token"]')
        ?.textContent,
    ).toContain("agt-once_plaintext");
    const profile = container.querySelector(
      '[data-testid="agent-credential-profile"]',
    );
    expect(profile?.textContent).toContain('"version": 2');
    expect(profile?.textContent).toContain("agt-once_plaintext");
    expect(profile?.textContent).toContain("http://127.0.0.1:3000");
    // 自动化凭据不需要声明 agentId。
    expect(profile?.textContent).toContain('"agentId": null');
    expect(container.textContent).toContain("credentials.json");

    await click(
      container.querySelector('[data-testid="agent-credential-file-copy"]'),
    );
    expect(clipboard.writeText).toHaveBeenCalledWith(profile?.textContent);

    // 完成即丢弃：controller 清除内存明文（stub 只记录调用，模型不回流）。
    await click(container.querySelector('[data-testid="agent-credential-done"]'));
    expect(calls.dismissIssuedCredential).toEqual([1]);
  });

  it("uat- 凭据的本机配置要求声明 agentId，并提示占位符替换方式", async () => {
    const { actions, calls } = createActions();
    const { container } = await mount(
      createElement(AgentsView, {
        model: readyAgentModel({
          agents: { records: [], status: "ready" },
          issuedUserCredential: {
            credentialId: "ucr_fixture01",
            label: "公司笔记本",
            token: "uat-once_plaintext",
            expiresAt: "2027-01-01T00:00:00.000Z",
            rotated: false,
          },
        }),
        actions,
      }),
    );

    const profile = container.querySelector(
      '[data-testid="user-credential-profile"]',
    );
    expect(profile?.textContent).toContain("uat-once_plaintext");
    expect(profile?.textContent).toContain("<在此填写要声明的 agentId>");
    expect(container.textContent).toContain("必须声明 agentId");
    expect(
      container.querySelector('[data-testid="user-credential-file-copy"]'),
    ).not.toBeNull();

    // 完成即丢弃：controller 清除内存明文（stub 只记录调用，模型不回流）。
    await click(container.querySelector('[data-testid="user-credential-done"]'));
    expect(calls.dismissIssuedUserCredential).toEqual([1]);
  });
});
