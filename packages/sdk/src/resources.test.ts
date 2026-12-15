import { describe, expect, it } from "vitest";
import { createPmClient } from "./index.js";
import type { PmClient, SdkFetch, SdkResponse } from "./index.js";

const BASE = "https://pm.test/api";

interface RecordedCall {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | undefined;
  readonly redirect: string;
}

function jsonResponse(body: unknown, status = 200): SdkResponse {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => null },
    text: () => Promise.resolve(JSON.stringify(body)),
  };
}

function recordingFetch(
  respond: () => SdkResponse,
): { readonly fetchImpl: SdkFetch; readonly calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  return {
    calls,
    fetchImpl: (request) => {
      calls.push({
        method: request.method,
        url: request.url,
        headers: request.headers,
        body: request.body,
        redirect: request.redirect,
      });
      return Promise.resolve(respond());
    },
  };
}

function firstCall(calls: readonly RecordedCall[]): RecordedCall {
  const call = calls[0];
  if (call === undefined) {
    throw new Error("Expected the fetch implementation to be called.");
  }
  return call;
}

function mutation(idempotencyKey: string): {
  readonly expectedRevision: number;
  readonly idempotencyKey: string;
} {
  return { expectedRevision: 7, idempotencyKey };
}

interface MethodCase {
  readonly name: string;
  readonly invoke: (client: PmClient) => Promise<unknown>;
  readonly method: "GET" | "POST" | "PATCH" | "PUT";
  readonly url: string;
  readonly body?: Readonly<Record<string, unknown>>;
  readonly idempotencyKey?: string;
}

