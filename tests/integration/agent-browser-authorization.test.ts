/**
 * I192 end-to-end acceptance for local access/D6: the browser one-click
 * authorization chain, exercised through the real product surfaces.
 *
 * The chain under test is the whole contract, not a mock of it:
 *
 * 1. a real `node:http` server with real PGlite storage migrated to the current schema;
 * 2. a real account created by invitation and logged in with a password, which
 *    yields the HttpOnly `cs_` Console session cookie;
 * 3. `pm auth login` from `@pm-platform/cli`, whose loopback listener receives
 *    the callback the "browser" plays here by calling the two Console
 *    confirmation endpoints with that cookie;
 * 4. the anonymous loopback token exchange that mints the device `uat-`
 *    credential and writes the temporary `credentials.json`;
 * 5. the shared MCP host (`@pm-platform/mcp-host`) reading that file, resolving
 *    the caller's `sourceDirectory` through `.pm/project.json` and writing a
 *    Brief and an Item;
 * 6. the project audit rows that must show `actor = 下属 Agent` and
 *    `onBehalfOf = 认证用户`.
 *
 * No assertion ever prints a credential, an authorization code or a verifier.
 * The code is compared by hash; the credential only by its documented shape.
 */
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPrincipal } from "@pm-platform/core";
import type { Principal } from "@pm-platform/core";
import { runAuthLogin } from "@pm-platform/cli";
import { createMcpHostProxy } from "@pm-platform/mcp-host";
import {
  createLocalTenantAccess,
  createPmApplication,
  createPmHttpServer,
  createPmMcpHttpServer,
  LocalTokenAuthenticator,
} from "@pm-platform/server";
import type { PmApplication } from "@pm-platform/server";
import { createPmClient } from "@pm-platform/sdk";
import type { PmClient, SdkFetch, SdkResponse } from "@pm-platform/sdk";
import {
  AgentAuthorizationStorage,
  AgentCredentialStorage,
  AgentGovernanceStorage,
  ConsoleSessionStorage,
  IdentityStorage,
  MembershipStorage,
  SCHEMA_VERSION,
  UserCredentialStorage,
} from "@pm-platform/storage";
import type { Server } from "node:http";
import type { StorageFixture } from "./helpers/pglite-runner.js";
import { createStorageFixture } from "./helpers/pglite-runner.js";
import {
  bootstrapInput,
  createAudit,
  createIdentity,
  readRevision,
} from "./helpers/fixtures.js";
import type { IdentityFixture } from "./helpers/fixtures.js";

vi.setConfig({ testTimeout: 180_000 });

const OWNER_TOKEN = "owner-token-agent-browser-auth-0123456789";
const ACCOUNT_PASSWORD = "browser-authorize-passphrase-1";
const ACCOUNT_LOGIN = "alice@example.com";
const CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const UAT_PATTERN = /^uat-[A-Za-z0-9-]{1,64}_[A-Za-z0-9_-]{32,128}$/u;

let fixture: StorageFixture | undefined;
let identity: IdentityFixture;
let consoleSessions: ConsoleSessionStorage;
let identities: IdentityStorage;
let agents: AgentCredentialStorage;
let userCredentials: UserCredentialStorage;
let governance: AgentGovernanceStorage;
let authorizations: AgentAuthorizationStorage;
let authenticator: LocalTokenAuthenticator;
let application: PmApplication;
/**
 * One origin serves `/v1` and `/mcp`, exactly like the production runtime
 * (`local-production.ts` multiplexes both onto one listener). The credential
 * the CLI writes therefore addresses both surfaces, which is what a host
 * expects.
 */
let baseUrl = "";
const servers: Server[] = [];
const temporaryDirectories: string[] = [];

function active(): StorageFixture {
  if (fixture === undefined) {
    throw new Error("The agent-authorization fixture is not initialized.");
  }
  return fixture;
}

async function listen(server: Server): Promise<string> {
  servers.push(server);
  return await new Promise<string>((resolveUrl, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("Expected a TCP server address."));
        return;
      }
      resolveUrl(`http://127.0.0.1:${String(address.port)}`);
    });
  });
}

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

