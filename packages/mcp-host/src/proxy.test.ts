import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { checkAgentStatus, createMcpHostProxy } from "./proxy.js";
import { readHostConnection } from "./agent-connection.js";
import {
  McpHostError,
  PROJECT_BINDING_MESSAGES,
  projectBindingError,
} from "./host-protocol.js";
import { PM_MCP_TOOLS } from "@pm-platform/mcp";

const AGENT_TOKEN = `agt-agent-one_${"b".repeat(40)}`;
const USER_TOKEN = `uat-user-one_${"c".repeat(40)}`;
const AGENT_ENV: NodeJS.ProcessEnv = {
  PM_SERVER_URL: "http://127.0.0.1:4100",
  PM_AGENT_TOKEN: AGENT_TOKEN,
};
const CONFIG_FILE = "C:/pm/agent.json";
const TEST_HOME = "C:/pm/test-home";
const TEST_CREDENTIALS_FILE = join(TEST_HOME, ".pm-platform", "credentials.json");

/** Real temporary roots created by the local access resolution tests. */
const deprecatedRoots: string[] = [];

afterEach(() => {
  for (const root of deprecatedRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function missingFile(): never {
  const error = new Error("missing") as NodeJS.ErrnoException;
  error.code = "ENOENT";
  throw error;
}

class LineReader {
  #buffer = "";
  #pending: string[] = [];
  #waiters: ((line: string) => void)[] = [];

  constructor(stream: PassThrough) {
    stream.on("data", (chunk: Buffer) => {
      this.#buffer += chunk.toString("utf8");
      let end = this.#buffer.indexOf("\n");
      while (end !== -1) {
        const line = this.#buffer.slice(0, end);
        this.#buffer = this.#buffer.slice(end + 1);
        const waiter = this.#waiters.shift();
        if (waiter === undefined) {
          this.#pending.push(line);
        } else {
          waiter(line);
        }
        end = this.#buffer.indexOf("\n");
      }
    });
  }

  read(): Promise<Record<string, unknown>> {
    const line = this.#pending.shift();
    if (line !== undefined) {
      return Promise.resolve(JSON.parse(line) as Record<string, unknown>);
    }
    return new Promise((resolve) => {
      this.#waiters.push((value) => resolve(JSON.parse(value) as Record<string, unknown>));
    });
  }
}

interface RecordedRequest {
  readonly url: string;
  readonly authorization: string | undefined;
  readonly agentIdHeader: string | undefined;
  readonly protocol: string | undefined;
  readonly body: Record<string, unknown>;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function recorder(
  respond: (request: RecordedRequest) => Response,
): { readonly fetchImplementation: typeof fetch; readonly requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fetchImplementation: typeof fetch = (input, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const raw = init?.body;
    const text =
      typeof raw === "string"
        ? raw
        : Buffer.from(raw as Uint8Array).toString("utf8");
    const body = JSON.parse(text) as Record<string, unknown>;
    const request: RecordedRequest = {
      url:
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
      authorization: headers["authorization"],
      agentIdHeader: headers["X-PM-Agent-Id"],
      protocol: headers["MCP-Protocol-Version"],
      body,
    };
    requests.push(request);
    return Promise.resolve(respond(request));
  };
  return { fetchImplementation, requests };
}

function harness(
  env: NodeJS.ProcessEnv,
  fetchImplementation: typeof fetch,
  readFile?: (path: string) => string,
  resolveProjectId?: (directory: string) => Promise<string>,
  homeDir: string = TEST_HOME,
): {
  readonly input: PassThrough;
  readonly reader: LineReader;
  readonly proxy: ReturnType<typeof createMcpHostProxy>;
} {
  const input = new PassThrough();
  const output = new PassThrough();
  const proxy = createMcpHostProxy({
    input,
    output,
    fetchImplementation,
    env,
    readFile:
      readFile === undefined
        ? undefined
        : (path: string): string => {
            if (path === TEST_CREDENTIALS_FILE) {
              return missingFile();
            }
            return readFile(path);
          },
    homeDir,
    resolveProjectId:
      resolveProjectId === undefined ? undefined : resolveProjectId,
  });
  proxy.start();
  return { input, reader: new LineReader(output), proxy };
}

function send(input: PassThrough, value: unknown): void {
  input.write(`${JSON.stringify(value)}\n`);
}

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18" },
};

describe("agent-credential host session", () => {
  it("answers initialize and tools/list locally from the credential env", async () => {
    const { fetchImplementation, requests } = recorder(() =>
      jsonResponse({ jsonrpc: "2.0", id: 1, result: {} }),
    );
    const h = harness(AGENT_ENV, fetchImplementation);

    send(h.input, INITIALIZE);
    const initialized = await h.reader.read();
    expect(initialized["result"]).toMatchObject({
      protocolVersion: "2025-06-18",
      _meta: {
        "pm-platform": {
          connectionMode: "agent-credential",
          projectIdSource: "tool-arguments",
        },
      },
    });

    send(h.input, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const listed = await h.reader.read();
    expect((listed["result"] as { tools?: unknown[] }).tools).toHaveLength(PM_MCP_TOOLS.length);
    expect(requests).toHaveLength(0);
    await h.proxy.close();
  });

  it("requires an explicit project id and forwards only tools/call with the credential", async () => {
    const { fetchImplementation, requests } = recorder((request) =>
      jsonResponse({
        jsonrpc: "2.0",
        id: request.body["id"],
        result: { content: [], structuredContent: { projectId: "project-one" } },
      }),
    );
    const h = harness(AGENT_ENV, fetchImplementation);

    send(h.input, INITIALIZE);
    await h.reader.read();

    send(h.input, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "pm_get_project", arguments: {} },
    });
    const missing = await h.reader.read();
    expect(missing["error"]).toMatchObject({
      code: -32602,
      data: { reason: "PROJECT_BINDING_REQUIRED" },
    });
    expect(requests).toHaveLength(0);

    send(h.input, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "pm_get_project",
        arguments: { projectId: "project-one" },
      },
    });
    const forwarded = await h.reader.read();
    expect(forwarded["result"]).toMatchObject({
      structuredContent: { projectId: "project-one" },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe("http://127.0.0.1:4100/mcp");
    expect(requests[0]?.authorization).toBe(`Bearer ${AGENT_TOKEN}`);
    expect(requests[0]?.protocol).toBe("2025-06-18");
    await h.proxy.close();
  });

  it("never uses the profile activeProjectId as project context", async () => {
    const { fetchImplementation, requests } = recorder((request) =>
      jsonResponse({
        jsonrpc: "2.0",
        id: request.body["id"],
        result: { content: [], structuredContent: { ok: true } },
      }),
    );
    const credentialFile = JSON.stringify({
      version: 2,
      activeProfileId: "profile-test",
      profiles: [
        {
          id: "profile-test",
          label: "Test",
          serverUrl: "http://127.0.0.1:4100",
          credential: AGENT_TOKEN,
          projects: [{ id: "project-one", name: "One" }],
          activeProjectId: "project-one",
        },
      ],
    });
    const projectFile = join(TEST_HOME, "project-credentials.json");
    const h = harness(
      { PM_CONNECTION_FILE: projectFile },
      fetchImplementation,
      (path) => {
        if (path === projectFile) {
          return credentialFile;
        }
        return missingFile();
      },
    );

    send(h.input, INITIALIZE);
    const initialized = await h.reader.read();
    expect(initialized["result"]).toMatchObject({
      _meta: {
        "pm-platform": {
          deploymentMode: "team",
          projectIdSource: "tool-arguments",
        },
      },
    });
    expect(
      (initialized["result"] as { _meta: { "pm-platform": object } })._meta[
        "pm-platform"
      ],
    ).not.toHaveProperty("project");

    send(h.input, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "pm_get_project", arguments: {} },
    });
    const unbound = await h.reader.read();
    expect(unbound["error"]).toMatchObject({
      code: -32602,
      data: { reason: "PROJECT_BINDING_REQUIRED" },
    });
    expect(requests).toHaveLength(0);

    send(h.input, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "pm_get_project",
        arguments: { projectId: "project-one" },
      },
    });
    await h.reader.read();
    expect(requests).toHaveLength(1);
    expect(requests[0]?.body).toMatchObject({
      params: { arguments: { projectId: "project-one" } },
    });

    send(h.input, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "pm_get_project",
        arguments: { projectId: "project-two" },
      },
    });
    const forwarded = await h.reader.read();
    expect(forwarded["error"]).toBeUndefined();
    expect(requests).toHaveLength(2);
    expect(requests[1]?.body).toMatchObject({
      params: { arguments: { projectId: "project-two" } },
    });

    send(h.input, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "pm_bootstrap_project", arguments: { name: "New" } },
    });
    await h.reader.read();
    expect(requests).toHaveLength(3);
    expect(requests[2]?.body).toMatchObject({
      params: { arguments: { name: "New" } },
    });
    expect(
      (requests[2]?.body["params"] as { arguments?: Record<string, unknown> })
        .arguments,
    ).not.toHaveProperty("projectId");
    await h.proxy.close();
  });

  it("maps a rejected credential to a safe reason without echoing the token", async () => {
    const { fetchImplementation } = recorder(() => jsonResponse({ error: "denied" }, 401));
    const h = harness(AGENT_ENV, fetchImplementation);

    send(h.input, INITIALIZE);
    await h.reader.read();
    send(h.input, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "pm_get_project",
        arguments: { projectId: "project-one" },
      },
    });
    const result = await h.reader.read();
    expect(result["error"]).toMatchObject({
      code: -32001,
      data: { reason: "AGENT_CREDENTIAL_REJECTED" },
    });
    expect(JSON.stringify(result)).not.toContain(AGENT_TOKEN);
    await h.proxy.close();
  });

  it("maps an unreachable service to PM_SERVICE_UNAVAILABLE", async () => {
    const fetchImplementation: typeof fetch = () =>
      Promise.reject(new Error("socket hang up"));
    const h = harness(AGENT_ENV, fetchImplementation);

    send(h.input, INITIALIZE);
    await h.reader.read();
    send(h.input, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "pm_get_project",
        arguments: { projectId: "project-one" },
      },
    });
    const result = await h.reader.read();
    expect(result["error"]).toMatchObject({
      code: -32000,
      data: { reason: "PM_SERVICE_UNAVAILABLE" },
    });
    await h.proxy.close();
  });

  it("fails closed when the environment is missing or partial", async () => {
    for (const env of [{}, { PM_SERVER_URL: "http://127.0.0.1:4100" }]) {
      const { fetchImplementation, requests } = recorder(() =>
        jsonResponse({ jsonrpc: "2.0", id: 1, result: {} }),
      );
      const h = harness(env, fetchImplementation);
      send(h.input, INITIALIZE);
      const result = await h.reader.read();
      expect(result["error"]).toMatchObject({
        code: -32001,
        data: { reason: "AGENT_CONNECTION_INVALID" },
      });
      expect(requests).toHaveLength(0);
      await h.proxy.close();
    }
  });

  it("reports an agent status handshake without reading local files", async () => {
    const { fetchImplementation, requests } = recorder((request) =>
      jsonResponse({
        jsonrpc: "2.0",
        id: request.body["id"],
        result: {
          protocolVersion: "2025-06-18",
          _meta: {
            "pm-platform": {
              connectionMode: "agent-credential",
              projectIdSource: "tool-arguments",
            },
          },
        },
      }),
    );
    const status = await checkAgentStatus({
      env: {
        PM_SERVER_URL: "https://pm.example.com",
        PM_AGENT_TOKEN: AGENT_TOKEN,
      },
      fetchImplementation,
      homeDir: TEST_HOME,
    });
    expect(status).toMatchObject({
      status: "connected",
      connectionMode: "agent-credential",
      serverUrl: "https://pm.example.com",
      tokenId: "agt-agent-one",
    });
    expect(JSON.stringify(status)).not.toContain(AGENT_TOKEN);
    expect(requests).toHaveLength(1);
  });

  it("reports a retired workspaces.json in the status without failing", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pm-mcp-host-"));
    deprecatedRoots.push(directory);
    const home = join(directory, "home");
    mkdirSync(join(home, ".pm-platform"), { recursive: true });
    const mapFile = join(home, ".pm-platform", "workspaces.json");
    writeFileSync(
      mapFile,
      JSON.stringify({
        version: 1,
        bindings: [{ path: join(home, "repo"), projectId: "prj_old", name: "old" }],
      }),
      "utf8",
    );
    const { fetchImplementation } = recorder((request) =>
      jsonResponse({ jsonrpc: "2.0", id: request.body["id"], result: {} }),
    );
    const status = await checkAgentStatus({
      env: {
        PM_SERVER_URL: "https://pm.example.com",
        PM_AGENT_TOKEN: AGENT_TOKEN,
      },
      fetchImplementation,
      homeDir: home,
    });
    expect(status.status).toBe("connected");
    expect(status.deprecatedWorkspaceFile).toMatchObject({
      reason: "WORKSPACE_FILE_DEPRECATED",
      path: mapFile,
      bindings: 1,
      replacement:
        ".pm/project.json via \"pm project init <projectId> --mode <solo|team>\"",
    });
    expect(JSON.stringify(status)).toContain("pm project init");
  });

  it("reports no retired mapping when none exists", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pm-mcp-host-"));
    deprecatedRoots.push(directory);
    const { fetchImplementation } = recorder((request) =>
      jsonResponse({ jsonrpc: "2.0", id: request.body["id"], result: {} }),
    );
    const status = await checkAgentStatus({
      env: {
        PM_SERVER_URL: "https://pm.example.com",
        PM_AGENT_TOKEN: AGENT_TOKEN,
      },
      fetchImplementation,
      homeDir: join(directory, "home"),
    });
    expect(status.deprecatedWorkspaceFile).toBeNull();
  });
});

