/**
 * local access HTTP tests for the browser agent-authorization endpoints.
 *
 * The real `node:http` server runs with an injected Console-session
 * authenticator and the real `AgentAuthorizationStorage` over an in-memory SQL
 * fake, so the tests cover routing, cookie/CSRF guards, the loopback-only
 * anonymous exchange, rate limiting and the uniform error contract.
 */
import { createHash } from "node:crypto";
import { createPrincipal } from "@pm-platform/core";
import type { Principal } from "@pm-platform/core";
import { createPmHttpServer } from "@pm-platform/server";
import type { HttpAuthenticator } from "@pm-platform/server";
import { AgentAuthorizationStorage } from "@pm-platform/storage";
import type {
  SqlQueryResult,
  SqlRunner,
  SqlTransaction,
} from "@pm-platform/storage";
import type { IncomingMessage, Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AGENT_AUTHORIZATION_TOKEN_MAX_ATTEMPTS,
  AGENT_AUTHORIZATION_TOKEN_WINDOW_MS,
  allowAgentAuthorizationTokenAttempt,
  resetAgentAuthorizationTokenAttempts,
} from "./agent-authorization.js";

const NOW = new Date("2026-12-13T10:00:00.000Z");
const TENANT = "tenant-a";
const VERIFIER = "v".repeat(43);
const CHALLENGE = createHash("sha256").update(VERIFIER, "ascii").digest("base64url");
const REDIRECT = "http://127.0.0.1:51742/callback";
const PROJECT_ID = "prj-1";
const CS_TOKEN = `cs_${"a".repeat(43)}`;

function user(id = "user-1"): Principal {
  return createPrincipal({
    id,
    kind: "user",
    tenantId: TENANT,
    displayName: `User ${id}`,
    authSubject: `account|${id}`,
    createdAt: NOW.toISOString(),
  });
}

function agent(
  id = "agent-1",
  options: { readonly owner?: string; readonly frozenAt?: string | null } = {},
): Principal {
  return createPrincipal({
    id,
    kind: "agent",
    tenantId: TENANT,
    displayName: `Agent ${id}`,
    authSubject: `agent|${id}`,
    ownerPrincipalId: options.owner ?? "user-1",
    ...(options.frozenAt === undefined ? {} : { frozenAt: options.frozenAt }),
    createdAt: NOW.toISOString(),
  });
}

interface MembershipSpec {
  readonly projectId: string;
  readonly principalId: string;
  readonly role: string;
}

interface FakeDatabaseOptions {
  readonly principals?: readonly Principal[];
  readonly memberships?: readonly MembershipSpec[];
}

/** Minimal in-memory SQL fake for the statements this flow issues. */
class FakeDatabase {
  readonly calls: {
    readonly text: string;
    readonly values: readonly unknown[];
  }[] = [];
  readonly authorizationRows: Record<string, unknown>[] = [];
  readonly auditActions: string[] = [];
  readonly auditDetails: string[] = [];
  readonly userCredentialTokens: string[] = [];
  readonly principals: readonly Principal[];
  readonly memberships: readonly MembershipSpec[];
  readonly projects = [
    { id: PROJECT_ID, name: "Project One", updatedAt: NOW.toISOString() },
  ];

  constructor(options: FakeDatabaseOptions = {}) {
    this.principals =
      options.principals ??
      [user(), agent("agent-1"), agent("agent-other", { owner: "user-2" })];
    this.memberships =
      options.memberships ??
      [
        { projectId: PROJECT_ID, principalId: "user-1", role: "owner" },
        { projectId: PROJECT_ID, principalId: "user-2", role: "owner" },
        { projectId: PROJECT_ID, principalId: "agent-1", role: "agent" },
        { projectId: PROJECT_ID, principalId: "agent-other", role: "agent" },
      ];
  }

  get runner(): SqlRunner {
    return {
      transaction: <T>(work: (tx: SqlTransaction) => Promise<T>) =>
        work({ query: (text, values) => this.query(text, values) }),
    };
  }