/* -------------------------------------------------------------------------- */
/* Browser-side cookie transport                                              */
/* -------------------------------------------------------------------------- */

interface CookieJar {
  /** `pm_console_session=<token>` exactly as a browser would replay it. */
  value: string | null;
}

/**
 * Minimal browser-like cookie transport for the Node SDK: captures the single
 * `Set-Cookie` and replays its `name=value` on later cookie-only requests.
 */
function cookieFetch(jar: CookieJar): SdkFetch {
  return async (request) => {
    const headers: Record<string, string> = { ...request.headers };
    if (jar.value !== null && headers["Authorization"] === undefined) {
      headers["Cookie"] = jar.value;
    }
    const response = await fetch(request.url, {
      method: request.method,
      headers,
      ...(request.body === undefined ? {} : { body: request.body }),
      redirect: "error",
    });
    const setCookie = response.headers.get("set-cookie");
    if (setCookie !== null) {
      const match = /^pm_console_session=([^;]*)/u.exec(setCookie);
      jar.value = match?.[1] ? `pm_console_session=${match[1]}` : null;
    }
    const text = await response.text();
    return {
      status: response.status,
      ok: response.status >= 200 && response.status < 300,
      headers: { get: (name: string): string | null => response.headers.get(name) },
      text: () => Promise.resolve(text),
    } satisfies SdkResponse;
  };
}

interface ConsoleResponse {
  readonly status: number;
  readonly text: string;
  readonly body: Record<string, unknown>;
}

/**
 * A Console-origin POST exactly as the `#/agent-authorize` page sends it:
 * `cs_` cookie, same origin, `X-PM-Console: 1` and JSON.
 */
async function postConsole(
  path: string,
  body: Record<string, unknown>,
  jar: CookieJar,
): Promise<ConsoleResponse> {
  const origin = new URL(baseUrl).origin;
  const response = await fetch(`${origin}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-pm-console": "1",
      origin,
      ...(jar.value === null ? {} : { cookie: jar.value }),
    },
    body: JSON.stringify(body),
    redirect: "error",
  });
  const text = await response.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  return { status: response.status, text, body: parsed };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Expected a JSON object.");
  }
  return value as Record<string, unknown>;
}

/** Reads one string field of a JSON body; a non-string is a protocol failure. */
function stringField(body: Record<string, unknown>, name: string): string {
  const value = body[name];
  return typeof value === "string" ? value : "";
}

/* -------------------------------------------------------------------------- */
/* MCP host                                                                   */
/* -------------------------------------------------------------------------- */

interface HostCall {
  readonly id: number;
  readonly result?: {
    readonly isError?: boolean;
    readonly structuredContent?: unknown;
    readonly content?: readonly { readonly text?: string }[];
  };
  readonly error?: { readonly code?: number; readonly message?: string };
}

/**
 * Drives the shared MCP host exactly like a generic host session: the
 * host reads the credential file, resolves the working directory locally and
 * forwards the resolved project id only.
 */
async function callHostTool(
  env: NodeJS.ProcessEnv,
  toolName: string,
  args: Record<string, unknown>,
): Promise<HostCall> {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines: string[] = [];
  let buffer = "";
  output.on("data", (chunk: Buffer | string) => {
    buffer += String(chunk);
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line.length > 0) {
        lines.push(line);
      }
      index = buffer.indexOf("\n");
    }
  });
  const proxy = createMcpHostProxy({ input, output, env });
  proxy.start();
  const id = 1;
  input.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    })}\n`,
  );
  const deadline = Date.now() + 30_000;
  try {
    for (;;) {
      for (const line of lines) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line) as unknown;
        } catch {
          continue;
        }
        if (asRecord(parsed)["id"] === id) {
          return parsed as HostCall;
        }
      }
      if (Date.now() >= deadline) {
        throw new Error(`The MCP host did not answer ${toolName} in time.`);
      }
      await new Promise((resolveDelay) => {
        setTimeout(resolveDelay, 25);
      });
    }
  } finally {
    await proxy.close();
  }
}