describe("host-safe bearer variable names", () => {
  it("keeps every project-binding message actionable and credential-free", () => {
    for (const [reason, message] of Object.entries(PROJECT_BINDING_MESSAGES)) {
      expect(message.length).toBeGreaterThan(20);
      expect(message).not.toMatch(/uat-|agt-|Bearer/u);
      if (reason !== "PROJECT_BINDING_REQUIRED") {
        expect(message).toContain("pm project init");
      }
    }
    expect(PROJECT_BINDING_MESSAGES.PROJECT_NOT_RESOLVED).toContain(
      "workspaces.json",
    );
  });

  it("accepts PM_AGENT_BEARER with the legacy credential shape", async () => {
    const { fetchImplementation, requests } = recorder((request) =>
      jsonResponse({
        jsonrpc: "2.0",
        id: request.body["id"],
        result: {
          protocolVersion: "2025-06-18",
          _meta: {
            "pm-platform": {
              connectionMode: "agent-credential",
              projectIdSource: "tool-arguments",
            },
          },
        },
      }),
    );
    const status = await checkAgentStatus({
      env: {
        PM_SERVER_URL: "https://pm.example.com",
        PM_AGENT_BEARER: AGENT_TOKEN,
      },
      fetchImplementation,
      homeDir: TEST_HOME,
    });
    expect(status).toMatchObject({
      status: "connected",
      connectionMode: "agent-credential",
      tokenId: "agt-agent-one",
    });
    expect(JSON.stringify(status)).not.toContain(AGENT_TOKEN);
    expect(requests).toHaveLength(1);
  });

  it("fails closed when the bearer name is malformed instead of falling back", () => {
    expect(() =>
      readHostConnection(
        {
          PM_SERVER_URL: "http://127.0.0.1:4100",
          PM_AGENT_BEARER: "not-a-token",
          PM_AGENT_TOKEN: AGENT_TOKEN,
        },
        {
          homeDir: TEST_HOME,
          readFile: (path) =>
            path === TEST_CREDENTIALS_FILE ? missingFile() : "{}",
        },
      ),
    ).toThrow(McpHostError);
  });

  it("prefers the bearer name for user credentials and keeps user over agent", () => {
    const connection = readHostConnection(
      {
        PM_SERVER_URL: "http://127.0.0.1:4100",
        PM_USER_BEARER: USER_TOKEN,
        PM_AGENT_BEARER: AGENT_TOKEN,
        PM_AGENT_CONFIG_FILE: CONFIG_FILE,
      },
      {
        homeDir: TEST_HOME,
        readFile: (path) =>
          path === TEST_CREDENTIALS_FILE
            ? missingFile()
            : JSON.stringify({ agentId: "agent_one" }),
      },
    );
    expect(connection).toMatchObject({
      mode: "user-credential",
      credentialId: "uat-user-one",
      agentId: "agent_one",
    });
  });
});

