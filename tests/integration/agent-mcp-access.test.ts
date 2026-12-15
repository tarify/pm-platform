import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { IncomingMessage, Server } from "node:http";
import type { McpRpcResponse } from "@pm-platform/mcp";
import {
  createPmApplication,
  createPmHttpServer,
  createPmMcpHttpServer,
  createLocalTenantAccess,
  LocalTokenAuthenticator,
} from "@pm-platform/server";
import type { PmApplication } from "@pm-platform/server";
import {
  AgentCredentialStorage,
  AgentGovernanceStorage,
  MembershipStorage,
  UserCredentialStorage,
} from "@pm-platform/storage";
import type { StorageFixture } from "./helpers/pglite-runner.js";
import { createStorageFixture } from "./helpers/pglite-runner.js";
import {
  bootstrapInput,
  createIdentity,
} from "./helpers/fixtures.js";
import type { IdentityFixture } from "./helpers/fixtures.js";

const OWNER_TOKEN = "owner-token-0123456789abcdef0123456789abcdef";
const CREATED = "2026-12-05T00:00:00.000Z";

let fixture: StorageFixture | undefined;
let identity: IdentityFixture;
let second: IdentityFixture;
let agents: AgentCredentialStorage;
let userCredentials: UserCredentialStorage;
let governance: AgentGovernanceStorage;
let authenticator: LocalTokenAuthenticator;
let application: PmApplication;
let mcpBaseUrl = "";
let apiBaseUrl = "";
const servers: Server[] = [];

function active(): StorageFixture {
  if (fixture === undefined) {
    throw new Error("Agent MCP fixture is not initialized.");
  }
  return fixture;
}

async function listen(server: Server): Promise<string> {
  servers.push(server);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("Expected a TCP server address."));
        return;
      }
      resolve(`http://127.0.0.1:${String(address.port)}`);
    });
  });
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Expected a JSON object.");
  }
  return value as Record<string, unknown>;
}

interface RawResponse {
  readonly status: number;
  readonly body: unknown;
}

async function postMcp(
  token: string,
  message: unknown,
  baseUrl = mcpBaseUrl,
  extraHeaders: Readonly<Record<string, string>> = {},
): Promise<RawResponse> {
  const response = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...extraHeaders,
    },
    body: JSON.stringify(message),
  });
  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed };
}

async function callTool(
  token: string,
  name: string,
  args: Record<string, unknown>,
  baseUrl = mcpBaseUrl,
): Promise<McpRpcResponse> {
  const response = await postMcp(token, {
    jsonrpc: "2.0",
    id: `agent-rpc-${name}`,
    method: "tools/call",
    params: { name, arguments: args },
  }, baseUrl);
  expect(response.status).toBe(200);
  return response.body as McpRpcResponse;
}

function toolResult(response: McpRpcResponse): {
  readonly isError?: boolean;
  readonly structuredContent: Record<string, unknown>;
} {
  expect(response.error).toBeUndefined();
  const result = response.result as {
    isError?: boolean;
    structuredContent: Record<string, unknown>;
  };
  return result;
}

function expectOk(response: McpRpcResponse): Record<string, unknown> {
  const result = toolResult(response);
  expect(result.isError).not.toBe(true);
  return result.structuredContent;
}

function expectDenied(
  response: McpRpcResponse,
): Record<string, unknown> {
  const result = toolResult(response);
  expect(result.isError).toBe(true);
  const envelope = asRecord(result.structuredContent["error"]);
  expect(envelope["code"]).toBe("AUTHORIZATION_DENIED");
  return envelope;
}

function expectRevision(response: McpRpcResponse, expected: number): void {
  expect(asRecord(expectOk(response))["newRevision"]).toBe(expected);
}