  #membershipRow(
    projectId: string,
    principalId: string,
  ): Record<string, unknown> | null {
    const spec = this.memberships.find(
      (entry) => entry.projectId === projectId && entry.principalId === principalId,
    );
    if (spec === undefined) {
      return null;
    }
    return {
      id: `mem-${principalId}-${projectId}`,
      tenant_id: TENANT,
      project_id: projectId,
      principal_id: principalId,
      role: spec.role,
      status: "active",
      data: {
        id: `mem-${principalId}-${projectId}`,
        tenantId: TENANT,
        projectId,
        principalId,
        role: spec.role,
        status: "active",
        createdAt: NOW.toISOString(),
        updatedAt: NOW.toISOString(),
        revokedAt: null,
      },
      created_at: NOW.toISOString(),
      updated_at: NOW.toISOString(),
      revoked_at: null,
    };
  }

  #listProjects(principalId: string): readonly Record<string, unknown>[] {
    return this.memberships
      .filter((entry) => entry.principalId === principalId)
      .map((entry) => {
        const project = this.projects.find((item) => item.id === entry.projectId);
        return {
          id: entry.projectId,
          role: entry.role,
          data: { name: project?.name ?? entry.projectId },
          updated_at: project?.updatedAt ?? NOW.toISOString(),
        };
      });
  }

  #listCandidates(
    tenantId: unknown,
    ownerPrincipalId: unknown,
    projectId: unknown,
  ): readonly Record<string, unknown>[] {
    const rows: Record<string, unknown>[] = [];
    for (const principal of this.principals) {
      if (
        principal.tenantId !== tenantId ||
        principal.kind !== "agent" ||
        principal.ownerPrincipalId !== ownerPrincipalId ||
        (principal.frozenAt !== undefined && principal.frozenAt !== null)
      ) {
        continue;
      }
      const membership = this.#membershipRow(String(projectId), principal.id);
      if (membership === null || membership["role"] !== "agent") {
        continue;
      }
      rows.push({
        id: principal.id,
        data: principal,
        created_at: principal.createdAt,
        frozen_at: null,
        project_role: "agent",
      });
    }
    return rows;
  }

  query(text: string, values: readonly unknown[] = []): Promise<SqlQueryResult> {
    return Promise.resolve(this.#handle(text, values));
  }

  #handle(text: string, values: readonly unknown[]): SqlQueryResult {
    this.calls.push({ text, values });
    if (text.startsWith("SELECT p.id, p.data, p.updated_at")) {
      const rows = this.#listProjects(String(values[0]));
      return { rows, rowCount: rows.length };
    }
    if (text.includes("JOIN memberships m")) {
      const rows = this.#listCandidates(values[0], values[1], values[2]);
      return { rows, rowCount: rows.length };
    }
    if (text.includes("INSERT INTO agent_authorization_codes")) {
      this.authorizationRows.push({
        id: values[0],
        tenant_id: values[1],
        user_principal_id: values[2],
        agent_principal_id: values[3],
        project_id: values[4],
        code_hash: values[5],
        code_challenge: values[6],
        redirect_uri: values[7],
        client_id: values[8],
        label: values[9],
        created_at: values[10],
        expires_at: values[11],
        consumed_at: null,
      });
      return { rows: [], rowCount: 1 };
    }
    if (text.includes("UPDATE agent_authorization_codes")) {
      const nowIso = String(values[1]);
      const tenantFilter = typeof values[2] === "string" ? values[2] : null;
      const row = this.authorizationRows.find(
        (entry) =>
          entry["code_hash"] === values[0] &&
          entry["consumed_at"] === null &&
          String(entry["expires_at"]) > nowIso &&
          (tenantFilter === null || entry["tenant_id"] === tenantFilter),
      );
      if (row === undefined) {
        return { rows: [], rowCount: 0 };
      }
      row["consumed_at"] = nowIso;
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (text.includes("INSERT INTO tenant_audit_events")) {
      this.auditActions.push(String(values[2]));
      this.auditDetails.push(String(values[5]));
      return { rows: [], rowCount: 1 };
    }
    if (text.includes("INSERT INTO user_credentials")) {
      this.userCredentialTokens.push(String(values[4]));
      return { rows: [], rowCount: 1 };
    }
    if (text.includes("COUNT(*) AS count")) {
      return { rows: [{ count: 0 }], rowCount: 1 };
    }
    if (text.includes("FROM projects WHERE id")) {
      const project = this.projects.find((entry) => entry.id === values[0]);
      if (project === undefined) {
        return { rows: [], rowCount: 0 };
      }
      return {
        rows: [
          {
            id: project.id,
            tenant_id: TENANT,
            data: {
              id: project.id,
              tenantId: TENANT,
              name: project.name,
              objective: null,
              createdAt: project.updatedAt,
              updatedAt: project.updatedAt,
            },
            revision: 1,
            created_at: project.updatedAt,
            updated_at: project.updatedAt,
          },
        ],
        rowCount: 1,
      };
    }
    if (text.includes("FROM memberships") && text.includes("principal_id = $1")) {
      // `findActiveMembership`: ($1 = principal_id, $2 = project_id).
      const row = this.#membershipRow(String(values[1]), String(values[0]));
      return { rows: row === null ? [] : [row], rowCount: row === null ? 0 : 1 };
    }
    if (text.includes("FROM principals WHERE id = $1")) {
      const principal = this.principals.find((entry) => entry.id === values[0]);
      if (principal === undefined) {
        return { rows: [], rowCount: 0 };
      }
      return {
        rows: [
          {
            id: principal.id,
            tenant_id: principal.tenantId,
            data: principal,
            created_at: principal.createdAt,
            updated_at: principal.updatedAt,
          },
        ],
        rowCount: 1,
      };
    }
    throw new Error(
      `unexpected statement: ${text.replace(/\s+/gu, " ").slice(0, 160)} / ${JSON.stringify(values)}`,
    );
  }
}

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        }),
    ),
  );
});

