import {
  createPrincipal,
  grantMembership,
} from "@pm-platform/core";
import type { Principal, PrincipalReference } from "@pm-platform/core";
import {
  StorageError,
} from "@pm-platform/storage";
import type {
  AuditEventList,
  BootstrapResult,
  JsonObject,
  OutboxEventInput,
  OutboxEventList,
  WriteRequest,
  WriteResult,
} from "@pm-platform/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StorageFixture } from "./helpers/pglite-runner.js";
import { createStorageFixture } from "./helpers/pglite-runner.js";
import { describeHeavy, itHeavy } from "./helpers/suite-scope.js";
import {
  CREATED,
  LATER,
  OCCURRED,
  REVOKED_AT,
  bootstrapInput,
  countRows,
  createAudit,
  createIdentity,
  insertMembershipRow,
  insertPrincipalRow,
  insertServiceWorker,
  insertUserWithRole,
  itemDelete,
  itemInsert,
  itemReplace,
  outboxEvent,
  readOutboxRow,
  readRevision,
  revokeMembershipRow,
  writeInput,
} from "./helpers/fixtures.js";
import type { IdentityFixture } from "./helpers/fixtures.js";

let fixture: StorageFixture | undefined;

beforeEach(async () => {
  fixture = await createStorageFixture();
});

afterEach(async () => {
  await fixture?.cleanup();
  fixture = undefined;
});

function active(): StorageFixture {
  if (fixture === undefined) {
    throw new Error("Storage fixture is not initialized.");
  }
  return fixture;
}

function graphItem(
  id: string,
  parentId: string | null = null,
  dependencies: readonly string[] = [],
): JsonObject {
  return { id, title: id, parentId, dependencies };
}

async function countProjectRows(
  db: StorageFixture["db"],
  table: "entities" | "audit_events" | "idempotency_records" | "outbox_events",
  projectId: string,
): Promise<number> {
  const result = await db.query<{ count: number }>(
    `SELECT COUNT(*)::integer AS count FROM ${table} WHERE project_id = $1`,
    [projectId],
  );
  return result.rows[0]?.count ?? -1;
}

interface CodedError {
  readonly code: string;
  readonly message: string;
  readonly expectedRevision?: number;
  readonly actualRevision?: number;
}

async function expectErrorCode(
  promise: Promise<unknown>,
  code: string,
): Promise<CodedError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toHaveProperty("code", code);
    return error as CodedError;
  }
  throw new Error(`Expected error code ${code}.`);
}

async function bootstrap(
  identity: IdentityFixture,
  options: Parameters<typeof bootstrapInput>[1] = {},
): Promise<BootstrapResult> {
  return active().storage.bootstrapProject(bootstrapInput(identity, options));
}

async function insertAgentFor(
  identity: IdentityFixture,
): Promise<{
  readonly principal: Principal;
  readonly membershipId: string;
}> {
  const { db } = active();
  const agent = createPrincipal({
    id: "agent-1",
    kind: "agent",
    tenantId: identity.project.tenantId,
    displayName: "Agent One",
    authSubject: "oidc|agent-1",
    ownerPrincipalId: identity.principal.id,
    createdAt: CREATED,
  });
  const membership = grantMembership({
    id: "membership-agent-1",
    tenantId: identity.project.tenantId,
    projectId: identity.project.id,
    principalId: agent.id,
    role: "agent",
    createdAt: CREATED,
  });
  await insertPrincipalRow(db, agent);
  await insertMembershipRow(db, membership);
  return { principal: agent, membershipId: membership.id };
}

describe("bootstrapProject", () => {
  it("creates project, principal, membership, audit, idempotency and outbox atomically", async () => {
    const { storage, db } = active();
    const identity = createIdentity();

    const result = await bootstrap(identity, {
      outbox: [outboxEvent("outbox-1")],
    });

    expect(result.idempotentReplay).toBe(false);
    expect(result.revision).toBe(1);
    expect(result.outboxIds).toEqual(["outbox-1"]);
    expect(await countRows(db, "projects")).toBe(1);
    expect(await countRows(db, "principals")).toBe(1);
    expect(await countRows(db, "memberships")).toBe(1);
    expect(await countRows(db, "audit_events")).toBe(1);
    expect(await countRows(db, "idempotency_records")).toBe(1);
    expect(await countRows(db, "outbox_events")).toBe(1);

    const snapshot = await storage.getProject({
      projectId: identity.project.id,
      audit: identity.audit,
    });
    expect(snapshot.revision).toBe(1);
    expect(snapshot.project).toMatchObject({
      id: identity.project.id,
      tenantId: identity.project.tenantId,
      name: identity.project.name,
    });

    const audit = await storage.listAuditEvents({
      projectId: identity.project.id,
      audit: identity.audit,
    });
    expect(audit.items).toHaveLength(1);
    const event = audit.items[0];
    expect(event).toBeDefined();
    expect(event?.action).toBe("project.bootstrap");
    expect(event?.revision).toBe(1);
    expect(event?.actor).toEqual(identity.audit);
    expect(Object.keys(event?.actor ?? {})).toHaveLength(8);
    expect(event?.entityType).toBeNull();
    expect(event?.entityId).toBeNull();

    const outbox = await storage.listOutboxEvents({
      projectId: identity.project.id,
      audit: identity.audit,
    });
    expect(outbox.items).toHaveLength(1);
    expect(outbox.items[0]).toMatchObject({
      id: "outbox-1",
      eventType: "project.bootstrap",
      status: "pending",
      attempts: 0,
      maxAttempts: 5,
      workerId: null,
      leaseExpiresAt: null,
    });

    const membership = await db.query<{ status: string; role: string }>(
      "SELECT status, role FROM memberships WHERE id = $1",
      [identity.membership.id],
    );
    expect(membership.rows[0]).toEqual({ status: "active", role: "owner" });
  });

  it("replays the same key/hash with new correlation ids and rejects different payloads or keys", async () => {
    const { db } = active();
    const identity = createIdentity();
    const first = await bootstrap(identity);
    const retryAudit = createAudit(identity.principal, {
      requestId: "request-retry",
      correlationId: "correlation-retry",
    });

    const replay = await bootstrap(identity, { audit: retryAudit });
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.auditEventId).toBe(first.auditEventId);
    expect(replay.auditSequence).toBe(first.auditSequence);
    expect(await countRows(db, "projects")).toBe(1);
    expect(await countRows(db, "audit_events")).toBe(1);
    expect(await countRows(db, "idempotency_records")).toBe(1);

    await expectErrorCode(
      bootstrap(identity, {
        audit: retryAudit,
        eventId: "different-bootstrap-event",
      }),
      "IDEMPOTENCY_CONFLICT",
    );
    await expectErrorCode(
      bootstrap(identity, {
        audit: retryAudit,
        idempotencyKey: "bootstrap-other-key",
        eventId: "other-bootstrap-event",
      }),
      "PROJECT_EXISTS",
    );
    expect(await countRows(db, "projects")).toBe(1);
    expect(await countRows(db, "audit_events")).toBe(1);
  });

  it("re-authorizes retries and rejects a revoked owner without replaying", async () => {
    const { db } = active();
    const identity = createIdentity();
    const first = await bootstrap(identity);
    await revokeMembershipRow(db, identity.membership, REVOKED_AT);

    await expectErrorCode(
      bootstrap(identity, {
        audit: createAudit(identity.principal, {
          requestId: "request-after-revoke",
        }),
      }),
      "AUTHORIZATION_DENIED",
    );
    expect(await countRows(db, "audit_events")).toBe(1);
    expect(await countRows(db, "idempotency_records")).toBe(1);
    expect(first.revision).toBe(1);
  });

  it("rejects principal identity conflicts from changed stable fields or a duplicate authSubject", async () => {
    const { storage, db } = active();
    const identity = createIdentity();
    await bootstrap(identity);

    const second = createIdentity({ suffix: "two", tenantId: "tenant-one" });
    const conflictingPrincipal = createPrincipal({
      id: identity.principal.id,
      kind: "user",
      tenantId: "tenant-one",
      displayName: "Conflicting owner",
      authSubject: "oidc|conflicting",
      createdAt: CREATED,
    });
    const conflictingMembership = grantMembership({
      id: "membership-two",
      tenantId: "tenant-one",
      projectId: second.project.id,
      principalId: conflictingPrincipal.id,
      role: "owner",
      createdAt: CREATED,
    });

    await expectErrorCode(
      storage.bootstrapProject({
        project: second.project,
        principal: conflictingPrincipal,
        membership: conflictingMembership,
        audit: createAudit(conflictingPrincipal),
        idempotencyKey: "bootstrap-two",
        eventId: "bootstrap-two-event",
        occurredAt: OCCURRED,
        auditDetails: null,
        outbox: [],
      }),
      "PRINCIPAL_CONFLICT",
    );
    expect(await countRows(db, "projects")).toBe(1);
    expect(await countRows(db, "principals")).toBe(1);

    const third = createIdentity({ suffix: "three", tenantId: "tenant-one" });
    const duplicateSubjectPrincipal = createPrincipal({
      id: "user-three",
      kind: "user",
      tenantId: "tenant-one",
      displayName: "Duplicate subject",
      authSubject: identity.principal.authSubject,
      createdAt: CREATED,
    });
    const duplicateMembership = grantMembership({
      id: "membership-three",
      tenantId: "tenant-one",
      projectId: third.project.id,
      principalId: duplicateSubjectPrincipal.id,
      role: "owner",
      createdAt: CREATED,
    });

    await expectErrorCode(
      storage.bootstrapProject({
        project: third.project,
        principal: duplicateSubjectPrincipal,
        membership: duplicateMembership,
        audit: createAudit(duplicateSubjectPrincipal),
        idempotencyKey: "bootstrap-duplicate-subject",
        eventId: "bootstrap-duplicate-subject-event",
        occurredAt: OCCURRED,
        auditDetails: null,
        outbox: [],
      }),
      "PRINCIPAL_CONFLICT",
    );
    expect(await countRows(db, "projects")).toBe(1);
    expect(await countRows(db, "principals")).toBe(1);
  });
});