function hostStructured(call: HostCall): Record<string, unknown> {
  expect(call.error).toBeUndefined();
  const result = call.result;
  expect(result).toBeDefined();
  if (result?.isError === true) {
    // The envelope carries only the safe error; repeating it makes a failing
    // run diagnosable without printing a credential.
    throw new Error(`The host tool failed: ${JSON.stringify(result.structuredContent)}`);
  }
  return asRecord(result?.structuredContent);
}

/* -------------------------------------------------------------------------- */
/* Fixture                                                                    */
/* -------------------------------------------------------------------------- */

beforeEach(async () => {
  fixture = await createStorageFixture();
  // Schema 14 drops the Git association tables (PM/Git separation); later
  // migrations, including entity history and Brief entries, still apply.
  expect(active().migrations.currentVersion).toBe(SCHEMA_VERSION);
  expect(active().migrations.appliedVersions).toContain(14);

  identity = createIdentity({ suffix: "browser-auth" });
  await active().storage.bootstrapProject(bootstrapInput(identity));

  consoleSessions = new ConsoleSessionStorage(active().runner);
  identities = new IdentityStorage(active().runner);
  agents = new AgentCredentialStorage(active().runner);
  userCredentials = new UserCredentialStorage(active().runner);
  governance = new AgentGovernanceStorage(active().runner);
  authorizations = new AgentAuthorizationStorage(
    active().runner,
    userCredentials,
  );
  authenticator = new LocalTokenAuthenticator(
    { ownerToken: OWNER_TOKEN, owner: identity.principal },
    consoleSessions,
    agents,
    userCredentials,
    governance,
  );
  application = createPmApplication({
    storage: active().storage,
    clock: () => new Date(),
    idGenerator: (() => {
      let count = 0;
      return () => {
        count += 1;
        return `agent-browser-${String(count)}`;
      };
    })(),
  });

  const api = createPmHttpServer({
    storage: active().storage,
    authenticator,
    consoleSessions,
    identity: identities,
    identityTenantId: identity.project.tenantId,
    tenantAccess: createLocalTenantAccess(identity.principal.id),
    agentCredentials: agents,
    userCredentials,
    agentGovernance: governance,
    agentAuthorizations: authorizations,
    consoleExchangeLimiter: () => true,
    agentAuthorizationLimiter: () => true,
  });
  const mcp = createPmMcpHttpServer({
    application,
    authenticator,
    agentCredentials: agents,
  });
  const composed = createServer((request, response) => {
    const pathname = (request.url ?? "/").split("?", 2)[0] ?? "/";
    if (pathname === "/mcp") {
      mcp.emit("request", request, response);
      return;
    }
    api.emit("request", request, response);
  });
  baseUrl = await listen(composed);
});

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolveClose) => {
      server.close(() => {
        resolveClose();
      });
    });
  }
  await fixture?.cleanup();
  fixture = undefined;
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 }).catch(
      () => undefined,
    );
  }
});

/* -------------------------------------------------------------------------- */
/* Setup helpers                                                              */
/* -------------------------------------------------------------------------- */

interface InvitedAccount {
  readonly principalId: string;
  readonly principal: Principal;
  readonly jar: CookieJar;
  readonly client: PmClient;
}

/**
 * Creates an invited account, sets its password through the one-time code and
 * then logs in with the account password, which is the human Console session
 * the authorization page runs under.
 */
