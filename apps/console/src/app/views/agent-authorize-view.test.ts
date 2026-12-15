// @vitest-environment happy-dom
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentAuthorizeContext,
  AgentAuthorizeContextResult,
  AgentAuthorizeGrantResult,
  AgentAuthorizePort,
  AgentAuthorizeRequest,
} from "../../contracts.js";
import { AgentAuthorizeView } from "./AgentAuthorizeView.js";
import {
  click,
  selectOption,
} from "../test-support.js";
import {
  createActions,
  createDisconnectedModel,
  flushMicrotasks,
} from "../../views/test-support.js";
import { mountReact } from "../test-support.js";

const REDIRECT = "http://127.0.0.1:51742/callback";
const CHALLENGE = "b".repeat(43);
const STATE = "state-abcdef0123";

function cliQuery(overrides: Record<string, string> = {}): string {
  const params = new URLSearchParams({
    client_id: "pm-cli",
    redirect_uri: REDIRECT,
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
    state: STATE,
    ...overrides,
  });
  return params.toString();
}

const CONTEXT: AgentAuthorizeContext = {
  userDisplayName: "lin",
  serverUrl: "http://127.0.0.1:3000",
  projects: [
    { id: "prj_1", name: "PM Platform", role: "owner" },
    { id: "prj_2", name: "Alpha", role: "contributor" },
  ],
  selectedProjectId: "prj_1",
  candidates: [
    { id: "agent_lead", displayName: "lead", projectRole: "agent", effectiveRole: "agent" },
    {
      id: "agent_impl",
      displayName: "flash-coder",
      projectRole: "agent",
      effectiveRole: "agent",
    },
  ],
  selectedAgentId: "agent_lead",
  canManageMemberships: true,
  label: "agent@workstation",
};

interface PortSpies {
  readonly port: AgentAuthorizePort;
  readonly loadContext: ReturnType<typeof vi.fn>;
  readonly authorize: ReturnType<typeof vi.fn>;
  readonly joinProject: ReturnType<typeof vi.fn>;
}

function port(overrides: Partial<AgentAuthorizePort> = {}): AgentAuthorizePort {
  return spies(overrides).port;
}

function spies(overrides: Partial<AgentAuthorizePort> = {}): PortSpies {
  const loadContext = vi.fn(
    (request: AgentAuthorizeRequest): Promise<AgentAuthorizeContextResult> =>
      request.clientId.length === 0
        ? Promise.resolve({ kind: "session-expired" })
        : Promise.resolve({ kind: "context", context: CONTEXT }),
  );
  const authorize = vi.fn(
    (input: {
      readonly request: AgentAuthorizeRequest;
      readonly projectId: string;
      readonly agentId: string;
    }): Promise<AgentAuthorizeGrantResult> =>
      input.agentId.length === 0
        ? Promise.resolve({ kind: "error", message: "缺少 Agent。" })
        : Promise.resolve({
            kind: "grant",
            grant: { code: "code-1", redirectUri: REDIRECT, expiresIn: 90 },
          }),
  );
  const joinProject = vi.fn(
    (input: {
      readonly projectId: string;
      readonly agentId: string;
    }): Promise<{ readonly ok: true }> =>
      input.projectId.length === 0
        ? Promise.reject(new Error("missing project"))
        : Promise.resolve({ ok: true }),
  );
  return {
    loadContext,
    authorize,
    joinProject,
    port: {
      loadContext: (request) =>
        overrides.loadContext === undefined
          ? loadContext(request)
          : overrides.loadContext(request),
      authorize: (input) =>
        overrides.authorize === undefined
          ? authorize(input)
          : overrides.authorize(input),
      joinProject: (input) =>
        overrides.joinProject === undefined
          ? joinProject(input)
          : overrides.joinProject(input),
    },
  };
}

interface Rendered {
  readonly container: HTMLElement;
  readonly calls: ReturnType<typeof createActions>["calls"];
  readonly unmount: () => Promise<void>;
}

async function render(
  query: string | null,
  transport: AgentAuthorizePort = port(),
): Promise<Rendered> {
  const recorder = createActions({ agentAuthorize: transport });
  const { container, unmount } = await mountReact(
    createElement(AgentAuthorizeView, {
      model: createDisconnectedModel(),
      actions: recorder.actions,
      query,
    }),
  );
  await flushMicrotasks();
  return { container, calls: recorder.calls, unmount };
}

function assignSpy(): ReturnType<typeof vi.fn> {
  const assign = vi.fn();
  Object.defineProperty(window, "location", {
    configurable: true,
    writable: true,
    value: { ...window.location, assign },
  });
  return assign;
}