describe("write atomicity and entity changes", () => {
  it("commits business, audit, idempotency, outbox and revision together", async () => {
    const { storage, db } = active();
    const identity = createIdentity();
    await bootstrap(identity);

    const result = await storage.write(
      writeInput(identity, {
        expectedRevision: 1,
        idempotencyKey: "write-1",
        eventId: "event-1",
        changes: [itemInsert("item-1", { title: "First item" })],
        auditEntityType: "item",
        auditEntityId: "item-1",
        outbox: [outboxEvent("outbox-2")],
      }),
    );

    expect(result.idempotentReplay).toBe(false);
    expect(result.previousRevision).toBe(1);
    expect(result.newRevision).toBe(2);
    expect(result.changes).toEqual([
      { entityType: "item", entityId: "item-1", operation: "insert" },
    ]);
    expect(result.outboxIds).toEqual(["outbox-2"]);
    expect(await countRows(db, "entities")).toBe(1);
    expect(await countRows(db, "audit_events")).toBe(2);
    expect(await countRows(db, "idempotency_records")).toBe(2);
    expect(await countRows(db, "outbox_events")).toBe(1);
    expect(await readRevision(db, identity.project.id)).toBe(2);

    const entity = await storage.getEntity({
      projectId: identity.project.id,
      entityType: "item",
      entityId: "item-1",
      audit: identity.audit,
    });
    expect(entity.data).toMatchObject({ id: "item-1", title: "First item" });

    const audit = await storage.listAuditEvents({
      projectId: identity.project.id,
      audit: identity.audit,
    });
    expect(audit.items[0]).toMatchObject({
      action: "item.write",
      revision: 2,
      entityType: "item",
      entityId: "item-1",
    });
  });

  it("supports replace and delete while preserving revision order", async () => {
    const { storage } = active();
    const identity = createIdentity();
    await bootstrap(identity);

    const inserted = await storage.write(
      writeInput(identity, {
        expectedRevision: 1,
        idempotencyKey: "write-insert",
        eventId: "event-insert",
        changes: [itemInsert("item-1")],
      }),
    );
    const replaced = await storage.write(
      writeInput(identity, {
        expectedRevision: inserted.newRevision,
        idempotencyKey: "write-replace",
        eventId: "event-replace",
        commandType: "item.update",
        changes: [itemReplace("item-1", { title: "Renamed item" })],
      }),
    );
    expect(replaced.newRevision).toBe(3);
    expect(
      (
        await storage.getEntity({
          projectId: identity.project.id,
          entityType: "item",
          entityId: "item-1",
          audit: identity.audit,
        })
      ).data,
    ).toMatchObject({ id: "item-1", title: "Renamed item" });

    const deleted = await storage.write(
      writeInput(identity, {
        expectedRevision: replaced.newRevision,
        idempotencyKey: "write-delete",
        eventId: "event-delete",
        commandType: "item.delete",
        changes: [itemDelete("item-1")],
      }),
    );
    expect(deleted.newRevision).toBe(4);
    await expectErrorCode(
      storage.getEntity({
        projectId: identity.project.id,
        entityType: "item",
        entityId: "item-1",
        audit: identity.audit,
      }),
      "ENTITY_NOT_FOUND",
    );
    expect(
      await storage.listEntities({
        projectId: identity.project.id,
        audit: identity.audit,
      }),
    ).toMatchObject({ items: [], nextCursor: null });
  });

  it("rejects entity exists/not found and cross-tenant project updates without changing state", async () => {
    const { storage, db } = active();
    const identity = createIdentity();
    await bootstrap(identity);
    const firstWrite = await storage.write(
      writeInput(identity, {
        expectedRevision: 1,
        idempotencyKey: "write-seed",
        eventId: "event-seed",
        changes: [itemInsert("item-1")],
      }),
    );

    await expectErrorCode(
      storage.write(
        writeInput(identity, {
          expectedRevision: firstWrite.newRevision,
          idempotencyKey: "write-conflict",
          eventId: "event-conflict",
          changes: [itemInsert("item-1")],
        }),
      ),
      "ENTITY_EXISTS",
    );
    await expectErrorCode(
      storage.write(
        writeInput(identity, {
          expectedRevision: firstWrite.newRevision,
          idempotencyKey: "write-missing-replace",
          eventId: "event-missing-replace",
          changes: [itemReplace("missing-item")],
        }),
      ),
      "ENTITY_NOT_FOUND",
    );
    await expectErrorCode(
      storage.write(
        writeInput(identity, {
          expectedRevision: firstWrite.newRevision,
          idempotencyKey: "write-missing-delete",
          eventId: "event-missing-delete",
          changes: [itemDelete("missing-item")],
        }),
      ),
      "ENTITY_NOT_FOUND",
    );
    await expectErrorCode(
      storage.write(
        writeInput(identity, {
          expectedRevision: firstWrite.newRevision,
          idempotencyKey: "write-bad-data",
          eventId: "event-bad-data",
          changes: [
            itemInsert("item-2", { data: { id: "different-id" } }),
          ],
        }),
      ),
      "INVALID_WRITE",
    );
    await expectErrorCode(
      storage.write(
        writeInput(identity, {
          expectedRevision: firstWrite.newRevision,
          idempotencyKey: "write-cross-tenant",
          eventId: "event-cross-tenant",
          action: "project.update",
          commandType: "project.update",
          projectUpdate: {
            id: identity.project.id,
            tenantId: "tenant-other",
            name: "Cross tenant",
            updatedAt: OCCURRED,
          },
        }),
      ),
      "INVALID_WRITE",
    );

    expect(await readRevision(db, identity.project.id)).toBe(2);
    expect(await countRows(db, "entities")).toBe(1);
    expect(await countRows(db, "audit_events")).toBe(2);
    expect(await countRows(db, "idempotency_records")).toBe(2);
    expect(await countRows(db, "outbox_events")).toBe(0);
  });

  it("derives audit action and Outbox event type from the authorized action", async () => {
    const { storage, db } = active();
    const identity = createIdentity();
    await bootstrap(identity);
    const contributor = await insertUserWithRole(
      db,
      identity,
      "contributor",
      "contributor-label",
    );
    const maliciousOutbox = {
      id: "label-outbox",
      payload: { itemId: "label-item" },
      eventType: "release.publish",
    } as unknown as OutboxEventInput;
    const base = writeInput(identity, {
      expectedRevision: 1,
      idempotencyKey: "label-write",
      eventId: "label-event",
      audit: contributor.audit,
      changes: [itemInsert("label-item")],
      auditEntityType: "item",
      auditEntityId: "label-item",
      outbox: [maliciousOutbox],
    });
    const request = {
      ...base,
      auditAction: "project.policy.update",
    } as WriteRequest & { readonly auditAction: string };

    const result = await storage.write(request);
    expect(result.idempotentReplay).toBe(false);

    const audit = await storage.listAuditEvents({
      projectId: identity.project.id,
      audit: contributor.audit,
    });
    expect(audit.items[0]).toMatchObject({
      action: "item.write",
      entityType: "item",
      entityId: "label-item",
    });
    const outbox = await storage.listOutboxEvents({
      projectId: identity.project.id,
      audit: contributor.audit,
    });
    expect(outbox.items[0]?.eventType).toBe("item.write");
    const rawAudit = await db.query<{ action: string }>(
      "SELECT action FROM audit_events WHERE event_id = $1",
      ["label-event"],
    );
    expect(rawAudit.rows[0]?.action).toBe("item.write");
    const rawOutbox = await readOutboxRow(db, "label-outbox");
    expect(rawOutbox?.["event_type"]).toBe("item.write");

    await expectErrorCode(
      storage.write(
        writeInput(identity, {
          expectedRevision: result.newRevision,
          idempotencyKey: "label-mismatch",
          eventId: "label-mismatch-event",
          audit: contributor.audit,
          changes: [itemInsert("label-other")],
          auditEntityType: "item",
          auditEntityId: "different-item",
        }),
      ),
      "INVALID_WRITE",
    );
    expect(await readRevision(db, identity.project.id)).toBe(
      result.newRevision,
    );
  });

  itHeavy("rejects forged data timestamps and preserves created_at on replace", async () => {
    const { storage, db } = active();
    const identity = createIdentity();
    await bootstrap(identity);

    await expectErrorCode(
      storage.write(
        writeInput(identity, {
          expectedRevision: 1,
          idempotencyKey: "timestamp-forged-insert",
          eventId: "timestamp-forged-insert-event",
          changes: [
            itemInsert("timestamp-item", {
              data: {
                id: "timestamp-item",
                title: "Forged",
                createdAt: "2026-12-02T00:00:09.000Z",
                updatedAt: OCCURRED,
              },
            }),
          ],
        }),
      ),
      "INVALID_WRITE",
    );
    expect(await readRevision(db, identity.project.id)).toBe(1);
    expect(await countRows(db, "entities")).toBe(0);

    const inserted = await storage.write(
      writeInput(identity, {
        expectedRevision: 1,
        idempotencyKey: "timestamp-valid-insert",
        eventId: "timestamp-valid-insert-event",
        changes: [
          itemInsert("timestamp-item", {
            data: {
              id: "timestamp-item",
              title: "Valid",
              createdAt: OCCURRED,
              updatedAt: OCCURRED,
            },
          }),
        ],
      }),
    );
    expect(inserted.newRevision).toBe(2);

    await expectErrorCode(
      storage.write(
        writeInput(identity, {
          expectedRevision: 2,
          idempotencyKey: "timestamp-forged-replace",
          eventId: "timestamp-forged-replace-event",
          changes: [
            itemReplace("timestamp-item", {
              data: {
                id: "timestamp-item",
                title: "Forged replace",
                createdAt: CREATED,
                updatedAt: OCCURRED,
              },
            }),
          ],
        }),
      ),
      "INVALID_WRITE",
    );
    expect(await countRows(db, "entities")).toBe(1);
    expect(await readRevision(db, identity.project.id)).toBe(2);

    const replaced = await storage.write(
      writeInput(identity, {
        expectedRevision: 2,
        idempotencyKey: "timestamp-valid-replace",
        eventId: "timestamp-valid-replace-event",
        changes: [
          itemReplace("timestamp-item", {
            data: {
              id: "timestamp-item",
              title: "Valid replace",
              createdAt: OCCURRED,
              updatedAt: OCCURRED,
            },
          }),
        ],
      }),
    );
    expect(replaced.newRevision).toBe(3);
    const row = await db.query<Record<string, unknown>>(
      "SELECT created_at, updated_at FROM entities WHERE entity_id = $1",
      ["timestamp-item"],
    );
    expect(row.rows[0]).toMatchObject({
      created_at: OCCURRED,
      updated_at: OCCURRED,
    });
  });

  it("rolls back all four record classes and revision after a mid-transaction failure", async () => {
    const { storage, db } = active();
    const identity = createIdentity();
    await bootstrap(identity, { outbox: [outboxEvent("bootstrap-outbox")] });

    await expectErrorCode(
      storage.write(
        writeInput(identity, {
          expectedRevision: 1,
          idempotencyKey: "write-failing",
          eventId: "event-failing",
          changes: [itemInsert("item-1"), itemReplace("missing-item")],
          outbox: [outboxEvent("write-outbox")],
        }),
      ),
      "ENTITY_NOT_FOUND",
    );

    expect(await readRevision(db, identity.project.id)).toBe(1);
    expect(await countRows(db, "entities")).toBe(0);
    expect(await countRows(db, "audit_events")).toBe(1);
    expect(await countRows(db, "idempotency_records")).toBe(1);
    expect(await countRows(db, "outbox_events")).toBe(1);
    expect(await countRows(db, "projects")).toBe(1);

    const corrected = await storage.write(
      writeInput(identity, {
        expectedRevision: 1,
        idempotencyKey: "write-failing",
        eventId: "event-failing",
        changes: [itemInsert("item-1")],
      }),
    );
    expect(corrected.newRevision).toBe(2);
    expect(await countRows(db, "entities")).toBe(1);
  });
});

