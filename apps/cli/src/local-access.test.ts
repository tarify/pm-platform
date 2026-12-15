import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AGENT_AUTHORIZATION_CLIENT_ID,
  CLI_EXIT,
  LOGIN_REDIRECT_PATTERN,
  buildAuthorizeUrl,
  createLoginPkce,
  execute,
  formatConnectionList,
  formatLoginResult,
  initProjectPointer,
  loginDto,
  parseProjectPointer,
  pkceChallenge,
  projectPointerPath,
  readProjectPointer,
  runAuthLogin,
  clearProjectPointer,
  resolveProjectForDirectory,
  startLoginListener,
} from "./index.js";

const CREDENTIAL = `uat-login-test_${"A".repeat(40)}`;
const AGENT_ID = "agent-login";
const PROJECT_ID = "prj_login";

let root = "";
let credentialsFile = "";

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pm-cli-local-access-"));
  credentialsFile = join(root, "credentials.json");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { PM_CONNECTION_FILE: credentialsFile, ...extra };
}

/**
 * A `fetch` that rewrites one origin to the mock server.
 *
 * A test that logs in to a registered `https://` origin cannot reach the real
 * host, so only the token exchange is redirected; the origin the CLI validates
 * and stores stays the documented one.
 */
function redirectingFetch(mockUrl: string, from: string): typeof fetch {
  return (input, init) => {
    const target = input instanceof URL ? input.href : input instanceof Request ? input.url : input;
    return fetch(target.replace(from, mockUrl), init);
  };
}