async function issueAgentToken(): Promise<{
  readonly agentId: string;
  readonly credentialId: string;
  readonly token: string;
}> {
  const agent = await agents.createAgent({
    tenantId: identity.project.tenantId,
    actor: identity.principal,
    displayName: "MCP Agent",
    now: new Date(CREATED),
  });
  const issued = await agents.issue({
    tenantId: identity.project.tenantId,
    actor: identity.principal,
    agentId: agent.agentId,
    now: new Date("2026-12-05T00:00:01.000Z"),
    ttlSeconds: 90 * 24 * 60 * 60,
  });
  return { agentId: agent.agentId, credentialId: issued.credentialId, token: issued.token };
}

async function grantAgent(agentId: string, expectedRevision: number): Promise<void> {
  const memberships = new MembershipStorage(active().runner);
  await memberships.grantMembership({
    projectId: identity.project.id,
    expectedRevision,
    idempotencyKey: `grant-${agentId}`,
    audit: identity.audit,
    eventId: `event-grant-${agentId}`,
    occurredAt: CREATED,
    commandInput: {
      membershipId: `membership-${agentId}`,
      principalId: agentId,
      role: "agent",
    },
    membershipId: `membership-${agentId}`,
    principalId: agentId,
    role: "agent",
  });
}

beforeEach(async () => {
  fixture = await createStorageFixture();
  identity = createIdentity({ suffix: "agent-mcp" });
  second = createIdentity({
    suffix: "agent-mcp-two",
    tenantId: identity.project.tenantId,
  });
  await active().storage.bootstrapProject(bootstrapInput(identity));
  await active().storage.bootstrapProject(bootstrapInput(second));
  agents = new AgentCredentialStorage(active().runner);
  userCredentials = new UserCredentialStorage(active().runner);
  governance = new AgentGovernanceStorage(active().runner);
  authenticator = new LocalTokenAuthenticator(
    { ownerToken: OWNER_TOKEN, owner: identity.principal },
    undefined,
    agents,
    userCredentials,
    governance,
  );
  application = createPmApplication({
    storage: active().storage,
    clock: () => new Date("2026-12-05T00:00:02.000Z"),
    idGenerator: (() => {
      let count = 0;
      return () => {
        count += 1;
        return `agent-mcp-id-${String(count)}`;
      };
    })(),
  });
  mcpBaseUrl = await listen(
    createPmMcpHttpServer({ application, authenticator, agentCredentials: agents }),
  );
  apiBaseUrl = await listen(
    createPmHttpServer({
      storage: active().storage,
      authenticator,
      agentCredentials: agents,
      userCredentials,
      agentGovernance: governance,
      tenantAccess: createLocalTenantAccess(identity.principal.id),
    }),
  );
});

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
  await fixture?.cleanup();
  fixture = undefined;
});

