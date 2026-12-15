// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SdkRequest, SdkResponse } from "@pm-platform/sdk";
import { createConsoleController, nativeFetchTransport } from "./controller.js";
import type { AgentAuthorizeRequest } from "../contracts.js";

const REDIRECT = "http://127.0.0.1:51742/callback";
const REQUEST: AgentAuthorizeRequest = {
  clientId: "pm-cli",
  redirectUri: REDIRECT,
  codeChallenge: "c".repeat(43),
  codeChallengeMethod: "S256",
  state: "state-0123456789",
  projectId: null,
  agentId: null,
  label: null,
};

function response(status: number, body: unknown): SdkResponse {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => null },
    text: () => Promise.resolve(JSON.stringify(body)),
  };
}

interface FetchCall {
  readonly request: SdkRequest;
}

function fakeFetch(reply: (request: SdkRequest) => SdkResponse): {
  readonly fetchImpl: (request: SdkRequest) => Promise<SdkResponse>;
  readonly calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  return {
    calls,
    fetchImpl: (request: SdkRequest) => {
      calls.push({ request });
      return Promise.resolve(reply(request));
    },
  };
}

beforeEach(() => {
  window.history.replaceState(null, "", "/");
});

afterEach(() => {
  window.history.replaceState(null, "", "/");
});

describe("controller agent authorization transport", () => {
  it("posts the context as a Console write and decodes the answer", async () => {
    const transport = fakeFetch(() =>
      response(200, {
        user: { id: "user_1", displayName: "lin" },
        serverUrl: "http://127.0.0.1:3000",
        projects: [{ id: "prj_1", name: "PM Platform", role: "owner" }],
        selectedProjectId: "prj_1",
        candidates: [
          {
            id: "agent_lead",
            displayName: "lead",
            projectRole: "agent",
            effectiveRole: "agent",
          },
        ],
        selectedAgentId: "agent_lead",
        canManageMemberships: true,
        label: "workstation",
      }),
    );
    const controller = createConsoleController({
      apiBaseUrl: "http://127.0.0.1:3000",
      fetchImpl: transport.fetchImpl,
    });
    const result = await controller.actions.loadAgentAuthorizeContext(REQUEST);
    expect(result.kind).toBe("context");
    if (result.kind === "context") {
      expect(result.context.candidates.map((entry) => entry.displayName)).toEqual([
        "lead",
      ]);
    }
    const call = transport.calls[0]?.request;
    expect(call?.method).toBe("POST");
    expect(call?.url).toBe(
      "http://127.0.0.1:3000/v1/agent-authorizations/context",
    );
    // account authentication CSRF gate plus the same-origin cookie session.
    expect(call?.headers["X-PM-Console"]).toBe("1");
    expect(call?.headers["Content-Type"]).toBe("application/json");
    expect(call?.credentials).toBe("same-origin");
    expect(call?.redirect).toBe("error");
    expect(call?.headers["Authorization"]).toBeUndefined();
    expect(JSON.parse(call?.body ?? "{}")).toEqual({
      clientId: "pm-cli",
      redirectUri: REDIRECT,
      codeChallenge: REQUEST.codeChallenge,
      codeChallengeMethod: "S256",
    });
    controller.destroy();
  });

  it("reports an expired session on a 401 instead of a permission error", async () => {
    const transport = fakeFetch(() =>
      response(401, {
        error: {
          code: "UNAUTHENTICATED",
          message: "unauthenticated",
          requestId: "req_1",
          retryable: false,
        },
      }),
    );
    const controller = createConsoleController({
      apiBaseUrl: "http://127.0.0.1:3000",
      fetchImpl: transport.fetchImpl,
    });
    const result = await controller.actions.loadAgentAuthorizeContext(REQUEST);
    expect(result.kind).toBe("session-expired");
    controller.destroy();
  });

  it("maps a rejected authorization request to a readable sentence", async () => {
    const transport = fakeFetch(() =>
      response(400, {
        error: {
          code: "INVALID_AGENT_AUTHORIZATION_REQUEST",
          message: "raw server detail",
          retryable: false,
        },
      }),
    );
    const controller = createConsoleController({
      apiBaseUrl: "http://127.0.0.1:3000",
      fetchImpl: transport.fetchImpl,
    });
    const result = await controller.actions.loadAgentAuthorizeContext(REQUEST);
    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toContain("下属 Agent");
    }
    controller.destroy();
  });

  it("mints the code with the confirmed project and agent", async () => {
    const transport = fakeFetch(() =>
      response(200, {
        code: "d".repeat(43),
        redirectUri: REDIRECT,
        expiresIn: 90,
      }),
    );
    const controller = createConsoleController({
      apiBaseUrl: "http://127.0.0.1:3000",
      fetchImpl: transport.fetchImpl,
    });
    const result = await controller.actions.authorizeAgent({
      request: REQUEST,
      projectId: "prj_1",
      agentId: "agent_lead",
    });
    expect(result).toEqual({
      kind: "grant",
      grant: { code: "d".repeat(43), redirectUri: REDIRECT, expiresIn: 90 },
    });
    const call = transport.calls[0]?.request;
    expect(call?.url).toBe("http://127.0.0.1:3000/v1/agent-authorizations");
    expect(call?.headers["X-PM-Console"]).toBe("1");
    expect(JSON.parse(call?.body ?? "{}")).toMatchObject({
      projectId: "prj_1",
      agentId: "agent_lead",
    });
    controller.destroy();
  });

  it("never treats an unparsable grant as a success", async () => {
    const transport = fakeFetch(() => ({
      status: 200,
      ok: true,
      headers: { get: () => null },
      text: () => Promise.resolve("<html>proxy</html>"),
    }));
    const controller = createConsoleController({
      apiBaseUrl: "http://127.0.0.1:3000",
      fetchImpl: transport.fetchImpl,
    });
    const result = await controller.actions.authorizeAgent({
      request: REQUEST,
      projectId: "prj_1",
      agentId: "agent_lead",
    });
    expect(result.kind).toBe("error");
    controller.destroy();
  });

  it("reports an unreachable service without inventing a session", async () => {
    const controller = createConsoleController({
      apiBaseUrl: "http://127.0.0.1:3000",
      fetchImpl: () => Promise.reject(new Error("ECONNREFUSED")),
    });
    const result = await controller.actions.loadAgentAuthorizeContext(REQUEST);
    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toContain("无法连接");
    }
    controller.destroy();
  });

  it("keeps a deep-linked project visible in the selector", async () => {
    const transport = fakeFetch(() =>
      response(200, {
        user: { id: "user_1", displayName: "lin" },
        serverUrl: "http://127.0.0.1:3000",
        projects: [{ id: "prj_1", name: "PM Platform", role: "owner" }],
        selectedProjectId: "prj_1",
        candidates: [],
        canManageMemberships: false,
      }),
    );
    const controller = createConsoleController({
      apiBaseUrl: "http://127.0.0.1:3000",
      fetchImpl: transport.fetchImpl,
    });
    const result = await controller.actions.loadAgentAuthorizeContext({
      ...REQUEST,
      projectId: "prj_missing",
    });
    expect(result.kind).toBe("context");
    if (result.kind === "context") {
      expect(result.context.projects[0]?.id).toBe("prj_missing");
    }
    controller.destroy();
  });
});

