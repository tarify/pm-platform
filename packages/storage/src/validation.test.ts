import {
  createAuditContext,
  createPrincipal,
  createProject,
  grantMembership,
  revokeMembership,
} from "@pm-platform/core";
import type { AuditContext, Membership, Principal, Project } from "@pm-platform/core";
import { describe, expect, it } from "vitest";
import type { StorageError } from "./errors.js";
import {
  assertAuditContext,
  assertEntityListFilter,
  assertEntityListView,
  assertEntityType,
  assertExpectedRevision,
  assertListLimit,
  assertOutboxStatus,
  assertUtcTimestamp,
  normalizeBootstrapRequest,
  normalizeClaimOutboxInput,
  normalizeCompleteOutboxInput,
  normalizeFailOutboxInput,
  normalizeWriteRequest,
  toSafeInteger,
} from "./validation.js";

const CREATED = "2026-12-02T00:00:00Z";
const OCCURRED = "2026-12-02T00:00:01Z";

interface Fixture {
  readonly project: Project;
  readonly principal: Principal;
  readonly membership: Membership;
  readonly audit: AuditContext;
}

function createFixture(): Fixture {
  const project = createProject({
    id: "project-1",
    tenantId: "tenant-1",
    name: "Project One",
    createdAt: CREATED,
  });
  const principal = createPrincipal({
    id: "user-1",
    kind: "user",
    tenantId: "tenant-1",
    displayName: "Owner",
    authSubject: "oidc|owner",
    createdAt: CREATED,
  });
  const membership = grantMembership({
    id: "membership-1",
    tenantId: "tenant-1",
    projectId: project.id,
    principalId: principal.id,
    role: "owner",
    createdAt: CREATED,
  });
  const audit = createAuditContext({
    actor: principal,
    clientId: "client-1",
    requestId: "request-1",
    correlationId: "correlation-1",
  });
  return { project, principal, membership, audit };
}

function validWriteInput(): Record<string, unknown> {
  const { audit } = createFixture();
  return {
    projectId: "project-1",
    expectedRevision: 1,
    idempotencyKey: "idem-1",
    commandType: "item.create",
    action: "item.write",
    audit,
    eventId: "event-1",
    occurredAt: OCCURRED,
    auditDetails: { note: "created" },
    changes: [
      {
        op: "insert",
        entityType: "item",
        entityId: "item-1",
        data: { id: "item-1", title: "First item" },
        createdAt: OCCURRED,
        updatedAt: OCCURRED,
      },
    ],
    outbox: [
      {
        id: "outbox-1",
        payload: { itemId: "item-1" },
      },
    ],
  };
}

function validBootstrapInput(): Record<string, unknown> {
  const { project, principal, membership, audit } = createFixture();
  return {
    project,
    principal,
    membership,
    audit,
    idempotencyKey: "bootstrap-1",
    eventId: "bootstrap-event-1",
    occurredAt: OCCURRED,
    auditDetails: { source: "test" },
    outbox: [],
  };
}

function expectCode(action: () => unknown, code: StorageError["code"]): StorageError {
  try {
    action();
  } catch (error) {
    expect(error).toHaveProperty("code", code);
    return error as StorageError;
  }
  throw new Error(`Expected StorageError ${code}.`);
}

describe("timestamp and integer normalization", () => {
  it("normalizes UTC timestamps to millisecond precision", () => {
    expect(assertUtcTimestamp("2026-12-02T00:00:00Z", "time")).toBe(
      "2026-12-02T00:00:00.000Z",
    );
    expect(assertUtcTimestamp("2026-12-02T00:00:00.1Z", "time")).toBe(
      "2026-12-02T00:00:00.100Z",
    );
  });

  it("rejects offsets, invalid calendar times and non-strings", () => {
    for (const value of [
      "2026-12-02T00:00:00+08:00",
      "2026-02-30T00:00:00Z",
      "2026-12-02",
      123,
    ]) {
      expectCode(
        () => assertUtcTimestamp(value, "time"),
        "INVALID_WRITE",
      );
    }
  });

  it("normalizes BIGINT-like values safely and rejects lossy values", () => {
    expect(toSafeInteger(1, "n")).toBe(1);
    expect(toSafeInteger(BigInt(2), "n")).toBe(2);
    expect(toSafeInteger("3", "n")).toBe(3);
    for (const value of [
      "1.5",
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
      BigInt(Number.MAX_SAFE_INTEGER) + BigInt(1),
      "01",
      "abc",
    ]) {
      expectCode(() => toSafeInteger(value, "n"), "STORAGE_FAILURE");
    }
  });

  it("validates expected revisions", () => {
    expect(assertExpectedRevision(1)).toBe(1);
    for (const value of [0, -1, 1.5, "1"]) {
      expectCode(
        () => assertExpectedRevision(value),
        "INVALID_WRITE",
      );
    }
  });
});