describe("I060 agent credential access through HTTP and MCP", () => {
  it("authenticates an agent credential and delegates writes to its owning user", async () => {
    const agent = await issueAgentToken();
    await grantAgent(agent.agentId, 1);

    const project = expectOk(
      await callTool(agent.token, "pm_get_project", {
        projectId: identity.project.id,
      }),
    );
    expect(asRecord(project["project"])).toMatchObject({
      id: identity.project.id,
      name: identity.project.name,
    });

    const created = expectOk(
      await callTool(agent.token, "pm_create_item", {
        projectId: identity.project.id,
        expectedRevision: 2,
        id: "item-agent-mcp",
        title: "Agent item",
        idempotencyKey: "agent-mcp-item",
      }),
    );
    expect(created).toMatchObject({ newRevision: 3 });

    const auditRow = await active().db.query<{
      actor: {
        actorId: string;
        actorKind: string;
        onBehalfOf: { id: string; kind: string } | null;
      };
    }>(
      `SELECT actor FROM audit_events
       WHERE project_id = $1 AND action = 'item.write'
       ORDER BY sequence DESC LIMIT 1`,
      [identity.project.id],
    );
    expect(auditRow.rows[0]?.actor).toMatchObject({
      actorId: agent.agentId,
      actorKind: "agent",
      onBehalfOf: { id: identity.principal.id, kind: "user" },
    });
  });

  it("runs every agent-callable pm_* tool through one delegated session", async () => {
    const agent = await issueAgentToken();
    await grantAgent(agent.agentId, 1);
    const projectId = identity.project.id;
    const call = (name: string, args: Record<string, unknown>) =>
      callTool(agent.token, name, args);
    const briefId = "brief-all-tools";
    const milestoneId = "milestone-all-tools";
    const itemId = "item-all-tools";

    expectOk(await call("pm_get_project", { projectId }));

    expectRevision(
      await call("pm_update_project", {
        projectId,
        expectedRevision: 2,
        idempotencyKey: "all-update-project",
        name: "Agent project updated",
      }),
      3,
    );
    expectRevision(
      await call("pm_capture_brief", {
        projectId,
        expectedRevision: 3,
        idempotencyKey: "all-capture-brief",
        id: briefId,
        title: "Agent brief",
        statement: "Delegated brief statement",
        summary: "Initial summary",
      }),
      4,
    );
    expectRevision(
      await call("pm_update_brief", {
        projectId,
        briefId,
        expectedRevision: 4,
        idempotencyKey: "all-update-brief",
        summary: "Updated summary",
      }),
      5,
    );
    expectRevision(
      await call("pm_transition_brief", {
        projectId,
        briefId,
        expectedRevision: 5,
        idempotencyKey: "all-shape-brief",
        to: "shaped",
      }),
      6,
    );
    expectRevision(
      await call("pm_create_milestone", {
        projectId,
        expectedRevision: 6,
        idempotencyKey: "all-create-milestone",
        id: milestoneId,
        name: "Agent milestone",
      }),
      7,
    );
    expectRevision(
      await call("pm_update_milestone", {
        projectId,
        milestoneId,
        expectedRevision: 7,
        idempotencyKey: "all-update-milestone",
        name: "Agent milestone updated",
      }),
      8,
    );
    expectRevision(
      await call("pm_create_milestone", {
        projectId,
        expectedRevision: 8,
        idempotencyKey: "all-create-cancel-milestone",
        id: "milestone-cancel-tools",
        name: "Milestone to cancel",
      }),
      9,
    );
    expectRevision(
      await call("pm_create_item", {
        projectId,
        expectedRevision: 9,
        idempotencyKey: "all-create-item",
        id: itemId,
        title: "Agent item",
        originBriefId: briefId,
      }),
      10,
    );
    expectRevision(
      await call("pm_update_item", {
        projectId,
        itemId,
        expectedRevision: 10,
        idempotencyKey: "all-update-item",
        title: "Agent item updated",
      }),
      11,
    );
    expectRevision(
      await call("pm_transition_item", {
        projectId,
        itemId,
        expectedRevision: 11,
        idempotencyKey: "all-start-item",
        to: "in_progress",
      }),
      12,
    );
    expectRevision(
      await call("pm_block_item", {
        projectId,
        itemId,
        expectedRevision: 12,
        idempotencyKey: "all-block-item",
        blocked: true,
        reason: "waiting for review",
      }),
      13,
    );
    expectRevision(
      await call("pm_block_item", {
        projectId,
        itemId,
        expectedRevision: 13,
        idempotencyKey: "all-unblock-item",
        blocked: false,
      }),
      14,
    );
    expectRevision(
      await call("pm_transition_item", {
        projectId,
        itemId,
        expectedRevision: 14,
        idempotencyKey: "all-complete-item",
        to: "done",
        completion: {
          resolution: "completed",
          evidenceRefs: ["all-tools-test"],
          duplicateOf: null,
        },
      }),
      15,
    );
    expectRevision(
      await call("pm_record_decision", {
        projectId,
        expectedRevision: 15,
        idempotencyKey: "all-record-decision-a",
        id: "decision-all-a",
        title: "Decision A",
        rationale: "Delegated decision A",
        decidedAt: "2026-12-05T00:00:00.000Z",
      }),
      16,
    );
    expectRevision(
      await call("pm_record_decision", {
        projectId,
        expectedRevision: 16,
        idempotencyKey: "all-record-decision-b",
        id: "decision-all-b",
        title: "Decision B",
        rationale: "Delegated decision B",
        decidedAt: "2026-12-05T00:00:00.000Z",
      }),
      17,
    );
    expectRevision(
      await call("pm_supersede_decision", {
        projectId,
        decisionId: "decision-all-b",
        expectedRevision: 17,
        idempotencyKey: "all-supersede-decision",
      }),
      18,
    );
    expectRevision(
      await call("pm_link_brief", {
        projectId,
        briefId,
        expectedRevision: 18,
        idempotencyKey: "all-link-brief",
        decisionIds: ["decision-all-a"],
        milestoneId,
      }),
      19,
    );
    expectRevision(
      await call("pm_transition_brief", {
        projectId,
        briefId,
        expectedRevision: 19,
        idempotencyKey: "all-adopt-brief",
        to: "adopted",
      }),
      20,
    );

    expectOk(
      await call("pm_get_entity", {
        projectId,
        entityType: "brief",
        entityId: briefId,
      }),
    );
    expectOk(
      await call("pm_list_entities", { projectId, entityType: "item" }),
    );
    expectOk(await call("pm_list_audit_events", { projectId, limit: 5 }));

    expectRevision(
      await call("pm_prepare_release", {
        projectId,
        expectedRevision: 20,
        idempotencyKey: "all-prepare-release",
        id: "release-all-tools",
        milestoneId,
        version: "0.0.1",
        includedBriefIds: [briefId],
        excludedBriefs: [],
      }),
      21,
    );
    expectRevision(
      await call("pm_cancel_milestone", {
        projectId,
        milestoneId: "milestone-cancel-tools",
        expectedRevision: 21,
        idempotencyKey: "all-cancel-milestone",
      }),
      22,
    );

    expectDenied(
      await call("pm_bootstrap_project", {
        name: "Agent project",
        idempotencyKey: "all-bootstrap",
      }),
    );
  });

  it("rejects cross-project access and project bootstrap for agent credentials", async () => {
    const agent = await issueAgentToken();
    await grantAgent(agent.agentId, 1);

    expectDenied(
      await callTool(agent.token, "pm_get_project", {
        projectId: second.project.id,
      }),
    );
    expectDenied(
      await callTool(agent.token, "pm_bootstrap_project", {
        name: "Agent project",
        idempotencyKey: "agent-bootstrap",
      }),
    );

    // The owner token keeps full access through the same authenticator.
    const owned = expectOk(
      await callTool(OWNER_TOKEN, "pm_get_project", {
        projectId: identity.project.id,
      }),
    );
    expect(asRecord(owned["project"])["id"]).toBe(identity.project.id);

    // Both denials are recorded at the tenant level because a project audit
    // row cannot represent a missing membership or a project-less action.
    const denials = await active().db.query<{
      action: string;
      details: {
        projectId: string | null;
        requestedAction: string | null;
        onBehalfOfId: string | null;
      };
    }>(
      `SELECT action, details FROM tenant_audit_events
       WHERE tenant_id = $1 AND action = 'agent.authorization.denied'
       ORDER BY sequence ASC`,
      [identity.project.tenantId],
    );
    expect(denials.rows.map((row) => row.details)).toEqual([
      {
        operation: "agent.authorization.denied",
        projectId: second.project.id,
        requestedAction: "pm_get_project",
        onBehalfOfId: identity.principal.id,
      },
      {
        operation: "agent.authorization.denied",
        projectId: null,
        requestedAction: "pm_bootstrap_project",
        onBehalfOfId: identity.principal.id,
      },
    ]);
  });

  it("serves tools to an agent credential classified as remote and rejects owner tokens", async () => {
    const agent = await issueAgentToken();
    await grantAgent(agent.agentId, 1);

    // local-production classifies peers by socket address. Applying its remote
    // branch to a loopback socket exercises the credential and tool pipeline
    // without requiring a second host.
    const remoteAuthenticator = {
      authenticate(request: IncomingMessage) {
        const header = request.headers.authorization;
        return typeof header === "string"
          ? authenticator.authenticateToken(header, false)
          : Promise.resolve(null);
      },
    };
    const remoteUrl = await listen(
      createPmMcpHttpServer({
        application,
        authenticator: remoteAuthenticator,
        agentCredentials: agents,
      }),
    );

    const ownerDenied = await postMcp(OWNER_TOKEN, {
      jsonrpc: "2.0",
      id: "remote-owner-tools",
      method: "tools/list",
    }, remoteUrl);
    expect(ownerDenied.status).toBe(401);

    const project = expectOk(
      await callTool(
        agent.token,
        "pm_get_project",
        { projectId: identity.project.id },
        remoteUrl,
      ),
    );
    expect(asRecord(project["project"])["id"]).toBe(identity.project.id);
  });

  it("stops accepting a revoked credential", async () => {
    const agent = await issueAgentToken();
    await grantAgent(agent.agentId, 1);
    await agents.revoke({
      tenantId: identity.project.tenantId,
      actor: identity.principal,
      agentId: agent.agentId,
      credentialId: agent.credentialId,
      now: new Date("2026-12-05T00:00:03.000Z"),
    });
    const response = await postMcp(agent.token, {
      jsonrpc: "2.0",
      id: "agent-revoked",
      method: "tools/list",
    });
    expect(response.status).toBe(401);
  });

  it("serves the user self-service endpoints for agents and credentials", async () => {
    const created = await fetch(`${apiBaseUrl}/v1/agents`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${OWNER_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ displayName: "Console Agent" }),
    });
    expect(created.status).toBe(200);
    const agentBody = asRecord(await created.json());
    const agentId = String(agentBody["agentId"]);

    const issued = await fetch(`${apiBaseUrl}/v1/agents/${agentId}/credentials`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${OWNER_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(issued.status).toBe(200);
    const issuedBody = asRecord(await issued.json());
    expect(typeof issuedBody["token"]).toBe("string");
    expect(String(issuedBody["token"])).toMatch(/^agt-/u);

    const listed = await fetch(`${apiBaseUrl}/v1/agents`, {
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    expect(listed.status).toBe(200);
    const listBody = asRecord(await listed.json());
    const agentsList = listBody["agents"];
    expect(Array.isArray(agentsList)).toBe(true);
    expect(JSON.stringify(agentsList)).toContain("Console Agent");
    expect(JSON.stringify(agentsList)).not.toContain(String(issuedBody["token"]));
  });

  it("lets the tenant admin list every agent and revoke any credential", async () => {
    const foreignAgent = await agents.createAgent({
      tenantId: identity.project.tenantId,
      actor: second.principal,
      displayName: "Second User Agent",
      now: new Date(CREATED),
    });
    const foreignCredential = await agents.issue({
      tenantId: identity.project.tenantId,
      actor: second.principal,
      agentId: foreignAgent.agentId,
      now: new Date("2026-12-05T00:00:01.000Z"),
      ttlSeconds: 90 * 24 * 60 * 60,
    });

    const own = await fetch(`${apiBaseUrl}/v1/agents`, {
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    expect(own.status).toBe(200);
    expect(JSON.stringify(await own.json())).not.toContain(foreignAgent.agentId);

    const all = await fetch(`${apiBaseUrl}/v1/agents?scope=tenant`, {
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    expect(all.status).toBe(200);
    const allBody = asRecord(await all.json());
    expect(JSON.stringify(allBody)).not.toContain(foreignCredential.token);
    const foreign = (allBody["agents"] as unknown[])
      .map(asRecord)
      .find((entry) => entry["agentId"] === foreignAgent.agentId);
    expect(foreign).toMatchObject({
      ownerPrincipalId: second.principal.id,
      ownerDisplayName: second.principal.displayName,
    });
    expect(foreign?.["credentials"]).toMatchObject([{ state: "unused" }]);

    const retired = await fetch(`${apiBaseUrl}/v1/agents/migration-status`, {
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    expect(retired.status).toBe(404);

    const revoked = await fetch(
      `${apiBaseUrl}/v1/agents/${foreignAgent.agentId}/credentials/${foreignCredential.credentialId}/revoke`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${OWNER_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      },
    );
    expect(revoked.status).toBe(200);
    expect(
      await agents.authenticate(
        foreignCredential.token,
        new Date("2026-12-06T00:00:00.000Z"),
      ),
    ).toBeNull();
  });
});

describe("agent credentials user-level authentication and agent governance", () => {
  async function api(
    method: string,
    path: string,
    body?: Record<string, unknown>,
    token = OWNER_TOKEN,
  ): Promise<{ readonly status: number; readonly body: Record<string, unknown> }> {
    const response = await fetch(`${apiBaseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = {};
    }
    return { status: response.status, body: asRecord(parsed) };
  }

  async function createDeclaredAgent(): Promise<{ agentId: string; token: string }> {
    const created = await governance.requestAgentCreation({
      tenantId: identity.project.tenantId,
      actor: identity.principal,
      displayName: "Interactive Agent",
      now: new Date(CREATED),
    });
    if (created.kind !== "agent") {
      throw new Error("Expected auto registration to create an agent.");
    }
    await grantAgent(created.agent.agentId, 1);
    const issued = await userCredentials.issue({
      tenantId: identity.project.tenantId,
      actor: identity.principal,
      label: "sample-agent",
      ttlSeconds: 90 * 24 * 60 * 60,
      now: new Date("2026-12-05T00:00:01.000Z"),
    });
    return { agentId: created.agent.agentId, token: issued.token };
  }

  it("authenticates a uat- credential with a declared agent and delegates writes", async () => {
    const { agentId, token } = await createDeclaredAgent();

    const projectResponse = await postMcp(
      token,
      {
        jsonrpc: "2.0",
        id: "uat-project",
        method: "tools/call",
        params: {
          name: "pm_get_project",
          arguments: { projectId: identity.project.id },
        },
      },
      mcpBaseUrl,
      { "x-pm-agent-id": agentId },
    );
    expect(projectResponse.status).toBe(200);
    expect(
      asRecord(asRecord(asRecord(projectResponse.body)["result"])["structuredContent"])["project"],
    ).toMatchObject({ id: identity.project.id });

    const createdResponse = await postMcp(
      token,
      {
        jsonrpc: "2.0",
        id: "uat-item",
        method: "tools/call",
        params: {
          name: "pm_create_item",
          arguments: {
            projectId: identity.project.id,
            expectedRevision: 2,
            id: "item-uat",
            title: "UAT item",
            idempotencyKey: "uat-item",
          },
        },
      },
      mcpBaseUrl,
      { "x-pm-agent-id": agentId },
    );
    expect(createdResponse.status).toBe(200);
    const created = asRecord(
      asRecord(asRecord(createdResponse.body)["result"])["structuredContent"],
    );
    expect(created["newRevision"]).toBe(3);

    const auditRow = await active().db.query<{
      actor: {
        actorId: string;
        actorKind: string;
        onBehalfOf: { id: string; kind: string } | null;
      };
    }>(
      `SELECT actor FROM audit_events
       WHERE project_id = $1 AND action = 'item.write'
       ORDER BY sequence DESC LIMIT 1`,
      [identity.project.id],
    );
    expect(auditRow.rows[0]?.actor).toMatchObject({
      actorId: agentId,
      actorKind: "agent",
      onBehalfOf: { id: identity.principal.id, kind: "user" },
    });
  });

  it("denies frozen agents immediately and enforces the declaration header", async () => {
    const { agentId, token } = await createDeclaredAgent();

    await governance.setAgentFrozen({
      tenantId: identity.project.tenantId,
      actor: identity.principal,
      agentId,
      frozen: true,
      now: new Date(CREATED),
    });
    const frozen = await postMcp(
      token,
      {
        jsonrpc: "2.0",
        id: "uat-frozen",
        method: "tools/call",
        params: {
          name: "pm_get_project",
          arguments: { projectId: identity.project.id },
        },
      },
      mcpBaseUrl,
      { "x-pm-agent-id": agentId },
    );
    expect(frozen.status).toBe(401);

    await governance.setAgentFrozen({
      tenantId: identity.project.tenantId,
      actor: identity.principal,
      agentId,
      frozen: false,
      now: new Date(CREATED),
    });
    const accepted = await postMcp(
      token,
      {
        jsonrpc: "2.0",
        id: "uat-thawed",
        method: "tools/call",
        params: {
          name: "pm_get_project",
          arguments: { projectId: identity.project.id },
        },
      },
      mcpBaseUrl,
      { "x-pm-agent-id": agentId },
    );
    expect(accepted.status).toBe(200);

    const missingHeader = await postMcp(token, {
      jsonrpc: "2.0",
      id: "uat-no-header",
      method: "tools/call",
      params: {
        name: "pm_get_project",
        arguments: { projectId: identity.project.id },
      },
    });
    expect(missingHeader.status).toBe(401);
  });

  it("serves user credential, freeze, policy and application endpoints", async () => {
    const issued = await api("POST", "/v1/user-credentials", {
      label: "desktop",
    });
    expect(issued.status).toBe(200);
    expect(String(issued.body["token"])).toMatch(/^uat-/u);
    const credentialId = String(issued.body["credentialId"]);

    const listed = await api("GET", "/v1/user-credentials");
    expect(listed.status).toBe(200);
    expect(listed.body["credentials"]).toMatchObject([
      { credentialId, label: "desktop", state: "unused" },
    ]);

    const rotated = await api(
      "POST",
      `/v1/user-credentials/${encodeURIComponent(credentialId)}/rotate`,
      {},
    );
    expect(rotated.status).toBe(200);
    expect(rotated.body["rotated"]).toBe(true);
    const revoked = await api(
      "POST",
      `/v1/user-credentials/${encodeURIComponent(String(rotated.body["credentialId"]))}/revoke`,
      {},
    );
    expect(revoked.status).toBe(200);

    const policy = await api("GET", "/v1/tenant/agent-policy");
    expect(policy.body["registrationPolicy"]).toBe("auto");
    const updated = await api("PUT", "/v1/tenant/agent-policy", {
      registrationPolicy: "review",
    });
    expect(updated.body["registrationPolicy"]).toBe("review");

    const applied = await api("POST", "/v1/agents", {
      displayName: "Reviewed Agent",
    });
    expect(applied.status).toBe(200);
    const pending = asRecord(applied.body["pendingApplication"]);
    expect(pending["status"]).toBe("pending");
    const applicationId = String(pending["applicationId"]);

    const applications = await api(
      "GET",
      "/v1/agent-applications?scope=tenant",
    );
    expect(applications.status).toBe(200);
    expect(applications.body["applications"]).toMatchObject([
      { applicationId, status: "pending" },
    ]);

    const approved = await api(
      "POST",
      `/v1/agent-applications/${encodeURIComponent(applicationId)}/approve`,
      {},
    );
    expect(approved.status).toBe(200);
    const approvedAgent = asRecord(approved.body["agent"]);
    const agentId = String(approvedAgent["agentId"]);

    const frozen = await api(
      "POST",
      `/v1/agents/${encodeURIComponent(agentId)}/freeze`,
      {},
    );
    expect(frozen.status).toBe(200);
    expect(typeof frozen.body["frozenAt"]).toBe("string");
    const unfrozen = await api(
      "POST",
      `/v1/agents/${encodeURIComponent(agentId)}/unfreeze`,
      {},
    );
    expect(unfrozen.status).toBe(200);
    expect(unfrozen.body["frozenAt"]).toBeNull();
  });
});