beforeEach(() => {
  resetAgentAuthorizationTokenAttempts();
});

function authenticator(
  options: {
    readonly user?: Principal;
    readonly acceptBearer?: boolean;
    readonly agent?: Principal;
  } = {},
): HttpAuthenticator {
  return {
    authenticate(request) {
      const header = request.headers["authorization"];
      if (typeof header === "string" && options.acceptBearer === true) {
        return {
          actor: options.agent ?? options.user ?? user(),
          clientId: "owner-token",
          credential: "bearer",
        };
      }
      const cookie = request.headers["cookie"];
      if (
        typeof cookie === "string" &&
        cookie.includes(`pm_console_session=${CS_TOKEN}`)
      ) {
        return {
          actor: options.user ?? user(),
          clientId: `console-session:${CS_TOKEN}`,
          credential: "cookie",
          consoleSession: {
            id: "sess-1",
            expiresAt: "2027-01-01T00:00:00.000Z",
          },
        };
      }
      return null;
    },
  };
}

async function startServer(
  options: {
    readonly db?: FakeDatabase;
    readonly auth?: Parameters<typeof authenticator>[0];
    readonly limiter?: (request: unknown, nowMs: number) => boolean;
  } = {},
): Promise<{ readonly baseUrl: string; readonly db: FakeDatabase }> {
  const db = options.db ?? new FakeDatabase();
  const agentAuthorizations = new AgentAuthorizationStorage(db.runner);
  const server = createPmHttpServer({
    storage: {} as never,
    authenticator: authenticator(options.auth ?? {}),
    agentAuthorizations,
    consoleSessions: {
      listVisibleProjects: (principal: { readonly id: string }) => {
        void principal;
        return Promise.resolve(
          db.projects.map((project) => ({
            id: project.id,
            name: project.name,
            role:
              db.memberships.find(
                (entry) =>
                  entry.projectId === project.id && entry.principalId === "user-1",
              )?.role ?? "viewer",
            revision: 1,
            updatedAt: project.updatedAt,
          })),
        );
      },
    } as never,
    ...(options.limiter === undefined
      ? {}
      : { agentAuthorizationLimiter: options.limiter }),
    clock: () => NOW,
  });
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("The test server did not bind a TCP port.");
  }
  return { baseUrl: `http://127.0.0.1:${String(address.port)}`, db };
}

interface ApiResponse {
  readonly status: number;
  readonly text: string;
  readonly body: Record<string, unknown>;
  readonly headers: Headers;
}