const CASES: readonly MethodCase[] = [
  {
    name: "bootstrapProject posts name/objective without expectedRevision or client id",
    invoke: (client) =>
      client.bootstrapProject({
        name: "Platform",
        objective: "Ship it",
        idempotencyKey: "idem-bootstrap",
      }),
    method: "POST",
    url: `${BASE}/v1/projects`,
    body: { name: "Platform", objective: "Ship it" },
    idempotencyKey: "idem-bootstrap",
  },
  {
    name: "getProject",
    invoke: (client) => client.getProject("P1"),
    method: "GET",
    url: `${BASE}/v1/projects/P1`,
  },
  {
    name: "updateProject",
    invoke: (client) =>
      client.updateProject("P1", {
        ...mutation("idem-project-update"),
        name: "Renamed",
        objective: null,
      }),
    method: "PATCH",
    url: `${BASE}/v1/projects/P1`,
    body: { expectedRevision: 7, name: "Renamed", objective: null },
    idempotencyKey: "idem-project-update",
  },
  {
    name: "listMemberships",
    invoke: (client) =>
      client.listMemberships("P1", { limit: 20, cursor: "member-page-2" }),
    method: "GET",
    url: `${BASE}/v1/projects/P1/memberships?limit=20&cursor=member-page-2`,
  },
  {
    name: "grantMembership",
    invoke: (client) =>
      client.grantMembership("P1", {
        ...mutation("idem-member-grant"),
        principalId: "U1",
        role: "contributor",
      }),
    method: "POST",
    url: `${BASE}/v1/projects/P1/memberships`,
    body: {
      expectedRevision: 7,
      principalId: "U1",
      role: "contributor",
    },
    idempotencyKey: "idem-member-grant",
  },
  {
    name: "changeMembershipRole",
    invoke: (client) =>
      client.changeMembershipRole("P1", "M1", {
        ...mutation("idem-member-role"),
        role: "viewer",
      }),
    method: "PATCH",
    url: `${BASE}/v1/projects/P1/memberships/M1`,
    body: { expectedRevision: 7, role: "viewer" },
    idempotencyKey: "idem-member-role",
  },
  {
    name: "revokeMembership",
    invoke: (client) =>
      client.revokeMembership("P1", "M1", mutation("idem-member-revoke")),
    method: "POST",
    url: `${BASE}/v1/projects/P1/memberships/M1/revoke`,
    body: { expectedRevision: 7 },
    idempotencyKey: "idem-member-revoke",
  },
  {
    name: "captureBrief",
    invoke: (client) =>
      client.captureBrief("P1", {
        ...mutation("idem-brief-capture"),
        id: "B1",
        title: "Brief",
        statement: "Because of the users.",
        summary: null,
        expectations: [
          { id: "E1", description: "Fast", kind: "outcome" },
        ],
      }),
    method: "POST",
    url: `${BASE}/v1/projects/P1/briefs`,
    body: {
      expectedRevision: 7,
      id: "B1",
      title: "Brief",
      statement: "Because of the users.",
      summary: null,
      expectations: [{ id: "E1", description: "Fast", kind: "outcome" }],
    },
    idempotencyKey: "idem-brief-capture",
  },
  {
    name: "getBrief",
    invoke: (client) => client.getBrief("P1", "B1"),
    method: "GET",
    url: `${BASE}/v1/projects/P1/entities/brief/B1`,
  },
  {
    name: "listBriefs",
    invoke: (client) =>
      client.listBriefs("P1", { limit: 20, cursor: "brief-page-2" }),
    method: "GET",
    url: `${BASE}/v1/projects/P1/entities?type=brief&limit=20&cursor=brief-page-2`,
  },
  {
    name: "updateBrief",
    invoke: (client) =>
      client.updateBrief("P1", "B1", {
        ...mutation("idem-brief-update"),
        title: "Updated brief",
        summary: null,
      }),
    method: "PATCH",
    url: `${BASE}/v1/projects/P1/briefs/B1`,
    body: { expectedRevision: 7, title: "Updated brief", summary: null },
    idempotencyKey: "idem-brief-update",
  },
  {
    name: "linkBrief",
    invoke: (client) =>
      client.linkBrief("P1", "B1", {
        ...mutation("idem-brief-link"),
        decisionIds: ["D1"],
        milestoneId: null,
      }),
    method: "POST",
    url: `${BASE}/v1/projects/P1/briefs/B1/links`,
    body: {
      expectedRevision: 7,
      decisionIds: ["D1"],
      milestoneId: null,
    },
    idempotencyKey: "idem-brief-link",
  },
  {
    name: "transitionBrief",
    invoke: (client) =>
      client.transitionBrief("P1", "B1", {
        ...mutation("idem-brief-transition"),
        to: "adopted",
      }),
    method: "POST",
    url: `${BASE}/v1/projects/P1/briefs/B1/transitions`,
    body: { expectedRevision: 7, to: "adopted" },
    idempotencyKey: "idem-brief-transition",
  },
  {
    name: "createItem",
    invoke: (client) =>
      client.createItem("P1", {
        ...mutation("idem-item-create"),
        id: "I1",
        title: "Item",
        kind: "feature",
        priority: "high",
        objective: "Deliver",
        parentId: null,
        dependencies: ["I0"],
        branch: "feat/item",
        acceptance: [{ id: "A1", description: "It works" }],
      }),
    method: "POST",
    url: `${BASE}/v1/projects/P1/items`,
    body: {
      expectedRevision: 7,
      id: "I1",
      title: "Item",
      kind: "feature",
      priority: "high",
      objective: "Deliver",
      parentId: null,
      dependencies: ["I0"],
      branch: "feat/item",
      acceptance: [{ id: "A1", description: "It works" }],
    },
    idempotencyKey: "idem-item-create",
  },
  {
    name: "createItem forwards originBriefId with a Brief read set",
    invoke: (client) =>
      client.createItem("P1", {
        ...mutation("idem-item-origin"),
        expectedVersions: [
          { entityType: "brief", entityId: "B1", version: 2 },
        ],
        originBriefId: "B1",
        id: "I2",
        title: "Origin item",
      }),
    method: "POST",
    url: `${BASE}/v1/projects/P1/items`,
    body: {
      expectedRevision: 7,
      expectedVersions: [
        { entityType: "brief", entityId: "B1", version: 2 },
      ],
      originBriefId: "B1",
      id: "I2",
      title: "Origin item",
    },
    idempotencyKey: "idem-item-origin",
  },
  {
    name: "getItem",
    invoke: (client) => client.getItem("P1", "I1"),
    method: "GET",
    url: `${BASE}/v1/projects/P1/entities/item/I1`,
  },
  {
    name: "listItems",
    invoke: (client) => client.listItems("P1", { limit: 100 }),
    method: "GET",
    url: `${BASE}/v1/projects/P1/entities?type=item&limit=100`,
  },
  {
    name: "updateItem",
    invoke: (client) =>
      client.updateItem("P1", "I1", {
        ...mutation("idem-item-update"),
        title: "Updated item",
        priority: "urgent",
        objective: null,
      }),
    method: "PATCH",
    url: `${BASE}/v1/projects/P1/items/I1`,
    body: {
      expectedRevision: 7,
      title: "Updated item",
      priority: "urgent",
      objective: null,
    },
    idempotencyKey: "idem-item-update",
  },
  {
    name: "updateItem forwards expectedVersions in the body",
    invoke: (client) =>
      client.updateItem("P1", "I1", {
        ...mutation("idem-item-versioned"),
        expectedVersions: [
          { entityType: "item", entityId: "I1", version: 3 },
        ],
        title: "Versioned",
      }),
    method: "PATCH",
    url: `${BASE}/v1/projects/P1/items/I1`,
    body: {
      expectedRevision: 7,
      expectedVersions: [
        { entityType: "item", entityId: "I1", version: 3 },
      ],
      title: "Versioned",
    },
    idempotencyKey: "idem-item-versioned",
  },
  {
    name: "transitionItem",
    invoke: (client) =>
      client.transitionItem("P1", "I1", {
        ...mutation("idem-item-transition"),
        to: "done",
        completion: {
          resolution: "completed",
          evidenceRefs: ["pr:42"],
          duplicateOf: null,
        },
      }),
    method: "POST",
    url: `${BASE}/v1/projects/P1/items/I1/transitions`,
    body: {
      expectedRevision: 7,
      to: "done",
      completion: {
        resolution: "completed",
        evidenceRefs: ["pr:42"],
        duplicateOf: null,
      },
    },
    idempotencyKey: "idem-item-transition",
  },
  {
    name: "blockItem",
    invoke: (client) =>
      client.blockItem("P1", "I1", {
        ...mutation("idem-item-block"),
        blocked: true,
        reason: "waiting for dependency",
      }),
    method: "POST",
    url: `${BASE}/v1/projects/P1/items/I1/block`,
    body: {
      expectedRevision: 7,
      blocked: true,
      reason: "waiting for dependency",
    },
    idempotencyKey: "idem-item-block",
  },
  {
    name: "createMilestone",
    invoke: (client) =>
      client.createMilestone("P1", {
        ...mutation("idem-milestone-create"),
        id: "M1",
        name: "M1",
        objective: null,
        targetDate: "2027-01-01T00:00:00.000Z",
      }),
    method: "POST",
    url: `${BASE}/v1/projects/P1/milestones`,
    body: {
      expectedRevision: 7,
      id: "M1",
      name: "M1",
      objective: null,
      targetDate: "2027-01-01T00:00:00.000Z",
    },
    idempotencyKey: "idem-milestone-create",
  },
  {
    name: "getMilestone",
    invoke: (client) => client.getMilestone("P1", "M1"),
    method: "GET",
    url: `${BASE}/v1/projects/P1/entities/milestone/M1`,
  },
  {
    name: "listMilestones",
    invoke: (client) => client.listMilestones("P1"),
    method: "GET",
    url: `${BASE}/v1/projects/P1/entities?type=milestone`,
  },
  {
    name: "updateMilestone",
    invoke: (client) =>
      client.updateMilestone("P1", "M1", {
        ...mutation("idem-milestone-update"),
        name: "Renamed",
        targetDate: null,
      }),
    method: "PATCH",
    url: `${BASE}/v1/projects/P1/milestones/M1`,
    body: { expectedRevision: 7, name: "Renamed", targetDate: null },
    idempotencyKey: "idem-milestone-update",
  },
  {
    name: "cancelMilestone sends only the mutation envelope",
    invoke: (client) =>
      client.cancelMilestone("P1", "M1", mutation("idem-milestone-cancel")),
    method: "POST",
    url: `${BASE}/v1/projects/P1/milestones/M1/cancel`,
    body: { expectedRevision: 7 },
    idempotencyKey: "idem-milestone-cancel",
  },
  {
    name: "prepareRelease",
    invoke: (client) =>
      client.prepareRelease("P1", {
        ...mutation("idem-release-prepare"),
        id: "R1",
        milestoneId: "M1",
        version: "1.0.0",
        tag: "v1.0.0",
        notes: null,
        includedBriefIds: ["B1"],
        excludedBriefs: [{ briefId: "B2", reason: "cut" }],
      }),
    method: "POST",
    url: `${BASE}/v1/projects/P1/releases`,
    body: {
      expectedRevision: 7,
      id: "R1",
      milestoneId: "M1",
      version: "1.0.0",
      tag: "v1.0.0",
      notes: null,
      includedBriefIds: ["B1"],
      excludedBriefs: [{ briefId: "B2", reason: "cut" }],
    },
    idempotencyKey: "idem-release-prepare",
  },
  {
    name: "getRelease",
    invoke: (client) => client.getRelease("P1", "R1"),
    method: "GET",
    url: `${BASE}/v1/projects/P1/entities/release/R1`,
  },
  {
    name: "listReleases",
    invoke: (client) =>
      client.listReleases("P1", { cursor: "release-cursor" }),
    method: "GET",
    url: `${BASE}/v1/projects/P1/entities?type=release&cursor=release-cursor`,
  },
  {
    name: "recordDecision",
    invoke: (client) =>
      client.recordDecision("P1", {
        ...mutation("idem-decision-record"),
        id: "D1",
        title: "Decide",
        rationale: "Because",
        decidedAt: "2026-12-03T00:00:00.000Z",
        status: "accepted",
      }),
    method: "POST",
    url: `${BASE}/v1/projects/P1/decisions`,
    body: {
      expectedRevision: 7,
      id: "D1",
      title: "Decide",
      rationale: "Because",
      decidedAt: "2026-12-03T00:00:00.000Z",
      status: "accepted",
    },
    idempotencyKey: "idem-decision-record",
  },
  {
    name: "getDecision",
    invoke: (client) => client.getDecision("P1", "D1"),
    method: "GET",
    url: `${BASE}/v1/projects/P1/entities/decision/D1`,
  },
  {
    name: "listDecisions",
    invoke: (client) =>
      client.listDecisions("P1", { limit: 5, cursor: "decision cursor" }),
    method: "GET",
    url: `${BASE}/v1/projects/P1/entities?type=decision&limit=5&cursor=decision%20cursor`,
  },
  {
    name: "supersedeDecision sends only the mutation envelope",
    invoke: (client) =>
      client.supersedeDecision("P1", "D1", mutation("idem-decision-supersede")),
    method: "POST",
    url: `${BASE}/v1/projects/P1/decisions/D1/supersede`,
    body: { expectedRevision: 7 },
    idempotencyKey: "idem-decision-supersede",
  },
  {
    name: "listAuditEventDetails",
    invoke: (client) =>
      client.listAuditEventDetails("P1", {
        actorId: "U1",
        onBehalfOf: "U2",
        clientId: "client 1",
        requestId: "request/1",
        limit: 10,
        cursor: "audit/cursor",
      }),
    method: "GET",
    url: `${BASE}/v1/projects/P1/audit-events/details?actorId=U1&onBehalfOf=U2&clientId=client%201&requestId=request%2F1&limit=10&cursor=audit%2Fcursor`,
  },
  {
    name: "listAuditEvents",
    invoke: (client) =>
      client.listAuditEvents("P1", { limit: 10, cursor: "audit/cursor" }),
    method: "GET",
    url: `${BASE}/v1/projects/P1/audit-events?limit=10&cursor=audit%2Fcursor`,
  },
  {
    name: "createAgent posts displayName only",
    invoke: (client) => client.createAgent({ displayName: "我的 Agent" }),
    method: "POST",
    url: `${BASE}/v1/agents`,
    body: { displayName: "我的 Agent" },
  },
  {
    name: "listAgents requests the tenant scope",
    invoke: (client) => client.listAgents({ scope: "tenant" }),
    method: "GET",
    url: `${BASE}/v1/agents?scope=tenant`,
  },
  {
    name: "listAgentCredentials encodes the agent id",
    invoke: (client) => client.listAgentCredentials("agent 1"),
    method: "GET",
    url: `${BASE}/v1/agents/agent%201/credentials`,
  },
  {
    name: "issueAgentCredential posts the optional ttl",
    invoke: (client) => client.issueAgentCredential("agt-1", { ttlSeconds: 3600 }),
    method: "POST",
    url: `${BASE}/v1/agents/agt-1/credentials`,
    body: { ttlSeconds: 3600 },
  },
  {
    name: "issueAgentCredential defaults to an empty body",
    invoke: (client) => client.issueAgentCredential("agt-1"),
    method: "POST",
    url: `${BASE}/v1/agents/agt-1/credentials`,
    body: {},
  },
  {
    name: "revokeAgentCredential posts the revoke path",
    invoke: (client) => client.revokeAgentCredential("agt-1", "cred/1"),
    method: "POST",
    url: `${BASE}/v1/agents/agt-1/credentials/cred%2F1/revoke`,
    body: {},
  },
  {
    name: "freezeAgent encodes the agent id",
    invoke: (client) => client.freezeAgent("agent/1"),
    method: "POST",
    url: `${BASE}/v1/agents/agent%2F1/freeze`,
    body: {},
  },
  {
    name: "unfreezeAgent encodes the agent id",
    invoke: (client) => client.unfreezeAgent("agent/1"),
    method: "POST",
    url: `${BASE}/v1/agents/agent%2F1/unfreeze`,
    body: {},
  },
  {
    name: "getAgentRegistrationPolicy reads the tenant policy",
    invoke: (client) => client.getAgentRegistrationPolicy(),
    method: "GET",
    url: `${BASE}/v1/tenant/agent-policy`,
  },
  {
    name: "updateAgentRegistrationPolicy puts the policy",
    invoke: (client) => client.updateAgentRegistrationPolicy("review"),
    method: "PUT",
    url: `${BASE}/v1/tenant/agent-policy`,
    body: { registrationPolicy: "review" },
  },
  {
    name: "listAgentApplications requests the tenant scope",
    invoke: (client) => client.listAgentApplications({ scope: "tenant" }),
    method: "GET",
    url: `${BASE}/v1/agent-applications?scope=tenant`,
  },
  {
    name: "approveAgentApplication encodes the application id",
    invoke: (client) => client.approveAgentApplication("app/1"),
    method: "POST",
    url: `${BASE}/v1/agent-applications/app%2F1/approve`,
    body: {},
  },
  {
    name: "rejectAgentApplication encodes the application id",
    invoke: (client) => client.rejectAgentApplication("app/1"),
    method: "POST",
    url: `${BASE}/v1/agent-applications/app%2F1/reject`,
    body: {},
  },
  {
    name: "listUserCredentials reads the list",
    invoke: (client) => client.listUserCredentials(),
    method: "GET",
    url: `${BASE}/v1/user-credentials`,
  },
  {
    name: "issueUserCredential posts label and ttl",
    invoke: (client) =>
      client.issueUserCredential({ label: "desktop", ttlSeconds: 3600 }),
    method: "POST",
    url: `${BASE}/v1/user-credentials`,
    body: { label: "desktop", ttlSeconds: 3600 },
  },
  {
    name: "rotateUserCredential encodes the credential id",
    invoke: (client) =>
      client.rotateUserCredential("uat/1", { label: "renamed" }),
    method: "POST",
    url: `${BASE}/v1/user-credentials/uat%2F1/rotate`,
    body: { label: "renamed" },
  },
  {
    name: "revokeUserCredential encodes the credential id",
    invoke: (client) => client.revokeUserCredential("uat/1"),
    method: "POST",
    url: `${BASE}/v1/user-credentials/uat%2F1/revoke`,
    body: {},
  },
];