describe("item graph integrity", () => {
  it("accepts a legal parent chain and dependency DAG", async () => {
    const { storage, db } = active();
    const identity = createIdentity();
    await bootstrap(identity);

    const result = await storage.write(
      writeInput(identity, {
        expectedRevision: 1,
        idempotencyKey: "graph-legal",
        eventId: "graph-legal-event",
        changes: [
          itemInsert("graph-a", { data: graphItem("graph-a") }),
          itemInsert("graph-b", {
            data: graphItem("graph-b", "graph-a", ["graph-a"]),
          }),
          itemInsert("graph-c", {
            data: graphItem("graph-c", "graph-b", ["graph-a", "graph-b"]),
          }),
        ],
      }),
    );
    expect(result.newRevision).toBe(2);
    expect(await countRows(db, "entities")).toBe(3);
    expect(await countRows(db, "audit_events")).toBe(2);

    const deleted = await storage.write(
      writeInput(identity, {
        expectedRevision: 2,
        idempotencyKey: "graph-delete-leaf",
        eventId: "graph-delete-leaf-event",
        changes: [itemDelete("graph-c")],
      }),
    );
    expect(deleted.newRevision).toBe(3);
    expect(await countRows(db, "entities")).toBe(2);
  });

  it("rejects self, duplicate, dangling and cyclic references without changing state", async () => {
    const { storage, db } = active();
    const identity = createIdentity();
    await bootstrap(identity);
    const seed = await storage.write(
      writeInput(identity, {
        expectedRevision: 1,
        idempotencyKey: "graph-seed",
        eventId: "graph-seed-event",
        changes: [
          itemInsert("parent", { data: graphItem("parent") }),
          itemInsert("child", {
            data: graphItem("child", "parent", ["parent"]),
          }),
        ],
      }),
    );
    const baseline = {
      revision: seed.newRevision,
      entities: await countRows(db, "entities"),
      audit: await countRows(db, "audit_events"),
      idempotency: await countRows(db, "idempotency_records"),
      outbox: await countRows(db, "outbox_events"),
    };

    const failures: readonly (readonly ReturnType<typeof itemInsert>[])[] = [
      [itemInsert("self-parent", { data: graphItem("self-parent", "self-parent") })],
      [itemInsert("self-dep", { data: graphItem("self-dep", null, ["self-dep"]) })],
      [itemInsert("dangling-parent", { data: graphItem("dangling-parent", "missing") })],
      [itemInsert("dangling-dep", { data: graphItem("dangling-dep", null, ["missing"]) })],
      [itemInsert("duplicate-dep", { data: graphItem("duplicate-dep", null, ["parent", "parent"]) })],
      [
        itemInsert("parent-cycle-a", { data: graphItem("parent-cycle-a", "parent-cycle-b") }),
        itemInsert("parent-cycle-b", { data: graphItem("parent-cycle-b", "parent-cycle-a") }),
      ],
      [
        itemInsert("dep-cycle-a", { data: graphItem("dep-cycle-a", null, ["dep-cycle-b"]) }),
        itemInsert("dep-cycle-b", { data: graphItem("dep-cycle-b", null, ["dep-cycle-a"]) }),
      ],
      [itemDelete("parent")],
    ];

    let index = 0;
    for (const changes of failures) {
      await expectErrorCode(
        storage.write(
          writeInput(identity, {
            expectedRevision: baseline.revision,
            idempotencyKey: `graph-fail-${String(index)}`,
            eventId: `graph-fail-event-${String(index)}`,
            changes,
          }),
        ),
        "INVALID_WRITE",
      );
      index += 1;
    }

    const other = createIdentity({ suffix: "other" });
    await bootstrap(other, { outbox: [] });
    await storage.write(
      writeInput(other, {
        expectedRevision: 1,
        idempotencyKey: "graph-other-seed",
        eventId: "graph-other-seed-event",
        changes: [itemInsert("shared", { data: graphItem("shared") })],
      }),
    );
    await expectErrorCode(
      storage.write(
        writeInput(identity, {
          expectedRevision: baseline.revision,
          idempotencyKey: "graph-cross-project",
          eventId: "graph-cross-project-event",
          changes: [
            itemInsert("cross-project", {
              data: graphItem("cross-project", "shared", ["shared"]),
            }),
          ],
        }),
      ),
      "INVALID_WRITE",
    );

    expect(await readRevision(db, identity.project.id)).toBe(
      baseline.revision,
    );
    expect(await countProjectRows(db, "entities", identity.project.id)).toBe(
      baseline.entities,
    );
    expect(
      await countProjectRows(db, "audit_events", identity.project.id),
    ).toBe(baseline.audit);
    expect(
      await countProjectRows(
        db,
        "idempotency_records",
        identity.project.id,
      ),
    ).toBe(baseline.idempotency);
    expect(
      await countProjectRows(db, "outbox_events", identity.project.id),
    ).toBe(baseline.outbox);
  });
});
describe("idempotency and revision conflicts", () => {
  it("replays a committed write with new request correlation and rejects different payloads", async () => {
    const { storage, db } = active();
    const identity = createIdentity();
    await bootstrap(identity);
    const first = await storage.write(
      writeInput(identity, {
        expectedRevision: 1,
        idempotencyKey: "write-idem",
        eventId: "event-idem",
        changes: [itemInsert("item-1")],
        outbox: [outboxEvent("outbox-idem")],
      }),
    );
    expect(await countRows(db, "entities")).toBe(1);
    expect(await countRows(db, "audit_events")).toBe(2);

    const replayAudit = createAudit(identity.principal, {
      requestId: "request-replay",
      correlationId: "correlation-replay",
    });
    const replay = await storage.write(
      writeInput(identity, {
        expectedRevision: 1,
        idempotencyKey: "write-idem",
        eventId: "event-idem",
        audit: replayAudit,
        changes: [itemInsert("item-1")],
        outbox: [outboxEvent("outbox-idem")],
      }),
    );
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.newRevision).toBe(first.newRevision);
    expect(replay.auditEventId).toBe(first.auditEventId);
    expect(await countRows(db, "entities")).toBe(1);
    expect(await countRows(db, "audit_events")).toBe(2);
    expect(await countRows(db, "idempotency_records")).toBe(2);
    expect(await countRows(db, "outbox_events")).toBe(1);

    await expectErrorCode(
      storage.write(
        writeInput(identity, {
          expectedRevision: 1,
          idempotencyKey: "write-idem",
          eventId: "event-idem",
          changes: [itemInsert("item-2")],
        }),
      ),
      "IDEMPOTENCY_CONFLICT",
    );
    await expectErrorCode(
      storage.write(
        writeInput(identity, {
          expectedRevision: 1,
          idempotencyKey: "write-stale",
          eventId: "event-stale",
          changes: [itemInsert("item-2")],
        }),
      ),
      "REVISION_CONFLICT",
    );
    expect(await countRows(db, "entities")).toBe(1);
    expect(await countRows(db, "audit_events")).toBe(2);
  });

  it("serializes concurrent writes into one revision conflict and one idempotent replay", async () => {
    const { storage, db } = active();
    const identity = createIdentity();
    await bootstrap(identity);

    const first = storage.write(
      writeInput(identity, {
        expectedRevision: 1,
        idempotencyKey: "concurrent-a",
        eventId: "concurrent-event-a",
        changes: [itemInsert("item-a")],
      }),
    );
    const second = storage.write(
      writeInput(identity, {
        expectedRevision: 1,
        idempotencyKey: "concurrent-b",
        eventId: "concurrent-event-b",
        changes: [itemInsert("item-b")],
      }),
    );
    const results = await Promise.allSettled([first, second]);
    const fulfilled = results.filter(
      (result): result is PromiseFulfilledResult<WriteResult> =>
        result.status === "fulfilled",
    );
    const rejected = results.filter(
      (result): result is PromiseRejectedResult =>
        result.status === "rejected",
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const error = rejected[0]?.reason as StorageError;
    expect(error).toBeInstanceOf(StorageError);
    expect(error.code).toBe("REVISION_CONFLICT");
    expect(error.expectedRevision).toBe(1);
    expect(error.actualRevision).toBe(2);

    const request = () =>
      writeInput(identity, {
        expectedRevision: 2,
        idempotencyKey: "concurrent-same",
        eventId: "concurrent-same-event",
        changes: [itemInsert("item-same")],
        outbox: [outboxEvent("concurrent-same-outbox")],
      });
    const duplicate = await Promise.all([
      storage.write(request()),
      storage.write(request()),
    ]);
    expect(
      duplicate.filter((result) => result.idempotentReplay),
    ).toHaveLength(1);

    expect(await countRows(db, "entities")).toBe(2);
    expect(await countRows(db, "audit_events")).toBe(3);
    expect(await countRows(db, "idempotency_records")).toBe(3);
    expect(await countRows(db, "outbox_events")).toBe(1);
  });
});