async function createLoggedInAccount(
  ownerClient: PmClient,
): Promise<InvitedAccount> {
  const created = await ownerClient.createPrincipal({
    displayName: "Alice",
    loginName: ACCOUNT_LOGIN,
  });
  const invitation = await ownerClient.createInvitation({
    principalId: created.principalId,
    purpose: "invite",
  });
  const jar: CookieJar = { value: null };
  const bootstrapClient = createPmClient({
    baseUrl: baseUrl,
    fetchImpl: cookieFetch(jar),
  });
  await bootstrapClient.exchangeInvitation({
    code: invitation.code,
    password: ACCOUNT_PASSWORD,
    rememberDevice: false,
  });

  // A fresh login proves the account password path, not just the invitation.
  const loginJar: CookieJar = { value: null };
  const client = createPmClient({
    baseUrl: baseUrl,
    fetchImpl: cookieFetch(loginJar),
  });
  const session = await client.login({
    loginName: ACCOUNT_LOGIN,
    password: ACCOUNT_PASSWORD,
    rememberDevice: false,
  });
  expect(session.sessionToken).toMatch(/^cs_[A-Za-z0-9_-]{43}$/u);
  expect(loginJar.value).not.toBeNull();
  const principal = createPrincipal({
    id: created.principalId,
    kind: "user",
    tenantId: identity.project.tenantId,
    displayName: "Alice",
    authSubject: `password|${ACCOUNT_LOGIN}`,
    createdAt: new Date().toISOString(),
  });
  return { principalId: created.principalId, principal, jar: loginJar, client };
}

/** Grants a membership through the storage command surface. */
async function grant(
  principalId: string,
  role: "owner" | "agent",
  auditActor: Principal,
  suffix: string,
): Promise<void> {
  const revision = await readRevision(active().db, identity.project.id);
  const memberships = new MembershipStorage(active().runner);
  await memberships.grantMembership({
    projectId: identity.project.id,
    expectedRevision: revision ?? 1,
    idempotencyKey: `grant-${suffix}`,
    audit: createAudit(auditActor, {
      requestId: `request-grant-${suffix}`,
      correlationId: `correlation-grant-${suffix}`,
    }),
    eventId: `event-grant-${suffix}`,
    occurredAt: new Date().toISOString(),
    commandInput: {
      membershipId: `membership-${suffix}`,
      principalId,
      role,
    },
    membershipId: `membership-${suffix}`,
    principalId,
    role,
  });
}

/* -------------------------------------------------------------------------- */
/* The end-to-end chain                                                       */
/* -------------------------------------------------------------------------- */