beforeEach(() => {
  document.body.replaceChildren();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("AgentAuthorizeView", () => {
  it("explains an invalid link and never calls the server", async () => {
    const transport = spies();
    const { container, calls, unmount } = await render(
      cliQuery({ redirect_uri: "https://evil.example/callback" }),
      transport.port,
    );
    const error = container.querySelector('[data-testid="agent-authorize-error"]');
    expect(error?.textContent).toContain("redirect_uri 非法");
    expect(
      container.querySelector('[data-testid="agent-authorize-invalid"]'),
    ).not.toBeNull();
    expect(calls.loadAgentAuthorizeContext).toEqual([]);
    expect(transport.loadContext).not.toHaveBeenCalled();
    await unmount();
  });

  it("refuses a missing query without contacting the server", async () => {
    const transport = port();
    const { container, calls, unmount } = await render(null, transport);
    expect(
      container.querySelector('[data-testid="agent-authorize-error"]')?.textContent,
    ).toContain("缺少参数");
    expect(calls.loadAgentAuthorizeContext).toEqual([]);
    await unmount();
  });

  it("reads the context with the validated request once", async () => {
    const transport = port();
    const { container, calls, unmount } = await render(cliQuery(), transport);
    await flushMicrotasks();
    expect(calls.loadAgentAuthorizeContext).toHaveLength(1);
    expect(calls.loadAgentAuthorizeContext[0]?.[0]).toMatchObject({
      clientId: "pm-cli",
      redirectUri: REDIRECT,
      codeChallenge: CHALLENGE,
      state: STATE,
      projectId: null,
      agentId: null,
    });
    expect(
      container.querySelector('[data-testid="agent-authorize-panel"]'),
    ).not.toBeNull();
    // The requesting client, the callback and the service address are stated.
    const text = container.textContent ?? "";
    expect(text).toContain("pm-cli");
    expect(text).toContain(REDIRECT);
    expect(text).toContain("http://127.0.0.1:3000");
    await unmount();
  });

  it("shows every candidate agent with its effective role", async () => {
    const { container, unmount } = await render(cliQuery());
    const select = container.querySelector<HTMLSelectElement>(
      '[data-testid="agent-authorize-agent"]',
    );
    expect(select).not.toBeNull();
    const options = Array.from(select?.options ?? []).map((option) => ({
      value: option.value,
      label: option.textContent,
    }));
    expect(options).toEqual([
      { value: "agent_lead", label: "lead · agent" },
      { value: "agent_impl", label: "flash-coder · agent" },
    ]);
    expect(
      container.querySelector('[data-testid="agent-authorize-no-candidates"]'),
    ).toBeNull();
    await unmount();
  });

  it("does not render an agent that the server did not offer", async () => {
    const transport = port({
      loadContext: () =>
        Promise.resolve({
          kind: "context",
          context: {
            ...CONTEXT,
            candidates: [],
            selectedAgentId: "agent_other",
          },
        }),
    });
    const { container, unmount } = await render(cliQuery(), transport);
    expect(
      container.querySelector('[data-testid="agent-authorize-agent"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="agent-authorize-no-candidates"]'),
    ).not.toBeNull();
    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="agent-authorize-allow"]',
      )?.disabled,
    ).toBe(true);
    await unmount();
  });

  it("falls back to the login gate on a 401 from the context call", async () => {
    const transport = port({
      loadContext: () => Promise.resolve({ kind: "session-expired" }),
    });
    const { container, calls, unmount } = await render(cliQuery(), transport);
    expect(
      container.querySelector('[data-testid="agent-authorize-login"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="agent-authorize-login-required"]')
        ?.textContent,
    ).toContain("登录状态");
    // No authorization was attempted, and the CLI link is untouched.
    expect(calls.authorizeAgent).toEqual([]);
    await unmount();
  });

  it("resumes the same request after the user signs in", async () => {
    let authenticated = false;
    const loadContext = vi.fn(() =>
      Promise.resolve(
        authenticated
          ? ({ kind: "context", context: CONTEXT } as const)
          : ({ kind: "session-expired" } as const),
      ),
    );
    const transport = port({ loadContext });
    const { container, unmount } = await render(cliQuery(), transport);
    expect(
      container.querySelector('[data-testid="agent-authorize-login"]'),
    ).not.toBeNull();
    authenticated = true;
    await click(
      container.querySelector('[data-testid="agent-authorize-login-open"]'),
    );
    await flushMicrotasks();
    expect(loadContext).toHaveBeenCalledTimes(2);
    expect(
      container.querySelector('[data-testid="agent-authorize-panel"]'),
    ).not.toBeNull();
    await unmount();
  });

  it("navigates to the callback with the code and the state after 允许", async () => {
    const assign = assignSpy();
    const transport = port();
    const { container, calls, unmount } = await render(cliQuery(), transport);
    await click(container.querySelector('[data-testid="agent-authorize-allow"]'));
    await flushMicrotasks();
    expect(calls.authorizeAgent).toHaveLength(1);
    const sent = calls.authorizeAgent[0]?.[0];
    expect(sent?.projectId).toBe("prj_1");
    expect(sent?.agentId).toBe("agent_lead");
    expect(sent?.request.state).toBe(STATE);
    expect(sent?.request.redirectUri).toBe(REDIRECT);
    expect(assign).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith(
      `${REDIRECT}?code=code-1&state=${encodeURIComponent(STATE)}`,
    );
    await unmount();
  });

  it("sends the agent the user selected", async () => {
    const assign = assignSpy();
    const { container, calls, unmount } = await render(cliQuery());
    const select = container.querySelector<HTMLSelectElement>(
      '[data-testid="agent-authorize-agent"]',
    );
    if (select === null) {
      throw new Error("agent selector is missing");
    }
    await selectOption(select, "agent_impl");
    await click(container.querySelector('[data-testid="agent-authorize-allow"]'));
    await flushMicrotasks();
    expect(calls.authorizeAgent[0]?.[0].agentId).toBe("agent_impl");
    expect(assign).toHaveBeenCalledWith(
      `${REDIRECT}?code=code-1&state=${encodeURIComponent(STATE)}`,
    );
    await unmount();
  });

  it("navigates to access_denied on 拒绝 without requesting a code", async () => {
    const assign = assignSpy();
    const transport = spies();
    const { container, calls, unmount } = await render(cliQuery(), transport.port);
    await click(container.querySelector('[data-testid="agent-authorize-deny"]'));
    await flushMicrotasks();
    expect(calls.authorizeAgent).toEqual([]);
    expect(transport.authorize).not.toHaveBeenCalled();
    expect(assign).toHaveBeenCalledWith(
      `${REDIRECT}?error=access_denied&state=${encodeURIComponent(STATE)}`,
    );
    await unmount();
  });

  it("keeps the page and states the reason when the server refuses", async () => {
    const assign = assignSpy();
    const transport = port({
      authorize: () =>
        Promise.resolve({
          kind: "error",
          message: "当前账号在这样的项目里没有可用的下属 Agent",
        }),
    });
    const { container, unmount } = await render(cliQuery(), transport);
    await click(container.querySelector('[data-testid="agent-authorize-allow"]'));
    await flushMicrotasks();
    expect(assign).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="agent-authorize-action-error"]')
        ?.textContent,
    ).toContain("没有可用的下属 Agent");
    await unmount();
  });

  it("lists the projects and re-reads the context when the project changes", async () => {
    const loadContext = vi.fn(
      (request: Parameters<AgentAuthorizePort["loadContext"]>[0]) =>
        Promise.resolve({
          kind: "context",
          context: {
            ...CONTEXT,
            selectedProjectId: request.projectId ?? CONTEXT.selectedProjectId,
            candidates: [{ ...CONTEXT.candidates[1]! }],
          },
        }) as Promise<AgentAuthorizeContextResult>,
    );
    const { container, calls, unmount } = await render(
      cliQuery(),
      port({ loadContext }),
    );
    const project = container.querySelector<HTMLSelectElement>(
      '[data-testid="agent-authorize-project"]',
    );
    if (project === null) {
      throw new Error("project selector is missing");
    }
    expect(Array.from(project.options).map((option) => option.value)).toEqual([
      "prj_1",
      "prj_2",
    ]);
    await selectOption(project, "prj_2");
    await flushMicrotasks();
    expect(calls.loadAgentAuthorizeContext.at(-1)?.[0].projectId).toBe("prj_2");
    await unmount();
  });

  it("offers the membership shortcut when the server allows it", async () => {
    const transport = port({
      loadContext: () =>
        Promise.resolve({
          kind: "context",
          context: { ...CONTEXT, candidates: [], selectedAgentId: null },
        }),
    });
    const { container, unmount } = await render(cliQuery(), transport);
    const banner = container.querySelector(
      '[data-testid="agent-authorize-no-candidates-banner"]',
    );
    expect(banner?.textContent).toContain("加入");
    expect(banner?.textContent).toContain("代理");
    await unmount();
  });

  it("points a non-manager at the project administrator instead", async () => {
    const transport = port({
      loadContext: () =>
        Promise.resolve({
          kind: "context",
          context: {
            ...CONTEXT,
            candidates: [],
            canManageMemberships: false,
          },
        }),
    });
    const { container, unmount } = await render(cliQuery(), transport);
    const banner = container.querySelector(
      '[data-testid="agent-authorize-no-candidates-banner"]',
    );
    expect(banner?.textContent).toContain("项目管理员");
    expect(
      container.querySelector('[data-testid="agent-authorize-join"]'),
    ).toBeNull();
    await unmount();
  });

  it("states a readable error when the context cannot be read", async () => {
    const transport = port({
      loadContext: () =>
        Promise.resolve({ kind: "error", message: "服务端暂时无法完成授权" }),
    });
    const { container, unmount } = await render(cliQuery(), transport);
    expect(
      container.querySelector('[data-testid="agent-authorize-failed"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="agent-authorize-error"]')?.textContent,
    ).toContain("服务端暂时无法完成授权");
    // A refusal is still reachable: the CLI must never hang on a broken page.
    expect(
      container.querySelector('[data-testid="agent-authorize-deny"]'),
    ).not.toBeNull();
    await unmount();
  });
});