describe("user-credential host session (agent credentials)", () => {
  const userEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
    PM_SERVER_URL: "http://127.0.0.1:4100",
    PM_USER_TOKEN: USER_TOKEN,
    PM_AGENT_CONFIG_FILE: CONFIG_FILE,
    ...extra,
  });

  it("declares the configured agent and hot-reloads the config per request", async () => {
    let config = JSON.stringify({ agentId: "agent_one" });
    const readFile = (path: string): string => {
      expect(path).toBe(CONFIG_FILE);
      return config;
    };
    const { fetchImplementation, requests } = recorder((request) =>
      jsonResponse({
        jsonrpc: "2.0",
        id: request.body["id"],
        result: { content: [], structuredContent: { projectId: "project-one" } },
      }),
    );
    const h = harness(userEnv(), fetchImplementation, readFile);

    send(h.input, INITIALIZE);
    const initialized = await h.reader.read();
    expect(initialized["result"]).toMatchObject({
      _meta: {
        "pm-platform": {
          connectionMode: "user-credential",
          projectIdSource: "tool-arguments",
        },
      },
    });

    send(h.input, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "pm_get_project",
        arguments: { projectId: "project-one" },
      },
    });
    await h.reader.read();
    expect(requests[0]?.authorization).toBe(`Bearer ${USER_TOKEN}`);
    expect(requests[0]?.agentIdHeader).toBe("agent_one");
    expect(requests[0]?.protocol).toBe("2025-06-18");

    config = JSON.stringify({ agentId: "agent_two" });
    send(h.input, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "pm_get_project",
        arguments: { projectId: "project-one" },
      },
    });
    await h.reader.read();
    expect(requests[1]?.agentIdHeader).toBe("agent_two");
    await h.proxy.close();
  });

  it("falls back to PM_AGENT_ID without a config file", async () => {
    const { fetchImplementation, requests } = recorder((request) =>
      jsonResponse({ jsonrpc: "2.0", id: request.body["id"], result: {} }),
    );
    const h = harness(
      userEnv({ PM_AGENT_CONFIG_FILE: undefined, PM_AGENT_ID: "agent_env" }),
      fetchImplementation,
    );

    send(h.input, INITIALIZE);
    await h.reader.read();
    send(h.input, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "pm_get_project",
        arguments: { projectId: "project-one" },
      },
    });
    await h.reader.read();
    expect(requests[0]?.agentIdHeader).toBe("agent_env");
    await h.proxy.close();
  });

  it("prefers the user credential when both tokens are set", async () => {
    const { fetchImplementation, requests } = recorder((request) =>
      jsonResponse({ jsonrpc: "2.0", id: request.body["id"], result: {} }),
    );
    const h = harness(
      userEnv({ PM_AGENT_TOKEN: AGENT_TOKEN }),
      fetchImplementation,
      () => JSON.stringify({ agentId: "agent_one" }),
    );

    send(h.input, INITIALIZE);
    const initialized = await h.reader.read();
    expect(initialized["result"]).toMatchObject({
      _meta: { "pm-platform": { connectionMode: "user-credential" } },
    });
    send(h.input, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "pm_get_project",
        arguments: { projectId: "project-one" },
      },
    });
    await h.reader.read();
    expect(requests[0]?.authorization).toBe(`Bearer ${USER_TOKEN}`);
    expect(requests[0]?.agentIdHeader).toBe("agent_one");
    await h.proxy.close();
  });

  it("fails closed when the agent declaration is missing or invalid", async () => {
    const cases: Array<{
      readonly env: NodeJS.ProcessEnv;
      readonly readFile?: (path: string) => string;
    }> = [
      { env: userEnv({ PM_AGENT_CONFIG_FILE: undefined }) },
      {
        env: userEnv(),
        readFile: () => {
          throw new Error("ENOENT");
        },
      },
      { env: userEnv(), readFile: () => "not-json" },
      { env: userEnv(), readFile: () => JSON.stringify({ agentId: "bad id" }) },
      { env: userEnv(), readFile: () => JSON.stringify({}) },
      {
        env: userEnv({ PM_AGENT_CONFIG_FILE: undefined, PM_AGENT_ID: " agent " }),
      },
    ];
    for (const entry of cases) {
      const { fetchImplementation, requests } = recorder(() =>
        jsonResponse({ jsonrpc: "2.0", id: 1, result: {} }),
      );
      const h = harness(entry.env, fetchImplementation, entry.readFile);
      send(h.input, INITIALIZE);
      const result = await h.reader.read();
      expect(result["error"]).toMatchObject({
        code: -32001,
        data: { reason: "AGENT_CONNECTION_INVALID" },
      });
      expect(requests).toHaveLength(0);
      await h.proxy.close();
    }
  });

  it("maps a rejected user credential to the same safe reason", async () => {
    const { fetchImplementation } = recorder(() => jsonResponse({ error: "denied" }, 401));
    const h = harness(
      userEnv(),
      fetchImplementation,
      () => JSON.stringify({ agentId: "agent_one" }),
    );

    send(h.input, INITIALIZE);
    await h.reader.read();
    send(h.input, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "pm_get_project",
        arguments: { projectId: "project-one" },
      },
    });
    const result = await h.reader.read();
    expect(result["error"]).toMatchObject({
      code: -32001,
      data: { reason: "AGENT_CREDENTIAL_REJECTED" },
    });
    expect(JSON.stringify(result)).not.toContain(USER_TOKEN);
    await h.proxy.close();
  });

  it("reports a user-credential status handshake with the declared agent", async () => {
    const { fetchImplementation, requests } = recorder((request) =>
      jsonResponse({
        jsonrpc: "2.0",
        id: request.body["id"],
        result: {
          protocolVersion: "2025-06-18",
          _meta: {
            "pm-platform": {
              connectionMode: "user-credential",
              projectIdSource: "tool-arguments",
            },
          },
        },
      }),
    );
    const status = await checkAgentStatus({
      env: userEnv(),
      fetchImplementation,
      homeDir: TEST_HOME,
      readFile: (path) => {
        if (path === CONFIG_FILE) {
          return JSON.stringify({ agentId: "agent_one" });
        }
        const error = new Error("missing") as NodeJS.ErrnoException;
        error.code = "ENOENT";
        throw error;
      },
    });
    expect(status).toMatchObject({
      status: "connected",
      connectionMode: "user-credential",
      serverUrl: "http://127.0.0.1:4100",
      credentialId: "uat-user-one",
      agentId: "agent_one",
    });
    expect(JSON.stringify(status)).not.toContain(USER_TOKEN);
    expect(requests[0]?.agentIdHeader).toBe("agent_one");
  });
});