describe("audit context validation", () => {
  it("returns only the frozen AuditContext fields", () => {
    const { audit } = createFixture();
    const input = { ...audit, role: "owner", allowed: true, token: "secret" };
    const result = assertAuditContext(input);
    expect(Object.keys(result).sort()).toEqual([
      "actorId",
      "actorKind",
      "authSubject",
      "clientId",
      "correlationId",
      "onBehalfOf",
      "requestId",
      "tenantId",
    ]);
    expect(result).toEqual(audit);
  });

  it("accepts a user delegation reference and rejects invalid kinds", () => {
    const { audit } = createFixture();
    const delegated = {
      ...audit,
      actorKind: "agent",
      onBehalfOf: { id: "user-1", kind: "user", tenantId: "tenant-1" },
    };
    expect(
      assertAuditContext(delegated).onBehalfOf?.id,
    ).toBe("user-1");
    expectCode(
      () =>
        assertAuditContext({
          ...audit,
          onBehalfOf: { id: "x", kind: "agent", tenantId: "tenant-1" },
        }),
      "INVALID_WRITE",
    );
  });
});

describe("list limits and outbox status", () => {
  it("defaults to 50 and accepts 1..100 only", () => {
    expect(assertListLimit(undefined)).toBe(50);
    expect(assertListLimit(1)).toBe(1);
    expect(assertListLimit(100)).toBe(100);
    for (const value of [0, -1, 101, 1.5, "50"]) {
      expectCode(() => assertListLimit(value), "INVALID_READ");
    }
  });

  it("validates entity types and outbox statuses", () => {
    expect(assertEntityType("item", "entityType")).toBe("item");
    expectCode(
      () => assertEntityType("unknown", "entityType"),
      "INVALID_WRITE",
    );
    expect(assertOutboxStatus("pending", "status")).toBe("pending");
    expectCode(
      () => assertOutboxStatus("done", "status"),
      "INVALID_READ",
    );
  });

  it("accepts bounded entity list data filters and rejects unsafe shapes", () => {
    expect(assertEntityListFilter("adopted", "status")).toBe("adopted");
    expect(assertEntityListFilter("M030", "milestoneId")).toBe("M030");
    for (const value of [
      "",
      "   ",
      " adopted",
      "adopted ",
      "a".repeat(201),
      "line\nbreak",
      "tab\tvalue",
      null,
      42,
    ]) {
      expectCode(
        () => assertEntityListFilter(value, "status"),
        "INVALID_READ",
      );
    }
  });

  it("restricts the entity list view to full or summary", () => {
    expect(assertEntityListView("full", "view")).toBe("full");
    expect(assertEntityListView("summary", "view")).toBe("summary");
    for (const value of [undefined, "", "FULL", "compact", null]) {
      expectCode(() => assertEntityListView(value, "view"), "INVALID_READ");
    }
  });
});