async function post(
  baseUrl: string,
  path: string,
  body: unknown,
  options: {
    readonly cookie?: boolean;
    readonly consoleHeader?: boolean;
    readonly bearer?: boolean;
    readonly origin?: string;
    readonly contentType?: string | null;
  } = {},
): Promise<ApiResponse> {
  const headers: Record<string, string> = {};
  if (options.contentType !== null) {
    headers["content-type"] = options.contentType ?? "application/json";
  }
  if (options.cookie === true) {
    headers["cookie"] = `pm_console_session=${CS_TOKEN}`;
  }
  if (options.consoleHeader !== false) {
    headers["x-pm-console"] = "1";
  }
  if (options.bearer === true) {
    headers["authorization"] = "Bearer owner-token";
  }
  if (options.origin !== undefined) {
    headers["origin"] = options.origin;
  }
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    text,
    body: JSON.parse(text) as Record<string, unknown>,
    headers: response.headers,
  };
}

function errorCode(response: ApiResponse): string {
  const body = response.body as { error?: { code?: string } };
  return body.error?.code ?? "";
}

function contextBody(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    clientId: "pm-cli",
    redirectUri: REDIRECT,
    codeChallenge: CHALLENGE,
    codeChallengeMethod: "S256",
    ...overrides,
  };
}

async function issueCode(
  baseUrl: string,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const response = await post(
    baseUrl,
    "/v1/agent-authorizations",
    contextBody({ projectId: PROJECT_ID, agentId: "agent-1", ...overrides }),
    { cookie: true },
  );
  expect(response.status, response.text).toBe(200);
  const code = (response.body as { code?: string }).code;
  expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  return code!;
}

