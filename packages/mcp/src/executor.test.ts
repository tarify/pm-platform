/**
 * MCP executor tests (MCP).
 *
 * The tests cover every one of the 20 tools at least once, the application
 * command mapping (including path IDs and undefined-vs-null semantics), error
 * envelopes, audit safe projection, replay pass-through and the fact that one
 * transport-independent registry serves both stdio and HTTP contexts.
 */
import { DomainError } from "@pm-platform/core";
import type { Principal } from "@pm-platform/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import { createPmToolRegistry } from "./tools.js";
import type {
  McpApplication,
  McpErrorEnvelope,
  McpErrorMapper,
  McpJsonObject,
  McpRequestContext,
  McpToolResult,
} from "./types.js";

type AnyAsyncMock = Mock<(...args: unknown[]) => Promise<unknown>>;

function asyncMock(marker: string): AnyAsyncMock {
  return vi.fn(() => Promise.resolve({ marker }));
}

interface MockApplication {
  readonly app: McpApplication;
  readonly mocks: Record<keyof McpApplication, AnyAsyncMock>;
}

function createMockApplication(): MockApplication {
  const mocks: Record<keyof McpApplication, AnyAsyncMock> = {
    bootstrapProject: asyncMock("bootstrapProject"),
    updateProject: asyncMock("updateProject"),
    getProject: asyncMock("getProject"),
    getEntity: asyncMock("getEntity"),
    listEntities: asyncMock("listEntities"),
    listAuditEvents: asyncMock("listAuditEvents"),
    captureBrief: asyncMock("captureBrief"),
    updateBrief: asyncMock("updateBrief"),
    linkBrief: asyncMock("linkBrief"),
    transitionBrief: asyncMock("transitionBrief"),
    appendBriefEntry: asyncMock("appendBriefEntry"),
    listBriefEntries: asyncMock("listBriefEntries"),
    listEntityHistory: asyncMock("listEntityHistory"),
    createItem: asyncMock("createItem"),
    updateItem: asyncMock("updateItem"),
    transitionItem: asyncMock("transitionItem"),
    blockItem: asyncMock("blockItem"),
    createMilestone: asyncMock("createMilestone"),
    updateMilestone: asyncMock("updateMilestone"),
    cancelMilestone: asyncMock("cancelMilestone"),
    prepareRelease: asyncMock("prepareRelease"),
    recordDecision: asyncMock("recordDecision"),
    supersedeDecision: asyncMock("supersedeDecision"),
  };
  return { app: mocks, mocks };
}

const ACTOR: Principal = {
  id: "prn_actor_1",
  kind: "user",
  tenantId: "tenant_1",
  displayName: "Test User",
  authSubject: "auth|actor-1",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const CONTEXT: McpRequestContext = {
  actor: ACTOR,
  clientId: "client_1",
  requestId: "req_1",
  correlationId: "corr_1",
};

const AGENT_CONTEXT: McpRequestContext = {
  ...CONTEXT,
  actor: { ...ACTOR, id: "agent-local-binding-one", kind: "agent" },
};

describe("agent scope", () => {
  it("forwards each requested project id without a local scope check", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    const first = await registry.call("pm_get_project", { projectId: "project-one" }, AGENT_CONTEXT);
    expect(first.isError).not.toBe(true);
    const second = await registry.call("pm_get_project", { projectId: "project-two" }, AGENT_CONTEXT);
    expect(second.isError).not.toBe(true);
    expect(mocks.getProject).toHaveBeenNthCalledWith(1, AGENT_CONTEXT, "project-one");
    expect(mocks.getProject).toHaveBeenNthCalledWith(2, AGENT_CONTEXT, "project-two");
  });

  it("rejects bootstrap without executing it", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    const denied = await registry.call("pm_bootstrap_project", {
      name: "Other",
      idempotencyKey: "key-one",
    }, AGENT_CONTEXT);
    expect(denied.structuredContent["error"]).toMatchObject({ code: "AUTHORIZATION_DENIED" });
    expect(mocks.bootstrapProject).not.toHaveBeenCalled();
  });
});

interface CodedError {
  readonly code: string;
  readonly message: string;
  readonly field?: string;
  readonly expectedRevision?: number;
  readonly actualRevision?: number;
}

function isCodedError(value: unknown): value is CodedError {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { code?: unknown }).code === "string"
  );
}

const errorMapper = vi.fn<McpErrorMapper>((error, requestId) => {
  if (error instanceof DomainError) {
    return {
      error: {
        code: error.code,
        message: error.message,
        requestId,
        retryable: false,
        ...(error.field === undefined ? {} : { field: error.field }),
      },
    };
  }
  if (isCodedError(error)) {
    return {
      error: {
        code: error.code,
        message: error.message,
        requestId,
        retryable: false,
        ...(error.field === undefined ? {} : { field: error.field }),
        ...(error.expectedRevision === undefined
          ? {}
          : { expectedRevision: error.expectedRevision }),
        ...(error.actualRevision === undefined
          ? {}
          : { actualRevision: error.actualRevision }),
      },
    };
  }
  return {
    error: {
      code: "INTERNAL_ERROR",
      message: "An internal error occurred.",
      requestId,
      retryable: false,
    },
  };
});