describe("normalizeWriteRequest", () => {
  it("normalizes defaults and leaves identity/roles out of the request", () => {
    const normalized = normalizeWriteRequest(validWriteInput());
    expect(normalized.occurredAt).toBe("2026-12-02T00:00:01.000Z");
    expect(normalized.outbox[0]?.eventType).toBe("item.write");
    expect(normalized.outbox[0]?.maxAttempts).toBe(5);
    expect(normalized.outbox[0]?.availableAt).toBe(
      "2026-12-02T00:00:01.000Z",
    );
    expect(normalized.projectUpdate).toBeNull();
    expect(normalized.changes).toHaveLength(1);
    expect("role" in normalized).toBe(false);
    expect("allowed" in normalized).toBe(false);
  });

  it("derives audit/Outbox labels from the authorized action", () => {
    const input = validWriteInput();
    const normalized = normalizeWriteRequest({
      ...input,
      auditAction: "project.policy.update",
      outbox: [
        {
          id: "outbox-1",
          eventType: "release.publish",
          payload: { itemId: "item-1" },
        },
      ],
    });
    expect(normalized.outbox[0]?.eventType).toBe("item.write");
    expect("auditAction" in normalized).toBe(false);
  });

  it("rejects audit entity labels that do not match a change", () => {
    expectCode(
      () =>
        normalizeWriteRequest({
          ...validWriteInput(),
          auditEntityType: "item",
          auditEntityId: "other-item",
        }),
      "INVALID_WRITE",
    );
    const withoutChanges = validWriteInput();
    delete withoutChanges["changes"];
    expectCode(
      () =>
        normalizeWriteRequest({
          ...withoutChanges,
          auditEntityType: "item",
          auditEntityId: "item-1",
        }),
      "INVALID_WRITE",
    );
    expectCode(
      () =>
        normalizeWriteRequest({
          ...withoutChanges,
          action: "project.update",
          projectUpdate: {
            id: "project-1",
            tenantId: "tenant-1",
            name: "Renamed",
            updatedAt: OCCURRED,
          },
          auditEntityType: "item",
          auditEntityId: "item-1",
        }),
      "INVALID_WRITE",
    );
  });

  it("rejects read actions and action/entity mismatches", () => {
    expectCode(
      () =>
        normalizeWriteRequest({
          ...validWriteInput(),
          action: "project.read",
        }),
      "INVALID_WRITE",
    );
    expectCode(
      () =>
        normalizeWriteRequest({
          ...validWriteInput(),
          action: "brief.write",
        }),
      "INVALID_WRITE",
    );
  });

  it("rejects projectUpdate combined with a different write action", () => {
    const input = validWriteInput();
    delete input["changes"];
    expectCode(
      () =>
        normalizeWriteRequest({
          ...input,
          action: "item.write",
          projectUpdate: {
            id: "project-1",
            tenantId: "tenant-1",
            name: "Renamed",
            updatedAt: OCCURRED,
          },
        }),
      "INVALID_WRITE",
    );
  });

  it("rejects duplicate, oversized and inconsistent entity changes", () => {
    const input = validWriteInput();
    const change = {
      op: "insert",
      entityType: "item",
      entityId: "item-1",
      data: { id: "item-1" },
      createdAt: OCCURRED,
      updatedAt: OCCURRED,
    };
    expectCode(
      () => normalizeWriteRequest({ ...input, changes: [change, change] }),
      "INVALID_WRITE",
    );
    expectCode(
      () =>
        normalizeWriteRequest({
          ...input,
          changes: [
            {
              ...change,
              data: { id: "different-id" },
            },
          ],
        }),
      "INVALID_WRITE",
    );
    expectCode(
      () =>
        normalizeWriteRequest({
          ...input,
          changes: [
            {
              ...change,
              data: { id: "item-1", type: "brief" },
            },
          ],
        }),
      "INVALID_WRITE",
    );
    expectCode(
      () =>
        normalizeWriteRequest({
          ...input,
          changes: Array.from({ length: 101 }, (_, index) => ({
            ...change,
            entityId: `item-${String(index)}`,
            data: { id: `item-${String(index)}` },
          })),
        }),
      "INVALID_WRITE",
    );
  });

  it("rejects sensitive audit details and outbox payloads without echoing values", () => {
    const detailsError = expectCode(
      () =>
        normalizeWriteRequest({
          ...validWriteInput(),
          auditDetails: { nested: { password: "super-secret-value" } },
        }),
      "INVALID_WRITE",
    );
    expect(detailsError.message).not.toContain("super-secret-value");

    const outboxError = expectCode(
      () =>
        normalizeWriteRequest({
          ...validWriteInput(),
          outbox: [
            {
              id: "outbox-1",
              payload: { authorization: "Bearer abc" },
            },
          ],
        }),
      "INVALID_WRITE",
    );
    expect(outboxError.message).not.toContain("Bearer abc");
  });

  it("rejects duplicate outbox ids, oversized outbox batches and invalid attempts", () => {
    const input = validWriteInput();
    const event = {
      id: "outbox-1",
      payload: { itemId: "item-1" },
    };
    expectCode(
      () =>
        normalizeWriteRequest({
          ...input,
          outbox: [event, event],
        }),
      "INVALID_WRITE",
    );
    expectCode(
      () =>
        normalizeWriteRequest({
          ...input,
          outbox: Array.from({ length: 51 }, (_, index) => ({
            ...event,
            id: `outbox-${String(index)}`,
          })),
        }),
      "INVALID_WRITE",
    );
    expectCode(
      () =>
        normalizeWriteRequest({
          ...input,
          outbox: [{ ...event, maxAttempts: 0 }],
        }),
      "INVALID_WRITE",
    );
  });

  it("requires audit entity type and id together", () => {
    expectCode(
      () =>
        normalizeWriteRequest({
          ...validWriteInput(),
          auditEntityType: "item",
        }),
      "INVALID_WRITE",
    );
    expectCode(
      () =>
        normalizeWriteRequest({
          ...validWriteInput(),
          auditEntityId: "item-1",
        }),
      "INVALID_WRITE",
    );
  });

  it("requires a project update to change at least one field", () => {
    const input = validWriteInput();
    delete input["changes"];
    expectCode(
      () =>
        normalizeWriteRequest({
          ...input,
          action: "project.update",
          projectUpdate: {
            id: "project-1",
            tenantId: "tenant-1",
            updatedAt: OCCURRED,
          },
        }),
      "INVALID_WRITE",
    );
  });
});