describe("project updates and reads", () => {
  it("updates the project data under project.update and preserves id/tenant", async () => {
    const { storage, db } = active();
    const identity = createIdentity();
    await bootstrap(identity);

    const result = await storage.write(
      writeInput(identity, {
        expectedRevision: 1,
        idempotencyKey: "project-update",
        eventId: "project-update-event",
        action: "project.update",
        commandType: "project.update",
        projectUpdate: {
          id: identity.project.id,
          tenantId: identity.project.tenantId,
          name: "Renamed project",
          objective: "Updated objective",
          updatedAt: OCCURRED,
        },
        auditDetails: { changed: ["name", "objective"] },
      }),
    );
    expect(result.newRevision).toBe(2);
    const snapshot = await storage.getProject({
      projectId: identity.project.id,
      audit: identity.audit,
    });
    expect(snapshot.project).toMatchObject({
      id: identity.project.id,
      tenantId: identity.project.tenantId,
      name: "Renamed project",
      objective: "Updated objective",
    });
    expect(await countRows(db, "audit_events")).toBe(2);
  });

  it("uses one authorization denial for missing, cross-tenant and cross-project access", async () => {
    const { storage, db } = active();
    const first = createIdentity({ suffix: "one" });
    const second = createIdentity({ suffix: "two" });
    await bootstrap(first);

    await expectErrorCode(
      storage.getProject({
        projectId: "missing-project",
        audit: first.audit,
      }),
      "AUTHORIZATION_DENIED",
    );
    await expectErrorCode(
      storage.write({
        ...writeInput(first, {
          expectedRevision: 1,
          idempotencyKey: "missing-project-write",
          eventId: "missing-project-event",
          changes: [itemInsert("missing-project-item")],
        }),
        projectId: "missing-project",
      }),
      "AUTHORIZATION_DENIED",
    );
    expect(await countRows(db, "projects")).toBe(1);
    expect(await countRows(db, "entities")).toBe(0);

    await bootstrap(second);

    await expectErrorCode(
      storage.getProject({
        projectId: first.project.id,
        audit: second.audit,
      }),
      "AUTHORIZATION_DENIED",
    );
    await expectErrorCode(
      storage.getEntity({
        projectId: second.project.id,
        entityType: "item",
        entityId: "item-1",
        audit: first.audit,
      }),
      "AUTHORIZATION_DENIED",
    );
    await expectErrorCode(
      storage.write(
        writeInput(first, {
          expectedRevision: 1,
          idempotencyKey: "cross-tenant-write",
          eventId: "cross-tenant-event",
          audit: second.audit,
          changes: [itemInsert("item-cross")],
        }),
      ),
      "AUTHORIZATION_DENIED",
    );
    expect(await countRows(db, "projects")).toBe(2);
    expect(await countRows(db, "entities")).toBe(0);
  });

  it("reauthorizes revoked actors and revoked represented users on writes and replays", async () => {
    const { storage, db } = active();
    const identity = createIdentity();
    await bootstrap(identity);
    const { principal: agentPrincipal } = await insertAgentFor(identity);
    const represented: PrincipalReference = {
      id: identity.principal.id,
      kind: "user",
      tenantId: identity.project.tenantId,
    };
    const agentAudit = createAudit(agentPrincipal, {
      onBehalfOf: represented,
      requestId: "agent-request-1",
    });
    const successful = await storage.write(
      writeInput(identity, {
        expectedRevision: 1,
        idempotencyKey: "agent-write",
        eventId: "agent-event",
        audit: agentAudit,
        changes: [itemInsert("agent-item")],
      }),
    );
    expect(successful.newRevision).toBe(2);

    await revokeMembershipRow(db, identity.membership, REVOKED_AT);

    await expectErrorCode(
      storage.write(
        writeInput(identity, {
          expectedRevision: 2,
          idempotencyKey: "agent-write-2",
          eventId: "agent-event-2",
          audit: createAudit(agentPrincipal, {
            onBehalfOf: represented,
            requestId: "agent-request-2",
          }),
          changes: [itemInsert("agent-item-2")],
        }),
      ),
      "AUTHORIZATION_DENIED",
    );
    // The previously successful agent write must not replay after revocation.
    await expectErrorCode(
      storage.write(
        writeInput(identity, {
          expectedRevision: 1,
          idempotencyKey: "agent-write",
          eventId: "agent-event",
          audit: createAudit(agentPrincipal, {
            onBehalfOf: represented,
            requestId: "agent-request-replay",
          }),
          changes: [itemInsert("agent-item")],
        }),
      ),
      "AUTHORIZATION_DENIED",
    );
    await expectErrorCode(
      storage.getProject({
        projectId: identity.project.id,
        audit: identity.audit,
      }),
      "AUTHORIZATION_DENIED",
    );
    await expectErrorCode(
      storage.write(
        writeInput(identity, {
          expectedRevision: 2,
          idempotencyKey: "owner-write-after-revoke",
          eventId: "owner-event-after-revoke",
          changes: [itemInsert("owner-item")],
        }),
      ),
      "AUTHORIZATION_DENIED",
    );
    expect(await countRows(db, "entities")).toBe(1);
    expect(await countRows(db, "audit_events")).toBe(2);
  });

  it("stores only frozen AuditContext actor fields even if the caller adds extras", async () => {
    const { storage, db } = active();
    const identity = createIdentity();
    await bootstrap(identity);
    const pollutedAudit = {
      ...identity.audit,
      role: "owner",
      allowed: true,
      token: "must-not-be-stored",
    } as unknown as typeof identity.audit;

    await storage.write(
      writeInput(identity, {
        expectedRevision: 1,
        idempotencyKey: "polluted-audit",
        eventId: "polluted-audit-event",
        audit: pollutedAudit,
        changes: [itemInsert("item-1")],
      }),
    );
    const row = await db.query<{ actor: Record<string, unknown> }>(
      "SELECT actor FROM audit_events WHERE event_id = $1",
      ["polluted-audit-event"],
    );
    const actor = row.rows[0]?.actor;
    expect(actor).toBeDefined();
    expect(Object.keys(actor ?? {}).sort()).toEqual([
      "actorId",
      "actorKind",
      "authSubject",
      "clientId",
      "correlationId",
      "onBehalfOf",
      "requestId",
      "tenantId",
    ]);
    expect(actor).not.toHaveProperty("role");
    expect(actor).not.toHaveProperty("allowed");
    expect(actor).not.toHaveProperty("token");
    expect(JSON.stringify(actor)).not.toContain("must-not-be-stored");
  });
});