class FakeStorageError extends Error {
  readonly code: string;
  readonly field: string | undefined;
  readonly expectedRevision: number | undefined;
  readonly actualRevision: number | undefined;

  constructor(
    code: string,
    message: string,
    options: {
      readonly field?: string;
      readonly expectedRevision?: number;
      readonly actualRevision?: number;
    } = {},
  ) {
    super(message);
    this.name = "FakeStorageError";
    this.code = code;
    this.field = options.field;
    this.expectedRevision = options.expectedRevision;
    this.actualRevision = options.actualRevision;
  }
}

function writeContext(
  idempotencyKey: string,
  context: McpRequestContext = CONTEXT,
): McpRequestContext & { readonly idempotencyKey: string } {
  return { ...context, idempotencyKey };
}

function expectSingleCall(mock: AnyAsyncMock, expected: readonly unknown[]): void {
  expect(mock).toHaveBeenCalledTimes(1);
  expect(mock.mock.calls[0]).toEqual(expected);
}

function expectSuccess(result: McpToolResult, expected: unknown): void {
  expect(result.isError).toBeUndefined();
  expect(result.structuredContent).toEqual(expected);
  expect(result.content).toHaveLength(1);
  const first = result.content[0];
  if (first === undefined) {
    throw new Error("Expected one content block.");
  }
  expect(first.type).toBe("text");
  const parsed: unknown = JSON.parse(first.text);
  expect(parsed).toEqual(result.structuredContent);
}

function expectError(
  result: McpToolResult,
  code: string,
  field?: string,
): McpErrorEnvelope {
  expect(result.isError).toBe(true);
  const envelope = result.structuredContent as unknown as McpErrorEnvelope;
  expect(envelope.error.code).toBe(code);
  if (field !== undefined) {
    expect(envelope.error.field).toBe(field);
  }
  expect(result.content).toHaveLength(1);
  const first = result.content[0];
  if (first === undefined) {
    throw new Error("Expected one content block.");
  }
  expect(first.type).toBe("text");
  const parsed: unknown = JSON.parse(first.text);
  expect(parsed).toEqual(result.structuredContent);
  return envelope;
}

function collectKeys(value: unknown, keys: Set<string>): void {
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectKeys(entry, keys);
    }
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      keys.add(key);
      collectKeys(child, keys);
    }
  }
}