describe("flat resource methods", () => {
  for (const methodCase of CASES) {
    it(methodCase.name, async () => {
      const { fetchImpl, calls } = recordingFetch(() =>
        jsonResponse({ name: methodCase.name }),
      );
      const client = createPmClient({ baseUrl: BASE, fetchImpl });

      const result = await methodCase.invoke(client);

      expect(result).toEqual({ name: methodCase.name });
      expect(calls).toHaveLength(1);
      const call = firstCall(calls);
      expect(call.method).toBe(methodCase.method);
      expect(call.url).toBe(methodCase.url);
      expect(call.headers["Accept"]).toBe("application/json");
      expect(call.redirect).toBe("error");

      if (methodCase.body === undefined) {
        expect(call.body).toBeUndefined();
        expect(call.headers["Content-Type"]).toBeUndefined();
        expect(call.headers["Idempotency-Key"]).toBeUndefined();
        return;
      }

      expect(call.headers["Content-Type"]).toBe("application/json");
      expect(call.headers["Idempotency-Key"]).toBe(
        methodCase.idempotencyKey,
      );
      expect(call.body).toBeDefined();
      const parsed: unknown = JSON.parse(call.body ?? "");
      expect(parsed).toEqual(methodCase.body);
      expect(parsed).not.toHaveProperty("idempotencyKey");
    });
  }
});

