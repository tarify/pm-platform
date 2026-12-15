import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { callPmTool, PmToolCallError } from "./call.js";
import { McpHostError } from "./host-protocol.js";

const AGENT_TOKEN = `agt-agent-one_${"b".repeat(40)}`;
const USER_TOKEN = `uat-user-one_${"c".repeat(40)}`;
const SERVER_URL = "http://127.0.0.1:4100";
const CONFIG_FILE = "C:/pm/agent.json";
const TEST_HOME = "C:/pm/test-home";
const TEST_CREDENTIALS_FILE = join(TEST_HOME, ".pm-platform", "credentials.json");

function missingFile(): never {
  const error = new Error("missing") as NodeJS.ErrnoException;
  error.code = "ENOENT";
  throw error;
}

/** A readFile seam that reports the credentials file as absent. */
function noCredentialFile(path: string): string {
  expect(path).toBe(TEST_CREDENTIALS_FILE);
  return missingFile();
}

function userConfig(): string {
  return JSON.stringify({ agentId: "agent-one" });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface Recorded {
  readonly url: string;
  readonly authorization: string | undefined;
  readonly agentId: string | undefined;
  readonly protocol: string | undefined;
  readonly body: Record<string, unknown>;
}

function recorder(
  respond: () => Response | Promise<Response>,
): { readonly fetchImplementation: typeof fetch; readonly requests: Recorded[] } {
  const requests: Recorded[] = [];
  const fetchImplementation: typeof fetch = (input, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const raw = init?.body;
    const text =
      typeof raw === "string" ? raw : Buffer.from(raw as Uint8Array).toString("utf8");
    requests.push({
      url:
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
      authorization: headers["authorization"],
      agentId: headers["X-PM-Agent-Id"],
      protocol: headers["MCP-Protocol-Version"],
      body: JSON.parse(text) as Record<string, unknown>,
    });
    return Promise.resolve(respond());
  };
  return { fetchImplementation, requests };
}

const SUCCESS_BODY = {
  jsonrpc: "2.0",
  id: 1,
  result: {
    content: [{ type: "text", text: JSON.stringify({ id: "prj_one" }) }],
    structuredContent: { id: "prj_one" },
  },
};

describe("callPmTool", () => {
  it("forwards one tools/call with the agent credential and no project rewriting", async () => {
    const { fetchImplementation, requests } = recorder(() =>
      jsonResponse(SUCCESS_BODY),
    );
    const result = await callPmTool(
      "pm_get_project",
      { projectId: "prj_one" },
      {
        env: { PM_SERVER_URL: SERVER_URL, PM_AGENT_TOKEN: AGENT_TOKEN },
        readFile: noCredentialFile,
        homeDir: TEST_HOME,
        fetchImplementation,
      },
    );

    expect(result.structuredContent).toEqual({ id: "prj_one" });
    expect(result.content).toHaveLength(1);
    expect(requests).toHaveLength(1);
    const request = requests[0];
    expect(request?.url).toBe(`${SERVER_URL}/mcp`);
    expect(request?.authorization).toBe(`Bearer ${AGENT_TOKEN}`);
    expect(request?.agentId).toBeUndefined();
    expect(request?.protocol).toBe("2025-06-18");
    expect(request?.body).toMatchObject({
      method: "tools/call",
      params: { name: "pm_get_project", arguments: { projectId: "prj_one" } },
    });
  });

  it("declares the configured agent for a user credential and re-reads it per call", async () => {
    const { fetchImplementation, requests } = recorder(() =>
      jsonResponse(SUCCESS_BODY),
    );
    const options = {
      env: {
        PM_SERVER_URL: SERVER_URL,
        PM_USER_TOKEN: USER_TOKEN,
        PM_AGENT_CONFIG_FILE: CONFIG_FILE,
      },
      readFile: (path: string) =>
        path === CONFIG_FILE ? userConfig() : noCredentialFile(path),
      homeDir: TEST_HOME,
      fetchImplementation,
    };

    await callPmTool("pm_get_project", { projectId: "prj_one" }, options);
    await callPmTool("pm_get_project", { projectId: "prj_one" }, options);

    expect(requests.map((request) => request.agentId)).toEqual([
      "agent-one",
      "agent-one",
    ]);
    expect(requests[0]?.authorization).toBe(`Bearer ${USER_TOKEN}`);
  });

  it("lets a host declare the agent resolved for this call's project", async () => {
    const { fetchImplementation, requests } = recorder(() =>
      jsonResponse(SUCCESS_BODY),
    );
    const options = {
      env: {
        PM_SERVER_URL: SERVER_URL,
        PM_USER_TOKEN: USER_TOKEN,
        PM_AGENT_CONFIG_FILE: CONFIG_FILE,
      },
      readFile: (path: string) =>
        path === CONFIG_FILE ? userConfig() : noCredentialFile(path),
      homeDir: TEST_HOME,
      fetchImplementation,
    };

    await callPmTool("pm_get_project", { projectId: "prj_one" }, {
      ...options,
      agentId: "agent_flash",
    });
    await callPmTool("pm_get_project", { projectId: "prj_two" }, {
      ...options,
      agentId: null,
    });
    await callPmTool("pm_get_project", { projectId: "prj_three" }, options);

    expect(requests.map((request) => request.agentId)).toEqual([
      "agent_flash",
      "agent-one",
      "agent-one",
    ]);
  });

  it("rejects a malformed per-call agent before any request", async () => {
    const { fetchImplementation, requests } = recorder(() =>
      jsonResponse(SUCCESS_BODY),
    );
    const failure = await callPmTool("pm_get_project", { projectId: "prj_one" }, {
      env: {
        PM_SERVER_URL: SERVER_URL,
        PM_USER_TOKEN: USER_TOKEN,
        PM_AGENT_CONFIG_FILE: CONFIG_FILE,
      },
      readFile: (path: string) =>
        path === CONFIG_FILE ? userConfig() : noCredentialFile(path),
      homeDir: TEST_HOME,
      fetchImplementation,
      agentId: "agent with space",
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(McpHostError);
    expect((failure as McpHostError).reason).toBe("AGENT_CONNECTION_INVALID");
    expect(requests).toHaveLength(0);
  });

  it("ignores a per-call agent on the agent-credential track", async () => {
    const { fetchImplementation, requests } = recorder(() =>
      jsonResponse(SUCCESS_BODY),
    );
    await callPmTool("pm_get_project", { projectId: "prj_one" }, {
      env: { PM_SERVER_URL: SERVER_URL, PM_AGENT_TOKEN: AGENT_TOKEN },
      readFile: noCredentialFile,
      homeDir: TEST_HOME,
      fetchImplementation,
      agentId: "agent_flash",
    });
    expect(requests[0]?.agentId).toBeUndefined();
    expect(requests[0]?.authorization).toBe(`Bearer ${AGENT_TOKEN}`);
  });

  it("surfaces a PM business error with its code and safe data", async () => {
    const { fetchImplementation } = recorder(() =>
      jsonResponse({
        jsonrpc: "2.0",
        id: 1,
        error: {
          code: -32602,
          message: "Project id is invalid.",
          data: { reason: "INVALID_PROJECT_ID" },
        },
      }),
    );

    const failure = await callPmTool(
      "pm_get_project",
      { projectId: "prj_one" },
      {
        env: { PM_SERVER_URL: SERVER_URL, PM_AGENT_TOKEN: AGENT_TOKEN },
        readFile: noCredentialFile,
        homeDir: TEST_HOME,
        fetchImplementation,
      },
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(PmToolCallError);
    expect((failure as PmToolCallError).code).toBe(-32602);
    expect((failure as PmToolCallError).data).toEqual({
      reason: "INVALID_PROJECT_ID",
    });
  });

  it("maps a rejected credential onto the safe host reason without leaking the token", async () => {
    const { fetchImplementation } = recorder(() => jsonResponse({}, 401));

    const failure = await callPmTool(
      "pm_get_project",
      { projectId: "prj_one" },
      {
        env: { PM_SERVER_URL: SERVER_URL, PM_AGENT_TOKEN: AGENT_TOKEN },
        readFile: noCredentialFile,
        homeDir: TEST_HOME,
        fetchImplementation,
      },
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(McpHostError);
    expect((failure as McpHostError).reason).toBe("AGENT_CREDENTIAL_REJECTED");
    expect(String((failure as Error).message)).not.toContain(AGENT_TOKEN);
  });

  it("maps an unreachable service onto PM_SERVICE_UNAVAILABLE", async () => {
    const failure = await callPmTool(
      "pm_get_project",
      { projectId: "prj_one" },
      {
        env: { PM_SERVER_URL: SERVER_URL, PM_AGENT_TOKEN: AGENT_TOKEN },
        readFile: noCredentialFile,
        homeDir: TEST_HOME,
        fetchImplementation: () => Promise.reject(new Error("ECONNREFUSED")),
      },
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(McpHostError);
    expect((failure as McpHostError).reason).toBe("PM_SERVICE_UNAVAILABLE");
  });

  it("fails closed before any request when no credential is configured", async () => {
    const { fetchImplementation, requests } = recorder(() =>
      jsonResponse(SUCCESS_BODY),
    );

    const failure = await callPmTool(
      "pm_get_project",
      { projectId: "prj_one" },
      {
        env: {},
        readFile: noCredentialFile,
        homeDir: TEST_HOME,
        fetchImplementation,
      },
    ).catch((error: unknown) => error);

    expect((failure as McpHostError).reason).toBe("AGENT_CONNECTION_INVALID");
    expect(requests).toHaveLength(0);
  });

  it("preserves a tool-level error result instead of throwing", async () => {
    const { fetchImplementation } = recorder(() =>
      jsonResponse({
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [{ type: "text", text: '{"error":"AUTHORIZATION_DENIED"}' }],
          structuredContent: { error: "AUTHORIZATION_DENIED" },
          isError: true,
        },
      }),
    );

    const result = await callPmTool(
      "pm_get_project",
      { projectId: "prj_one" },
      {
        env: { PM_SERVER_URL: SERVER_URL, PM_AGENT_TOKEN: AGENT_TOKEN },
        readFile: noCredentialFile,
        homeDir: TEST_HOME,
        fetchImplementation,
      },
    );

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ error: "AUTHORIZATION_DENIED" });
  });
});