describe("POST /v1/agent-authorizations/context", () => {
  it("returns the projects and candidates for a Console session", async () => {
    const { baseUrl } = await startServer();
    const response = await post(
      baseUrl,
      "/v1/agent-authorizations/context",
      contextBody({ projectId: PROJECT_ID, label: "agent@workstation" }),
      { cookie: true },
    );
    expect(response.status, response.text).toBe(200);
    const body = response.body;
    expect(body["user"]).toEqual({ id: "user-1", displayName: "User user-1" });
    expect(String(body["serverUrl"])).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
    expect(body["projects"]).toEqual([
      { id: PROJECT_ID, name: "Project One", role: "owner" },
    ]);
    expect(body["selectedProjectId"]).toBe(PROJECT_ID);
    expect(body["candidates"]).toEqual([
      {
        id: "agent-1",
        displayName: "Agent agent-1",
        projectRole: "agent",
        effectiveRole: "agent",
      },
    ]);
    expect(body["selectedAgentId"]).toBeNull();
    expect(body["canManageMemberships"]).toBe(true);
    expect(body["label"]).toBe("agent@workstation");
  });

  it("returns empty candidates when no project is selected", async () => {
    const { baseUrl } = await startServer();
    const response = await post(
      baseUrl,
      "/v1/agent-authorizations/context",
      contextBody(),
      { cookie: true },
    );
    expect(response.status, response.text).toBe(200);
    expect((response.body as { candidates: unknown[] }).candidates).toEqual([]);
    expect(
      (response.body as { selectedProjectId: unknown }).selectedProjectId,
    ).toBeNull();
    expect(
      (response.body as { canManageMemberships: unknown }).canManageMemberships,
    ).toBe(false);
  });

  it("rejects a requested agent that is not a candidate with one uniform error", async () => {
    const { baseUrl } = await startServer();
    const otherUserAgent = await post(
      baseUrl,
      "/v1/agent-authorizations/context",
      contextBody({ projectId: PROJECT_ID, agentId: "agent-other" }),
      { cookie: true },
    );
    expect(otherUserAgent.status).toBe(400);
    expect(errorCode(otherUserAgent)).toBe("INVALID_AGENT_AUTHORIZATION_REQUEST");
    const unknown = await post(
      baseUrl,
      "/v1/agent-authorizations/context",
      contextBody({ projectId: PROJECT_ID, agentId: "agent-nope" }),
      { cookie: true },
    );
    expect(unknown.status).toBe(400);
    expect(errorCode(unknown)).toBe("INVALID_AGENT_AUTHORIZATION_REQUEST");
    // One message for unknown, other-user and frozen agents.
    expect((unknown.body as { error: { message: string } }).error.message).toBe(
      (otherUserAgent.body as { error: { message: string } }).error.message,
    );
    expect(otherUserAgent.text).not.toContain("agent-other's");
  });

  it("accepts a selected candidate agent", async () => {
    const { baseUrl } = await startServer();
    const response = await post(
      baseUrl,
      "/v1/agent-authorizations/context",
      contextBody({ projectId: PROJECT_ID, agentId: "agent-1" }),
      { cookie: true },
    );
    expect(response.status, response.text).toBe(200);
    expect(
      (response.body as { selectedAgentId: unknown }).selectedAgentId,
    ).toBe("agent-1");
  });

  it("rejects a frozen agent and a project without membership", async () => {
    const frozenDb = new FakeDatabase({
      principals: [user(), agent("agent-1", { frozenAt: NOW.toISOString() })],
    });
    const { baseUrl } = await startServer({ db: frozenDb });
    const frozen = await post(
      baseUrl,
      "/v1/agent-authorizations/context",
      contextBody({ projectId: PROJECT_ID, agentId: "agent-1" }),
      { cookie: true },
    );
    expect(frozen.status).toBe(400);
    expect(errorCode(frozen)).toBe("INVALID_AGENT_AUTHORIZATION_REQUEST");

    const noMembershipDb = new FakeDatabase({
      memberships: [
        { projectId: PROJECT_ID, principalId: "agent-1", role: "agent" },
      ],
    });
    const other = await startServer({ db: noMembershipDb });
    const noMembership = await post(
      other.baseUrl,
      "/v1/agent-authorizations/context",
      contextBody({ projectId: PROJECT_ID }),
      { cookie: true },
    );
    expect(noMembership.status).toBe(400);
    expect(errorCode(noMembership)).toBe("INVALID_AGENT_AUTHORIZATION_REQUEST");

    const missingProject = await post(
      baseUrl,
      "/v1/agent-authorizations/context",
      contextBody({ projectId: "prj-missing" }),
      { cookie: true },
    );
    expect(missingProject.status).toBe(400);
    expect(errorCode(missingProject)).toBe("INVALID_AGENT_AUTHORIZATION_REQUEST");
  });

  it("requires a Console session cookie, same origin and X-PM-Console", async () => {
    const { baseUrl } = await startServer({ auth: { acceptBearer: true } });
    const anonymous = await post(
      baseUrl,
      "/v1/agent-authorizations/context",
      contextBody(),
    );
    expect(anonymous.status).toBe(401);
    expect(errorCode(anonymous)).toBe("UNAUTHENTICATED");

    // A bearer (owner token / uat- / agt-) must not stand in for a human click.
    const bearer = await post(
      baseUrl,
      "/v1/agent-authorizations/context",
      contextBody(),
      { bearer: true },
    );
    expect(bearer.status).toBe(401);
    expect(errorCode(bearer)).toBe("UNAUTHENTICATED");

    const noConsoleHeader = await post(
      baseUrl,
      "/v1/agent-authorizations/context",
      contextBody(),
      { cookie: true, consoleHeader: false },
    );
    expect(noConsoleHeader.status).toBe(401);

    const crossOrigin = await post(
      baseUrl,
      "/v1/agent-authorizations/context",
      contextBody(),
      { cookie: true, origin: "https://evil.example.com" },
    );
    expect(crossOrigin.status).toBe(401);
  });

  it.each([
    [{ clientId: "other-client" }, "clientId"],
    [{ redirectUri: "https://example.com/callback" }, "redirectUri"],
    [{ redirectUri: "http://localhost:51742/callback" }, "redirectUri"],
    [{ codeChallenge: "short" }, "codeChallenge"],
    [{ codeChallengeMethod: "plain" }, "codeChallengeMethod"],
    [{ codeChallengeMethod: undefined }, "codeChallengeMethod"],
    [{ role: "owner" }, "role"],
  ])("rejects an invalid confirmation request %#", async (overrides, field) => {
    const { baseUrl } = await startServer();
    const response = await post(
      baseUrl,
      "/v1/agent-authorizations/context",
      contextBody(overrides),
      { cookie: true },
    );
    expect(response.status).toBe(400);
    expect(errorCode(response)).toBe("INVALID_REQUEST");
    expect((response.body as { error: { field?: string } }).error.field).toBe(field);
  });
});