describe("write semantics", () => {
  it("never includes a client project id in the bootstrap body", async () => {
    const { fetchImpl, calls } = recordingFetch(() => jsonResponse({}));
    const client = createPmClient({ baseUrl: BASE, fetchImpl });
    const rogueInput = {
      name: "Platform",
      id: "P-client-supplied",
      idempotencyKey: "idem-rogue-bootstrap",
    } as unknown as Parameters<typeof client.bootstrapProject>[0];

    await client.bootstrapProject(rogueInput);

    const parsed: unknown = JSON.parse(firstCall(calls).body ?? "");
    expect(parsed).toEqual({ name: "Platform" });
    expect(parsed).not.toHaveProperty("id");
  });

  it("does not retry a failed write", async () => {
    const { fetchImpl, calls } = recordingFetch(() =>
      jsonResponse(
        {
          error: {
            code: "STORAGE_FAILURE",
            message: "Write failed.",
            requestId: "req-9",
            retryable: true,
          },
        },
        500,
      ),
    );
    const client = createPmClient({ baseUrl: BASE, fetchImpl });

    await expect(
      client.updateProject("P1", {
        ...mutation("idem-no-retry"),
        name: "Renamed",
      }),
    ).rejects.toMatchObject({
      code: "STORAGE_FAILURE",
      status: 500,
      retryable: true,
    });
    expect(calls).toHaveLength(1);
  });

  it("returns the server write result without rewriting revisions", async () => {
    const writeResult = {
      kind: "write",
      projectId: "P1",
      previousRevision: 2,
      newRevision: 3,
      auditEventId: "AE-3",
      auditSequence: 7,
      outboxIds: [],
      changes: [{ entityType: "brief", entityId: "B1", operation: "insert" }],
      idempotentReplay: true,
    };
    const { fetchImpl } = recordingFetch(() => jsonResponse(writeResult));
    const client = createPmClient({ baseUrl: BASE, fetchImpl });

    const result = await client.captureBrief("P1", {
      ...mutation("idem-write-result"),
      id: "B1",
      title: "Brief",
      statement: "Statement",
    });

    expect(result).toEqual(writeResult);
    expect(result).not.toBe(writeResult);
  });

  it("encodes project and entity ids as single path segments", async () => {
    const { fetchImpl, calls } = recordingFetch(() => jsonResponse({}));
    const client = createPmClient({ baseUrl: BASE, fetchImpl });

    await client.getBrief("P/1", "B 2");
    await client.updateItem("P 1", "I/2", {
      ...mutation("idem-encoded"),
      title: "Updated",
    });

    const first = firstCall(calls);
    expect(first.url).toBe(
      `${BASE}/v1/projects/P%2F1/entities/brief/B%202`,
    );
    const second = calls[1];
    if (second === undefined) {
      throw new Error("Expected a second call.");
    }
    expect(second.url).toBe(`${BASE}/v1/projects/P%201/items/I%2F2`);
  });

  it("omits absent list parameters and encodes opaque cursors", async () => {
    const { fetchImpl, calls } = recordingFetch(() => jsonResponse({}));
    const client = createPmClient({ baseUrl: BASE, fetchImpl });

    await client.listBriefs("P1");
    await client.listAuditEvents("P1", { cursor: "a b&c/d" });

    const first = firstCall(calls);
    expect(first.url).toBe(`${BASE}/v1/projects/P1/entities?type=brief`);
    const second = calls[1];
    if (second === undefined) {
      throw new Error("Expected a second call.");
    }
    expect(second.url).toBe(
      `${BASE}/v1/projects/P1/audit-events?cursor=a%20b%26c%2Fd`,
    );
  });
});