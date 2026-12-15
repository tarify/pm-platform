import { describe, expect, it } from "vitest";
import * as sdk from "@pm-platform/sdk";
import type { SdkFetch, SdkResponse } from "@pm-platform/sdk";
import { PmApiError, createPmClient, paginate } from "@pm-platform/sdk";

const BASE = "https://pm.test";

const RUNTIME_EXPORTS = ["PmApiError", "createPmClient", "paginate"] as const;

const METHOD_NAMES = [
  "bootstrapProject",
  "getProject",
  "updateProject",
  "getCapabilities",
  "listMemberships",
  "grantMembership",
  "changeMembershipRole",
  "revokeMembership",
  "captureBrief",
  "getBrief",
  "listBriefs",
  "updateBrief",
  "linkBrief",
  "transitionBrief",
  "createItem",
  "getItem",
  "listItems",
  "updateItem",
  "transitionItem",
  "blockItem",
  "createMilestone",
  "getMilestone",
  "listMilestones",
  "updateMilestone",
  "cancelMilestone",
  "prepareRelease",
  "publishRelease",
  "discardRelease",
  "getRelease",
  "listReleases",
  "recordDecision",
  "getDecision",
  "listDecisions",
  "supersedeDecision",
  "listAuditEvents",
  "listAuditEventDetails",
  "listEntityHistory",
  "listBriefEntries",
  "appendBriefEntry",
  "createPairing",
  "exchangePairing",
  "createConsoleSession",
  "logoutConsoleSession",
  "getConsoleSession",
  "revokeConsoleSession",
  "login",
  "exchangeInvitation",
  "changePassword",
  "createPrincipal",
  "listPrincipals",
  "createInvitation",
  "disablePrincipal",
  "enablePrincipal",
  "listConsoleSessions",
  "listTenantAuditEvents",
  "createAgent",
  "listAgents",
  "listAgentCredentials",
  "issueAgentCredential",
  "revokeAgentCredential",
  "freezeAgent",
  "unfreezeAgent",
  "getAgentRegistrationPolicy",
  "updateAgentRegistrationPolicy",
  "listAgentApplications",
  "approveAgentApplication",
  "rejectAgentApplication",
  "listUserCredentials",
  "issueUserCredential",
  "rotateUserCredential",
  "revokeUserCredential",
] as const;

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
  responses: readonly SdkResponse[],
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
      const response = responses[calls.length - 1];
      if (response === undefined) {
        return Promise.reject(new Error("no response recorded for call"));
      }
      return Promise.resolve(response);
    },
  };
}

function firstCall(calls: readonly RecordedCall[]): RecordedCall {
  const call = calls[0];
  if (call === undefined) {
    throw new Error("Expected the built SDK to call fetch.");
  }
  return call;
}