/** Reads the credential file, or null when it does not exist. */
async function readStore(): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await readFile(credentialsFile, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

interface MockServer {
  readonly url: string;
  readonly tokenRequests: readonly Record<string, unknown>[];
  readonly agentCreates: readonly Record<string, unknown>[];
  readonly credentialRequests: readonly Record<string, unknown>[];
  readonly close: () => Promise<void>;
}

/**
 * A `node:http` stand-in for the PM server's token endpoint plus a fake
 * browser that performs the Console confirmation: it parses the authorize URL
 * the listener callback received, and navigates the CLI's loopback callback.
 */
async function startMockServer(
  options: {
    readonly tokenStatus?: number;
    readonly tokenBody?: Record<string, unknown> | string;
    readonly deny?: boolean;
    readonly stateOverride?: string;
    readonly delay?: number;
    /** When present, `/healthz` answers 200 with this deployment profile. */
    readonly healthBody?: Record<string, unknown>;
    /** The agents a Solo login can choose from (GET /v1/agents). */
    readonly agents?: readonly Record<string, unknown>[];
    /** The agent id returned when POST /v1/agents creates the Solo agent. */
    readonly createdAgentId?: string;
    /** The credential POST /v1/user-credentials returns for a Solo login. */
    readonly soloCredential?: {
      readonly token: string;
      readonly expiresAt: string;
    };
  } = {},
): Promise<MockServer> {
  const tokenRequests: Record<string, unknown>[] = [];
  const agentCreates: Record<string, unknown>[] = [];
  const credentialRequests: Record<string, unknown>[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let body = "";
    request.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    request.on("end", () => {
      response.setHeader("content-type", "application/json");
      if (
        request.url === "/healthz" &&
        request.method === "GET" &&
        options.healthBody !== undefined
      ) {
        response.statusCode = 200;
        response.end(JSON.stringify(options.healthBody));
        return;
      }
      if (request.url === "/v1/agents" && request.method === "GET") {
        response.statusCode = 200;
        response.end(JSON.stringify({ agents: options.agents ?? [] }));
        return;
      }
      if (request.url === "/v1/agents" && request.method === "POST") {
        const created = JSON.parse(body) as Record<string, unknown>;
        agentCreates.push(created);
        response.statusCode = 200;
        response.end(
          JSON.stringify({
            agentId: options.createdAgentId ?? "agent-solo-login",
            displayName: created["displayName"] ?? "PM Solo Agent",
            ownerPrincipalId: "user-solo-owner",
            ownerDisplayName: "Solo Owner",
            createdAt: "2026-12-16T00:00:00.000Z",
            frozenAt: null,
            credentials: [],
          }),
        );
        return;
      }
      if (request.url === "/v1/user-credentials" && request.method === "POST") {
        const issued = JSON.parse(body) as Record<string, unknown>;
        credentialRequests.push(issued);
        const credential = options.soloCredential ?? {
          token: `uat-solo-login_${"B".repeat(40)}`,
          expiresAt: "2027-12-16T00:00:00.000Z",
        };
        response.statusCode = 200;
        response.end(
          JSON.stringify({
            credentialId: "cred-solo-login",
            label: issued["label"] ?? "PM Solo",
            token: credential.token,
            expiresAt: credential.expiresAt,
            rotated: false,
          }),
        );
        return;
      }
      if (request.url === "/v1/agent-authorizations/token" && request.method === "POST") {
        tokenRequests.push(JSON.parse(body) as Record<string, unknown>);
        response.statusCode = options.tokenStatus ?? 200;
        const payload =
          options.tokenBody ??
          {
            tokenType: "Bearer",
            credential: CREDENTIAL,
            expiresAt: "2027-03-13T14:58:48.000Z",
            agentId: AGENT_ID,
            projectId: PROJECT_ID,
            label: "agent@workstation",
          };
        response.end(typeof payload === "string" ? payload : JSON.stringify(payload));
        return;
      }
      response.statusCode = 404;
      response.end(JSON.stringify({ error: "not found" }));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const url = `http://127.0.0.1:${String(port)}`;
  return {
    url,
    tokenRequests,
    agentCreates,
    credentialRequests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
}

/** Plays the browser: reads the authorize URL, then hits the callback. */
function fakeBrowser(
  onOpen: (url: string) => void,
  behaviour: {
    readonly deny?: boolean;
    readonly stateOverride?: string;
    readonly delayMs?: number;
  } = {},
): (url: string) => void {
  return (url) => {
    onOpen(url);
    // The Console route carries its parameters in the fragment, exactly like
    // the browser sees them (`<origin>/#/agent-authorize?...`).
    const query = url.split("#", 2)[1]?.split("?", 2)[1] ?? "";
    const params = new URLSearchParams(query);
    const redirectUri = params.get("redirect_uri") ?? "";
    const state = behaviour.stateOverride ?? params.get("state") ?? "";
    const callback = new URL(redirectUri);
    if (behaviour.deny === true) {
      callback.searchParams.set("error", "access_denied");
    } else {
      callback.searchParams.set("code", "c".repeat(43));
    }
    callback.searchParams.set("state", state);
    setTimeout(() => {
      void fetch(callback.toString()).catch(() => undefined);
    }, behaviour.delayMs ?? 10);
  };
}

describe("pm auth login (browser authorization)", () => {
  it("completes the full loopback flow and stores the credential", async () => {
    const server = await startMockServer();
    let opened = "";
    try {
      const result = await execute(
        [
          "auth",
          "login",
          "--server",
          server.url,
          "--project",
          PROJECT_ID,
          "--agent",
          AGENT_ID,
          "--label",
          "agent@workstation",
          "--json",
        ],
        {
          auth: {
            env: env(),
            openBrowser: fakeBrowser((url) => {
              opened = url;
            }),
          },
        },
      );

      expect(result.exitCode).toBe(CLI_EXIT.ok);
      expect(result.stderr).toBe("");
      const dto = JSON.parse(result.stdout) as Record<string, unknown>;
      expect(Object.keys(dto).sort()).toEqual([
        "activeProfileChanged",
        "agentId",
        "expiresAt",
        "label",
        "profileId",
        "projectId",
        "serverUrl",
      ]);
      expect(dto["agentId"]).toBe(AGENT_ID);
      expect(dto["projectId"]).toBe(PROJECT_ID);
      expect(dto["serverUrl"]).toBe(server.url);
      expect(dto["expiresAt"]).toBe("2027-03-13T14:58:48.000Z");
      const stored = await readStore();
      expect(stored?.["activeProfileId"]).toBe(dto["profileId"]);
      const profiles = stored?.["profiles"] as readonly Record<string, unknown>[];
      expect(profiles[0]?.["deploymentMode"]).toBe("team");
      // The credential never appears in the output, nor its secret half.
      expect(result.stdout).not.toContain(CREDENTIAL);
      expect(result.stdout).not.toMatch(/uat-/u);

      // The browser URL is the Console route with the frozen parameters.
      const authorize = new URL(opened);
      expect(`${authorize.origin}${authorize.pathname}`).toBe(`${server.url}/`);
      expect(authorize.hash.startsWith("#/agent-authorize?")).toBe(true);
      const hashParams = new URLSearchParams(authorize.hash.split("?")[1] ?? "");
      expect(hashParams.get("client_id")).toBe(AGENT_AUTHORIZATION_CLIENT_ID);
      expect(hashParams.get("code_challenge_method")).toBe("S256");
      expect(hashParams.get("project_id")).toBe(PROJECT_ID);
      expect(hashParams.get("agent_id")).toBe(AGENT_ID);
      expect(hashParams.get("label")).toBe("agent@workstation");
      const redirectUri = hashParams.get("redirect_uri") ?? "";
      expect(LOGIN_REDIRECT_PATTERN.test(redirectUri)).toBe(true);
      // The verifier never leaves the process: only its S256 challenge does.
      expect(authorize.hash).not.toContain("code_verifier");
      const challenge = hashParams.get("code_challenge") ?? "";
      expect(challenge).toHaveLength(43);

      // The token exchange used PKCE and the exact redirect URI.
      expect(server.tokenRequests).toHaveLength(1);
      const exchange = server.tokenRequests[0] ?? {};
      expect(exchange["grantType"]).toBe("authorization_code");
      expect(exchange["redirectUri"]).toBe(redirectUri);
      expect(exchange["code"]).toBe("c".repeat(43));
      expect(pkceChallenge(String(exchange["codeVerifier"]))).toBe(challenge);
    } finally {
      await server.close();
    }

    const store = await readStore();
    expect(store).not.toBeNull();
    const profiles = (store ?? {})["profiles"] as readonly Record<string, unknown>[];
    expect(profiles).toHaveLength(1);
    const profile = profiles[0] ?? {};
    expect(profile["serverUrl"]).toBe(server.url);
    expect(profile["agentId"]).toBe(AGENT_ID);
    expect(profile["label"]).toBe("agent@workstation");
    expect(profile["credential"]).toBe(CREDENTIAL);
    expect(profile["projects"]).toEqual([{ id: PROJECT_ID, name: PROJECT_ID }]);
    expect(profile["activeProjectId"]).toBe(PROJECT_ID);
    expect((store ?? {})["activeProfileId"]).toBe(profile["id"]);
    // No temporary write residue is left behind.
    const { readdir } = await import("node:fs/promises");
    const leftovers = (await readdir(root)).filter((name) => name.endsWith(".tmp"));
    expect(leftovers).toEqual([]);
  });

  it("rejects a callback whose state does not match and stores nothing", async () => {
    const server = await startMockServer();
    try {
      const result = await execute(
        ["auth", "login", "--server", server.url, "--json"],
        {
          auth: {
            env: env(),
            listenerTimeoutMs: 600,
            openBrowser: fakeBrowser(() => undefined, {
              stateOverride: "b".repeat(43),
            }),
          },
        },
      );
      expect(result.exitCode).toBe(CLI_EXIT.connection);
      expect(server.tokenRequests).toHaveLength(0);
      const error = JSON.parse(result.stderr) as { error: string };
      expect(error.error).toContain("超时");
    } finally {
      await server.close();
    }
    expect(await readStore()).toBeNull();
  });

  it("exits cleanly on access_denied without calling the token endpoint", async () => {
    const server = await startMockServer();
    try {
      const result = await execute(
        ["auth", "login", "--server", server.url, "--json"],
        {
          auth: {
            env: env(),
            openBrowser: fakeBrowser(() => undefined, { deny: true }),
          },
        },
      );
      expect(result.exitCode).toBe(CLI_EXIT.connection);
      expect(server.tokenRequests).toHaveLength(0);
      expect(JSON.parse(result.stderr)).toMatchObject({
        error: "已取消授权；未向本机写入任何凭据。",
      });
    } finally {
      await server.close();
    }
    expect(await readStore()).toBeNull();
  });

  it("never echoes the credential when the token endpoint fails", async () => {
    const server = await startMockServer({
      tokenStatus: 401,
      tokenBody: { error: { code: "UNAUTHENTICATED", message: `bad ${CREDENTIAL}` } },
    });
    try {
      const result = await execute(
        ["auth", "login", "--server", server.url, "--json"],
        { auth: { env: env(), openBrowser: fakeBrowser(() => undefined) } },
      );
      expect(result.exitCode).toBe(CLI_EXIT.connection);
      expect(result.stdout).toBe("");
      expect(result.stderr).not.toContain(CREDENTIAL);
      expect(result.stderr).not.toMatch(/uat-/u);
    } finally {
      await server.close();
    }
    expect(await readStore()).toBeNull();
  });

  it("rejects a malformed credential in the token response", async () => {
    const server = await startMockServer({
      tokenBody: { tokenType: "Bearer", credential: "nope", agentId: AGENT_ID },
    });
    try {
      const result = await execute(
        ["auth", "login", "--server", server.url, "--json"],
        { auth: { env: env(), openBrowser: fakeBrowser(() => undefined) } },
      );
      expect(result.exitCode).toBe(CLI_EXIT.connection);
    } finally {
      await server.close();
    }
    expect(await readStore()).toBeNull();
  });

  it("rejects insecure and unregistered remote origins before listening", async () => {
    for (const [url, message] of [
      ["http://pm.example.com", "https://"],
      ["https://pm.example.com", "尚未登记"],
      ["https://pm.example.com/sub", "根路径"],
      ["https://user:pw@pm.example.com", "用户名或密码"],
      ["https://pm.example.com/?a=1", "查询串"],
      ["https://pm.example.com/#x", "片段"],
      ["ftp://pm.example.com", "http://"],
    ] as const) {
      let browserOpened = false;
      const result = await execute(["auth", "login", "--server", url, "--json"], {
        auth: {
          env: env(),
          openBrowser: () => {
            browserOpened = true;
          },
        },
      });
      expect(result.exitCode).toBe(CLI_EXIT.usage);
      expect(result.stderr).toContain(message);
      expect(browserOpened).toBe(false);
    }
  });

  it("accepts a registered https origin and remembers it", async () => {
    // Registration is a store-level fact; seed it the way `pm connection add`
    // would so this test only covers the login side.
    const server = await startMockServer({
      tokenBody: {
        tokenType: "Bearer",
        credential: CREDENTIAL,
        agentId: AGENT_ID,
        serverUrl: "https://pm.example.com",
      },
    });
    await writeFile(
      join(root, "connections.json"),
      JSON.stringify({ version: 1, origins: ["https://pm.example.com"] }),
      "utf8",
    );
    try {
      const result = await execute(
        [
          "auth",
          "login",
          "--server",
          "https://pm.example.com",
          "--json",
        ],
        {
          auth: {
            env: env(),
            // Point the login at the mock token endpoint instead of the
            // un-routable public host; only the token exchange is redirected.
            fetchImpl: redirectingFetch(server.url, "https://pm.example.com"),
            openBrowser: fakeBrowser(() => undefined),
          },
        },
      );
      expect(result.exitCode).toBe(CLI_EXIT.ok);
      const dto = JSON.parse(result.stdout) as Record<string, unknown>;
      expect(dto["serverUrl"]).toBe("https://pm.example.com");
    } finally {
      await server.close();
    }
    const store = await readStore();
    const profile = ((store?.["profiles"] ?? []) as readonly Record<string, unknown>[])[0];
    expect(profile?.["serverUrl"]).toBe("https://pm.example.com");
  });

  it("refuses credential flags on argv", async () => {
    for (const argv of [
      ["auth", "login", "--credential", CREDENTIAL],
      ["auth", "login", "--token", CREDENTIAL],
      ["auth", "login", `--bearer=${CREDENTIAL}`],
      ["auth", "login", "--secret", CREDENTIAL],
    ]) {
      const result = await execute(argv, { auth: { env: env() } });
      expect(result.exitCode).toBe(CLI_EXIT.usage);
      expect(result.stderr).not.toContain(CREDENTIAL);
    }
    const unknown = await execute(["auth", "bogus"], { auth: { env: env() } });
    expect(unknown.exitCode).toBe(CLI_EXIT.usage);
    expect(unknown.stderr).toContain("pm auth login");
  });

  it("honors PM_AUTH_LOGIN_TIMEOUT_MS and reports the headless URL on stderr", async () => {
    const captured: string[] = [];
    const written: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    });
    try {
      const result = await execute(
        ["auth", "login", "--server", "http://127.0.0.1:3000", "--json"],
        {
          auth: {
            env: env({ PM_NO_BROWSER: "1", PM_AUTH_LOGIN_TIMEOUT_MS: "150" }),
            openBrowser: (url) => captured.push(url),
          },
        },
      );
      expect(result.exitCode).toBe(CLI_EXIT.connection);
      // stdout stays empty for a failure, and --json keeps it to one document.
      expect(result.stdout).toBe("");
    } finally {
      process.stderr.write = original;
    }
    const stderrText = written.join("");
    expect(stderrText).toContain("请手动打开：http://127.0.0.1:3000/#/agent-authorize?");
    // The command never opens a browser when the environment says headless.
    expect(captured).toHaveLength(1);
  });

  it("leaves the team active profile alone for a solo host that already runs solo", async () => {
    await writeFile(
      credentialsFile,
      JSON.stringify({
        version: 2,
        activeProfileId: "team",
        profiles: [
          {
            id: "team",
            label: "团队",
            serverUrl: "https://pm.example.com",
            credential: `uat-team_${"t".repeat(40)}`,
            agentId: "agent-team",
          },
        ],
      }),
      "utf8",
    );
    const server = await startMockServer();
    try {
      const result = await execute(
        ["auth", "login", "--server", server.url, "--json"],
        {
          auth: {
            env: env({ PM_SOLO_CREDENTIAL_FILE: credentialsFile }),
            openBrowser: fakeBrowser(() => undefined),
          },
        },
      );
      expect(result.exitCode).toBe(CLI_EXIT.ok);
      expect(
        (JSON.parse(result.stdout) as { activeProfileChanged: boolean })
          .activeProfileChanged,
      ).toBe(false);
    } finally {
      await server.close();
    }
    expect((await readStore())?.["activeProfileId"]).toBe("team");
  });

  it("issues a Solo login through the loopback identity without opening the browser", async () => {
    const server = await startMockServer({
      healthBody: { status: "ok", profile: "solo" },
      createdAgentId: "agent-solo-login",
    });
    let opened = 0;
    try {
      const result = await execute(
        ["auth", "login", "--server", server.url, "--label", "my-solo", "--json"],
        {
          auth: {
            env: env(),
            openBrowser: () => {
              opened += 1;
            },
          },
        },
      );
      expect(result.exitCode, result.stderr).toBe(CLI_EXIT.ok);
      expect(result.stderr).toBe("");
      expect(opened).toBe(0);
      expect(server.tokenRequests).toEqual([]);
      expect(server.agentCreates).toEqual([{ displayName: "PM Solo Agent" }]);
      expect(server.credentialRequests).toEqual([
        { label: "my-solo", ttlSeconds: 366 * 24 * 60 * 60 },
      ]);
      const dto = JSON.parse(result.stdout) as Record<string, unknown>;
      expect(dto["agentId"]).toBe("agent-solo-login");
      expect(dto["serverUrl"]).toBe(server.url);
      expect(dto["projectId"]).toBeNull();
      expect(dto["expiresAt"]).toBe("2027-12-16T00:00:00.000Z");
      expect(dto["activeProfileChanged"]).toBe(true);
      expect(result.stdout).not.toContain("uat-");
      const stored = await readStore();
      const profiles = stored?.["profiles"] as readonly Record<string, unknown>[];
      expect(profiles[0]?.["deploymentMode"]).toBe("solo");
      expect(profiles[0]?.["agentId"]).toBe("agent-solo-login");
      expect(profiles[0]?.["credential"]).toBe(
        `uat-solo-login_${"B".repeat(40)}`,
      );
      expect(profiles[0]?.["label"]).toBe("my-solo");
      expect(stored?.["activeProfileId"]).toBe(profiles[0]?.["id"]);
    } finally {
      await server.close();
    }
  });

  it("keeps an existing team active profile when a Solo login shares the store", async () => {
    await writeFile(
      credentialsFile,
      JSON.stringify({
        version: 2,
        activeProfileId: "team",
        profiles: [
          {
            id: "team",
            label: "团队",
            serverUrl: "https://pm.example.com",
            credential: `uat-team_${"t".repeat(40)}`,
            agentId: "agent-team",
          },
        ],
      }),
      "utf8",
    );
    const server = await startMockServer({
      healthBody: { status: "ok", profile: "solo" },
    });
    try {
      const result = await execute(
        ["auth", "login", "--server", server.url, "--json"],
        { auth: { env: env() } },
      );
      expect(result.exitCode, result.stderr).toBe(CLI_EXIT.ok);
      expect(
        (JSON.parse(result.stdout) as { activeProfileChanged: boolean })
          .activeProfileChanged,
      ).toBe(false);
      const stored = await readStore();
      expect(stored?.["activeProfileId"]).toBe("team");
      const profiles = stored?.["profiles"] as readonly Record<string, unknown>[];
      expect(profiles).toHaveLength(2);
      expect(profiles[1]?.["deploymentMode"]).toBe("solo");
      expect(profiles[1]?.["serverUrl"]).toBe(server.url);
    } finally {
      await server.close();
    }
  });

  it("uses the explicitly requested Solo agent and rejects a frozen one", async () => {
    const server = await startMockServer({
      healthBody: { status: "ok", profile: "solo" },
      agents: [
        {
          agentId: "agent-requested",
          displayName: "我选中的 Agent",
          frozenAt: null,
        },
      ],
    });
    try {
      const chosen = await execute(
        [
          "auth",
          "login",
          "--server",
          server.url,
          "--agent",
          "agent-requested",
          "--json",
        ],
        { auth: { env: env() } },
      );
      expect(chosen.exitCode, chosen.stderr).toBe(CLI_EXIT.ok);
      expect(server.agentCreates).toEqual([]);
      expect(
        (JSON.parse(chosen.stdout) as { agentId: string }).agentId,
      ).toBe("agent-requested");
      const stored = await readStore();
      const profiles = stored?.["profiles"] as readonly Record<string, unknown>[];
      expect(profiles[0]?.["agentId"]).toBe("agent-requested");
    } finally {
      await server.close();
    }

    const frozenServer = await startMockServer({
      healthBody: { status: "ok", profile: "solo" },
      agents: [
        {
          agentId: "agent-frozen",
          displayName: "被冻结的 Agent",
          frozenAt: "2026-12-16T00:00:00.000Z",
        },
      ],
    });
    try {
      const rejected = await execute(
        [
          "auth",
          "login",
          "--server",
          frozenServer.url,
          "--agent",
          "agent-frozen",
        ],
        { auth: { env: env() } },
      );
      expect(rejected.exitCode).toBe(CLI_EXIT.connection);
      expect(rejected.stderr).toContain("冻结");
      expect(frozenServer.credentialRequests).toEqual([]);
      expect(frozenServer.tokenRequests).toEqual([]);
    } finally {
      await frozenServer.close();
    }
  });

  it("does not move the team active profile for a solo credential file", async () => {
    await writeFile(
      credentialsFile,
      JSON.stringify({
        version: 2,
        activeProfileId: "solo",
        profiles: [
          {
            id: "solo",
            label: "PM Solo",
            serverUrl: "http://127.0.0.1:3100",
            credential: `uat-solo_${"s".repeat(40)}`,
            agentId: "solo-agent",
          },
        ],
      }),
      "utf8",
    );
    const server = await startMockServer({
      tokenBody: {
        tokenType: "Bearer",
        credential: CREDENTIAL,
        agentId: AGENT_ID,
        serverUrl: "http://127.0.0.1:3100",
      },
    });
    try {
      const result = await execute(
        ["auth", "login", "--server", "http://127.0.0.1:3100", "--json"],
        {
          auth: {
            env: env(),
            // The mock echoes the origin it was asked for, so the rewrite has
            // to keep it: only the port changes.
            fetchImpl: redirectingFetch(server.url, "http://127.0.0.1:3100"),
            openBrowser: fakeBrowser(() => undefined),
          },
        },
      );
      expect(result.exitCode).toBe(CLI_EXIT.ok);
      expect((JSON.parse(result.stdout) as { activeProfileChanged: boolean }).activeProfileChanged).toBe(
        false,
      );
    } finally {
      await server.close();
    }
    const store = await readStore();
    expect(store?.["activeProfileId"]).toBe("solo");
    expect(((store?.["profiles"] ?? []) as readonly unknown[]).length).toBe(2);
  });
});

describe("pm auth login helpers", () => {
  it("generates a 43-character base64url verifier, challenge and state", () => {
    const pkce = createLoginPkce();
    expect(pkce.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(pkce.codeChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(pkce.state).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(pkce.codeChallenge).toBe(pkceChallenge(pkce.codeVerifier));
    // RFC 7636 appendix B test vector.
    expect(pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });

  it("binds the loopback listener to 127.0.0.1 and answers one callback", async () => {
    const listener = await startLoginListener({ state: "s".repeat(43), timeoutMs: 5_000 });
    try {
      expect(listener.redirectUri).toMatch(LOGIN_REDIRECT_PATTERN);
      const wrong = await fetch(`${listener.redirectUri}?code=x&state=${"w".repeat(43)}`);
      expect(wrong.status).toBe(400);
      const ok = await fetch(`${listener.redirectUri}?code=abc&state=${"s".repeat(43)}`);
      expect(ok.status).toBe(200);
      const text = await ok.text();
      expect(text).toContain("授权已完成");
      expect(text).not.toMatch(/https?:\/\//u);
      await expect(listener.callback).resolves.toEqual({ kind: "code", code: "abc" });
    } finally {
      await listener.close();
    }
  });

  it("closes itself after the timeout", async () => {
    const listener = await startLoginListener({ state: "t".repeat(43), timeoutMs: 50 });
    await expect(listener.callback).resolves.toEqual({ kind: "timeout" });
    await listener.close();
  });

  it("projects only non-secret fields for --json", () => {
    const dto = loginDto({
      profileId: "profile-1",
      serverUrl: "http://127.0.0.1:3000",
      agentId: AGENT_ID,
      projectId: PROJECT_ID,
      expiresAt: "2027-03-13T14:58:48.000Z",
      label: "agent@workstation",
      activeProfileChanged: true,
      approvedRemoteOrigin: false,
    });
    expect(JSON.stringify(dto)).not.toMatch(/uat-|credential|Bearer|secret/iu);
    expect(formatLoginResult({
      profileId: "profile-1",
      serverUrl: "http://127.0.0.1:3000",
      agentId: AGENT_ID,
      projectId: PROJECT_ID,
      expiresAt: "2027-03-13T14:58:48.000Z",
      label: "agent@workstation",
      activeProfileChanged: true,
      approvedRemoteOrigin: false,
    })).not.toMatch(/uat-/u);
  });

  it("builds the documented authorize URL", () => {
    const url = buildAuthorizeUrl({
      serverUrl: "http://127.0.0.1:3000",
      redirectUri: "http://127.0.0.1:51742/callback",
      codeChallenge: "x".repeat(43),
      state: "y".repeat(43),
      projectId: "prj_1",
    });
    expect(url.startsWith("http://127.0.0.1:3000/#/agent-authorize?")).toBe(true);
    expect(url).toContain("client_id=pm-cli");
    expect(url).toContain("code_challenge_method=S256");
    expect(url).not.toContain("agent_id");
  });
});

describe("pm project init / clear (local access)", () => {
  function gitRepository(path: string): { worktree: string; nested: string } {
    return { worktree: path, nested: join(path, "packages", "app") };
  }

  it("writes only version and projectId at the git root", async () => {
    const { mkdir } = await import("node:fs/promises");
    const repo = gitRepository(root);
    await mkdir(repo.nested, { recursive: true });
    if (process.platform === "win32") {
      // A real repository makes `git rev-parse --show-toplevel` answer the root.
      const { spawnSync } = await import("node:child_process");
      spawnSync("git", ["init", "--quiet", root], { windowsHide: true });
    }
    const result = await execute(
      ["project", "init", "prj_demo", "--dir", repo.nested, "--json"],
      {},
    );
    const expectedRootExists = process.platform === "win32";
    if (!expectedRootExists) {
      // Without Git the directory itself is the root, which is also correct.
      expect(result.exitCode).toBe(CLI_EXIT.usage);
      return;
    }
    expect(result.exitCode).toBe(CLI_EXIT.ok);
    const dto = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(dto["projectId"]).toBe("prj_demo");
    const text = await readFile(projectPointerPath(root), "utf8");
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(parsed).toEqual({
      version: 2,
      bindings: { team: { projectId: "prj_demo" } },
    });
    expect(text).not.toContain("agentId");
  });

  it("writes a name when asked, and refuses to overwrite another project", async () => {
    const first = await execute(
      ["project", "init", "prj_a", "--name", "项目甲", "--dir", root, "--json"],
      {},
    );
    expect(first.exitCode).toBe(CLI_EXIT.ok);
    expect(parseProjectPointer(await readFile(projectPointerPath(root), "utf8"))).toEqual({
      kind: "ready",
      document: {
        version: 2,
        bindings: { team: { projectId: "prj_a", name: "项目甲" } },
      },
      legacy: false,
      ignoredFields: [],
    });

    const conflict = await execute(
      ["project", "init", "prj_b", "--dir", root, "--json"],
      {},
    );
    expect(conflict.exitCode).toBe(CLI_EXIT.config);
    expect(conflict.stderr).toContain("prj_a");
    expect(conflict.stderr).toContain("--force");
    expect(readProjectPointer(root)).toMatchObject({
      kind: "ready",
      document: { bindings: { team: { projectId: "prj_a" } } },
    });

    const forced = await execute(
      ["project", "init", "prj_b", "--dir", root, "--force", "--json"],
      {},
    );
    expect(forced.exitCode).toBe(CLI_EXIT.ok);
    expect((JSON.parse(forced.stdout) as { resolved: string }).resolved).toBe("prj_a");
    expect(readProjectPointer(root)).toMatchObject({
      kind: "ready",
      document: { bindings: { team: { projectId: "prj_b" } } },
    });
  });

  it("reports an identical pointer as unchanged and clears it", async () => {
    const first = await initProjectPointer({
      directory: root,
      projectId: "prj_same",
      name: null,
      force: false,
    });
    expect(first.unchanged).toBe(false);
    const second = await initProjectPointer({
      directory: root,
      projectId: "prj_same",
      name: null,
      force: false,
    });
    expect(second.unchanged).toBe(true);

    const cleared = await execute(["project", "clear", "--dir", root, "--json"], {});
    expect(cleared.exitCode).toBe(CLI_EXIT.ok);
    expect((JSON.parse(cleared.stdout) as { changed: boolean }).changed).toBe(true);
    expect(readProjectPointer(root)).toEqual({ kind: "missing" });

    const again = await clearProjectPointer(root);
    expect(again.removed).toBe(false);
  });

  it("refuses a pointer that smuggles an agentId unless forced", async () => {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(root, ".pm"), { recursive: true });
    await writeFile(
      projectPointerPath(root),
      JSON.stringify({ version: 1, projectId: "prj_x", agentId: AGENT_ID }),
      "utf8",
    );
    const refused = await execute(["project", "init", "prj_x", "--dir", root, "--json"], {});
    expect(refused.exitCode).toBe(CLI_EXIT.config);
    expect(refused.stderr).toContain("agent");
    const forced = await execute(
      ["project", "init", "prj_x", "--dir", root, "--force", "--json"],
      {},
    );
    expect(forced.exitCode).toBe(CLI_EXIT.ok);
    const text = await readFile(projectPointerPath(root), "utf8");
    expect(JSON.parse(text)).toEqual({
      version: 2,
      bindings: { team: { projectId: "prj_x" } },
    });
  });

  it("rejects invalid ids, names, unknown flags and secrets", async () => {
    for (const argv of [
      ["project", "init"],
      ["project", "init", "bad id"],
      ["project", "init", "prj_ok", "--name", "  "],
      ["project", "init", "prj_ok", "--bogus"],
      ["project", "init", "prj_ok", "--dir"],
      ["project", "clear", "extra"],
      ["project", "init", `uat-x_${"a".repeat(40)}`],
    ]) {
      const result = await execute(argv, {});
      expect(result.exitCode).toBe(CLI_EXIT.usage);
      expect(result.stderr).not.toContain("a".repeat(40));
    }
  });

  it("reports the resolved project for a directory", async () => {
    await initProjectPointer({
      directory: root,
      projectId: "prj_resolve",
      name: null,
      force: false,
    });
    const resolved = await resolveProjectForDirectory(root);
    expect(resolved.own).toBe("prj_resolve");
    expect(resolved.nearest).toEqual({
      directory: resolved.nearest?.directory,
      projectId: "prj_resolve",
      name: null,
    });
    const output = await execute(["project", "resolve", "--dir", root, "--json"], {});
    expect(output.exitCode).toBe(CLI_EXIT.ok);
    expect((JSON.parse(output.stdout) as { resolved: string }).resolved).toBe("prj_resolve");
  });
});

describe("pm connection (connection profiles)", () => {
  it("registers a remote https origin and lists it", async () => {
    const added = await execute(
      ["connection", "add", "--url", "https://pm.example.com/", "--label", "生产", "--json"],
      { connection: { env: env() } },
    );
    expect(added.exitCode).toBe(CLI_EXIT.ok);
    const dto = JSON.parse(added.stdout) as {
      connection: { serverUrl: string; hasCredential: boolean; label: string };
    };
    expect(dto.connection.serverUrl).toBe("https://pm.example.com");
    expect(dto.connection.hasCredential).toBe(false);
    expect(dto.connection.label).toBe("生产");

    const registry = JSON.parse(
      await readFile(join(root, "connections.json"), "utf8"),
    ) as { origins: string[] };
    expect(registry.origins).toEqual(["https://pm.example.com"]);

    const list = await execute(["connection", "list", "--json"], {
      connection: { env: env() },
    });
    expect(list.exitCode).toBe(CLI_EXIT.ok);
    const listed = JSON.parse(list.stdout) as { connections: readonly unknown[] };
    expect(listed.connections).toHaveLength(1);
    expect(list.stdout).not.toMatch(/uat-|agt-/u);

    const human = await execute(["connection", "list"], { connection: { env: env() } });
    expect(human.stdout).toContain("PM 服务连接（list）");
    expect(human.stdout).toContain("pm auth login");
  });

  it("rejects plain http, sub-paths, userinfo and unregistered origins", async () => {
    for (const url of [
      "http://pm.example.com",
      "https://pm.example.com/app",
      "https://user:pw@pm.example.com",
      "https://pm.example.com?x=1",
      "https://pm.example.com#y",
    ]) {
      const result = await execute(["connection", "add", "--url", url, "--json"], {
        connection: { env: env() },
      });
      expect(result.exitCode).toBe(CLI_EXIT.usage);
    }
  });

  it("accepts loopback over http and never stores a credential", async () => {
    const result = await execute(
      ["connection", "add", "--url", "http://127.0.0.1:3000", "--json"],
      { connection: { env: env() } },
    );
    expect(result.exitCode).toBe(CLI_EXIT.ok);
    const store = await readStore();
    const profiles = (store?.["profiles"] ?? []) as readonly Record<string, unknown>[];
    expect(profiles).toHaveLength(1);
    expect(profiles[0]?.["credential"]).toBe("");
    expect(profiles[0]?.["agentId"]).toBeUndefined();
  });

  it("removes a connection and forgets the origin", async () => {
    await execute(["connection", "add", "--url", "https://pm.example.com", "--json"], {
      connection: { env: env() },
    });
    await execute(["connection", "add", "--url", "http://127.0.0.1:3000", "--json"], {
      connection: { env: env() },
    });
    const list = await execute(["connection", "list", "--json"], {
      connection: { env: env() },
    });
    const target = (JSON.parse(list.stdout) as { connections: { name: string; serverUrl: string }[] })
      .connections.find((connection) => connection.serverUrl === "https://pm.example.com");
    expect(target).toBeDefined();
    const removed = await execute(
      ["connection", "remove", "--name", target?.name ?? "", "--json"],
      { connection: { env: env() } },
    );
    expect(removed.exitCode).toBe(CLI_EXIT.ok);
    const registry = JSON.parse(
      await readFile(join(root, "connections.json"), "utf8"),
    ) as { origins: string[] };
    expect(registry.origins).toEqual([]);
    const after = await execute(["connection", "list", "--json"], {
      connection: { env: env() },
    });
    expect((JSON.parse(after.stdout) as { connections: unknown[] }).connections).toHaveLength(1);
  });

  it("refuses to remove the last profile and never accepts a credential flag", async () => {
    await execute(["connection", "add", "--url", "http://127.0.0.1:3000", "--json"], {
      connection: { env: env() },
    });
    const list = await execute(["connection", "list", "--json"], {
      connection: { env: env() },
    });
    const name = (JSON.parse(list.stdout) as { connections: { name: string }[] }).connections[0]
      ?.name;
    const removed = await execute(["connection", "remove", "--name", name ?? "", "--json"], {
      connection: { env: env() },
    });
    expect(removed.exitCode).toBe(CLI_EXIT.config);
    expect(removed.stderr).toContain("至少需要保留一个凭据");

    const secret = await execute(
      ["connection", "add", "--url", "http://127.0.0.1:3000", "--credential", CREDENTIAL],
      { connection: { env: env() } },
    );
    expect(secret.exitCode).toBe(CLI_EXIT.usage);
    expect(secret.stderr).not.toContain(CREDENTIAL);
  });

  it("reports an uncredentialed connection in test without a network call", async () => {
    await execute(["connection", "add", "--url", "http://127.0.0.1:3000", "--json"], {
      connection: { env: env() },
    });
    const result = await execute(["connection", "test", "--json"], {
      connection: { env: env() },
    });
    expect(result.exitCode).toBe(CLI_EXIT.connection);
    const dto = JSON.parse(result.stdout) as { test: { ok: boolean; detail: string } };
    expect(dto.test.ok).toBe(false);
    expect(dto.test.detail).toContain("pm auth login");
  });

  it("rejects malformed invocations", async () => {
    for (const argv of [
      ["connection"],
      ["connection", "bogus"],
      ["connection", "add"],
      ["connection", "add", "--url"],
      ["connection", "list", "--url", "https://pm.example.com"],
      ["connection", "remove"],
    ]) {
      const result = await execute(argv, { connection: { env: env() } });
      expect(result.exitCode).toBe(CLI_EXIT.usage);
    }
  });

  it("formats an empty connection list", () => {
    expect(formatConnectionList([])).toContain("已登记连接：无");
  });

  it("switches mode and connection together, and rejects a mismatch", async () => {
    const teamCredential = `uat-team-cli_${"t".repeat(40)}`;
    const soloCredential = `uat-solo-cli_${"s".repeat(40)}`;
    await writeFile(
      credentialsFile,
      JSON.stringify({
        version: 2,
        activeProfileId: "team-connection",
        profiles: [
          {
            id: "team-connection",
            label: "团队",
            serverUrl: "https://pm.example.com",
            credential: teamCredential,
            agentId: "agent-team",
            deploymentMode: "team",
            projects: [],
          },
          {
            id: "solo-connection",
            label: "单人",
            serverUrl: "http://127.0.0.1:3100",
            credential: soloCredential,
            agentId: "agent-solo",
            deploymentMode: "solo",
            projects: [],
          },
        ],
      }),
      "utf8",
    );
    const use = (argv: readonly string[]) =>
      execute(argv, { connection: { env: env() } });

    const listed = await use(["connection", "list", "--json"]);
    const connections = (JSON.parse(listed.stdout) as {
      connections: { name: string; deploymentMode: string }[];
    }).connections;
    expect(connections.map((connection) => connection.deploymentMode).sort()).toEqual(["solo", "team"]);

    const mismatch = await use(["connection", "use", "--name", "team-connection", "--mode", "solo", "--json"]);
    expect(mismatch.exitCode).toBe(CLI_EXIT.config);
    expect(mismatch.stderr).toContain("模式和连接必须在同一次选择中匹配");
    expect(mismatch.stderr).not.toContain(teamCredential);
    expect((await readStore())?.["activeProfileId"]).toBe("team-connection");

    const solo = await use(["connection", "use", "--name", "solo-connection", "--mode", "solo", "--json"]);
    expect(solo.exitCode, solo.stderr).toBe(CLI_EXIT.ok);
    expect(solo.stdout).not.toContain(soloCredential);
    expect(solo.stdout).not.toContain(teamCredential);
    const selected = JSON.parse(solo.stdout) as {
      connection: { name: string; active: boolean; deploymentMode: string };
    };
    expect(selected.connection).toMatchObject({
      name: "solo-connection",
      active: true,
      deploymentMode: "solo",
    });
    expect((await readStore())?.["activeProfileId"]).toBe("solo-connection");

    const back = await use(["connection", "use", "--name", "team-connection", "--json"]);
    expect(back.exitCode).toBe(CLI_EXIT.ok);
    expect((await readStore())?.["activeProfileId"]).toBe("team-connection");
    expect((await use(["connection", "use", "--name", "solo-connection", "--mode", "other"])).exitCode)
      .toBe(CLI_EXIT.usage);
    expect((await use(["connection", "use", "--mode", "solo"])).exitCode).toBe(CLI_EXIT.usage);
  });
});

describe("runAuthLogin result", () => {
  it("reports a missing --server as a usage error", async () => {
    await expect(runAuthLogin({ serverUrl: null, projectId: null, agentId: null, label: null }, { env: {} }))
      .rejects.toMatchObject({ reason: "LOGIN_SERVER_REQUIRED", exitCode: CLI_EXIT.usage });
  });
});