describe("normalizeBootstrapRequest", () => {
  it("normalizes a valid human owner bootstrap", () => {
    const normalized = normalizeBootstrapRequest(validBootstrapInput());
    expect(normalized.project.id).toBe("project-1");
    expect(normalized.principal.kind).toBe("user");
    expect(normalized.membership.role).toBe("owner");
    expect(normalized.auditDetails).toEqual({ source: "test" });
    expect(normalized.outbox).toEqual([]);
  });

  it("rejects non-human or non-owner bootstraps", () => {
    const input = validBootstrapInput();
    const maintainer = grantMembership({
      id: "membership-2",
      tenantId: "tenant-1",
      projectId: "project-1",
      principalId: "user-1",
      role: "maintainer",
      createdAt: CREATED,
    });
    expectCode(
      () =>
        normalizeBootstrapRequest({
          ...input,
          membership: maintainer,
        }),
      "INVALID_WRITE",
    );

    const service = createPrincipal({
      id: "service-1",
      kind: "service",
      tenantId: "tenant-1",
      displayName: "Service",
      authSubject: "service|1",
      createdAt: CREATED,
    });
    const serviceMembership = grantMembership({
      id: "membership-3",
      tenantId: "tenant-1",
      projectId: "project-1",
      principalId: service.id,
      role: "owner",
      createdAt: CREATED,
    });
    expectCode(
      () =>
        normalizeBootstrapRequest({
          ...input,
          principal: service,
          membership: serviceMembership,
        }),
      "INVALID_WRITE",
    );
  });

  it("rejects tenant/project/audit inconsistency and revoked memberships", () => {
    const input = validBootstrapInput();
    expectCode(
      () =>
        normalizeBootstrapRequest({
          ...input,
          audit: {
            ...createFixture().audit,
            tenantId: "tenant-2",
          },
        }),
      "INVALID_WRITE",
    );
    expectCode(
      () =>
        normalizeBootstrapRequest({
          ...input,
          audit: {
            ...createFixture().audit,
            actorId: "someone-else",
          },
        }),
      "INVALID_WRITE",
    );
    const revoked = revokeMembership({
      membership: createFixture().membership,
      revokedAt: "2026-12-02T00:00:02Z",
    });
    expectCode(
      () =>
        normalizeBootstrapRequest({ ...input, membership: revoked }),
      "INVALID_WRITE",
    );
  });
});

describe("outbox lifecycle input validation", () => {
  const workerContext = {
    projectId: "project-1",
    audit: createFixture().audit,
    eventId: "worker-audit-event-1",
  };

  it("applies claim defaults and bounds", () => {
    const normalized = normalizeClaimOutboxInput({
      ...workerContext,
      workerId: "worker-1",
      now: OCCURRED,
    });
    expect(normalized.limit).toBe(10);
    expect(normalized.leaseSeconds).toBe(60);
    expect(normalized.now).toBe("2026-12-02T00:00:01.000Z");
    expectCode(
      () =>
        normalizeClaimOutboxInput({
          ...workerContext,
          workerId: "worker-1",
          now: OCCURRED,
          limit: 101,
        }),
      "INVALID_WRITE",
    );
    expectCode(
      () =>
        normalizeClaimOutboxInput({
          workerId: "worker-1",
          now: OCCURRED,
        }),
      "INVALID_WRITE",
    );
  });

  it("validates complete/fail inputs and retry defaults", () => {
    expect(
      normalizeCompleteOutboxInput({
        ...workerContext,
        id: "outbox-1",
        workerId: "worker-1",
        completedAt: OCCURRED,
      }).completedAt,
    ).toBe("2026-12-02T00:00:01.000Z");
    const failed = normalizeFailOutboxInput({
      ...workerContext,
      id: "outbox-1",
      workerId: "worker-1",
      failedAt: OCCURRED,
      errorSummary: "temporary failure",
    });
    expect(failed.retryAt).toBe(failed.failedAt);
    expectCode(
      () =>
        normalizeFailOutboxInput({
          ...workerContext,
          id: "outbox-1",
          workerId: "worker-1",
          failedAt: OCCURRED,
          errorSummary: "",
        }),
      "INVALID_WRITE",
    );
  });
});