function rawAuditRecord(
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    sequence: 7,
    eventId: "evt_1",
    projectId: "prj_1",
    revision: 4,
    action: "brief.write",
    actor: {
      actorId: "prn_actor_1",
      actorKind: "user",
      tenantId: "tenant_1",
      authSubject: "auth-secret",
      clientId: "client-secret",
      requestId: "audit-request-secret",
      correlationId: "audit-correlation-secret",
      onBehalfOf: null,
    },
    entityType: "brief",
    entityId: "brief_1",
    details: { secret: "details-secret" },
    occurredAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

beforeEach(() => {
  errorMapper.mockClear();
});

describe("tool execution mapping", () => {
  it("pm_bootstrap_project creates a write context without projectId/expectedRevision", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call(
      "pm_bootstrap_project",
      { name: "Alpha", objective: null, idempotencyKey: "boot-key" },
      CONTEXT,
    );
    expectSingleCall(mocks.bootstrapProject, [
      writeContext("boot-key"),
      { name: "Alpha", objective: null },
    ]);
    expectSuccess(result, { marker: "bootstrapProject" });
    const command = mocks.bootstrapProject.mock.calls[0]?.[1];
    expect(command).not.toHaveProperty("projectId");
    expect(command).not.toHaveProperty("expectedRevision");
  });

  it("pm_update_project maps expectedRevision and business fields", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call(
      "pm_update_project",
      {
        projectId: "prj_1",
        expectedRevision: 4,
        idempotencyKey: "key-1",
        name: "New name",
      },
      CONTEXT,
    );
    expectSingleCall(mocks.updateProject, [
      writeContext("key-1"),
      "prj_1",
      { expectedRevision: 4, name: "New name" },
    ]);
    expectSuccess(result, { marker: "updateProject" });
  });

  it("pm_get_project passes the trusted request context", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call(
      "pm_get_project",
      { projectId: "prj_1" },
      CONTEXT,
    );
    expectSingleCall(mocks.getProject, [CONTEXT, "prj_1"]);
    expectSuccess(result, { marker: "getProject" });
  });

  it("pm_get_entity passes entityType and entityId as separate arguments", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call(
      "pm_get_entity",
      { projectId: "prj_1", entityType: "brief", entityId: "brief_1" },
      CONTEXT,
    );
    expectSingleCall(mocks.getEntity, [
      CONTEXT,
      "prj_1",
      "brief",
      "brief_1",
    ]);
    expectSuccess(result, { marker: "getEntity" });
  });

  it("pm_list_entities omits limit and cursor when they are not supplied", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call(
      "pm_list_entities",
      { projectId: "prj_1", entityType: "item" },
      CONTEXT,
    );
    expectSingleCall(mocks.listEntities, [
      CONTEXT,
      "prj_1",
      { entityType: "item" },
    ]);
    const query = mocks.listEntities.mock.calls[0]?.[2];
    expect(query).not.toHaveProperty("limit");
    expect(query).not.toHaveProperty("cursor");
    expect(query).not.toHaveProperty("status");
    expect(query).not.toHaveProperty("milestoneId");
    expect(query).not.toHaveProperty("originBriefId");
    expect(query).not.toHaveProperty("view");
    expectSuccess(result, { marker: "listEntities" });
  });

  it("pm_list_entities forwards an explicit bounded page", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    await registry.call(
      "pm_list_entities",
      {
        projectId: "prj_1",
        entityType: "milestone",
        limit: 100,
        cursor: "cursor-2",
      },
      CONTEXT,
    );
    expectSingleCall(mocks.listEntities, [
      CONTEXT,
      "prj_1",
      { entityType: "milestone", limit: 100, cursor: "cursor-2" },
    ]);
  });

  it("pm_list_entities forwards data filters and the summary view", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    await registry.call(
      "pm_list_entities",
      {
        projectId: "prj_1",
        entityType: "brief",
        status: "adopted",
        milestoneId: "M030",
        originBriefId: "B057",
        view: "summary",
      },
      CONTEXT,
    );
    expectSingleCall(mocks.listEntities, [
      CONTEXT,
      "prj_1",
      {
        entityType: "brief",
        status: "adopted",
        milestoneId: "M030",
        originBriefId: "B057",
        view: "summary",
      },
    ]);
  });

  it("pm_list_entities rejects malformed data filter values", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    for (const filters of [
      { status: " adopted" },
      { milestoneId: "M030 " },
      { originBriefId: "B0\n57" },
    ]) {
      const result = await registry.call(
        "pm_list_entities",
        { projectId: "prj_1", entityType: "brief", ...filters },
        CONTEXT,
      );
      expect(result.isError).toBe(true);
      const text = result.content[0]?.text ?? "";
      expect(text).toContain("INVALID_REQUEST");
      expect(mocks.listEntities.mock.calls).toHaveLength(0);
    }
  });

  it("pm_list_audit_events returns the HTTP-safe projection", async () => {
    const { app, mocks } = createMockApplication();
    mocks.listAuditEvents.mockResolvedValueOnce({
      items: [rawAuditRecord()],
      nextCursor: "next-1",
    });
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call(
      "pm_list_audit_events",
      { projectId: "prj_1" },
      CONTEXT,
    );
    expectSingleCall(mocks.listAuditEvents, [
      CONTEXT,
      "prj_1",
      {},
    ]);
    const expected = {
      items: [
        {
          sequence: 7,
          eventId: "evt_1",
          projectId: "prj_1",
          revision: 4,
          action: "brief.write",
          actor: {
            actorId: "prn_actor_1",
            actorKind: "user",
            onBehalfOf: null,
          },
          entityType: "brief",
          entityId: "brief_1",
          occurredAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      nextCursor: "next-1",
    };
    expectSuccess(result, expected);
    const keys = new Set<string>();
    collectKeys(result.structuredContent, keys);
    for (const forbidden of [
      "authSubject",
      "clientId",
      "requestId",
      "correlationId",
      "details",
      "tenantId",
    ]) {
      expect(keys.has(forbidden)).toBe(false);
    }
    expect(JSON.stringify(result.structuredContent)).not.toContain(
      "audit-request-secret",
    );
    expect(JSON.stringify(result.structuredContent)).not.toContain(
      "details-secret",
    );
  });

  it("pm_list_audit_events projects onBehalfOf to id/kind/tenantId only", async () => {
    const { app, mocks } = createMockApplication();
    mocks.listAuditEvents.mockResolvedValueOnce({
      items: [
        rawAuditRecord({
          actor: {
            actorId: "prn_agent",
            actorKind: "agent",
            authSubject: "agent-secret",
            clientId: "client-secret",
            requestId: "request-secret",
            correlationId: "correlation-secret",
            onBehalfOf: {
              id: "prn_user",
              kind: "user",
              tenantId: "tenant_1",
              authSubject: "represented-secret",
            },
          },
          entityType: null,
          entityId: null,
        }),
      ],
      nextCursor: null,
    });
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call(
      "pm_list_audit_events",
      { projectId: "prj_1", limit: 1 },
      CONTEXT,
    );
    const envelope = result.structuredContent as {
      items: readonly McpJsonObject[];
    };
    expect(envelope.items[0]?.["actor"]).toEqual({
      actorId: "prn_agent",
      actorKind: "agent",
      onBehalfOf: {
        id: "prn_user",
        kind: "user",
        tenantId: "tenant_1",
      },
    });
    expect(envelope.items[0]?.["entityType"]).toBeNull();
    expect(envelope.items[0]?.["entityId"]).toBeNull();
  });

  it("pm_capture_brief maps a create body id and preserves null summary", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call(
      "pm_capture_brief",
      {
        projectId: "prj_1",
        expectedRevision: 2,
        idempotencyKey: "key-2",
        id: "brief_1",
        title: "Title",
        statement: "Statement",
        summary: null,
        expectations: [
          { id: "exp_1", description: "Outcome", kind: "outcome" },
        ],
      },
      CONTEXT,
    );
    expectSingleCall(mocks.captureBrief, [
      writeContext("key-2"),
      "prj_1",
      {
        expectedRevision: 2,
        id: "brief_1",
        title: "Title",
        statement: "Statement",
        summary: null,
        expectations: [
          { id: "exp_1", description: "Outcome", kind: "outcome" },
        ],
      },
    ]);
    expectSuccess(result, { marker: "captureBrief" });
  });

  it("pm_update_brief does not duplicate briefId in the command", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call(
      "pm_update_brief",
      {
        projectId: "prj_1",
        briefId: "brief_1",
        expectedRevision: 3,
        idempotencyKey: "key-3",
        title: "Updated",
        summary: null,
      },
      CONTEXT,
    );
    expectSingleCall(mocks.updateBrief, [
      writeContext("key-3"),
      "prj_1",
      "brief_1",
      { expectedRevision: 3, title: "Updated", summary: null },
    ]);
    const command = mocks.updateBrief.mock.calls[0]?.[3];
    expect(command).not.toHaveProperty("briefId");
    expectSuccess(result, { marker: "updateBrief" });
  });

  it("pm_link_brief maps additive link arrays and a nullable milestone", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call(
      "pm_link_brief",
      {
        projectId: "prj_1",
        briefId: "brief_1",
        expectedRevision: 5,
        idempotencyKey: "key-5",
        decisionIds: [],
        milestoneId: null,
      },
      CONTEXT,
    );
    expectSingleCall(mocks.linkBrief, [
      writeContext("key-5"),
      "prj_1",
      "brief_1",
      {
        expectedRevision: 5,
        decisionIds: [],
        milestoneId: null,
      },
    ]);
    expectSuccess(result, { marker: "linkBrief" });
  });

  it("pm_transition_brief maps the target status", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call(
      "pm_transition_brief",
      {
        projectId: "prj_1",
        briefId: "brief_1",
        expectedRevision: 6,
        idempotencyKey: "key-6",
        to: "shaped",
      },
      CONTEXT,
    );
    expectSingleCall(mocks.transitionBrief, [
      writeContext("key-6"),
      "prj_1",
      "brief_1",
      { expectedRevision: 6, to: "shaped" },
    ]);
    expectSuccess(result, { marker: "transitionBrief" });
  });

  it("pm_create_item maps a create body id and all optional fields", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call(
      "pm_create_item",
      {
        projectId: "prj_1",
        expectedRevision: 7,
        idempotencyKey: "key-7",
        id: "item_1",
        title: "Item",
        kind: "feature",
        priority: "high",
        objective: null,
        parentId: null,
        dependencies: ["item_0"],
        originBriefId: "brief_1",
        branch: null,
        acceptance: [{ id: "acc_1", description: "Works" }],
      },
      CONTEXT,
    );
    expectSingleCall(mocks.createItem, [
      writeContext("key-7"),
      "prj_1",
      {
        expectedRevision: 7,
        id: "item_1",
        title: "Item",
        kind: "feature",
        priority: "high",
        objective: null,
        parentId: null,
        dependencies: ["item_0"],
        originBriefId: "brief_1",
        branch: null,
        acceptance: [{ id: "acc_1", description: "Works" }],
      },
    ]);
    expectSuccess(result, { marker: "createItem" });
  });

  it("pm_update_item does not duplicate itemId in the command", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call(
      "pm_update_item",
      {
        projectId: "prj_1",
        itemId: "item_1",
        expectedRevision: 8,
        idempotencyKey: "key-8",
        title: "Updated item",
        objective: null,
        kind: "bug",
        priority: "urgent",
        parentId: null,
        dependencies: [],
        branch: null,
        acceptance: [],
      },
      CONTEXT,
    );
    expectSingleCall(mocks.updateItem, [
      writeContext("key-8"),
      "prj_1",
      "item_1",
      {
        expectedRevision: 8,
        title: "Updated item",
        objective: null,
        kind: "bug",
        priority: "urgent",
        parentId: null,
        dependencies: [],
        branch: null,
        acceptance: [],
      },
    ]);
    const command = mocks.updateItem.mock.calls[0]?.[3];
    expect(command).not.toHaveProperty("itemId");
    expectSuccess(result, { marker: "updateItem" });
  });

  it("pm_create_item forwards originBriefId and expectedVersions", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call(
      "pm_create_item",
      {
        projectId: "prj_1",
        expectedRevision: 3,
        idempotencyKey: "key-origin",
        id: "item_9",
        title: "Origin item",
        originBriefId: "brief_1",
        expectedVersions: [
          { entityType: "brief", entityId: "brief_1", version: 2 },
        ],
      },
      CONTEXT,
    );
    expectSingleCall(mocks.createItem, [
      writeContext("key-origin"),
      "prj_1",
      {
        expectedRevision: 3,
        id: "item_9",
        title: "Origin item",
        originBriefId: "brief_1",
        expectedVersions: [
          { entityType: "brief", entityId: "brief_1", version: 2 },
        ],
      },
    ]);
    expectSuccess(result, { marker: "createItem" });
  });

  it("pm_transition_item maps completion and preserves duplicateOf:null", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call(
      "pm_transition_item",
      {
        projectId: "prj_1",
        itemId: "item_1",
        expectedRevision: 9,
        idempotencyKey: "key-9",
        to: "done",
        completion: {
          resolution: "completed",
          evidenceRefs: ["pr:42"],
          duplicateOf: null,
        },
      },
      CONTEXT,
    );
    expectSingleCall(mocks.transitionItem, [
      writeContext("key-9"),
      "prj_1",
      "item_1",
      {
        expectedRevision: 9,
        to: "done",
        completion: {
          resolution: "completed",
          evidenceRefs: ["pr:42"],
          duplicateOf: null,
        },
      },
    ]);
    expectSuccess(result, { marker: "transitionItem" });
  });

  it("pm_block_item maps blocked and a nullable reason", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call(
      "pm_block_item",
      {
        projectId: "prj_1",
        itemId: "item_1",
        expectedRevision: 10,
        idempotencyKey: "key-10",
        blocked: true,
        reason: "Waiting for review",
      },
      CONTEXT,
    );
    expectSingleCall(mocks.blockItem, [
      writeContext("key-10"),
      "prj_1",
      "item_1",
      { expectedRevision: 10, blocked: true, reason: "Waiting for review" },
    ]);
    expectSuccess(result, { marker: "blockItem" });
  });

  it("pm_create_milestone maps a create body id and nullable fields", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call(
      "pm_create_milestone",
      {
        projectId: "prj_1",
        expectedRevision: 11,
        idempotencyKey: "key-11",
        id: "ms_1",
        name: "Milestone",
        objective: null,
        targetDate: null,
      },
      CONTEXT,
    );
    expectSingleCall(mocks.createMilestone, [
      writeContext("key-11"),
      "prj_1",
      {
        expectedRevision: 11,
        id: "ms_1",
        name: "Milestone",
        objective: null,
        targetDate: null,
      },
    ]);
    expectSuccess(result, { marker: "createMilestone" });
  });

  it("pm_update_milestone does not duplicate milestoneId in the command", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call(
      "pm_update_milestone",
      {
        projectId: "prj_1",
        milestoneId: "ms_1",
        expectedRevision: 12,
        idempotencyKey: "key-12",
        name: "Updated",
        objective: null,
        targetDate: "2026-04-01T00:00:00.000Z",
      },
      CONTEXT,
    );
    expectSingleCall(mocks.updateMilestone, [
      writeContext("key-12"),
      "prj_1",
      "ms_1",
      {
        expectedRevision: 12,
        name: "Updated",
        objective: null,
        targetDate: "2026-04-01T00:00:00.000Z",
      },
    ]);
    const command = mocks.updateMilestone.mock.calls[0]?.[3];
    expect(command).not.toHaveProperty("milestoneId");
    expectSuccess(result, { marker: "updateMilestone" });
  });

  it("pm_cancel_milestone sends only expectedRevision as the command", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call(
      "pm_cancel_milestone",
      {
        projectId: "prj_1",
        milestoneId: "ms_1",
        expectedRevision: 13,
        idempotencyKey: "key-13",
      },
      CONTEXT,
    );
    expectSingleCall(mocks.cancelMilestone, [
      writeContext("key-13"),
      "prj_1",
      "ms_1",
      { expectedRevision: 13 },
    ]);
    expectSuccess(result, { marker: "cancelMilestone" });
  });

  it("pm_prepare_release maps the release body exactly", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call(
      "pm_prepare_release",
      {
        projectId: "prj_1",
        expectedRevision: 14,
        idempotencyKey: "key-14",
        id: "rel_1",
        milestoneId: "ms_1",
        version: "1.2.3",
        tag: "v1.2.3",
        notes: null,
        includedBriefIds: ["brief_1"],
        excludedBriefs: [{ briefId: "brief_2", reason: "deferred" }],
      },
      CONTEXT,
    );
    expectSingleCall(mocks.prepareRelease, [
      writeContext("key-14"),
      "prj_1",
      {
        expectedRevision: 14,
        id: "rel_1",
        milestoneId: "ms_1",
        version: "1.2.3",
        tag: "v1.2.3",
        notes: null,
        includedBriefIds: ["brief_1"],
        excludedBriefs: [{ briefId: "brief_2", reason: "deferred" }],
      },
    ]);
    expectSuccess(result, { marker: "prepareRelease" });
  });

  it("pm_record_decision maps the business decision time and status", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call(
      "pm_record_decision",
      {
        projectId: "prj_1",
        expectedRevision: 15,
        idempotencyKey: "key-15",
        id: "dec_1",
        title: "Decision",
        rationale: "Because",
        decidedAt: "2026-02-01T00:00:00.000Z",
        status: "proposed",
      },
      CONTEXT,
    );
    expectSingleCall(mocks.recordDecision, [
      writeContext("key-15"),
      "prj_1",
      {
        expectedRevision: 15,
        id: "dec_1",
        title: "Decision",
        rationale: "Because",
        decidedAt: "2026-02-01T00:00:00.000Z",
        status: "proposed",
      },
    ]);
    expectSuccess(result, { marker: "recordDecision" });
  });

  it("pm_supersede_decision sends only expectedRevision as the command", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call(
      "pm_supersede_decision",
      {
        projectId: "prj_1",
        decisionId: "dec_1",
        expectedRevision: 16,
        idempotencyKey: "key-16",
      },
      CONTEXT,
    );
    expectSingleCall(mocks.supersedeDecision, [
      writeContext("key-16"),
      "prj_1",
      "dec_1",
      { expectedRevision: 16 },
    ]);
    expectSuccess(result, { marker: "supersedeDecision" });
  });
});