describe("bounded lists and audit append-only", () => {
  itHeavy("defaults to 50, caps at 100 and paginates entities with a stable cursor", async () => {
    const { storage } = active();
    const identity = createIdentity();
    await bootstrap(identity);
    await storage.write(
      writeInput(identity, {
        expectedRevision: 1,
        idempotencyKey: "list-write-1",
        eventId: "list-event-1",
        changes: [itemInsert("item-000")],
        outbox: [outboxEvent("list-outbox-1")],
      }),
    );
    await storage.write(
      writeInput(identity, {
        expectedRevision: 2,
        idempotencyKey: "list-write-2",
        eventId: "list-event-2",
        changes: [itemInsert("item-001")],
        outbox: [outboxEvent("list-outbox-2")],
      }),
    );
    await insertRawEntitiesWithProject(identity, 118, 2);

    const defaultPage = await storage.listEntities({
      projectId: identity.project.id,
      audit: identity.audit,
    });
    expect(defaultPage.items).toHaveLength(50);
    expect(defaultPage.items[0]?.entityId).toBe("item-000");
    expect(defaultPage.nextCursor).not.toBeNull();

    const secondPage = await storage.listEntities({
      projectId: identity.project.id,
      audit: identity.audit,
      ...(defaultPage.nextCursor === null
        ? {}
        : { cursor: defaultPage.nextCursor }),
    });
    expect(secondPage.items).toHaveLength(50);
    const thirdPage = await storage.listEntities({
      projectId: identity.project.id,
      audit: identity.audit,
      ...(secondPage.nextCursor === null
        ? {}
        : { cursor: secondPage.nextCursor }),
    });
    expect(thirdPage.items).toHaveLength(20);
    expect(thirdPage.nextCursor).toBeNull();

    const maxPage = await storage.listEntities({
      projectId: identity.project.id,
      audit: identity.audit,
      limit: 100,
    });
    expect(maxPage.items).toHaveLength(100);
    expect(maxPage.nextCursor).not.toBeNull();

    for (const limit of [0, -1, 101, 1.5]) {
      await expectErrorCode(
        storage.listEntities({
          projectId: identity.project.id,
          audit: identity.audit,
          limit,
        }),
        "INVALID_READ",
      );
    }
    await expectErrorCode(
      storage.listEntities({
        projectId: identity.project.id,
        audit: identity.audit,
        cursor: "not-a-cursor",
      }),
      "INVALID_READ",
    );

    const briefs = await storage.listEntities({
      projectId: identity.project.id,
      audit: identity.audit,
      entityType: "brief",
    });
    expect(briefs.items).toEqual([]);

    const auditPage = await storage.listAuditEvents({
      projectId: identity.project.id,
      audit: identity.audit,
      limit: 2,
    });
    expect(auditPage.items).toHaveLength(2);
    expect(auditPage.nextCursor).not.toBeNull();
    const auditRest: AuditEventList = await storage.listAuditEvents({
      projectId: identity.project.id,
      audit: identity.audit,
      limit: 2,
      ...(auditPage.nextCursor === null
        ? {}
        : { cursor: auditPage.nextCursor }),
    });
    expect(auditRest.items).toHaveLength(1);
    expect(auditRest.nextCursor).toBeNull();

    const outboxPage = await storage.listOutboxEvents({
      projectId: identity.project.id,
      audit: identity.audit,
      limit: 1,
    });
    expect(outboxPage.items).toHaveLength(1);
    expect(outboxPage.nextCursor).not.toBeNull();
    const outboxRest: OutboxEventList = await storage.listOutboxEvents({
      projectId: identity.project.id,
      audit: identity.audit,
      ...(outboxPage.nextCursor === null
        ? {}
        : { cursor: outboxPage.nextCursor }),
    });
    expect(outboxRest.items).toHaveLength(1);
    expect(outboxRest.nextCursor).toBeNull();
    const pendingOutbox = await storage.listOutboxEvents({
      projectId: identity.project.id,
      audit: identity.audit,
      status: "pending",
    });
    expect(pendingOutbox.items).toHaveLength(2);
    const failedOutbox = await storage.listOutboxEvents({
      projectId: identity.project.id,
      audit: identity.audit,
      status: "failed",
    });
    expect(failedOutbox.items).toEqual([]);
  });

  it("filters entity data fields and projects the summary view in SQL", async () => {
    const { storage } = active();
    const identity = createIdentity();
    await bootstrap(identity);

    const item = (id: string, data: JsonObject) => itemInsert(id, { data });
    await storage.write(
      writeInput(identity, {
        expectedRevision: 1,
        idempotencyKey: "summary-write-1",
        eventId: "summary-event-1",
        changes: [
          item("item-a", {
            id: "item-a",
            title: "Item A",
            status: "todo",
            milestoneId: "M1",
            originBriefId: "B1",
          }),
          item("item-b", {
            id: "item-b",
            title: "Item B",
            status: "done",
            milestoneId: "M1",
            originBriefId: "B1",
          }),
          item("item-c", {
            id: "item-c",
            title: "Item C",
            status: "todo",
            milestoneId: null,
            originBriefId: null,
          }),
          item("item-d", {
            id: "item-d",
            title: "Item D",
            status: "todo",
          }),
        ],
      }),
    );
    await storage.write(
      writeInput(identity, {
        expectedRevision: 2,
        idempotencyKey: "summary-write-2",
        eventId: "summary-event-2",
        action: "brief.write",
        commandType: "brief.write",
        changes: [
          {
            op: "insert",
            entityType: "brief",
            entityId: "brief-1",
            data: {
              id: "brief-1",
              title: "Brief One",
              status: "adopted",
              milestoneId: "M1",
              statement: "Long statement that summary must not return.",
              summary: "Long summary that summary must not return.",
              expectations: [],
            },
            createdAt: OCCURRED,
            updatedAt: OCCURRED,
          },
        ],
      }),
    );

    const todo = await storage.listEntities({
      projectId: identity.project.id,
      audit: identity.audit,
      entityType: "item",
      status: "todo",
    });
    expect(todo.items.map((record) => record.entityId)).toEqual([
      "item-a",
      "item-c",
      "item-d",
    ]);

    const byMilestone = await storage.listEntities({
      projectId: identity.project.id,
      audit: identity.audit,
      entityType: "item",
      milestoneId: "M1",
    });
    expect(byMilestone.items.map((record) => record.entityId)).toEqual([
      "item-a",
      "item-b",
    ]);

    const byOrigin = await storage.listEntities({
      projectId: identity.project.id,
      audit: identity.audit,
      originBriefId: "B1",
    });
    expect(byOrigin.items.map((record) => record.entityId)).toEqual([
      "item-a",
      "item-b",
    ]);

    const combined = await storage.listEntities({
      projectId: identity.project.id,
      audit: identity.audit,
      status: "todo",
      milestoneId: "M1",
    });
    expect(combined.items.map((record) => record.entityId)).toEqual([
      "item-a",
    ]);

    const summary = await storage.listEntities({
      projectId: identity.project.id,
      audit: identity.audit,
      entityType: "item",
      view: "summary",
      status: "todo",
    });
    const byId = new Map(
      summary.items.map((record) => [record.entityId, record]),
    );
    expect(byId.get("item-a")?.data).toEqual({
      id: "item-a",
      title: "Item A",
      status: "todo",
      milestoneId: "M1",
      originBriefId: "B1",
    });
    expect(byId.get("item-c")?.data).toEqual({
      id: "item-c",
      title: "Item C",
      status: "todo",
      milestoneId: null,
      originBriefId: null,
    });
    const itemD = byId.get("item-d");
    expect(itemD?.data).toEqual({
      id: "item-d",
      title: "Item D",
      status: "todo",
    });
    expect(itemD?.data).not.toHaveProperty("milestoneId");
    expect(itemD?.data).not.toHaveProperty("originBriefId");

    const fullBriefs = await storage.listEntities({
      projectId: identity.project.id,
      audit: identity.audit,
      entityType: "brief",
    });
    const fullBrief = fullBriefs.items[0];
    expect(fullBrief?.data["statement"]).toContain("Long statement");
    expect(fullBrief).toHaveProperty("createdBy");

    const summaryBriefs = await storage.listEntities({
      projectId: identity.project.id,
      audit: identity.audit,
      entityType: "brief",
      view: "summary",
    });
    const summaryBrief = summaryBriefs.items[0];
    expect(summaryBrief?.data).toEqual({
      id: "brief-1",
      title: "Brief One",
      status: "adopted",
      milestoneId: "M1",
    });
    expect(summaryBrief).not.toHaveProperty("statement");
    expect(summaryBrief).not.toHaveProperty("createdBy");

    for (const value of ["", " todo", "todo ", "a".repeat(201), "a\nb"]) {
      await expectErrorCode(
        storage.listEntities({
          projectId: identity.project.id,
          audit: identity.audit,
          status: value,
        }),
        "INVALID_READ",
      );
    }
    await expectErrorCode(
      storage.listEntities({
        projectId: identity.project.id,
        audit: identity.audit,
        // @ts-expect-error -- runtime guard for an untyped caller.
        view: "compact",
      }),
      "INVALID_READ",
    );
  });

  it("rejects audit UPDATE/DELETE and treats injected strings as data", async () => {
    const { storage, db } = active();
    const identity = createIdentity();
    await bootstrap(identity);

    await expect(
      db.query("UPDATE audit_events SET action = 'tampered'"),
    ).rejects.toThrow();
    await expect(
      db.query("DELETE FROM audit_events"),
    ).rejects.toThrow();
    await expect(
      db.query("TRUNCATE audit_events"),
    ).rejects.toThrow();
    expect(await countRows(db, "audit_events")).toBe(1);

    const injected = "Robert'); DROP TABLE projects; --";
    await storage.write(
      writeInput(identity, {
        expectedRevision: 1,
        idempotencyKey: "injection-write",
        eventId: "injection-event",
        changes: [itemInsert("item-injection", { title: injected })],
      }),
    );
    const entity = await storage.getEntity({
      projectId: identity.project.id,
      entityType: "item",
      entityId: "item-injection",
      audit: identity.audit,
    });
    expect(entity.data["title"]).toBe(injected);
    expect(await countRows(db, "projects")).toBe(1);

    await expectErrorCode(
      storage.getProject({
        projectId: "unknown' OR '1'='1",
        audit: identity.audit,
      }),
      "AUTHORIZATION_DENIED",
    );
    expect(await countRows(db, "projects")).toBe(1);
  });
});