describe("POST /v1/agent-authorizations", () => {
  it("issues a single-use code and audits it without secrets", async () => {
    const { baseUrl, db } = await startServer();
    const response = await post(
      baseUrl,
      "/v1/agent-authorizations",
      contextBody({ projectId: PROJECT_ID, agentId: "agent-1", label: "agent@ws" }),
      { cookie: true },
    );
    expect(response.status, response.text).toBe(200);
    const body = response.body as {
      code: string;
      redirectUri: string;
      expiresIn: number;
    };
    expect(body.expiresIn).toBe(90);
    expect(body.redirectUri).toBe(REDIRECT);
    expect(body.code).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(Object.keys(response.body).sort()).toEqual([
      "code",
      "expiresIn",
      "redirectUri",
    ]);
    // Only the digest is persisted, and the audit carries no code or hash.
    const row = db.authorizationRows[0]!;
    expect(row["code_hash"]).toBe(
      createHash("sha256").update(body.code).digest("hex"),
    );
    expect(JSON.stringify(row)).not.toContain(body.code);
    expect(db.auditActions).toEqual(["agent.authorization.code.issued"]);
    expect(db.auditDetails.join("\n")).not.toContain(body.code);
    expect(db.auditDetails.join("\n")).not.toContain(String(row["code_hash"]));
  });

  it("requires projectId and agentId", async () => {
    const { baseUrl } = await startServer();
    const response = await post(
      baseUrl,
      "/v1/agent-authorizations",
      contextBody({ projectId: PROJECT_ID }),
      { cookie: true },
    );
    expect(response.status).toBe(400);
    expect((response.body as { error: { field?: string } }).error.field).toBe(
      "agentId",
    );
  });

  it("rejects a revoked membership at confirmation time", async () => {
    const db = new FakeDatabase({
      memberships: [
        { projectId: PROJECT_ID, principalId: "agent-1", role: "agent" },
      ],
    });
    const { baseUrl } = await startServer({ db });
    const response = await post(
      baseUrl,
      "/v1/agent-authorizations",
      contextBody({ projectId: PROJECT_ID, agentId: "agent-1" }),
      { cookie: true },
    );
    expect(response.status).toBe(400);
    expect(errorCode(response)).toBe("INVALID_AGENT_AUTHORIZATION_REQUEST");
    expect(db.authorizationRows).toHaveLength(0);
    expect(db.auditActions).toHaveLength(0);
  });

  it("only allows POST on the collection route", async () => {
    const { baseUrl } = await startServer();
    const response = await fetch(`${baseUrl}/v1/agent-authorizations`, {
      method: "GET",
      headers: { cookie: `pm_console_session=${CS_TOKEN}`, "x-pm-console": "1" },
    });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
  });
});