const CONTEXT_BODY = {
  user: { id: "user_1", displayName: "lin" },
  serverUrl: "http://127.0.0.1:3000",
  projects: [],
  candidates: [],
  selectedProjectId: null,
  selectedAgentId: null,
  canManageMemberships: false,
  label: null,
};

describe("controller native fetch transport", () => {
  it("turns the SDK request into fetch(url, init)", async () => {
    const calls: { input: string; init: RequestInit }[] = [];
    const adapter = nativeFetchTransport((input, init) => {
      calls.push({ input, init });
      return Promise.resolve(new Response("{}", { status: 200 }));
    });
    const sdkResponse = await adapter({
      method: "POST",
      url: "http://127.0.0.1:3000/v1/agent-authorizations/context",
      headers: { "X-PM-Console": "1", "Content-Type": "application/json" },
      body: "{\"clientId\":\"pm-cli\"}",
      credentials: "same-origin",
      redirect: "error",
    });
    expect(sdkResponse.status).toBe(200);
    expect(calls).toHaveLength(1);
    const call = calls[0];
    // The regression: fetch must receive a URL string, never the SDK object
    // (which browsers stringify to "[object Object]").
    expect(typeof call?.input).toBe("string");
    expect(call?.input).toBe(
      "http://127.0.0.1:3000/v1/agent-authorizations/context",
    );
    expect(call?.init.method).toBe("POST");
    expect(call?.init.body).toBe("{\"clientId\":\"pm-cli\"}");
    expect(call?.init.credentials).toBe("same-origin");
    expect(call?.init.redirect).toBe("error");
    expect(call?.init.headers).toEqual({
      "X-PM-Console": "1",
      "Content-Type": "application/json",
    });
  });

  it("posts through the page fetch with a URL string when no transport is injected", async () => {
    const seen: unknown[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = ((input: string, init?: RequestInit) => {
      seen.push(input);
      expect(typeof input).toBe("string");
      void init;
      return Promise.resolve(
        new Response(JSON.stringify(CONTEXT_BODY), { status: 200 }),
      );
    }) as typeof fetch;
    try {
      const controller = createConsoleController({
        apiBaseUrl: "http://127.0.0.1:3000",
      });
      const result = await controller.actions.loadAgentAuthorizeContext(REQUEST);
      expect(result.kind).toBe("context");
      controller.destroy();
    } finally {
      globalThis.fetch = original;
    }
    expect(seen).toContain(
      "http://127.0.0.1:3000/v1/agent-authorizations/context",
    );
    expect(seen.every((input) => typeof input === "string")).toBe(true);
  });
});