describe("host protocol behaviour", () => {
  it("never routes notifications", async () => {
    const { fetchImplementation, requests } = recorder(() =>
      jsonResponse({ jsonrpc: "2.0", id: 1, result: {} }),
    );
    const h = harness(AGENT_ENV, fetchImplementation);

    h.input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    send(h.input, { jsonrpc: "2.0", id: 9, method: "ping" });
    const pong = await h.reader.read();
    expect(pong).toMatchObject({ id: 9, result: {} });
    expect(requests).toHaveLength(0);
    await h.proxy.close();
  });

  it("rejects unknown tools and methods without contacting PM", async () => {
    const { fetchImplementation, requests } = recorder(() =>
      jsonResponse({ jsonrpc: "2.0", id: 1, result: {} }),
    );
    const h = harness(AGENT_ENV, fetchImplementation);

    send(h.input, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "pm_unknown_tool", arguments: { projectId: "p" } },
    });
    expect((await h.reader.read())["error"]).toMatchObject({ code: -32601 });
    send(h.input, { jsonrpc: "2.0", id: 2, method: "unknown/method" });
    expect((await h.reader.read())["error"]).toMatchObject({ code: -32601 });
    expect(requests).toHaveLength(0);
    await h.proxy.close();
  });

  it("forwards an AUTHORIZATION_DENIED tool result verbatim", async () => {
    const denial = {
      isError: true,
      content: [{ type: "text", text: "AUTHORIZATION_DENIED" }],
      structuredContent: {
        error: { code: "AUTHORIZATION_DENIED", message: "denied" },
      },
    };
    const { fetchImplementation } = recorder((request) =>
      jsonResponse({ jsonrpc: "2.0", id: request.body["id"], result: denial }),
    );
    const h = harness(AGENT_ENV, fetchImplementation);

    send(h.input, INITIALIZE);
    await h.reader.read();
    send(h.input, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "pm_get_project",
        arguments: { projectId: "project-one" },
      },
    });
    const result = await h.reader.read();
    expect(result["result"]).toEqual(denial);
    await h.proxy.close();
  });

  it("answers malformed and oversized messages locally", async () => {
    const { fetchImplementation, requests } = recorder(() =>
      jsonResponse({ jsonrpc: "2.0", id: 1, result: {} }),
    );
    const h = harness(AGENT_ENV, fetchImplementation);

    h.input.write("not-json\n");
    expect((await h.reader.read())["error"]).toMatchObject({ code: -32700 });
    h.input.write(`${"x".repeat(300 * 1024)}\n`);
    expect((await h.reader.read())["error"]).toMatchObject({ code: -32700 });
    expect(requests).toHaveLength(0);
    await h.proxy.close();
  });
});

