/**
 * I011 end-to-end MCP integration: real PGlite, the real `PmApplication`, real
 * `node:http` transports, the real NDJSON stdio server, the injected test
 * authenticator and the shared SDK as an independent read oracle.
 *
 * Scope limitation: PGlite is a single-connection test adapter and the
 * authenticator is a test fixture. This does not verify a production
 * PostgreSQL daemon, a production OIDC/PAT provider, a real MCP host, SSE
 * sessions or deployment.
 */
import type { PGlite } from "@electric-sql/pglite";
import { createPrincipal, grantMembership } from "@pm-platform/core";
import type { Principal } from "@pm-platform/core";
import { PM_MCP_TOOLS } from "@pm-platform/mcp";
import type {
  McpRpcResponse,
  McpStdioServer,
  McpToolDefinition,
} from "@pm-platform/mcp";
import { createPmClient } from "@pm-platform/sdk";
import type { PmClient } from "@pm-platform/sdk";
import {
  createPmApplication,
  createPmHttpServer,
  createPmMcpHttpServer,
  createPmMcpStdioServer,
  HttpApiError,
} from "@pm-platform/server";
import type {
  HttpAuthenticator,
  PmApplication,
  PmRequestContext,
  PmStorage,
} from "@pm-platform/server";
import { StorageError } from "@pm-platform/storage";
import type { Server } from "node:http";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CREATED,
  createIdentity,
  insertMembershipRow,
  insertPrincipalRow,
  insertUserWithRole,
} from "./helpers/fixtures.js";
import type { IdentityFixture } from "./helpers/fixtures.js";
import type { StorageFixture } from "./helpers/pglite-runner.js";
import { createStorageFixture } from "./helpers/pglite-runner.js";

let fixture: StorageFixture | undefined;
let identity: IdentityFixture;
let otherTenant: Principal;
let application: PmApplication;
let mcpBaseUrl = "";
let apiBaseUrl = "";
let client: PmClient;
let activeProjectId = "";
let clockValue = 0;
let rpcCounter = 0;

const authPrincipals = new Map<string, Principal>();
const servers: Server[] = [];
const stdioServers: McpStdioServer[] = [];

function activeFixture(): StorageFixture {
  if (fixture === undefined) {
    throw new Error("Storage fixture is not initialized.");
  }
  return fixture;
}

function db(): PGlite {
  return activeFixture().db;
}

function projectId(): string {
  if (activeProjectId.length === 0) {
    throw new Error("Bootstrap has not created a project yet.");
  }
  return activeProjectId;
}

function testClock(): Date {
  const base = Date.parse(CREATED);
  clockValue += 1;
  return new Date(base + clockValue * 1000);
}

function idFactory(): () => string {
  let count = 0;
  return () => {
    count += 1;
    return `mcp-id-${String(count)}`;
  };
}

function nextRpcId(): string {
  rpcCounter += 1;
  return `rpc-${String(rpcCounter)}`;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Expected a JSON object, received ${typeof value}.`);
  }
  return value as Record<string, unknown>;
}

function asArray(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) {
    throw new Error("Expected a JSON array.");
  }
  return value;
}

function asString(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("Expected a string.");
  }
  return value;
}

function asNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error("Expected a finite number.");
  }
  return value;
}

function testAuthenticator(): HttpAuthenticator {
  return {
    authenticate(request) {
      const header = request.headers["authorization"];
      if (typeof header !== "string" || !header.startsWith("Bearer ")) {
        return null;
      }
      const token = header.slice("Bearer ".length);
      if (token === "boom-token") {
        throw new Error(
          "Authorization: Bearer secret-token password=hunter2 postgres://db SELECT * FROM principals",
        );
      }
      if (token === "reject-token") {
        // The same HttpApiError(401) contract used by the I010 HTTP API: a
        // credential rejection must stay a 401/UNAUTHENTICATED on MCP too, not
        // collapse into a sanitized 500.
        throw new HttpApiError(
          401,
          "UNAUTHENTICATED",
          "Credential rejected: Bearer reject-token.",
        );
      }
      const principal = authPrincipals.get(token);
      return principal === undefined
        ? null
        : { actor: principal, clientId: `client-${token}` };
    },
  };
}

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("The test server did not bind a TCP port.");
  }
  return `http://127.0.0.1:${String(address.port)}`;
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}

interface RawMcpResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  readonly body: unknown;
}