describe("I010 built SDK public root", () => {
  it("exposes exactly the createPmClient/PmApiError/paginate runtime contract", () => {
    expect(Object.keys(sdk).sort()).toEqual([...RUNTIME_EXPORTS].sort());
    expect(sdk.createPmClient).toBeTypeOf("function");
    expect(sdk.PmApiError).toBeTypeOf("function");
    expect(sdk.paginate).toBeTypeOf("function");
    expect(createPmClient).toBe(sdk.createPmClient);
    expect(PmApiError).toBe(sdk.PmApiError);
    expect(paginate).toBe(sdk.paginate);
    expect("bootstrapProject" in sdk).toBe(false);
    expect("createItem" in sdk).toBe(false);
  });

  it("creates a real flat client from the built root", () => {
    const client = createPmClient({
      baseUrl: BASE,
      fetchImpl: () => Promise.reject(new Error("must not be called")),
    });
    expect(Object.keys(client).sort()).toEqual([...METHOD_NAMES].sort());
  });

  it("performs a write with the built root and parses the DTO", async () => {
    const writeResult = {
      kind: "write",
      projectId: "P1",
      previousRevision: 4,
      newRevision: 5,
      auditEventId: "AE-5",
      auditSequence: 9,
      outboxIds: [],
      changes: [{ entityType: "brief", entityId: "B1", operation: "insert" }],
      idempotentReplay: false,
    };
    const { fetchImpl, calls } = recordingFetch([jsonResponse(writeResult)]);
    const client = createPmClient({
      baseUrl: BASE,
      fetchImpl,
      tokenProvider: () => "built-token",
    });

    const result = await client.captureBrief("P1", {
      expectedRevision: 4,
      idempotencyKey: "idem-built-1",
      id: "B1",
      title: "Built brief",
      statement: "Through the built public root.",
    });

    expect(result).toEqual(writeResult);
    expect(calls).toHaveLength(1);
    const call = firstCall(calls);
    expect(call.method).toBe("POST");
    expect(call.url).toBe(`${BASE}/v1/projects/P1/briefs`);
    expect(call.headers["Accept"]).toBe("application/json");
    expect(call.headers["Content-Type"]).toBe("application/json");
    expect(call.headers["Idempotency-Key"]).toBe("idem-built-1");
    expect(call.headers["Authorization"]).toBe("Bearer built-token");
    expect(call.redirect).toBe("error");
    expect(JSON.parse(call.body ?? "")).toEqual({
      expectedRevision: 4,
      id: "B1",
      title: "Built brief",
      statement: "Through the built public root.",
    });
  });

  it("bootstraps without a client-provided project id", async () => {
    const bootstrapResult = {
      kind: "bootstrap",
      projectId: "prj_0123456789abcdef0123456789abcdef",
      principalId: "U1",
      membershipId: "M1",
      revision: 1,
      auditEventId: "AE-1",
      auditSequence: 1,
      outboxIds: [],
      idempotentReplay: false,
    };
    const { fetchImpl, calls } = recordingFetch([
      jsonResponse(bootstrapResult),
    ]);
    const client = createPmClient({ baseUrl: BASE, fetchImpl });

    const result = await client.bootstrapProject({
      name: "Platform",
      idempotencyKey: "idem-built-bootstrap",
    });

    expect(result).toEqual(bootstrapResult);
    const call = firstCall(calls);
    expect(call.method).toBe("POST");
    expect(call.url).toBe(`${BASE}/v1/projects`);
    expect(call.headers["Idempotency-Key"]).toBe("idem-built-bootstrap");
    expect(call.redirect).toBe("error");
    const body: unknown = JSON.parse(call.body ?? "");
    expect(body).toEqual({ name: "Platform" });
    expect(body).not.toHaveProperty("id");
  });

  it("maps errors through the built PmApiError", async () => {
    const { fetchImpl } = recordingFetch([
      jsonResponse(
        {
          error: {
            code: "REVISION_CONFLICT",
            message: "The project revision has changed.",
            field: "expectedRevision",
            requestId: "req-built",
            retryable: false,
            expectedRevision: 4,
            actualRevision: 6,
          },
        },
        409,
      ),
    ]);
    const client = createPmClient({ baseUrl: BASE, fetchImpl });

    const error = await client
      .getProject("P1")
      .then(() => undefined)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PmApiError);
    if (!(error instanceof PmApiError)) {
      throw new Error("Expected PmApiError.");
    }
    expect(error.status).toBe(409);
    expect(error.code).toBe("REVISION_CONFLICT");
    expect(error.field).toBe("expectedRevision");
    expect(error.requestId).toBe("req-built");
    expect(error.expectedRevision).toBe(4);
    expect(error.actualRevision).toBe(6);
  });

  it("paginates built-root list calls across opaque cursors", async () => {
    const first = {
      items: [
        {
          projectId: "P1",
          entityType: "item",
          entityId: "I1",
          data: { id: "I1" },
          createdAt: "2026-12-03T00:00:00.000Z",
          updatedAt: "2026-12-03T00:00:00.000Z",
        },
      ],
      nextCursor: "page-2",
    };
    const second = {
      items: [
        {
          projectId: "P1",
          entityType: "item",
          entityId: "I2",
          data: { id: "I2" },
          createdAt: "2026-12-03T00:00:00.000Z",
          updatedAt: "2026-12-03T00:00:00.000Z",
        },
      ],
      nextCursor: null,
    };
    const { fetchImpl, calls } = recordingFetch([
      jsonResponse(first),
      jsonResponse(second),
    ]);
    const client = createPmClient({ baseUrl: BASE, fetchImpl });

    const collected: string[] = [];
    for await (const record of paginate((cursor) =>
      client.listItems("P1", cursor === undefined ? undefined : { cursor }),
    )) {
      collected.push(record.entityId);
    }

    expect(collected).toEqual(["I1", "I2"]);
    expect(calls).toHaveLength(2);
    expect(firstCall(calls).url).toBe(
      `${BASE}/v1/projects/P1/entities?type=item`,
    );
    const secondCall = calls[1];
    if (secondCall === undefined) {
      throw new Error("Expected a second list call.");
    }
    expect(secondCall.url).toBe(
      `${BASE}/v1/projects/P1/entities?type=item&cursor=page-2`,
    );
  });

  it("publishes and discards through encoded release paths", async () => {
    const writeResult = {
      kind: "write",
      projectId: "P1",
      previousRevision: 7,
      newRevision: 8,
      auditEventId: "AE-8",
      auditSequence: 9,
      outboxIds: [],
      changes: [],
      idempotentReplay: false,
    };
    const { fetchImpl, calls } = recordingFetch([
      jsonResponse(writeResult),
      jsonResponse(writeResult),
      jsonResponse({
        principalId: "U1",
        role: "owner",
        actions: ["project.read", "release.publish"],
      }),
    ]);
    const client = createPmClient({ baseUrl: BASE, fetchImpl });

    await client.publishRelease("P1", "R 1", {
      expectedRevision: 7,
      idempotencyKey: "idem-publish",
    });
    await client.discardRelease("P1", "R1", {
      expectedRevision: 8,
      idempotencyKey: "idem-discard",
    });
    const capabilities = await client.getCapabilities("P1");

    expect(firstCall(calls).url).toBe(
      `${BASE}/v1/projects/P1/releases/R%201/publish`,
    );
    expect(JSON.parse(firstCall(calls).body ?? "")).toEqual({
      expectedRevision: 7,
    });
    const discardCall = calls[1];
    if (discardCall === undefined) {
      throw new Error("Expected a discard call.");
    }
    expect(discardCall.method).toBe("POST");
    expect(discardCall.url).toBe(`${BASE}/v1/projects/P1/releases/R1/discard`);
    const capabilityCall = calls[2];
    if (capabilityCall === undefined) {
      throw new Error("Expected a capabilities call.");
    }
    expect(capabilityCall.method).toBe("GET");
    expect(capabilityCall.url).toBe(`${BASE}/v1/projects/P1/capabilities`);
    expect(capabilities.actions).toContain("release.publish");
    expect(capabilities).not.toHaveProperty("members");
  });

  it("rejects a credential-bearing baseUrl through the built root", () => {
    expect(() =>
      createPmClient({
        baseUrl: "https://user:password@pm.test/api",
        fetchImpl: () => Promise.reject(new Error("must not be called")),
      }),
    ).toThrow(TypeError);
  });

  it("does not perform a network request when constructed with a mock", () => {
    const { fetchImpl, calls } = recordingFetch([]);
    const client = createPmClient({ baseUrl: BASE, fetchImpl });
    expect(client).toBeDefined();
    expect(calls).toEqual([]);
    expect(typeof paginate).toBe("function");
  });
});