describe("optional undefined vs null semantics", () => {
  it("includes objective:null and omits an absent name in updateProject", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    await registry.call(
      "pm_update_project",
      {
        projectId: "prj_1",
        expectedRevision: 2,
        idempotencyKey: "key",
        objective: null,
      },
      CONTEXT,
    );
    const command = mocks.updateProject.mock.calls[0]?.[2];
    expect(command).toEqual({ expectedRevision: 2, objective: null });
    expect(command).not.toHaveProperty("name");
  });

  it("omits absent optional fields but keeps explicit nulls", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    await registry.call(
      "pm_update_brief",
      {
        projectId: "prj_1",
        briefId: "brief_1",
        expectedRevision: 2,
        idempotencyKey: "key",
      },
      CONTEXT,
    );
    const omitted = mocks.updateBrief.mock.calls[0]?.[3];
    expect(omitted).toEqual({ expectedRevision: 2 });
    expect(omitted).not.toHaveProperty("summary");
    expect(omitted).not.toHaveProperty("expectations");

    await registry.call(
      "pm_transition_item",
      {
        projectId: "prj_1",
        itemId: "item_1",
        expectedRevision: 3,
        idempotencyKey: "key-2",
        to: "done",
        completion: null,
      },
      CONTEXT,
    );
    expect(mocks.transitionItem.mock.calls[0]?.[3]).toEqual({
      expectedRevision: 3,
      to: "done",
      completion: null,
    });
  });

  it("rejects an update project command with neither name nor objective", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call(
      "pm_update_project",
      {
        projectId: "prj_1",
        expectedRevision: 2,
        idempotencyKey: "key",
      },
      CONTEXT,
    );
    expectError(result, "INVALID_REQUEST", "name");
    expect(mocks.updateProject).not.toHaveBeenCalled();
  });
});