interface RawMcpOptions {
  readonly token?: string | null;
  readonly body?: string;
  readonly contentType?: string | null;
  readonly method?: string;
  readonly path?: string;
  readonly baseUrl?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

async function mcpRequest(
  message: unknown,
  options: RawMcpOptions = {},
): Promise<RawMcpResponse> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token !== null) {
    headers["authorization"] = `Bearer ${options.token ?? "owner-token"}`;
  }
  let body: string;
  if (typeof message === "string") {
    body = message;
  } else {
    body = JSON.stringify(message);
  }
  if (options.body !== undefined) {
    body = options.body;
  }
  const contentType =
    options.contentType === null
      ? undefined
      : (options.contentType ?? "application/json");
  if (contentType !== undefined) {
    headers["content-type"] = contentType;
  }
  const response = await fetch(
    `${options.baseUrl ?? mcpBaseUrl}${options.path ?? "/mcp"}`,
    {
      method: options.method ?? "POST",
      headers,
      body,
    },
  );
  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return {
    status: response.status,
    headers: response.headers,
    text,
    body: parsed,
  };
}

interface ToolResultShape {
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
  readonly structuredContent: Record<string, unknown>;
  readonly isError?: boolean;
}

function toolResult(response: McpRpcResponse): ToolResultShape {
  expect(response.error).toBeUndefined();
  const result = response.result as ToolResultShape;
  expect(Array.isArray(result.content)).toBe(true);
  expect(result.content).toHaveLength(1);
  const first = result.content[0];
  if (first === undefined) {
    throw new Error("Tool result content is empty.");
  }
  expect(first.type).toBe("text");
  const textValue: unknown = JSON.parse(first.text);
  expect(textValue).toEqual(result.structuredContent);
  return result;
}

function expectToolSuccess(response: McpRpcResponse): Record<string, unknown> {
  const result = toolResult(response);
  expect(result.isError).not.toBe(true);
  return result.structuredContent;
}

function expectToolError(response: McpRpcResponse): Record<string, unknown> {
  const result = toolResult(response);
  expect(result.isError).toBe(true);
  const envelope = asRecord(result.structuredContent["error"]);
  return envelope;
}

async function callHttpTool(
  name: string,
  args: Record<string, unknown>,
  options: { readonly token?: string; readonly baseUrl?: string } = {},
): Promise<McpRpcResponse> {
  const response = await mcpRequest(
    {
      jsonrpc: "2.0",
      id: nextRpcId(),
      method: "tools/call",
      params: { name, arguments: args },
    },
    {
      ...(options.token === undefined ? {} : { token: options.token }),
      ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
    },
  );
  expect(response.status).toBe(200);
  return response.body as McpRpcResponse;
}