async function insertRawEntitiesWithProject(
  identity: IdentityFixture,
  count: number,
  startIndex: number,
): Promise<void> {
  const { db } = active();
  for (let index = startIndex; index < startIndex + count; index += 1) {
    const entityId = `item-${String(index).padStart(3, "0")}`;
    await db.query(
      `INSERT INTO entities (
         project_id, entity_type, entity_id, data, created_at, updated_at
       ) VALUES ($1, $2, $3, $4::jsonb, $5, $6)`,
      [
        identity.project.id,
        "item",
        entityId,
        JSON.stringify({ id: entityId, title: entityId }),
        OCCURRED,
        OCCURRED,
      ],
    );
  }
}

describe("outbox lifecycle", () => {
  it("claims, completes idempotently, retries, fails and recovers expired leases", async () => {
    const { storage, db } = active();
    const identity = createIdentity();
    await bootstrap(identity, {
      outbox: [
        outboxEvent("outbox-complete", { maxAttempts: 2 }),
        outboxEvent("outbox-retry", { maxAttempts: 2 }),
      ],
    });
    const service = await insertServiceWorker(db, identity);
    const worker = { projectId: identity.project.id, audit: service.audit };

    const claimed = await storage.claimOutbox({
      ...worker,
      eventId: "audit-claim-1",
      workerId: "worker-1",
      now: OCCURRED,
      leaseSeconds: 60,
    });
    expect(claimed).toHaveLength(2);
    for (const event of claimed) {
      expect(event.status).toBe("in_progress");
      expect(event.attempts).toBe(1);
      expect(event.workerId).toBe("worker-1");
      expect(event.leaseExpiresAt).not.toBeNull();
    }
    expect(await countRows(db, "audit_events")).toBe(2);
    expect(await readRevision(db, identity.project.id)).toBe(1);

    const emptyClaimAudits = await countRows(db, "audit_events");
    expect(
      await storage.claimOutbox({
        ...worker,
        eventId: "audit-claim-empty",
        workerId: "worker-2",
        now: OCCURRED,
        leaseSeconds: 60,
      }),
    ).toEqual([]);
    expect(await countRows(db, "audit_events")).toBe(emptyClaimAudits);

    const completed = await storage.completeOutbox({
      ...worker,
      eventId: "audit-complete-1",
      id: "outbox-complete",
      workerId: "worker-1",
      completedAt: OCCURRED,
    });
    expect(completed.idempotentReplay).toBe(false);
    expect(completed.event.status).toBe("completed");
    expect(completed.event.leaseExpiresAt).toBeNull();
    const completedReplay = await storage.completeOutbox({
      ...worker,
      eventId: "audit-complete-replay",
      id: "outbox-complete",
      workerId: "worker-1",
      completedAt: OCCURRED,
    });
    expect(completedReplay.idempotentReplay).toBe(true);
    expect(await countRows(db, "audit_events")).toBe(3);
    await expectErrorCode(
      storage.completeOutbox({
        ...worker,
        eventId: "audit-complete-foreign",
        id: "outbox-complete",
        workerId: "worker-2",
        completedAt: OCCURRED,
      }),
      "OUTBOX_STATE_CONFLICT",
    );
    await expectErrorCode(
      storage.failOutbox({
        ...worker,
        eventId: "audit-fail-after-complete",
        id: "outbox-complete",
        workerId: "worker-1",
        failedAt: OCCURRED,
        errorSummary: "late failure",
      }),
      "OUTBOX_STATE_CONFLICT",
    );

    const failedOnce = await storage.failOutbox({
      ...worker,
      eventId: "audit-fail-1",
      id: "outbox-retry",
      workerId: "worker-1",
      failedAt: OCCURRED,
      errorSummary: "token=supersecret retry later",
      retryAt: LATER,
    });
    expect(failedOnce.event.status).toBe("pending");
    expect(failedOnce.event.attempts).toBe(1);
    expect(failedOnce.event.lastError).not.toContain("supersecret");
    expect(failedOnce.event.leaseExpiresAt).toBeNull();
    const auditAfterFail = await countRows(db, "audit_events");
    expect(auditAfterFail).toBe(4);

    const pendingReplay = await storage.failOutbox({
      ...worker,
      eventId: "audit-fail-replay",
      id: "outbox-retry",
      workerId: "worker-1",
      failedAt: OCCURRED,
      errorSummary: "token=supersecret retry later",
      retryAt: LATER,
    });
    expect(pendingReplay.idempotentReplay).toBe(true);
    expect(pendingReplay.event.status).toBe("pending");
    expect(await countRows(db, "audit_events")).toBe(auditAfterFail);
    await expectErrorCode(
      storage.failOutbox({
        ...worker,
        eventId: "audit-fail-different",
        id: "outbox-retry",
        workerId: "worker-1",
        failedAt: OCCURRED,
        errorSummary: "different failure",
        retryAt: LATER,
      }),
      "OUTBOX_STATE_CONFLICT",
    );
    expect(
      await storage.claimOutbox({
        ...worker,
        eventId: "audit-claim-too-early",
        workerId: "worker-1",
        now: OCCURRED,
        leaseSeconds: 60,
      }),
    ).toEqual([]);
    const reclaimed = await storage.claimOutbox({
      ...worker,
      eventId: "audit-claim-2",
      workerId: "worker-1",
      now: LATER,
      leaseSeconds: 60,
    });
    expect(reclaimed).toHaveLength(1);
    expect(reclaimed[0]).toMatchObject({
      id: "outbox-retry",
      attempts: 2,
      status: "in_progress",
    });
    const finalFailure = await storage.failOutbox({
      ...worker,
      eventId: "audit-fail-final",
      id: "outbox-retry",
      workerId: "worker-1",
      failedAt: LATER,
      errorSummary: "still failing",
    });
    expect(finalFailure.event.status).toBe("failed");
    expect(finalFailure.event.leaseExpiresAt).toBeNull();
    const finalReplay = await storage.failOutbox({
      ...worker,
      eventId: "audit-fail-final-replay",
      id: "outbox-retry",
      workerId: "worker-1",
      failedAt: LATER,
      errorSummary: "still failing",
    });
    expect(finalReplay.idempotentReplay).toBe(true);
    await expectErrorCode(
      storage.failOutbox({
        ...worker,
        eventId: "audit-fail-foreign",
        id: "outbox-retry",
        workerId: "worker-2",
        failedAt: LATER,
        errorSummary: "still failing",
      }),
      "OUTBOX_STATE_CONFLICT",
    );
    await expectErrorCode(
      storage.failOutbox({
        ...worker,
        eventId: "audit-fail-new-time",
        id: "outbox-retry",
        workerId: "worker-1",
        failedAt: "2026-12-03T00:00:01.000Z",
        errorSummary: "still failing",
      }),
      "OUTBOX_STATE_CONFLICT",
    );
    expect(
      await storage.claimOutbox({
        ...worker,
        eventId: "audit-claim-final-empty",
        workerId: "worker-1",
        now: "2026-12-04T00:00:00.000Z",
        leaseSeconds: 60,
      }),
    ).toEqual([]);

    // Add two more events: one to demonstrate lease expiry re-claim and one
    // whose expired lease with attempts==max must be recovered as failed.
    await storage.write(
      writeInput(identity, {
        expectedRevision: 1,
        idempotencyKey: "outbox-extra-write",
        eventId: "outbox-extra-event",
        outbox: [
          outboxEvent("outbox-lease", { maxAttempts: 3 }),
          outboxEvent("outbox-expired", { maxAttempts: 1 }),
        ],
      }),
    );
    const leaseNow = "2026-12-04T00:00:01.000Z";
    const firstLease = await storage.claimOutbox({
      ...worker,
      eventId: "audit-claim-lease-1",
      workerId: "worker-lease",
      now: leaseNow,
      leaseSeconds: 1,
    });
    expect(firstLease.map((event) => event.id).sort()).toEqual([
      "outbox-expired",
      "outbox-lease",
    ]);
    const secondLease = await storage.claimOutbox({
      ...worker,
      eventId: "audit-claim-lease-2",
      workerId: "worker-lease",
      now: "2026-12-04T00:00:03.000Z",
      leaseSeconds: 60,
    });
    expect(secondLease).toHaveLength(1);
    expect(secondLease[0]).toMatchObject({
      id: "outbox-lease",
      attempts: 2,
      status: "in_progress",
    });
    const expiredRow = await readOutboxRow(db, "outbox-expired");
    expect(expiredRow).toMatchObject({ status: "failed" });
    expect(expiredRow?.["lease_expires_at"]).toBeNull();
    const recoveryAudit = await db.query<{
      details: { recoveredFailedIds?: readonly string[] };
      revision: number;
    }>(
      `SELECT details, revision FROM audit_events
       WHERE action = 'outbox.claim'
       ORDER BY sequence DESC
       LIMIT 1`,
    );
    expect(recoveryAudit.rows[0]?.details.recoveredFailedIds).toEqual([
      "outbox-expired",
    ]);
    expect(recoveryAudit.rows[0]?.revision).toBe(2);

    const auditActions = await db.query<{ action: string }>(
      `SELECT action FROM audit_events
       WHERE action LIKE 'outbox.%'
       ORDER BY sequence ASC`,
    );
    expect(auditActions.rows.map((row) => row.action)).toEqual([
      "outbox.claim",
      "outbox.complete",
      "outbox.fail",
      "outbox.claim",
      "outbox.fail",
      "outbox.claim",
      "outbox.claim",
    ]);
    expect(await countRows(db, "audit_events")).toBe(9);
    expect(await readRevision(db, identity.project.id)).toBe(2);
  });

  itHeavy("rejects outbox state conflicts for pending or foreign-worker transitions", async () => {
    const { storage, db } = active();
    const identity = createIdentity();
    await bootstrap(identity, {
      outbox: [outboxEvent("outbox-state", { maxAttempts: 2 })],
    });
    const service = await insertServiceWorker(db, identity);
    const worker = { projectId: identity.project.id, audit: service.audit };

    await expectErrorCode(
      storage.completeOutbox({
        ...worker,
        eventId: "audit-state-complete-pending",
        id: "outbox-state",
        workerId: "worker-1",
        completedAt: OCCURRED,
      }),
      "OUTBOX_STATE_CONFLICT",
    );
    await storage.claimOutbox({
      ...worker,
      eventId: "audit-state-claim",
      workerId: "worker-1",
      now: OCCURRED,
      leaseSeconds: 60,
    });
    await expectErrorCode(
      storage.completeOutbox({
        ...worker,
        eventId: "audit-state-foreign",
        id: "outbox-state",
        workerId: "worker-2",
        completedAt: OCCURRED,
      }),
      "OUTBOX_STATE_CONFLICT",
    );
    await expectErrorCode(
      storage.completeOutbox({
        ...worker,
        eventId: "audit-state-unknown",
        id: "outbox-unknown",
        workerId: "worker-1",
        completedAt: OCCURRED,
      }),
      "OUTBOX_NOT_FOUND",
    );
  });

  it("requires a service worker and scopes claims/completions to one project", async () => {
    const { storage, db } = active();
    const first = createIdentity({ suffix: "one" });
    const second = createIdentity({ suffix: "two", tenantId: "tenant-one" });
    const third = createIdentity({ suffix: "three" });
    await bootstrap(first, { outbox: [outboxEvent("first-outbox")] });
    await bootstrap(second, { outbox: [outboxEvent("second-outbox")] });
    await bootstrap(third, { outbox: [outboxEvent("third-outbox")] });

    await expectErrorCode(
      storage.claimOutbox({
        projectId: first.project.id,
        audit: first.audit,
        eventId: "owner-claim",
        workerId: "worker-owner",
        now: OCCURRED,
      }),
      "AUTHORIZATION_DENIED",
    );
    const agent = await insertAgentFor(first);
    await expectErrorCode(
      storage.claimOutbox({
        projectId: first.project.id,
        audit: createAudit(agent.principal),
        eventId: "agent-claim",
        workerId: "worker-agent",
        now: OCCURRED,
      }),
      "AUTHORIZATION_DENIED",
    );
    const maintainer = await insertUserWithRole(
      db,
      first,
      "maintainer",
      "maintainer-worker",
    );
    await expectErrorCode(
      storage.claimOutbox({
        projectId: first.project.id,
        audit: maintainer.audit,
        eventId: "maintainer-claim",
        workerId: "worker-maintainer",
        now: OCCURRED,
      }),
      "AUTHORIZATION_DENIED",
    );

    const service = await insertServiceWorker(db, first);
    const claimedFirst = await storage.claimOutbox({
      projectId: first.project.id,
      audit: service.audit,
      eventId: "service-claim-first",
      workerId: "worker-service",
      now: OCCURRED,
    });
    expect(claimedFirst.map((event) => event.id)).toEqual(["first-outbox"]);

    await expectErrorCode(
      storage.claimOutbox({
        projectId: second.project.id,
        audit: service.audit,
        eventId: "service-claim-second",
        workerId: "worker-service",
        now: OCCURRED,
      }),
      "AUTHORIZATION_DENIED",
    );
    await expectErrorCode(
      storage.claimOutbox({
        projectId: third.project.id,
        audit: service.audit,
        eventId: "service-claim-third",
        workerId: "worker-service",
        now: OCCURRED,
      }),
      "AUTHORIZATION_DENIED",
    );
    await expectErrorCode(
      storage.completeOutbox({
        projectId: third.project.id,
        audit: service.audit,
        eventId: "service-complete-third",
        id: "third-outbox",
        workerId: "worker-service",
        completedAt: OCCURRED,
      }),
      "AUTHORIZATION_DENIED",
    );

    const serviceMembershipSecond = grantMembership({
      id: "membership-service-second",
      tenantId: second.project.tenantId,
      projectId: second.project.id,
      principalId: service.principal.id,
      role: "maintainer",
      createdAt: CREATED,
    });
    await insertMembershipRow(db, serviceMembershipSecond);
    const claimedSecond = await storage.claimOutbox({
      projectId: second.project.id,
      audit: service.audit,
      eventId: "service-claim-second-2",
      workerId: "worker-service",
      now: OCCURRED,
    });
    expect(claimedSecond.map((event) => event.id)).toEqual(["second-outbox"]);

    await expectErrorCode(
      storage.completeOutbox({
        projectId: first.project.id,
        audit: service.audit,
        eventId: "service-cross-complete",
        id: "second-outbox",
        workerId: "worker-service",
        completedAt: OCCURRED,
      }),
      "OUTBOX_NOT_FOUND",
    );
    const completedFirst = await storage.completeOutbox({
      projectId: first.project.id,
      audit: service.audit,
      eventId: "service-complete-first",
      id: "first-outbox",
      workerId: "worker-service",
      completedAt: OCCURRED,
    });
    expect(completedFirst.event.status).toBe("completed");

    const workerAudits = await db.query<{
      action: string;
      actor: Record<string, unknown>;
    }>(
      `SELECT action, actor FROM audit_events
       WHERE action LIKE 'outbox.%'
       ORDER BY sequence ASC`,
    );
    expect(workerAudits.rows.map((row) => row.action)).toEqual([
      "outbox.claim",
      "outbox.claim",
      "outbox.complete",
    ]);
    expect(workerAudits.rows[0]?.actor).toEqual(service.audit);
  });

  it("redacts Authorization headers from stored last_error and viewer reads", async () => {
    const { storage, db } = active();
    const identity = createIdentity();
    await bootstrap(identity, { outbox: [outboxEvent("secret-outbox")] });
    const service = await insertServiceWorker(db, identity);
    await storage.claimOutbox({
      projectId: identity.project.id,
      audit: service.audit,
      eventId: "secret-claim",
      workerId: "worker-secret",
      now: OCCURRED,
    });
    const failed = await storage.failOutbox({
      projectId: identity.project.id,
      audit: service.audit,
      eventId: "secret-fail",
      id: "secret-outbox",
      workerId: "worker-secret",
      failedAt: OCCURRED,
      errorSummary: "Authorization: Basic dXNlcjpwYXNzd29yZA==",
    });
    expect(failed.event.lastError).toBe("[REDACTED CREDENTIAL ERROR]");
    const raw = await readOutboxRow(db, "secret-outbox");
    expect(String(raw?.["last_error"])).not.toContain(
      "dXNlcjpwYXNzd29yZA==",
    );

    const viewer = await insertUserWithRole(
      db,
      identity,
      "viewer",
      "viewer-secret",
    );
    const list = await storage.listOutboxEvents({
      projectId: identity.project.id,
      audit: viewer.audit,
    });
    expect(list.items[0]?.lastError).toBe("[REDACTED CREDENTIAL ERROR]");
    const serialized = JSON.stringify(list);
    expect(serialized).not.toContain("dXNlcjpwYXNzd29yZA==");
    expect(serialized).not.toContain("Basic");
  });
});
describeHeavy("restart and secret handling", () => {
  async function switchToFileBackedFixture(): Promise<StorageFixture> {
    await fixture?.cleanup();
    fixture = await createStorageFixture({ fileBacked: true });
    return fixture;
  }

  it("keeps revision, entity, audit, idempotency and outbox state across close/reopen", async () => {
    const firstFixture = await switchToFileBackedFixture();
    const identity = createIdentity();
    await firstFixture.storage.bootstrapProject(
      bootstrapInput(identity, {
        outbox: [outboxEvent("restart-bootstrap-outbox")],
      }),
    );
    const write = writeInput(identity, {
      expectedRevision: 1,
      idempotencyKey: "restart-write",
      eventId: "restart-event",
      changes: [itemInsert("restart-item")],
      outbox: [outboxEvent("restart-outbox")],
    });
    const written = await firstFixture.storage.write(write);
    const countsBefore = {
      entities: await countRows(firstFixture.db, "entities"),
      audit: await countRows(firstFixture.db, "audit_events"),
      idempotency: await countRows(firstFixture.db, "idempotency_records"),
      outbox: await countRows(firstFixture.db, "outbox_events"),
    };
    await firstFixture.close();

    const reopened = await createStorageFixture({
      dataDir: firstFixture.dataDir,
    });
    fixture = reopened;
    expect(reopened.migrations.appliedVersions).toEqual([]);
    expect(reopened.migrations.currentVersion).toBe(11);
    expect(await readRevision(reopened.db, identity.project.id)).toBe(2);
    expect(await countRows(reopened.db, "entities")).toBe(countsBefore.entities);
    expect(await countRows(reopened.db, "audit_events")).toBe(countsBefore.audit);
    expect(await countRows(reopened.db, "idempotency_records")).toBe(
      countsBefore.idempotency,
    );
    expect(await countRows(reopened.db, "outbox_events")).toBe(
      countsBefore.outbox,
    );

    const entity = await reopened.storage.getEntity({
      projectId: identity.project.id,
      entityType: "item",
      entityId: "restart-item",
      audit: identity.audit,
    });
    expect(entity.data).toMatchObject({ id: "restart-item" });

    const replay = await reopened.storage.write(
      writeInput(identity, {
        expectedRevision: 1,
        idempotencyKey: "restart-write",
        eventId: "restart-event",
        audit: createAudit(identity.principal, {
          requestId: "restart-request-replay",
          correlationId: "restart-correlation-replay",
        }),
        changes: [itemInsert("restart-item")],
        outbox: [outboxEvent("restart-outbox")],
      }),
    );
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.newRevision).toBe(written.newRevision);
    expect(await countRows(reopened.db, "entities")).toBe(countsBefore.entities);
    expect(await countRows(reopened.db, "idempotency_records")).toBe(
      countsBefore.idempotency,
    );
  });

  it("recovers an uncompleted outbox lease after database reopen", async () => {
    const firstFixture = await switchToFileBackedFixture();
    const identity = createIdentity();
    await firstFixture.storage.bootstrapProject(
      bootstrapInput(identity, {
        outbox: [outboxEvent("crash-outbox", { maxAttempts: 3 })],
      }),
    );
    const claimed = await firstFixture.storage.claimOutbox({
      projectId: identity.project.id,
      audit: (
        await insertServiceWorker(firstFixture.db, identity)
      ).audit,
      eventId: "crash-claim-1",
      workerId: "worker-crash",
      now: OCCURRED,
      leaseSeconds: 1,
    });
    expect(claimed).toHaveLength(1);
    expect(claimed[0]).toMatchObject({
      id: "crash-outbox",
      attempts: 1,
      status: "in_progress",
      workerId: "worker-crash",
    });
    await firstFixture.close();

    const reopened = await createStorageFixture({
      dataDir: firstFixture.dataDir,
    });
    fixture = reopened;
    const recoveryService = await insertServiceWorker(
      reopened.db,
      identity,
      { suffix: "worker-recovery" },
    );
    const reclaimed = await reopened.storage.claimOutbox({
      projectId: identity.project.id,
      audit: recoveryService.audit,
      eventId: "crash-claim-2",
      workerId: "worker-recovery",
      now: "2026-12-02T00:00:03.000Z",
      leaseSeconds: 60,
    });
    expect(reclaimed).toHaveLength(1);
    expect(reclaimed[0]).toMatchObject({
      id: "crash-outbox",
      attempts: 2,
      status: "in_progress",
      workerId: "worker-recovery",
    });
    const completed = await reopened.storage.completeOutbox({
      projectId: identity.project.id,
      audit: recoveryService.audit,
      eventId: "crash-complete",
      id: "crash-outbox",
      workerId: "worker-recovery",
      completedAt: "2026-12-02T00:00:04.000Z",
    });
    expect(completed.event.status).toBe("completed");
    expect(completed.event.attempts).toBe(2);
  });

  it("rejects credential fields without leaking values or partial rows", async () => {
    const { storage, db } = active();
    const identity = createIdentity();
    await bootstrap(identity);

    const detailsError = await expectErrorCode(
      storage.write(
        writeInput(identity, {
          expectedRevision: 1,
          idempotencyKey: "secret-details",
          eventId: "secret-details-event",
          changes: [itemInsert("item-1")],
          auditDetails: { nested: { token: "top-secret-value" } },
        }),
      ),
      "INVALID_WRITE",
    );
    expect(detailsError.message).not.toContain("top-secret-value");
    expect(detailsError.message).not.toContain("token");
    expect(detailsError.message).not.toContain("nested");

    const outboxError = await expectErrorCode(
      storage.write(
        writeInput(identity, {
          expectedRevision: 1,
          idempotencyKey: "secret-outbox",
          eventId: "secret-outbox-event",
          changes: [itemInsert("item-1")],
          outbox: [
            outboxEvent("secret-outbox", {
              payload: { authorization: "Bearer top-secret-token" },
            }),
          ],
        }),
      ),
      "INVALID_WRITE",
    );
    expect(outboxError.message).not.toContain("top-secret-token");
    expect(outboxError.message).not.toContain("authorization");
    expect(outboxError.message).not.toContain("Bearer");

    await expectErrorCode(
      storage.bootstrapProject(
        bootstrapInput(createIdentity({ suffix: "secret" }), {
          auditDetails: { clientSecret: "bootstrap-secret-value" },
        }),
      ),
      "INVALID_WRITE",
    );

    expect(await readRevision(db, identity.project.id)).toBe(1);
    expect(await countRows(db, "entities")).toBe(0);
    expect(await countRows(db, "audit_events")).toBe(1);
    expect(await countRows(db, "idempotency_records")).toBe(1);
    expect(await countRows(db, "outbox_events")).toBe(0);
    expect(await countRows(db, "projects")).toBe(1);
  });
});