describe("validation and identity rejection", () => {
  it("rejects a missing idempotencyKey before calling the application", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call(
      "pm_update_project",
      { projectId: "prj_1", expectedRevision: 1, name: "x" },
      CONTEXT,
    );
    const envelope = expectError(result, "INVALID_REQUEST", "idempotencyKey");
    expect(envelope.error.requestId).toBe("req_1");
    expect(mocks.updateProject).not.toHaveBeenCalled();
    expect(errorMapper).not.toHaveBeenCalled();
  });

  it("rejects whitespace in idempotencyKey", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call(
      "pm_update_project",
      {
        projectId: "prj_1",
        expectedRevision: 1,
        idempotencyKey: " key",
        name: "x",
      },
      CONTEXT,
    );
    expectError(result, "INVALID_REQUEST", "idempotencyKey");
    expect(mocks.updateProject).not.toHaveBeenCalled();
  });

  it("rejects expectedRevision below 1", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call(
      "pm_update_project",
      {
        projectId: "prj_1",
        expectedRevision: 0,
        idempotencyKey: "key",
        name: "x",
      },
      CONTEXT,
    );
    expectError(result, "INVALID_REQUEST", "expectedRevision");
    expect(mocks.updateProject).not.toHaveBeenCalled();
  });

  it("rejects forged actor/role/tenant fields as unknown input", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    for (const [field, value] of [
      ["actorId", "forged"],
      ["actorKind", "user"],
      ["tenantId", "tenant-other"],
      ["authSubject", "owner"],
      ["role", "owner"],
      ["allowed", true],
      ["onBehalfOf", { id: "x" }],
      ["requestId", "forged-request"],
      ["correlationId", "forged-correlation"],
      ["requestHash", "forged-hash"],
    ] as const) {
      const result = await registry.call(
        "pm_update_project",
        {
          projectId: "prj_1",
          expectedRevision: 1,
          idempotencyKey: "key",
          name: "x",
          [field]: value,
        },
        CONTEXT,
      );
      expectError(result, "INVALID_REQUEST", field);
    }
    expect(mocks.updateProject).not.toHaveBeenCalled();
    expect(errorMapper).not.toHaveBeenCalled();
  });

  it("rejects unknown fields on bootstrap, including projectId and expectedRevision", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    for (const field of ["projectId", "expectedRevision", "id"]) {
      const result = await registry.call(
        "pm_bootstrap_project",
        { name: "Alpha", idempotencyKey: "key", [field]: "x" },
        CONTEXT,
      );
      expectError(result, "INVALID_REQUEST", field);
    }
    expect(mocks.bootstrapProject).not.toHaveBeenCalled();
  });

  it("rejects unknown tool names without executing anything", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call("pm_publish_release", {}, CONTEXT);
    expectError(result, "INVALID_REQUEST", "name");
    for (const mock of Object.values(mocks)) {
      expect(mock).not.toHaveBeenCalled();
    }
  });
});