interface StdioHarness {
  readonly server: McpStdioServer;
  call(name: string, args: Record<string, unknown>): Promise<McpRpcResponse>;
  request(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<McpRpcResponse>;
  notify(method: string, params?: Record<string, unknown>): void;
  close(): Promise<void>;
}

function createStdioHarness(context: PmRequestContext): StdioHarness {
  const input = new PassThrough();
  const output = new PassThrough();
  const server = createPmMcpStdioServer({
    application,
    context,
    input,
    output,
    idGenerator: idFactory(),
  });
  stdioServers.push(server);

  const pending = new Map<
    string,
    { resolve: (response: McpRpcResponse) => void; timer: NodeJS.Timeout }
  >();
  let buffer = "";
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) {
        return;
      }
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line.length === 0) {
        continue;
      }
      const response = JSON.parse(line) as McpRpcResponse;
      const key = String(response.id);
      const waiter = pending.get(key);
      if (waiter !== undefined) {
        pending.delete(key);
        clearTimeout(waiter.timer);
        waiter.resolve(response);
      }
    }
  });
  server.start();

  let localCounter = 0;
  function request(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<McpRpcResponse> {
    localCounter += 1;
    const id = `stdio-${String(localCounter)}`;
    const promise = new Promise<McpRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out waiting for stdio response ${id}.`));
      }, 5000);
      pending.set(id, { resolve, timer });
    });
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        ...(params === undefined ? {} : { params }),
      })}\n`,
    );
    return promise;
  }

  return {
    server,
    request,
    notify(method, params) {
      input.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          method,
          ...(params === undefined ? {} : { params }),
        })}\n`,
      );
    },
    async call(name, args) {
      return request("tools/call", { name, arguments: args });
    },
    async close() {
      for (const waiter of pending.values()) {
        clearTimeout(waiter.timer);
      }
      pending.clear();
      output.removeAllListeners("data");
      await server.close();
    },
  };
}

function ownerContext(): PmRequestContext {
  return {
    actor: identity.principal,
    clientId: "client-stdio-owner",
    requestId: "stdio-request-owner",
    correlationId: "stdio-correlation-owner",
  };
}

async function readRevision(project: string): Promise<number> {
  const result = await db().query<{ revision: number | string | bigint }>(
    "SELECT revision FROM projects WHERE id = $1",
    [project],
  );
  const value = result.rows[0]?.revision;
  return value === undefined ? -1 : Number(value);
}

async function countAuditEvents(project: string): Promise<number> {
  const result = await db().query<{ count: number }>(
    "SELECT COUNT(*)::integer AS count FROM audit_events WHERE project_id = $1",
    [project],
  );
  return result.rows[0]?.count ?? -1;
}

async function countEntities(entityId: string): Promise<number> {
  const result = await db().query<{ count: number }>(
    "SELECT COUNT(*)::integer AS count FROM entities WHERE entity_id = $1",
    [entityId],
  );
  return result.rows[0]?.count ?? -1;
}

async function bootstrapOwner(): Promise<{
  readonly projectId: string;
  readonly revision: number;
}> {
  const result = expectToolSuccess(
    await callHttpTool("pm_bootstrap_project", {
      name: "MCP Project",
      objective: "Exercise the MCP composition ports",
      idempotencyKey: "mcp-bootstrap-1",
    }),
  );
  expect(result["kind"]).toBe("bootstrap");
  activeProjectId = asString(result["projectId"]);
  identity = {
    ...identity,
    project: { ...identity.project, id: activeProjectId },
  };
  return {
    projectId: activeProjectId,
    revision: asNumber(result["revision"]),
  };
}

async function addViewer(): Promise<void> {
  const inserted = await insertUserWithRole(
    db(),
    identity,
    "viewer",
    "mcp-viewer",
  );
  authPrincipals.set("viewer-token", inserted.principal);
}

async function addAgent(): Promise<Principal> {
  const principal = createPrincipal({
    id: "agent-mcp",
    kind: "agent",
    tenantId: identity.project.tenantId,
    displayName: "MCP Agent",
    authSubject: "agent|mcp",
    ownerPrincipalId: identity.principal.id,
    createdAt: CREATED,
  });
  const membership = grantMembership({
    id: "membership-agent-mcp",
    tenantId: identity.project.tenantId,
    projectId: identity.project.id,
    principalId: principal.id,
    role: "agent",
    createdAt: CREATED,
  });
  await insertPrincipalRow(db(), principal);
  await insertMembershipRow(db(), membership);
  authPrincipals.set("agent-token", principal);
  return principal;
}

beforeEach(async () => {
  clockValue = 0;
  rpcCounter = 0;
  activeProjectId = "";
  authPrincipals.clear();
  fixture = await createStorageFixture();
  identity = createIdentity({ suffix: "mcp" });
  otherTenant = createPrincipal({
    id: "user-mcp-other",
    kind: "user",
    tenantId: "tenant-mcp-other",
    displayName: "Other Tenant",
    authSubject: identity.principal.authSubject,
    createdAt: CREATED,
  });
  authPrincipals.set("owner-token", identity.principal);
  authPrincipals.set("other-token", otherTenant);

  application = createPmApplication({
    storage: activeFixture().storage,
    clock: testClock,
    idGenerator: idFactory(),
  });
  // One shared authenticator instance serves the MCP HTTP transport and the
// I010 HTTP API transport, so their credential-rejection behavior must match.
  const authenticator = testAuthenticator();
  mcpBaseUrl = await listen(
    createPmMcpHttpServer({
      application,
      authenticator,
      idGenerator: idFactory(),
    }),
  );
  apiBaseUrl = await listen(
    createPmHttpServer({
      storage: activeFixture().storage,
      authenticator,
      clock: testClock,
      idGenerator: idFactory(),
    }),
  );
  client = createPmClient({
    baseUrl: apiBaseUrl,
    tokenProvider: () => "owner-token",
  });
});

afterEach(async () => {
  for (const stdio of stdioServers.splice(0)) {
    await stdio.close();
  }
  await Promise.all(servers.splice(0).map(closeServer));
  await fixture?.cleanup();
  fixture = undefined;
});

describe("MCP HTTP + SDK over PGlite", () => {
  it("runs initialize → tools/list → bootstrap → Brief → Item → Milestone → Release prepare", async () => {
    const initialized = await mcpRequest({
      jsonrpc: "2.0",
      id: "initialize-1",
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "vitest", version: "1.0.0" },
      },
    });
    expect(initialized.status).toBe(200);
    expect(initialized.body).toMatchObject({
      jsonrpc: "2.0",
      id: "initialize-1",
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "pm-platform", version: "0.0.0" },
      },
    });

    const notification = await mcpRequest({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(notification.status).toBe(202);
    expect(notification.text).toBe("");

    const listed = await mcpRequest({
      jsonrpc: "2.0",
      id: "tools-list-1",
      method: "tools/list",
      params: {},
    });
    expect(listed.status).toBe(200);
    const tools = asArray(
      asRecord(asRecord(listed.body)["result"])["tools"],
    ) as unknown as readonly McpToolDefinition[];
    expect(tools).toHaveLength(PM_MCP_TOOLS.length);
    expect(asRecord(asRecord(listed.body)["result"])).not.toHaveProperty(
      "nextCursor",
    );

    // MCP clients may send an opaque tools/list cursor. The PM adapter always
    // serves the complete single page and omits nextCursor to signal the end.
    const listedWithCursor = await mcpRequest({
      jsonrpc: "2.0",
      id: "tools-list-cursor-1",
      method: "tools/list",
      params: { cursor: "opaque-cursor" },
    });
    expect(listedWithCursor.status).toBe(200);
    expect(
      asArray(asRecord(asRecord(listedWithCursor.body)["result"])["tools"]),
    ).toHaveLength(PM_MCP_TOOLS.length);
    expect(asRecord(asRecord(listedWithCursor.body)["result"])).not.toHaveProperty(
      "nextCursor",
    );

    const bootstrapped = await bootstrapOwner();
    let revision = bootstrapped.revision;

    const brief = expectToolSuccess(
      await callHttpTool("pm_capture_brief", {
        projectId: projectId(),
        expectedRevision: revision,
        idempotencyKey: "mcp-brief-1",
        id: "brief-1",
        title: "Adopt the MCP adapter",
        statement: "Agents need the same trusted command path.",
        expectations: [
          {
            id: "expectation-1",
            description: "One MCP application port",
            kind: "outcome",
          },
        ],
      }),
    );
    revision = asNumber(brief["newRevision"]);

    for (const [index, status] of ["discussing", "shaped"].entries()) {
      revision = asNumber(
        expectToolSuccess(
          await callHttpTool("pm_transition_brief", {
            projectId: projectId(),
            briefId: "brief-1",
            expectedRevision: revision,
            idempotencyKey: `mcp-brief-transition-${String(index)}`,
            to: status,
          }),
        )["newRevision"],
      );
    }

    const milestone = expectToolSuccess(
      await callHttpTool("pm_create_milestone", {
        projectId: projectId(),
        expectedRevision: revision,
        idempotencyKey: "mcp-milestone-1",
        id: "milestone-1",
        name: "M1",
        objective: "Ship the MCP adapter",
        targetDate: CREATED,
      }),
    );
    revision = asNumber(milestone["newRevision"]);

    const item = expectToolSuccess(
      await callHttpTool("pm_create_item", {
        projectId: projectId(),
        expectedRevision: revision,
        idempotencyKey: "mcp-item-1",
        id: "item-1",
        title: "Implement the MCP adapter",
        kind: "feature",
        priority: "high",
        objective: "Compose the server ports",
        originBriefId: "brief-1",
      }),
    );
    revision = asNumber(item["newRevision"]);

    revision = asNumber(
      expectToolSuccess(
        await callHttpTool("pm_link_brief", {
          projectId: projectId(),
          briefId: "brief-1",
          expectedRevision: revision,
          idempotencyKey: "mcp-brief-link",
          milestoneId: "milestone-1",
        }),
      )["newRevision"],
    );

    revision = asNumber(
      expectToolSuccess(
        await callHttpTool("pm_transition_brief", {
          projectId: projectId(),
          briefId: "brief-1",
          expectedRevision: revision,
          idempotencyKey: "mcp-brief-adopt",
          to: "adopted",
        }),
      )["newRevision"],
    );

    revision = asNumber(
      expectToolSuccess(
        await callHttpTool("pm_transition_item", {
          projectId: projectId(),
          itemId: "item-1",
          expectedRevision: revision,
          idempotencyKey: "mcp-item-start",
          to: "in_progress",
        }),
      )["newRevision"],
    );

    revision = asNumber(
      expectToolSuccess(
        await callHttpTool("pm_transition_item", {
          projectId: projectId(),
          itemId: "item-1",
          expectedRevision: revision,
          idempotencyKey: "mcp-item-done",
          to: "done",
          completion: {
            resolution: "completed",
            evidenceRefs: ["tests/integration/mcp.test.ts"],
          },
        }),
      )["newRevision"],
    );

    revision = asNumber(
      expectToolSuccess(
        await callHttpTool("pm_prepare_release", {
          projectId: projectId(),
          expectedRevision: revision,
          idempotencyKey: "mcp-release-1",
          id: "release-1",
          milestoneId: "milestone-1",
          version: "1.0.0",
          includedBriefIds: ["brief-1"],
          excludedBriefs: [],
        }),
      )["newRevision"],
    );

    const release = expectToolSuccess(
      await callHttpTool("pm_get_entity", {
        projectId: projectId(),
        entityType: "release",
        entityId: "release-1",
      }),
    );
    expect(release["entityType"]).toBe("release");
    expect(release["entityId"]).toBe("release-1");
    const releaseData = asRecord(release["data"]);
    expect(releaseData["status"]).toBe("prepared");
    expect(releaseData["tag"]).toBe("v1.0.0");
    expect(releaseData["includedBriefIds"]).toEqual(["brief-1"]);
    expect(releaseData["includedItemIds"]).toEqual([]);

    // Independent SDK read through the I010 HTTP API must see the same state.
    const sdkRelease = await client.getRelease(projectId(), "release-1");
    expect(sdkRelease.data).toEqual(releaseData);
    const sdkProject = await client.getProject(projectId());
    expect(sdkProject.revision).toBe(revision);

    const snapshot = expectToolSuccess(
      await callHttpTool("pm_get_project", { projectId: projectId() }),
    );
    expect(asNumber(snapshot["revision"])).toBe(revision);
    expect(asRecord(snapshot["project"])["id"]).toBe(projectId());

    const listedItems = expectToolSuccess(
      await callHttpTool("pm_list_entities", {
        projectId: projectId(),
        entityType: "item",
        limit: 100,
      }),
    );
    expect(
      asArray(listedItems["items"]).map((entry) =>
        asString(asRecord(entry)["entityId"]),
      ),
    ).toEqual(["item-1"]);

    const auditJson = JSON.stringify(
      expectToolSuccess(
        await callHttpTool("pm_list_audit_events", {
          projectId: projectId(),
          limit: 100,
        }),
      ),
    );
    expect(auditJson).toContain("release.prepare");
    expect(auditJson).toContain("brief.write");
  });

  it("executes read/write over stdio, matches HTTP errors and replays without a new revision or audit row", async () => {
    const bootstrapped = await bootstrapOwner();
    const stdio = createStdioHarness(ownerContext());

    const initialized = await stdio.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "vitest-stdio", version: "1.0.0" },
    });
    expect(initialized.result).toMatchObject({
      protocolVersion: "2025-06-18",
      serverInfo: { name: "pm-platform" },
    });
    stdio.notify("notifications/initialized");

    const stdioListed = await stdio.request("tools/list", {});
    expect(
      asArray(asRecord(stdioListed.result)["tools"]).length,
    ).toBe(PM_MCP_TOOLS.length);
    expect(asRecord(stdioListed.result)).not.toHaveProperty("nextCursor");

    const httpProject = expectToolSuccess(
      await callHttpTool("pm_get_project", { projectId: projectId() }),
    );
    const stdioProject = expectToolSuccess(
      await stdio.call("pm_get_project", { projectId: projectId() }),
    );
    expect(stdioProject).toEqual(httpProject);

    const captureArgs = {
      projectId: projectId(),
      expectedRevision: bootstrapped.revision,
      idempotencyKey: "parity-brief-key",
      id: "brief-parity",
      title: "Parity",
      statement: "One command, two trusted transports.",
    };
    const httpWrite = expectToolSuccess(
      await callHttpTool("pm_capture_brief", captureArgs),
    );
    expect(httpWrite["idempotentReplay"]).toBe(false);
    const auditAfterFirst = await countAuditEvents(projectId());
    const revisionAfterFirst = await readRevision(projectId());
    expect(revisionAfterFirst).toBe(asNumber(httpWrite["newRevision"]));

    // Same actor, same command and same raw key through stdio: the command-level
    // replay must return the original WriteResult without a second audit row.
    const stdioReplay = expectToolSuccess(
      await stdio.call("pm_capture_brief", captureArgs),
    );
    expect(stdioReplay["idempotentReplay"]).toBe(true);
    expect(stdioReplay["newRevision"]).toBe(httpWrite["newRevision"]);
    expect(stdioReplay["auditEventId"]).toBe(httpWrite["auditEventId"]);
    expect(await readRevision(projectId())).toBe(revisionAfterFirst);
    expect(await countAuditEvents(projectId())).toBe(auditAfterFirst);

    // A genuine stdio write is visible through an independent SDK read.
    const stdioWrite = expectToolSuccess(
      await stdio.call("pm_create_item", {
        projectId: projectId(),
        expectedRevision: revisionAfterFirst,
        idempotencyKey: "stdio-item-key",
        id: "item-stdio",
        title: "Created over stdio",
      }),
    );
    expect(stdioWrite["idempotentReplay"]).toBe(false);
    const sdkItem = await client.getItem(projectId(), "item-stdio");
    expect(sdkItem.data["title"]).toBe("Created over stdio");

    // Same stale expectedRevision through both transports yields identical
    // code, field and revision metadata (only requestId differs per request).
    const staleRevision = bootstrapped.revision;
    const httpConflict = expectToolError(
      await callHttpTool("pm_update_project", {
        projectId: projectId(),
        expectedRevision: staleRevision,
        idempotencyKey: "stale-http-key",
        name: "Stale HTTP",
      }),
    );
    const stdioConflict = expectToolError(
      await stdio.call("pm_update_project", {
        projectId: projectId(),
        expectedRevision: staleRevision,
        idempotencyKey: "stale-stdio-key",
        name: "Stale stdio",
      }),
    );
    for (const key of [
      "code",
      "field",
      "expectedRevision",
      "actualRevision",
      "retryable",
    ] as const) {
      expect(stdioConflict[key]).toEqual(httpConflict[key]);
    }
    expect(httpConflict["code"]).toBe("REVISION_CONFLICT");
    expect(httpConflict["field"]).toBe("expectedRevision");
    expect(httpConflict["expectedRevision"]).toBe(staleRevision);
    expect(httpConflict["actualRevision"]).toBe(
      await readRevision(projectId()),
    );

    await stdio.close();
    stdioServers.splice(stdioServers.indexOf(stdio.server), 1);
  });

  it("rejects forged identity fields, viewer writes, agent owner actions and cross-tenant reads without writing", async () => {
    const bootstrapped = await bootstrapOwner();
    await addViewer();
    const revisionBefore = await readRevision(projectId());
    const auditBefore = await countAuditEvents(projectId());

    const forgedBase = {
      projectId: projectId(),
      expectedRevision: revisionBefore,
      title: "Forged",
      statement: "Forged",
    };
    const forgedVariants: readonly (readonly [string, unknown])[] = [
      [
        "actor",
        { id: "forged-user", kind: "user", tenantId: "tenant-forged" },
      ],
      ["actorId", "forged-user"],
      ["actorKind", "user"],
      ["tenantId", "tenant-forged"],
      ["authSubject", "forged-subject"],
      ["role", "owner"],
      ["allowed", true],
      [
        "onBehalfOf",
        { id: "forged-user", kind: "user", tenantId: "tenant-forged" },
      ],
      ["requestId", "forged-request"],
      ["correlationId", "forged-correlation"],
    ];
    for (const [index, [field, value]] of forgedVariants.entries()) {
      const args: Record<string, unknown> = {
        ...forgedBase,
        idempotencyKey: `forged-key-${String(index)}`,
        id: `forged-brief-${String(index)}`,
        [field]: value,
      };
      const rejected = expectToolError(await callHttpTool("pm_capture_brief", args));
      expect(rejected["code"]).toBe("INVALID_REQUEST");
      expect(rejected["field"]).toBe(field);
    }
    // The combined payload must not leak a forged tenant/request id back.
    const forged = expectToolError(
      await callHttpTool("pm_capture_brief", {
        ...forgedBase,
        idempotencyKey: "forged-key-combined",
        id: "forged-brief",
        actor: { id: "forged-user", kind: "user", tenantId: "tenant-forged" },
        actorId: "forged-user",
        actorKind: "user",
        tenantId: "tenant-forged",
        authSubject: "forged-subject",
        role: "owner",
        allowed: true,
        onBehalfOf: {
          id: "forged-user",
          kind: "user",
          tenantId: "tenant-forged",
        },
        requestId: "forged-request",
        correlationId: "forged-correlation",
      }),
    );
    expect(forged["code"]).toBe("INVALID_REQUEST");
    expect(JSON.stringify(forged)).not.toContain("tenant-forged");
    expect(JSON.stringify(forged)).not.toContain("forged-request");
    expect(await readRevision(projectId())).toBe(revisionBefore);
    expect(await countAuditEvents(projectId())).toBe(auditBefore);
    expect(await countEntities("forged-brief")).toBe(0);
    for (let index = 0; index < forgedVariants.length; index += 1) {
      expect(await countEntities(`forged-brief-${String(index)}`)).toBe(0);
    }

    const viewerDenied = expectToolError(
      await callHttpTool(
        "pm_capture_brief",
        {
          projectId: projectId(),
          expectedRevision: revisionBefore,
          idempotencyKey: "viewer-key",
          id: "viewer-brief",
          title: "Viewer",
          statement: "Viewer",
        },
        { token: "viewer-token" },
      ),
    );
    expect(viewerDenied["code"]).toBe("AUTHORIZATION_DENIED");
    expect(await readRevision(projectId())).toBe(revisionBefore);
    expect(await countEntities("viewer-brief")).toBe(0);

    const viewerRead = expectToolSuccess(
      await callHttpTool(
        "pm_get_project",
        { projectId: projectId() },
        { token: "viewer-token" },
      ),
    );
    expect(asNumber(viewerRead["revision"])).toBe(revisionBefore);

    // Agents get ordinary commands only; owner-only surfaces do not exist.
    await addAgent();
    const toolsResponse = await mcpRequest({
      jsonrpc: "2.0",
      id: "agent-tool-list",
      method: "tools/list",
      params: {},
    });
    const agentToolNames = asArray(
      asRecord(asRecord(toolsResponse.body)["result"])["tools"],
    ).map((tool) => asString(asRecord(tool)["name"]));
    for (const ownerOnly of [
      "pm_publish_release",
      "pm_discard_release",
      "pm_update_project_policy",
      "pm_confirm_brief_expectation",
    ]) {
      expect(agentToolNames).not.toContain(ownerOnly);
    }

    const missingOwnerTool = await callHttpTool(
      "pm_publish_release",
      {
        projectId: projectId(),
        expectedRevision: revisionBefore,
        idempotencyKey: "owner-action-key",
        id: "release-1",
      },
      { token: "agent-token" },
    );
    expect(missingOwnerTool.error?.code).toBe(-32601);
    expect(await readRevision(projectId())).toBe(revisionBefore);

    const agentWrite = expectToolSuccess(
      await callHttpTool(
        "pm_capture_brief",
        {
          projectId: projectId(),
          expectedRevision: revisionBefore,
          idempotencyKey: "agent-brief-key",
          id: "agent-brief",
          title: "Agent brief",
          statement: "Ordinary command only.",
        },
        { token: "agent-token" },
      ),
    );
    expect(agentWrite["idempotentReplay"]).toBe(false);

    const crossTenant = expectToolError(
      await callHttpTool(
        "pm_get_project",
        { projectId: projectId() },
        { token: "other-token" },
      ),
    );
    expect(crossTenant["code"]).toBe("AUTHORIZATION_DENIED");
    const crossText = JSON.stringify(crossTenant);
    expect(crossText).not.toContain(projectId());
    expect(crossText).not.toContain("MCP Project");
    expect(crossText).not.toContain(identity.principal.authSubject);

    // The forged field itself must not have bypassed the bootstrapped revision.
    expect(bootstrapped.revision).toBe(1);
  });

  it("projects audit actors safely and sanitizes unknown internal failures", async () => {
    const bootstrapped = await bootstrapOwner();
    expectToolSuccess(
      await callHttpTool("pm_capture_brief", {
        projectId: projectId(),
        expectedRevision: bootstrapped.revision,
        idempotencyKey: "audit-brief-key",
        id: "audit-brief",
        title: "Audited",
        statement: "Audited",
      }),
    );

    const audit = expectToolSuccess(
      await callHttpTool("pm_list_audit_events", {
        projectId: projectId(),
        limit: 100,
      }),
    );
    const items = asArray(audit["items"]).map(asRecord);
    expect(items.length).toBeGreaterThan(0);
    expect(Object.keys(audit).sort()).toEqual(["items", "nextCursor"]);
    for (const event of items) {
      expect(Object.keys(event).sort()).toEqual([
        "action",
        "actor",
        "entityId",
        "entityType",
        "eventId",
        "occurredAt",
        "projectId",
        "revision",
        "sequence",
      ]);
      expect(Object.keys(asRecord(event["actor"])).sort()).toEqual([
        "actorId",
        "actorKind",
        "onBehalfOf",
      ]);
      expect(event).not.toHaveProperty("details");
      expect(event).not.toHaveProperty("auditDetails");
    }
    const auditText = JSON.stringify(audit);
    expect(auditText).not.toContain(identity.principal.authSubject);
    expect(auditText).not.toContain("client-owner-token");
    expect(auditText).not.toContain("stdio-request-owner");
    expect(auditText).not.toContain("stdio-correlation-owner");
    expect(auditText).not.toContain('"details"');

    const base = activeFixture().storage;
    const failing: PmStorage = {
      getProject: () =>
        Promise.reject(
          new Error(
            "SELECT * FROM projects; password=hunter2 Authorization: Bearer secret-token\n at handler (db.ts:1:1)",
          ),
        ),
      getEntity: (input) => base.getEntity(input),
      listEntities: (input) => base.listEntities(input),
      listAuditEvents: (input) => base.listAuditEvents(input),
      listEntityHistory: (input) => base.listEntityHistory(input),
      listBriefEntries: (input) => base.listBriefEntries(input),
      write: (input) => base.write(input),
      bootstrapProject: (input) => base.bootstrapProject(input),
      replayWrite: (input) => base.replayWrite(input),
      replayBootstrap: (input) => base.replayBootstrap(input),
      resolveAuthenticatedPrincipal: (input) =>
        base.resolveAuthenticatedPrincipal(input),
    };
    const failingApplication = createPmApplication({
      storage: failing,
      clock: testClock,
      idGenerator: idFactory(),
    });
    const failingUrl = await listen(
      createPmMcpHttpServer({
        application: failingApplication,
        authenticator: testAuthenticator(),
        idGenerator: idFactory(),
      }),
    );
    const internal = expectToolError(
      await callHttpTool(
        "pm_get_project",
        { projectId: projectId() },
        { baseUrl: failingUrl },
      ),
    );
    expect(internal["code"]).toBe("INTERNAL_ERROR");
    expect(internal["message"]).toBe("An internal error occurred.");
    const internalText = JSON.stringify(internal);
    expect(internalText).not.toContain("SELECT");
    expect(internalText).not.toContain("hunter2");
    expect(internalText).not.toContain("secret-token");
    expect(internalText).not.toContain("postgres://");
    expect(internalText).not.toContain("handler (db.ts");

    const storageFailure: PmStorage = {
      ...failing,
      getProject: () =>
        Promise.reject(
          new StorageError(
            "STORAGE_FAILURE",
            "postgres://user:pass@db/pm SELECT * FROM projects",
          ),
        ),
    };
    const storageFailureApplication = createPmApplication({
      storage: storageFailure,
      clock: testClock,
      idGenerator: idFactory(),
    });
    const storageFailureUrl = await listen(
      createPmMcpHttpServer({
        application: storageFailureApplication,
        authenticator: testAuthenticator(),
        idGenerator: idFactory(),
      }),
    );
    const storageError = expectToolError(
      await callHttpTool(
        "pm_get_project",
        { projectId: projectId() },
        { baseUrl: storageFailureUrl },
      ),
    );
    expect(storageError["code"]).toBe("STORAGE_FAILURE");
    expect(storageError["retryable"]).toBe(true);
    const storageText = JSON.stringify(storageError);
    expect(storageText).not.toContain("postgres://");
    expect(storageText).not.toContain("SELECT");
  });

  it("enforces strict 401/413/415 and invalid-JSON transport handling", async () => {
    const message = {
      jsonrpc: "2.0",
      id: "transport-1",
      method: "tools/list",
      params: {},
    };

    const anonymous = await mcpRequest(message, { token: null });
    expect(anonymous.status).toBe(401);
    expect(anonymous.body).toMatchObject({
      error: { code: "UNAUTHENTICATED", retryable: false },
    });

    const unknownToken = await mcpRequest(message, { token: "unknown-token" });
    expect(unknownToken.status).toBe(401);
    expect(unknownToken.body).toMatchObject({
      error: { code: "UNAUTHENTICATED" },
    });

    // A supplied MCP-Protocol-Version must be one of the supported revisions;
    // an unknown value is a 400, while a supported value is echoed.
    const unsupportedVersion = await mcpRequest(message, {
      headers: { "mcp-protocol-version": "2099-01-01" },
    });
    expect(unsupportedVersion.status).toBe(400);
    expect(unsupportedVersion.body).toMatchObject({
      error: { code: "INVALID_REQUEST", retryable: false },
    });

    const supportedVersion = await mcpRequest(message, {
      headers: { "mcp-protocol-version": "2025-03-26" },
    });
    expect(supportedVersion.status).toBe(200);
    expect(supportedVersion.headers.get("mcp-protocol-version")).toBe(
      "2025-03-26",
    );

    // The shared authenticator explicitly rejects a credential with the same
    // HttpApiError(401) used by the HTTP API. MCP must propagate 401, not
    // sanitize it as an internal 500, and must not echo the authenticator text.
    const rejectedCredential = await mcpRequest(message, {
      token: "reject-token",
    });
    expect(rejectedCredential.status).toBe(401);
    expect(rejectedCredential.body).toMatchObject({
      error: { code: "UNAUTHENTICATED", retryable: false },
    });
    expect(rejectedCredential.text).not.toContain("Credential rejected");
    expect(rejectedCredential.text).not.toContain("reject-token");
    expect(rejectedCredential.text).not.toContain("Authorization");

    // Any other authenticator exception remains a sanitized 500.
    const authenticatorFailure = await mcpRequest(message, {
      token: "boom-token",
    });
    expect(authenticatorFailure.status).toBe(500);
    expect(authenticatorFailure.body).toMatchObject({
      error: { code: "INTERNAL_ERROR", retryable: false },
    });
    for (const secret of [
      "secret-token",
      "hunter2",
      "postgres://",
      "SELECT",
      "Authorization",
      "stack",
    ]) {
      expect(authenticatorFailure.text).not.toContain(secret);
    }

    const wrongMediaType = await mcpRequest(message, {
      contentType: "text/plain",
    });
    expect(wrongMediaType.status).toBe(415);
    expect(wrongMediaType.body).toMatchObject({
      error: { code: "UNSUPPORTED_MEDIA_TYPE" },
    });

    const oversized = await mcpRequest(message, {
      body: "x".repeat(300 * 1024),
    });
    expect(oversized.status).toBe(413);
    expect(oversized.body).toMatchObject({
      error: { code: "PAYLOAD_TOO_LARGE" },
    });

    const invalidJson = await mcpRequest(message, { body: "{" });
    expect(invalidJson.status).toBe(400);
    expect(invalidJson.body).toMatchObject({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700 },
    });
    expect(invalidJson.text).not.toContain("stack");

    const wrongPath = await mcpRequest(message, { path: "/v1/mcp" });
    expect(wrongPath.status).toBe(404);
    expect(wrongPath.body).toMatchObject({ error: { code: "NOT_FOUND" } });

    const projectCount = await db().query<{ count: number }>(
      "SELECT COUNT(*)::integer AS count FROM projects",
    );
    expect(projectCount.rows[0]?.count).toBe(0);
  });
});