describe("POST /v1/agent-authorizations/token", () => {
  it("exchanges a valid code for a device credential", async () => {
    const { baseUrl, db } = await startServer();
    const code = await issueCode(baseUrl);
    const response = await post(
      baseUrl,
      "/v1/agent-authorizations/token",
      {
        grantType: "authorization_code",
        code,
        codeVerifier: VERIFIER,
        redirectUri: REDIRECT,
      },
      { consoleHeader: false },
    );
    expect(response.status, response.text).toBe(200);
    const body = response.body;
    expect(body["tokenType"]).toBe("Bearer");
    expect(String(body["credential"])).toMatch(
      /^uat-[A-Za-z0-9-]{1,64}_[A-Za-z0-9_-]{32,128}$/u,
    );
    expect(body["agentId"]).toBe("agent-1");
    expect(body["projectId"]).toBe(PROJECT_ID);
    expect(String(body["serverUrl"])).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
    expect(body["label"]).toBe("pm-cli@unknown-host");
    expect(String(body["expiresAt"])).toMatch(/Z$/u);
    // The credential and the code never appear in any audit row.
    expect(db.auditActions).toContain("agent.authorization.code.redeemed");
    expect(db.auditDetails.join("\n")).not.toContain(String(body["credential"]));
    expect(db.auditDetails.join("\n")).not.toContain(code);
    expect(response.text).not.toContain(code);
    // The stored credential is a digest, not the plaintext.
    expect(db.userCredentialTokens.join(",")).not.toContain(
      String(body["credential"]),
    );
  });

  it("burns the code on a wrong verifier", async () => {
    const { baseUrl } = await startServer();
    const code = await issueCode(baseUrl);
    const exchange = (overrides: Record<string, unknown>) =>
      post(
        baseUrl,
        "/v1/agent-authorizations/token",
        {
          grantType: "authorization_code",
          code,
          codeVerifier: VERIFIER,
          redirectUri: REDIRECT,
          ...overrides,
        },
        { consoleHeader: false },
      );

    const wrong = await exchange({ codeVerifier: "w".repeat(43) });
    expect(wrong.status).toBe(401);
    expect(errorCode(wrong)).toBe("UNAUTHENTICATED");
    // The failed PKCE attempt burnt the code (single UPDATE, then mismatch).
    const afterBadPkce = await exchange({});
    expect(afterBadPkce.status).toBe(401);
    expect(errorCode(afterBadPkce)).toBe("UNAUTHENTICATED");
    expect(
      (afterBadPkce.body as { error: { message: string } }).error.message,
    ).toBe((wrong.body as { error: { message: string } }).error.message);
  });

  it("rejects a replayed code and an unknown code with the same uniform 401", async () => {
    const { baseUrl } = await startServer();
    const code = await issueCode(baseUrl);
    const exchange = (overrides: Record<string, unknown>) =>
      post(
        baseUrl,
        "/v1/agent-authorizations/token",
        {
          grantType: "authorization_code",
          code,
          codeVerifier: VERIFIER,
          redirectUri: REDIRECT,
          ...overrides,
        },
        { consoleHeader: false },
      );

    const first = await exchange({});
    expect(first.status, first.text).toBe(200);
    expect((first.body as { error?: unknown }).error).toBeUndefined();
    const replayed = await exchange({});
    expect(replayed.status).toBe(401);
    expect(errorCode(replayed)).toBe("UNAUTHENTICATED");
    const missing = await exchange({ code: "z".repeat(43) });
    expect(missing.status).toBe(401);
    expect(errorCode(missing)).toBe("UNAUTHENTICATED");
    expect((missing.body as { error: { message: string } }).error.message).toBe(
      (replayed.body as { error: { message: string } }).error.message,
    );
    expect(first.text).toContain('"tokenType":"Bearer"');
  });

  it("rejects an expired code with the same uniform 401", async () => {
    const { baseUrl, db } = await startServer();
    const issued = await post(
      baseUrl,
      "/v1/agent-authorizations",
      contextBody({ projectId: PROJECT_ID, agentId: "agent-1" }),
      { cookie: true },
    );
    const code = (issued.body as { code: string }).code;
    // Move the stored expiry behind "now" to model the 90-second lifetime.
    db.authorizationRows[0]!["expires_at"] = new Date(
      NOW.getTime() - 1,
    ).toISOString();
    const response = await post(
      baseUrl,
      "/v1/agent-authorizations/token",
      {
        grantType: "authorization_code",
        code,
        codeVerifier: VERIFIER,
        redirectUri: REDIRECT,
      },
      { consoleHeader: false },
    );
    expect(response.status).toBe(401);
    expect(errorCode(response)).toBe("UNAUTHENTICATED");
    expect(db.userCredentialTokens).toHaveLength(0);
  });

  it("rejects a mismatched redirect URI", async () => {
    const { baseUrl } = await startServer();
    const code = await issueCode(baseUrl);
    const response = await post(
      baseUrl,
      "/v1/agent-authorizations/token",
      {
        grantType: "authorization_code",
        code,
        codeVerifier: VERIFIER,
        redirectUri: "http://127.0.0.1:9999/callback",
      },
      { consoleHeader: false },
    );
    expect(response.status).toBe(401);
    expect(errorCode(response)).toBe("UNAUTHENTICATED");
  });

  it("rejects a cross-origin Origin and a non-JSON body", async () => {
    const { baseUrl } = await startServer();
    const code = await issueCode(baseUrl);
    const payload = {
      grantType: "authorization_code",
      code,
      codeVerifier: VERIFIER,
      redirectUri: REDIRECT,
    };
    const crossOrigin = await post(
      baseUrl,
      "/v1/agent-authorizations/token",
      payload,
      { consoleHeader: false, origin: "https://evil.example.com" },
    );
    expect(crossOrigin.status).toBe(401);
    expect(errorCode(crossOrigin)).toBe("UNAUTHENTICATED");
    const mediaType = await post(
      baseUrl,
      "/v1/agent-authorizations/token",
      payload,
      { consoleHeader: false, contentType: "text/plain" },
    );
    expect(mediaType.status).toBe(415);
    expect(errorCode(mediaType)).toBe("UNSUPPORTED_MEDIA_TYPE");
    const badShape = await post(
      baseUrl,
      "/v1/agent-authorizations/token",
      { ...payload, grantType: "implicit" },
      { consoleHeader: false },
    );
    expect(badShape.status).toBe(400);
  });

  it("rate limits each peer to 10 exchanges per minute", async () => {
    // The limiter budget is process-wide, so this test injects a dedicated
    // counter with the production constants instead of sharing a fixed clock.
    let remaining = AGENT_AUTHORIZATION_TOKEN_MAX_ATTEMPTS;
    const { baseUrl } = await startServer({
      limiter: () => {
        remaining -= 1;
        return remaining >= 0;
      },
    });
    const statuses: number[] = [];
    for (let index = 0; index < 11; index += 1) {
      const response = await post(
        baseUrl,
        "/v1/agent-authorizations/token",
        {
          grantType: "authorization_code",
          code: "z".repeat(43),
          codeVerifier: VERIFIER,
          redirectUri: REDIRECT,
        },
        { consoleHeader: false },
      );
      statuses.push(response.status);
    }
    // The first ten attempts reach the code check (401); the eleventh is
    // rejected by the per-peer budget before any code is consumed.
    expect(statuses.slice(0, 10)).toEqual(Array.from({ length: 10 }, () => 401));
    expect(statuses[10]).toBe(429);
    const limited = await post(
      baseUrl,
      "/v1/agent-authorizations/token",
      {
        grantType: "authorization_code",
        code: "z".repeat(43),
        codeVerifier: VERIFIER,
        redirectUri: REDIRECT,
      },
      { consoleHeader: false },
    );
    expect(errorCode(limited)).toBe("RATE_LIMITED");
  });

  it("uses a per-peer fixed window of 10 attempts per minute", () => {
    const request = {
      socket: { remoteAddress: "203.0.113.9" },
    } as unknown as IncomingMessage;
    const start = 1_000_000;
    for (
      let index = 0;
      index < AGENT_AUTHORIZATION_TOKEN_MAX_ATTEMPTS;
      index += 1
    ) {
      expect(allowAgentAuthorizationTokenAttempt(request, start + index)).toBe(
        true,
      );
    }
    expect(allowAgentAuthorizationTokenAttempt(request, start + 10)).toBe(false);
    // A different peer keeps its own budget.
    expect(
      allowAgentAuthorizationTokenAttempt(
        { socket: { remoteAddress: "203.0.113.10" } } as unknown as IncomingMessage,
        start + 10,
      ),
    ).toBe(true);
    // The same peer is released once its window has fully elapsed.
    expect(
      allowAgentAuthorizationTokenAttempt(
        request,
        start + AGENT_AUTHORIZATION_TOKEN_WINDOW_MS + 1,
      ),
    ).toBe(true);
  });

  it("is a 404 when the deployment has no agent-authorization storage", async () => {
    const server = createPmHttpServer({
      storage: {} as never,
      authenticator: authenticator({}),
    });
    servers.push(server);
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("no port");
    }
    const response = await post(
      `http://127.0.0.1:${String(address.port)}`,
      "/v1/agent-authorizations/token",
      {
        grantType: "authorization_code",
        code: "z".repeat(43),
        codeVerifier: VERIFIER,
        redirectUri: REDIRECT,
      },
      { consoleHeader: false },
    );
    expect(response.status).toBe(404);
    expect(errorCode(response)).toBe("NOT_FOUND");
  });
});