describe("application error mapping", () => {
  it("preserves DomainError code and field through the injected mapper", async () => {
    const { app, mocks } = createMockApplication();
    const domainError = new DomainError(
      "INVALID_CHOICE",
      "kind must be one of the supported values.",
      "kind",
    );
    mocks.createItem.mockImplementationOnce(() => Promise.reject(domainError));
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call(
      "pm_create_item",
      {
        projectId: "prj_1",
        expectedRevision: 1,
        idempotencyKey: "key",
        id: "item_1",
        title: "Item",
      },
      CONTEXT,
    );
    const envelope = expectError(result, "INVALID_CHOICE", "kind");
    expect(envelope.error.requestId).toBe("req_1");
    expect(errorMapper).toHaveBeenCalledWith(domainError, "req_1");
  });

  it("preserves Storage-style revision conflict metadata", async () => {
    const { app, mocks } = createMockApplication();
    const conflict = new FakeStorageError(
      "REVISION_CONFLICT",
      "Expected revision 3 but the project is at revision 7.",
      {
        field: "expectedRevision",
        expectedRevision: 3,
        actualRevision: 7,
      },
    );
    mocks.updateProject.mockImplementationOnce(() => Promise.reject(conflict));
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call(
      "pm_update_project",
      {
        projectId: "prj_1",
        expectedRevision: 3,
        idempotencyKey: "key",
        name: "x",
      },
      CONTEXT,
    );
    const envelope = expectError(
      result,
      "REVISION_CONFLICT",
      "expectedRevision",
    );
    expect(envelope.error.expectedRevision).toBe(3);
    expect(envelope.error.actualRevision).toBe(7);
    expect(envelope.error.retryable).toBe(false);
  });

  it("collapses a throwing mapper to a fixed INTERNAL_ERROR without the raw error", async () => {
    const { app, mocks } = createMockApplication();
    mocks.getProject.mockImplementationOnce(() => {
      throw new Error("SELECT * FROM principals; password=hunter2");
    });
    const throwingMapper: McpErrorMapper = () => {
      throw new Error("mapper exploded: secret-token");
    };
    const registry = createPmToolRegistry(app, throwingMapper);
    const result = await registry.call(
      "pm_get_project",
      { projectId: "prj_1" },
      CONTEXT,
    );
    const envelope = expectError(result, "INTERNAL_ERROR");
    expect(envelope.error.message).toBe("An internal error occurred.");
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("SELECT");
    expect(serialized).not.toContain("hunter2");
    expect(serialized).not.toContain("secret-token");
  });

  it("collapses a malformed mapper envelope to INTERNAL_ERROR", async () => {
    const { app, mocks } = createMockApplication();
    mocks.getProject.mockImplementationOnce(() => {
      throw new Error("malformed-mapper-boom");
    });
    const malformedMapper: McpErrorMapper = () =>
      ({ error: { code: "SOMETHING" } }) as unknown as McpErrorEnvelope;
    const registry = createPmToolRegistry(app, malformedMapper);
    const result = await registry.call(
      "pm_get_project",
      { projectId: "prj_1" },
      CONTEXT,
    );
    expectError(result, "INTERNAL_ERROR");
  });

  it("keeps only allowed envelope fields and the server request id", async () => {
    const { app, mocks } = createMockApplication();
    mocks.getProject.mockImplementationOnce(() => {
      throw new Error("echoing-mapper-boom");
    });
    const echoingMapper: McpErrorMapper = () =>
      ({
        error: {
          code: "INVALID_REQUEST",
          message: "safe",
          requestId: "forged-request-id",
          retryable: false,
          field: "name",
          authSubject: "secret-subject",
          details: { token: "secret-token" },
        },
      }) as unknown as McpErrorEnvelope;
    const registry = createPmToolRegistry(app, echoingMapper);
    const result = await registry.call(
      "pm_get_project",
      { projectId: "prj_1" },
      CONTEXT,
    );
    const envelope = expectError(result, "INVALID_REQUEST", "name");
    expect(envelope.error.requestId).toBe("req_1");
    const keys = new Set<string>();
    collectKeys(result.structuredContent, keys);
    expect(keys.has("authSubject")).toBe(false);
    expect(keys.has("details")).toBe(false);
    expect(JSON.stringify(result)).not.toContain("secret-token");
  });

  it("does not retry a failing business command", async () => {
    const { app, mocks } = createMockApplication();
    mocks.getProject.mockImplementationOnce(() => {
      throw new Error("transient");
    });
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call(
      "pm_get_project",
      { projectId: "prj_1" },
      CONTEXT,
    );
    expectError(result, "INTERNAL_ERROR");
    expect(mocks.getProject).toHaveBeenCalledTimes(1);
  });
});