describe("browser agent authorization end to end (local access)", () => {
  it("authorizes from a Console session, mints a device credential and writes as the agent", async () => {
    const ownerClient = createPmClient({
      baseUrl: baseUrl,
      tokenProvider: () => OWNER_TOKEN,
    });
    const account = await createLoggedInAccount(ownerClient);

    // The account owns the project and owns the subordinate agent, which is the
    // only combination the confirmation page accepts (browser authorization item 2).
    await grant(account.principalId, "owner", identity.principal, "alice-owner");
    const created = await agents.createAgent({
      tenantId: identity.project.tenantId,
      actor: account.principal,
      displayName: "下属 Agent",
      now: new Date(),
    });
    await grant(created.agentId, "agent", account.principal, "alice-agent");

    const workspace = await temporaryDirectory("pm-browser-auth-work-");
    const credentialsFile = join(workspace, "credentials.json");
    const repository = join(workspace, "repo");
    await mkdir(join(repository, ".pm"), { recursive: true });
    await writeFile(
      join(repository, ".pm", "project.json"),
      `${JSON.stringify({ version: 1, projectId: identity.project.id }, null, 2)}\n`,
      "utf8",
    );

    // What the Console page saw and returned; nothing secret is kept here
    // beyond the one-time code, which is compared by hash only.
    let contextBody: Record<string, unknown> = {};
    let grantedCode = "";
    let grantedRedirectUri = "";
    let browserFailure: unknown = null;

    /** Plays the browser: opens `#/agent-authorize`, confirms, hits callback. */
    const openBrowser = (url: string): void => {
      void (async () => {
        try {
          const authorize = new URL(url);
          expect(`${authorize.origin}${authorize.pathname}`).toBe(
            `${baseUrl}/`,
          );
          expect(authorize.hash.startsWith("#/agent-authorize?")).toBe(true);
          const params = new URLSearchParams(authorize.hash.split("?")[1] ?? "");
          const redirectUri = params.get("redirect_uri") ?? "";
          const state = params.get("state") ?? "";
          const requestBody: Record<string, unknown> = {
            clientId: params.get("client_id") ?? "",
            redirectUri,
            codeChallenge: params.get("code_challenge") ?? "",
            codeChallengeMethod: params.get("code_challenge_method") ?? "",
          };
          const requestedProject = params.get("project_id");
          const requestedAgent = params.get("agent_id");
          const label = params.get("label");
          if (requestedProject !== null) {
            requestBody["projectId"] = requestedProject;
          }
          if (requestedAgent !== null) {
            requestBody["agentId"] = requestedAgent;
          }
          if (label !== null) {
            requestBody["label"] = label;
          }

          const context = await postConsole(
            "/v1/agent-authorizations/context",
            requestBody,
            account.jar,
          );
          if (context.status !== 200) {
            throw new Error(`context failed with ${String(context.status)}`);
          }
          contextBody = context.body;

          const grantResponse = await postConsole(
            "/v1/agent-authorizations",
            requestBody,
            account.jar,
          );
          if (grantResponse.status !== 200) {
            throw new Error(`grant failed with ${String(grantResponse.status)}`);
          }
          grantedCode = stringField(grantResponse.body, "code");
          grantedRedirectUri = stringField(grantResponse.body, "redirectUri");

          // The top-level navigation the page performs after the click.
          const callback = new URL(grantedRedirectUri);
          callback.searchParams.set("code", grantedCode);
          callback.searchParams.set("state", state);
          const answered = await fetch(callback.toString(), {
            redirect: "error",
          });
          await answered.text();
          expect(answered.status).toBe(200);
        } catch (error) {
          browserFailure = error;
        }
      })();
    };

    // `pm auth login`: real PKCE, real loopback listener, real token exchange,
    // real credential file write.
    const login = await runAuthLogin(
      {
        serverUrl: baseUrl,
        projectId: identity.project.id,
        agentId: created.agentId,
        label: "agent@workstation",
      },
      {
        env: { PM_CONNECTION_FILE: credentialsFile },
        openBrowser,
        listenerTimeoutMs: 60_000,
      },
    );
    expect(browserFailure).toBeNull();
    expect(login.serverUrl).toBe(baseUrl);
    expect(login.agentId).toBe(created.agentId);
    expect(login.projectId).toBe(identity.project.id);
    expect(login.expiresAt).not.toBeNull();
    expect(login.activeProfileChanged).toBe(true);

    // The context the confirmation page received: the logged-in human, the
    // project they can authorize against and only their own unfrozen agent.
    expect(asRecord(contextBody["user"])["displayName"]).toBe("Alice");
    expect(contextBody["selectedProjectId"]).toBe(identity.project.id);
    expect(contextBody["canManageMemberships"]).toBe(true);
    expect(
      (contextBody["projects"] as readonly Record<string, unknown>[]).map(
        (project) => project["id"],
      ),
    ).toContain(identity.project.id);
    expect(contextBody["candidates"]).toEqual([
      {
        id: created.agentId,
        displayName: "下属 Agent",
        projectRole: "agent",
        effectiveRole: "agent",
      },
    ]);

    // A single-use, 90 second code bound to the loopback redirect.
    expect(grantedCode).toMatch(CODE_PATTERN);
    expect(grantedRedirectUri).toMatch(
      /^http:\/\/127\.0\.0\.1:[0-9]{1,5}\/callback$/u,
    );

    // Storage keeps only the SHA-256 digest and marks the code consumed.
    const codeRow = await active().db.query<{
      code_hash: string;
      code_challenge: string;
      redirect_uri: string;
      consumed_at: string | null;
      client_id: string;
    }>(
      `SELECT code_hash, code_challenge, redirect_uri, consumed_at, client_id
         FROM agent_authorization_codes WHERE project_id = $1`,
      [identity.project.id],
    );
    expect(codeRow.rows).toHaveLength(1);
    const storedCode = codeRow.rows[0];
    expect(storedCode?.code_hash).toBe(
      createHash("sha256").update(grantedCode, "utf8").digest("hex"),
    );
    expect(storedCode?.code_hash).not.toContain(grantedCode);
    expect(storedCode?.code_challenge).toMatch(CODE_PATTERN);
    expect(storedCode?.redirect_uri).toBe(grantedRedirectUri);
    expect(storedCode?.client_id).toBe("pm-cli");
    expect(storedCode?.consumed_at).not.toBeNull();

    // The credential file holds a device credential for the confirmed project;
    // it is read here only to assert shape, never echoed.
    const store = JSON.parse(await readFile(credentialsFile, "utf8")) as {
      readonly activeProfileId: string;
      readonly profiles: readonly Record<string, unknown>[];
    };
    expect(store.activeProfileId).toBe(login.profileId);
    const profile = store.profiles.find(
      (entry) => entry["id"] === login.profileId,
    );
    expect(profile).toBeDefined();
    expect(profile?.["serverUrl"]).toBe(baseUrl);
    expect(profile?.["agentId"]).toBe(created.agentId);
    expect(profile?.["activeProjectId"]).toBe(identity.project.id);
    expect(profile?.["label"]).toBe("agent@workstation");
    expect(String(profile?.["credential"])).toMatch(UAT_PATTERN);

    /* ---------------------------------------------------------------------- */
    /* A host call carrying the credential and a working directory             */
    /* ---------------------------------------------------------------------- */
    const hostEnv: NodeJS.ProcessEnv = { PM_CONNECTION_FILE: credentialsFile };
    const project = hostStructured(
      await callHostTool(hostEnv, "pm_get_project", {
        sourceDirectory: repository,
      }),
    );
    expect(asRecord(project["project"])["id"]).toBe(identity.project.id);

    const briefRevision = await readRevision(active().db, identity.project.id);
    const brief = hostStructured(
      await callHostTool(hostEnv, "pm_capture_brief", {
        sourceDirectory: repository,
        expectedRevision: briefRevision,
        idempotencyKey: "browser-auth-brief",
        id: "B921",
        title: "浏览器授权需求",
        statement: "由浏览器一键授权后的下属 Agent 写入。",
      }),
    );
    expect(brief["newRevision"]).toBe((briefRevision ?? 0) + 1);

    // An item may only descend from a shaped brief, so the same delegated
    // session shapes the brief it just captured.
    const shapeRevision = await readRevision(active().db, identity.project.id);
    const shaped = hostStructured(
      await callHostTool(hostEnv, "pm_transition_brief", {
        sourceDirectory: repository,
        expectedRevision: shapeRevision,
        idempotencyKey: "browser-auth-shape-brief",
        briefId: "B921",
        to: "shaped",
      }),
    );
    expect(shaped["newRevision"]).toBe((shapeRevision ?? 0) + 1);

    const itemRevision = await readRevision(active().db, identity.project.id);
    const item = hostStructured(
      await callHostTool(hostEnv, "pm_create_item", {
        sourceDirectory: repository,
        expectedRevision: itemRevision,
        idempotencyKey: "browser-auth-item",
        id: "I921",
        title: "浏览器授权工作项",
        originBriefId: "B921",
      }),
    );
    expect(item["newRevision"]).toBe((itemRevision ?? 0) + 1);

    // The project audit proves the two-layer identity: the subordinate agent
    // acted, on behalf of the authenticated human (agent declaration).
    const auditRows = await active().db.query<{
      action: string;
      actor: {
        actorId: string;
        actorKind: string;
        onBehalfOf: { id: string; kind: string } | null;
        clientId: string;
      };
      details: unknown;
    }>(
      `SELECT action, actor, details FROM audit_events
        WHERE project_id = $1 AND action IN ('brief.write', 'item.write')
        ORDER BY sequence ASC`,
      [identity.project.id],
    );
    expect(auditRows.rows.length).toBeGreaterThanOrEqual(2);
    for (const row of auditRows.rows) {
      expect(row.actor.actorId).toBe(created.agentId);
      expect(row.actor.actorKind).toBe("agent");
      expect(row.actor.onBehalfOf).toMatchObject({
        id: account.principalId,
        kind: "user",
      });
      expect(row.actor.clientId).toContain(`agent:${created.agentId}`);
    }
    // Neither the credential nor the code is ever copied into an audit detail.
    const serializedAudit = JSON.stringify(auditRows.rows);
    expect(serializedAudit).not.toContain(String(profile?.["credential"]));
    expect(serializedAudit).not.toContain(grantedCode);

    // The tenant-level audit records both halves of the token lifecycle and
    // names the credential id, never the secret (Solo).
    const tenantAudit = await active().db.query<{
      action: string;
      details: Record<string, unknown>;
    }>(
      `SELECT action, details FROM tenant_audit_events
        WHERE tenant_id = $1
          AND action IN ('agent.authorization.code.issued',
                         'agent.authorization.code.redeemed')
        ORDER BY sequence ASC`,
      [identity.project.tenantId],
    );
    const actions = tenantAudit.rows.map((row) => row.action);
    expect(actions).toContain("agent.authorization.code.issued");
    expect(actions).toContain("agent.authorization.code.redeemed");
    const tenantSerialized = JSON.stringify(tenantAudit.rows);
    expect(tenantSerialized).not.toContain(grantedCode);
    expect(tenantSerialized).not.toContain(String(profile?.["credential"]));
    const redeemed = tenantAudit.rows.find(
      (row) => row.action === "agent.authorization.code.redeemed",
    );
    expect(redeemed?.details).toMatchObject({
      userId: account.principalId,
      agentId: created.agentId,
      projectId: identity.project.id,
    });
    expect(typeof redeemed?.details["credentialId"]).toBe("string");
  });

  it("refuses a replay and a mismatched PKCE verifier without issuing a credential", async () => {
    const ownerClient = createPmClient({
      baseUrl: baseUrl,
      tokenProvider: () => OWNER_TOKEN,
    });
    const account = await createLoggedInAccount(ownerClient);
    await grant(account.principalId, "owner", identity.principal, "replay-owner");
    const created = await agents.createAgent({
      tenantId: identity.project.tenantId,
      actor: account.principal,
      displayName: "Replay Agent",
      now: new Date(),
    });
    await grant(created.agentId, "agent", account.principal, "replay-agent");

    const redirectUri = "http://127.0.0.1:51821/callback";
    const verifier = "v".repeat(43);
    const challenge = createHash("sha256")
      .update(verifier, "ascii")
      .digest("base64url");
    const request = {
      clientId: "pm-cli",
      redirectUri,
      codeChallenge: challenge,
      codeChallengeMethod: "S256",
      projectId: identity.project.id,
      agentId: created.agentId,
    };

    const granted = await postConsole(
      "/v1/agent-authorizations",
      request,
      account.jar,
    );
    expect(granted.status, granted.text).toBe(200);
    const code = stringField(granted.body, "code");
    expect(code).toMatch(CODE_PATTERN);

    /** The anonymous loopback exchange; every rejection is one uniform 401. */
    const exchange = async (
      body: Record<string, unknown>,
    ): Promise<{ status: number; text: string }> => {
      const response = await fetch(`${baseUrl}/v1/agent-authorizations/token`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: new URL(baseUrl).origin,
        },
        body: JSON.stringify(body),
        redirect: "error",
      });
      return { status: response.status, text: await response.text() };
    };

    const wrongPkce = await exchange({
      grantType: "authorization_code",
      code,
      codeVerifier: "w".repeat(43),
      redirectUri,
    });
    expect(wrongPkce.status).toBe(401);
    expect(wrongPkce.text).not.toContain(code);

    const replayed = await exchange({
      grantType: "authorization_code",
      code,
      codeVerifier: verifier,
      redirectUri,
    });
    // The failed PKCE attempt already burned the code: the replay cannot win.
    expect(replayed.status).toBe(401);

    const credentials = await active().db.query<{ count: number }>(
      "SELECT COUNT(*)::integer AS count FROM user_credentials",
      [],
    );
    // The password lives in `principal_credentials`; the rejected exchange must
    // not mint any device-level `uat-` credential at all.
    expect(credentials.rows[0]?.count).toBe(0);
    const passwordCredentials = await active().db.query<{ count: number }>(
      "SELECT COUNT(*)::integer AS count FROM principal_credentials",
      [],
    );
    expect(passwordCredentials.rows[0]?.count).toBe(1);
  });
});