describe("working-directory project source", () => {
  it("resolves the project from the caller's working directory and never forwards it", async () => {
    const { fetchImplementation, requests } = recorder((request) =>
      jsonResponse({
        jsonrpc: "2.0",
        id: request.body["id"],
        result: { content: [], structuredContent: { ok: true } },
      }),
    );
    const directories: string[] = [];
    const h = harness(AGENT_ENV, fetchImplementation, undefined, (directory) => {
      directories.push(directory);
      return Promise.resolve("project-from-directory");
    });

    send(h.input, INITIALIZE);
    await h.reader.read();

    send(h.input, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "pm_get_project",
        arguments: { sourceDirectory: "C:/work/repo" },
      },
    });
    const forwarded = await h.reader.read();
    expect(forwarded["error"]).toBeUndefined();
    expect(directories).toEqual(["C:/work/repo"]);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.body).toMatchObject({
      params: { arguments: { projectId: "project-from-directory" } },
    });
    const forwardedArguments = (
      requests[0]?.body["params"] as { arguments?: Record<string, unknown> }
    ).arguments;
    expect(forwardedArguments).not.toHaveProperty("sourceDirectory");
    expect(JSON.stringify(requests[0]?.body)).not.toContain("C:/work/repo");
    await h.proxy.close();
  });

  it("lets an explicit project id win over the working directory", async () => {
    const { fetchImplementation, requests } = recorder((request) =>
      jsonResponse({
        jsonrpc: "2.0",
        id: request.body["id"],
        result: { content: [], structuredContent: { ok: true } },
      }),
    );
    const directories: string[] = [];
    const h = harness(AGENT_ENV, fetchImplementation, undefined, (directory) => {
      directories.push(directory);
      return Promise.resolve("project-from-directory");
    });

    send(h.input, INITIALIZE);
    await h.reader.read();

    send(h.input, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "pm_get_project",
        arguments: { projectId: "project-explicit", sourceDirectory: "C:/work/repo" },
      },
    });
    await h.reader.read();
    expect(directories).toEqual([]);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.body).toMatchObject({
      params: { arguments: { projectId: "project-explicit" } },
    });
    const forwardedArguments = (
      requests[0]?.body["params"] as { arguments?: Record<string, unknown> }
    ).arguments;
    expect(forwardedArguments).not.toHaveProperty("sourceDirectory");
    await h.proxy.close();
  });

  it("rejects a call whose working directory cannot be resolved", async () => {
    const { fetchImplementation, requests } = recorder(() =>
      jsonResponse({ jsonrpc: "2.0", id: 1, result: {} }),
    );
    const h = harness(AGENT_ENV, fetchImplementation, undefined, () =>
      Promise.reject(projectBindingError("PROJECT_NOT_RESOLVED")),
    );

    send(h.input, INITIALIZE);
    await h.reader.read();

    send(h.input, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "pm_get_project",
        arguments: { sourceDirectory: "C:/work/unknown" },
      },
    });
    const rejected = await h.reader.read();
    expect(rejected["error"]).toMatchObject({
      code: -32602,
      data: { reason: "PROJECT_NOT_RESOLVED" },
    });
    expect(requests).toHaveLength(0);
    await h.proxy.close();
  });

  it("never resolves through the retired workspaces.json map (project resolution)", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pm-mcp-host-"));
    deprecatedRoots.push(directory);
    const home = join(directory, "home");
    const repository = join(home, "repo");
    mkdirSync(repository, { recursive: true });
    const mapFile = join(home, ".pm-platform", "workspaces.json");
    mkdirSync(join(home, ".pm-platform"), { recursive: true });
    writeFileSync(
      mapFile,
      JSON.stringify({
        version: 1,
        bindings: [{ path: repository, projectId: "project-mapped", name: "legacy" }],
      }),
      "utf8",
    );
    const { fetchImplementation, requests } = recorder(() =>
      jsonResponse({ jsonrpc: "2.0", id: 1, result: {} }),
    );
    const h = harness(
      AGENT_ENV,
      fetchImplementation,
      undefined,
      undefined,
      home,
    );

    send(h.input, INITIALIZE);
    await h.reader.read();
    send(h.input, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "pm_get_project",
        arguments: { sourceDirectory: repository },
      },
    });
    const rejected = await h.reader.read();
    expect(rejected["error"]).toMatchObject({
      code: -32602,
      data: { reason: "WORKSPACE_FILE_DEPRECATED" },
    });
    expect(String((rejected["error"] as { message?: string }).message)).toContain(
      "pm project init",
    );
    expect(
      (rejected["error"] as { message?: string }).message ?? "",
    ).toContain(mapFile);
    // The stale mapping never reaches PM and the file is left untouched.
    expect(requests).toHaveLength(0);
    expect(readFileSync(mapFile, "utf8")).toContain("project-mapped");
    await h.proxy.close();
  });

  it("resolves a repository that declares .pm/project.json (project resolution)", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pm-mcp-host-"));
    deprecatedRoots.push(directory);
    const home = join(directory, "home");
    const repository = join(home, "repo");
    const nested = join(repository, "packages", "app");
    mkdirSync(join(repository, ".pm"), { recursive: true });
    mkdirSync(nested, { recursive: true });
    writeFileSync(
      join(repository, ".pm", "project.json"),
      JSON.stringify({ version: 1, projectId: "project-pointer" }),
      "utf8",
    );
    const { fetchImplementation, requests } = recorder((request) =>
      jsonResponse({
        jsonrpc: "2.0",
        id: request.body["id"],
        result: { content: [], structuredContent: { ok: true } },
      }),
    );
    const h = harness(
      AGENT_ENV,
      fetchImplementation,
      undefined,
      undefined,
      home,
    );

    send(h.input, INITIALIZE);
    await h.reader.read();
    send(h.input, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "pm_get_project",
        arguments: { sourceDirectory: nested },
      },
    });
    const forwarded = await h.reader.read();
    expect(forwarded["error"]).toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(requests[0]?.body).toMatchObject({
      params: { arguments: { projectId: "project-pointer" } },
    });
    await h.proxy.close();
  });

  it("rejects a damaged pointer with PROJECT_POINTER_INVALID and never uses the profile binding", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pm-mcp-host-"));
    deprecatedRoots.push(directory);
    const home = join(directory, "home");
    const repository = join(home, "repo");
    const nested = join(repository, "packages", "app");
    mkdirSync(join(repository, ".pm"), { recursive: true });
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(repository, ".pm", "project.json"), "{broken", "utf8");
    const credentialFile = JSON.stringify({
      version: 2,
      activeProfileId: "profile-test",
      profiles: [
        {
          id: "profile-test",
          label: "Test",
          serverUrl: "http://127.0.0.1:4100",
          credential: AGENT_TOKEN,
          projects: [{ id: "project-binding", name: "Binding" }],
          activeProjectId: "project-binding",
        },
      ],
    });
    const projectFile = join(home, "credentials.json");
    const { fetchImplementation, requests } = recorder(() =>
      jsonResponse({ jsonrpc: "2.0", id: 1, result: {} }),
    );
    const h = harness(
      { PM_CONNECTION_FILE: projectFile },
      fetchImplementation,
      (path) => (path === projectFile ? credentialFile : missingFile()),
      undefined,
      home,
    );

    send(h.input, INITIALIZE);
    await h.reader.read();
    send(h.input, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "pm_get_project",
        arguments: { sourceDirectory: nested },
      },
    });
    const rejected = await h.reader.read();
    expect(rejected["error"]).toMatchObject({
      code: -32602,
      data: {
        reason: "PROJECT_POINTER_INVALID",
        pointerFile: join(repository, ".pm", "project.json"),
      },
    });
    expect(requests).toHaveLength(0);
    await h.proxy.close();
  });

  it("prefers the working directory over the profile binding", async () => {
    const { fetchImplementation, requests } = recorder((request) =>
      jsonResponse({
        jsonrpc: "2.0",
        id: request.body["id"],
        result: { content: [], structuredContent: { ok: true } },
      }),
    );
    const credentialFile = JSON.stringify({
      version: 2,
      activeProfileId: "profile-test",
      profiles: [
        {
          id: "profile-test",
          label: "Test",
          serverUrl: "http://127.0.0.1:4100",
          credential: AGENT_TOKEN,
          projects: [{ id: "project-binding", name: "Binding" }],
          activeProjectId: "project-binding",
        },
      ],
    });
    const projectFile = join(TEST_HOME, "project-credentials.json");
    const h = harness(
      { PM_CONNECTION_FILE: projectFile },
      fetchImplementation,
      (path) => (path === projectFile ? credentialFile : missingFile()),
      () => Promise.resolve("project-from-directory"),
    );

    send(h.input, INITIALIZE);
    await h.reader.read();

    send(h.input, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "pm_get_project",
        arguments: { sourceDirectory: "C:/work/repo" },
      },
    });
    await h.reader.read();
    expect(requests).toHaveLength(1);
    expect(requests[0]?.body).toMatchObject({
      params: { arguments: { projectId: "project-from-directory" } },
    });
    await h.proxy.close();
  });

  it("routes an unbound mode to an explicit empty state without borrowing the other mode", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pm-mcp-host-"));
    deprecatedRoots.push(directory);
    const home = join(directory, "home");
    const repository = join(home, "repo");
    mkdirSync(join(repository, ".pm"), { recursive: true });
    writeFileSync(
      join(repository, ".pm", "project.json"),
      JSON.stringify({
        version: 2,
        bindings: { team: { projectId: "project-team", name: "Team" } },
      }),
      "utf8",
    );
    const credentialFile = JSON.stringify({
      version: 2,
      activeProfileId: "solo-profile",
      profiles: [
        {
          id: "solo-profile",
          label: "Solo connection",
          deploymentMode: "solo",
          serverUrl: "http://127.0.0.1:4100",
          credential: AGENT_TOKEN,
          projects: [{ id: "project-team", name: "Team" }],
          activeProjectId: "project-team",
        },
      ],
    });
    const credentialsPath = join(home, "credentials.json");
    const { fetchImplementation, requests } = recorder(() =>
      jsonResponse({ jsonrpc: "2.0", id: 1, result: {} }),
    );
    const h = harness(
      { PM_CONNECTION_FILE: credentialsPath },
      fetchImplementation,
      (path) => (path === credentialsPath ? credentialFile : missingFile()),
      undefined,
      home,
    );

    send(h.input, INITIALIZE);
    const initialized = await h.reader.read();
    expect(initialized["result"]).toMatchObject({
      _meta: { "pm-platform": { deploymentMode: "solo" } },
    });
    send(h.input, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "pm_get_project",
        arguments: { sourceDirectory: repository },
      },
    });
    const rejected = await h.reader.read();
    expect(rejected["error"]).toMatchObject({
      code: -32602,
      data: { reason: "PROJECT_NOT_BOUND" },
    });
    expect(JSON.stringify(rejected)).not.toContain("project-team");
    expect(requests).toHaveLength(0);
    await h.proxy.close();
  });

  it("injects only the binding of the host-owned deployment mode", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pm-mcp-host-"));
    deprecatedRoots.push(directory);
    const home = join(directory, "home");
    const repository = join(home, "repo");
    mkdirSync(join(repository, ".pm"), { recursive: true });
    writeFileSync(
      join(repository, ".pm", "project.json"),
      JSON.stringify({
        version: 2,
        bindings: {
          team: { projectId: "project-team" },
          solo: { projectId: "project-solo", name: "Solo" },
        },
      }),
      "utf8",
    );
    const credentialFile = JSON.stringify({
      version: 2,
      activeProfileId: "solo-profile",
      profiles: [
        {
          id: "solo-profile",
          label: "Solo connection",
          deploymentMode: "solo",
          serverUrl: "http://127.0.0.1:4100",
          credential: AGENT_TOKEN,
        },
      ],
    });
    const credentialsPath = join(home, "credentials.json");
    const { fetchImplementation, requests } = recorder((request) =>
      jsonResponse({
        jsonrpc: "2.0",
        id: request.body["id"],
        result: { content: [], structuredContent: { ok: true } },
      }),
    );
    const h = harness(
      { PM_CONNECTION_FILE: credentialsPath },
      fetchImplementation,
      (path) => (path === credentialsPath ? credentialFile : missingFile()),
      undefined,
      home,
    );

    send(h.input, INITIALIZE);
    await h.reader.read();
    send(h.input, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "pm_get_project",
        arguments: { sourceDirectory: repository },
      },
    });
    const forwarded = await h.reader.read();
    expect(forwarded["error"]).toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(requests[0]?.body).toMatchObject({
      params: { arguments: { projectId: "project-solo" } },
    });
    expect(JSON.stringify(requests[0]?.body)).not.toContain("project-team");
    expect(JSON.stringify(requests[0]?.body)).not.toContain('"mode"');
    await h.proxy.close();
  });
});