describe("result safety", () => {
  it("rejects non-plain-object application results as INTERNAL_ERROR", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    for (const value of [[], null, "text", 42, new Date()]) {
      mocks.getProject.mockResolvedValueOnce(value);
      const result = await registry.call(
        "pm_get_project",
        { projectId: "prj_1" },
        CONTEXT,
      );
      expectError(result, "INTERNAL_ERROR");
    }
  });

  it("rejects a circular application result as INTERNAL_ERROR", async () => {
    const { app, mocks } = createMockApplication();
    const circular: Record<string, unknown> = {};
    circular["self"] = circular;
    mocks.getProject.mockResolvedValueOnce(circular);
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call(
      "pm_get_project",
      { projectId: "prj_1" },
      CONTEXT,
    );
    expectError(result, "INTERNAL_ERROR");
  });

  it("rejects nested values that JSON.stringify cannot faithfully serialize", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    for (const value of [
      { nested: undefined },
      { nested: () => "function" },
      { nested: Number.NaN },
      { nested: Number.POSITIVE_INFINITY },
      { nested: new Date() },
      { nested: { symbol: Symbol("hidden") } },
      { nested: 42n },
    ]) {
      mocks.getProject.mockResolvedValueOnce(value);
      const result = await registry.call(
        "pm_get_project",
        { projectId: "prj_1" },
        CONTEXT,
      );
      expectError(result, "INTERNAL_ERROR");
    }
  });

  it("accepts a result with shared (non-cyclic) references", async () => {
    const { app, mocks } = createMockApplication();
    const shared = { shared: true };
    mocks.getProject.mockResolvedValueOnce({ first: shared, second: shared });
    const registry = createPmToolRegistry(app, errorMapper);
    const result = await registry.call(
      "pm_get_project",
      { projectId: "prj_1" },
      CONTEXT,
    );
    expectSuccess(result, { first: shared, second: shared });
  });

  it("passes a WriteResult replay through untouched", async () => {
    const { app, mocks } = createMockApplication();
    const replay: Record<string, unknown> = {
      kind: "write",
      projectId: "prj_1",
      previousRevision: 2,
      newRevision: 3,
      auditEventId: "evt_1",
      auditSequence: 9,
      outboxIds: ["outbox_1"],
      changes: [{ entityType: "brief", entityId: "brief_1", operation: "insert" }],
      idempotentReplay: true,
    };
    Object.freeze(replay);
    mocks.updateProject.mockResolvedValue(replay);
    const registry = createPmToolRegistry(app, errorMapper);
    const first = await registry.call(
      "pm_update_project",
      {
        projectId: "prj_1",
        expectedRevision: 2,
        idempotencyKey: "key",
        name: "x",
      },
      CONTEXT,
    );
    expectSuccess(first, replay);
    expect(first.structuredContent).toBe(replay);
    expect(first.structuredContent).not.toHaveProperty("etag");
    expect(first.structuredContent["newRevision"]).toBe(3);
  });

  it("serves two transport contexts through one registry", async () => {
    const { app, mocks } = createMockApplication();
    const registry = createPmToolRegistry(app, errorMapper);
    const stdioContext: McpRequestContext = {
      ...CONTEXT,
      clientId: "stdio-client",
      requestId: "stdio-request",
    };
    const httpContext: McpRequestContext = {
      ...CONTEXT,
      clientId: "http-client",
      requestId: "http-request",
    };

    await registry.call("pm_get_project", { projectId: "prj_1" }, stdioContext);
    await registry.call("pm_get_project", { projectId: "prj_1" }, httpContext);
    expect(mocks.getProject.mock.calls[0]?.[0]).toBe(stdioContext);
    expect(mocks.getProject.mock.calls[1]?.[0]).toBe(httpContext);

    const stdioError = await registry.call(
      "pm_get_project",
      { projectId: "" },
      stdioContext,
    );
    const httpError = await registry.call(
      "pm_get_project",
      { projectId: "" },
      httpContext,
    );
    const stdioEnvelope = expectError(
      stdioError,
      "INVALID_REQUEST",
      "projectId",
    );
    const httpEnvelope = expectError(httpError, "INVALID_REQUEST", "projectId");
    expect(stdioEnvelope.error.requestId).toBe("stdio-request");
    expect(httpEnvelope.error.requestId).toBe("http-request");
  });
});
