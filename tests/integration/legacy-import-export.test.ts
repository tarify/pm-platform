import { createPrincipal, grantMembership } from "@pm-platform/core";
import type { AuditContext } from "@pm-platform/core";
import { LegacyImportExportStorage } from "@pm-platform/storage";
import type {
  JsonObject,
  LegacyActorMappingInput,
  LegacyImportReport,
  SqlQueryResult,
  SqlRunner,
  SqlTransaction,
} from "@pm-platform/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  StorageFixture,
  StorageFixtureOptions,
} from "./helpers/pglite-runner.js";
import { createStorageFixture } from "./helpers/pglite-runner.js";
import { itHeavy } from "./helpers/suite-scope.js";
import {
  CREATED,
  OCCURRED,
  bootstrapInput,
  countRows,
  createAudit,
  createIdentity,
  insertMembershipRow,
  insertPrincipalRow,
  insertUserWithRole,
  itemDelete,
  itemInsert,
  readRevision,
  revokeMembershipRow,
  writeInput,
} from "./helpers/fixtures.js";
import type { IdentityFixture } from "./helpers/fixtures.js";
import {
  LEGACY_SOURCE_PROJECT_ID,
  cloneLegacySnapshot,
  emptyLegacySnapshot,
  legacySnapshotV1,
  legacySnapshotV2,
  manyActorSnapshot,
  preparedLegacySnapshot,
  snapshotWithDeletableItem,
} from "./helpers/legacy-fixtures.js";
import type { LegacyFixtureObject } from "./helpers/legacy-fixtures.js";

let fixture: StorageFixture | undefined;
let legacy: LegacyImportExportStorage;
let identity: IdentityFixture;
let importSequence = 0;

const IMPORT_OCCURRED_PREFIX = "2026-12-02T03:00:";

async function setupLegacyFixture(
  options: StorageFixtureOptions = {},
): Promise<void> {
  fixture = await createStorageFixture(options);
  legacy = new LegacyImportExportStorage(fixture.runner);
  identity = createIdentity();
  await fixture.storage.bootstrapProject(bootstrapInput(identity));
  importSequence = 0;
}

beforeEach(async () => {
  await setupLegacyFixture();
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

function activeIdentity(): IdentityFixture {
  return identity;
}

function nextSequence(): number {
  importSequence += 1;
  return importSequence;
}

function occurredAtFor(sequence: number): string {
  return `${IMPORT_OCCURRED_PREFIX}${String(sequence).padStart(2, "0")}.000Z`;
}

interface ImportOptions {
  readonly key?: string;
  readonly eventId?: string;
  readonly occurredAt?: string;
  readonly audit?: AuditContext;
  readonly actorMappings?: readonly LegacyActorMappingInput[];
  readonly projectId?: string;
}

function importSnapshot(
  snapshot: unknown,
  expectedRevision: number,
  options: ImportOptions = {},
): Promise<LegacyImportReport> {
  const sequence = nextSequence();
  return legacy.importLegacySnapshot({
    projectId: options.projectId ?? activeIdentity().project.id,
    expectedRevision,
    idempotencyKey: options.key ?? `legacy-import-key-${String(sequence)}`,
    audit: options.audit ?? activeIdentity().audit,
    eventId:
      options.eventId ?? `legacy-import-event-${String(sequence)}`,
    occurredAt: options.occurredAt ?? occurredAtFor(sequence),
    snapshot: snapshot as string | JsonObject,
    ...(options.actorMappings === undefined
      ? {}
      : { actorMappings: options.actorMappings }),
  });
}

async function expectCode(
  promise: Promise<unknown>,
  code: string,
): Promise<{ readonly code: string; readonly message: string }> {
  try {
    await promise;
  } catch (error) {
    expect(error).toHaveProperty("code", code);
    return error as { readonly code: string; readonly message: string };
  }
  throw new Error(`Expected error code ${code}.`);
}

async function countTable(
  table:
    | "legacy_imports"
    | "legacy_events"
    | "entities"
    | "audit_events"
    | "idempotency_records"
    | "outbox_events",
  projectId?: string,
): Promise<number> {
  const sql =
    projectId === undefined
      ? `SELECT COUNT(*)::integer AS count FROM ${table}`
      : `SELECT COUNT(*)::integer AS count FROM ${table} WHERE project_id = $1`;
  const result = await active().db.query<{ count: number }>(
    sql,
    projectId === undefined ? [] : [projectId],
  );
  return result.rows[0]?.count ?? -1;
}

async function importCounts(projectId: string): Promise<{
  readonly revision: number | undefined;
  readonly entities: number;
  readonly legacyImports: number;
  readonly legacyEvents: number;
  readonly audit: number;
  readonly idempotency: number;
  readonly outbox: number;
}> {
  return {
    revision: await readRevision(active().db, projectId),
    entities: await countTable("entities", projectId),
    legacyImports: await countTable("legacy_imports", projectId),
    legacyEvents: await countTable("legacy_events", projectId),
    audit: await countTable("audit_events", projectId),
    idempotency: await countTable("idempotency_records", projectId),
    outbox: await countTable("outbox_events", projectId),
  };
}

interface AgentFixture {
  readonly principal: { readonly id: string };
  readonly membership: unknown;
  readonly audit: AuditContext;
}

async function insertAgent(
  projectId: string,
  tenantId: string,
  suffix: string,
): Promise<AgentFixture> {
  const principal = createPrincipal({
    id: `agent-${suffix}`,
    kind: "agent",
    tenantId,
    displayName: `Agent ${suffix}`,
    authSubject: `agent|${suffix}`,
    ownerPrincipalId: identity.principal.id,
    createdAt: CREATED,
  });
  const membership = grantMembership({
    id: `membership-agent-${suffix}`,
    tenantId,
    projectId,
    principalId: principal.id,
    role: "agent",
    createdAt: CREATED,
  });
  await insertPrincipalRow(active().db, principal);
  await insertMembershipRow(active().db, membership);
  return {
    principal,
    membership,
    audit: createAudit(principal, {
      requestId: `agent-request-${suffix}`,
      correlationId: `agent-correlation-${suffix}`,
    }),
  };
}

interface RecordedQuery {
  readonly text: string;
  readonly params: readonly unknown[];
}

function recordingStorage(): {
  readonly storage: LegacyImportExportStorage;
  readonly queries: RecordedQuery[];
} {
  const queries: RecordedQuery[] = [];
  const runner: SqlRunner = {
    transaction<T>(work: (tx: SqlTransaction) => Promise<T>): Promise<T> {
      return active().runner.transaction((inner) =>
        work({
          query(
            text: string,
            params: readonly unknown[] = [],
          ): Promise<SqlQueryResult> {
            queries.push({ text, params });
            return inner.query(text, params);
          },
        }),
      );
    },
  };
  return { storage: new LegacyImportExportStorage(runner), queries };
}

describe("importLegacySnapshot", () => {
  it("imports a complete v2 snapshot with entities, events, raw input and metadata atomically", async () => {
    const snapshotString = JSON.stringify(legacySnapshotV2());
    const report = await importSnapshot(snapshotString, 1);

    expect(report).toMatchObject({
      kind: "legacy.import",
      sourceProjectId: LEGACY_SOURCE_PROJECT_ID,
      sourceRevision: 7,
      targetProjectId: activeIdentity().project.id,
      centralRevision: 2,
      entityCounts: {
        brief: 1,
        item: 3,
        milestone: 1,
        release: 1,
        decision: 1,
      },
      legacyEventCount: 8,
      mappedActorCount: 0,
      unmappedActorCount: 2,
      importedByActorId: activeIdentity().principal.id,
      replay: false,
    });
    expect(report.importId).toMatch(/^legacy-import-/u);
    expect(report.sourceFingerprint).toMatch(/^[0-9a-f]{64}$/u);
    expect(report.warnings.join(" ")).toContain("decision");

    expect(await importCounts(activeIdentity().project.id)).toEqual({
      revision: 2,
      entities: 7,
      legacyImports: 1,
      legacyEvents: 8,
      audit: 2,
      idempotency: 2,
      outbox: 0,
    });

    const item = await active().storage.getEntity({
      projectId: activeIdentity().project.id,
      entityType: "item",
      entityId: "I-1",
      audit: activeIdentity().audit,
    });
    expect(item.createdAt).toBe("2026-01-01T00:00:00.000Z");
    expect(item.updatedAt).toBe("2026-01-03T00:00:00.000Z");
    expect(item.data).toMatchObject({
      id: "I-1",
      title: "Imported done item",
      status: "done",
      branch: "main",
      dependencies: [],
      milestoneId: "M-1",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-03T00:00:00.000Z",
    });
    expect(item.data["completion"]).toEqual({
      resolution: "completed",
      evidenceRefs: ["evidence-1"],
      duplicateOf: null,
      closedAt: "2026-01-03T00:00:00.000Z",
    });
    const metadata = item.data["legacyMetadata"] as Record<string, unknown>;
    expect(metadata).toMatchObject({
      importId: report.importId,
      sourceProjectId: LEGACY_SOURCE_PROJECT_ID,
      sourceRevision: 7,
      sourceSchemaVersion: 2,
      completionClosedBy: "Alice",
    });

    const brief = await active().storage.getEntity({
      projectId: activeIdentity().project.id,
      entityType: "brief",
      entityId: "B-1",
      audit: activeIdentity().audit,
    });
    const briefMetadata = brief.data["legacyMetadata"] as Record<
      string,
      unknown
    >;
    expect((briefMetadata["notes"] as unknown[]).length).toBe(1);
    expect(briefMetadata["source"]).toEqual({
      sessionId: "session-1",
      capturedBy: "Alice",
    });

    const events = await legacy.listLegacyEvents({
      projectId: activeIdentity().project.id,
      audit: activeIdentity().audit,
      limit: 100,
    });
    expect(events.items).toHaveLength(8);
    expect(events.items.map((event) => event.legacySeq)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ]);
    const aliceEvents = events.items.filter(
      (event) => event.legacyActor === "Alice",
    );
    expect(new Set(aliceEvents.map((event) => event.legacyActorId)).size).toBe(
      1,
    );
    expect(aliceEvents[0]?.legacyActorId).toMatch(/^legacy:/u);
    expect(events.items[0]).toMatchObject({
      legacyEventId: "EV-1",
      legacyActor: "legacy-bot",
      actorKind: "legacy",
      mappedPrincipalId: null,
      action: "project.created",
      entityType: "project",
      entityId: LEGACY_SOURCE_PROJECT_ID,
      details: { source: "legacy" },
      occurredAt: "2026-01-01T00:00:00.000Z",
    });

    const stored = await legacy.getLegacyImport({
      projectId: activeIdentity().project.id,
      importId: report.importId,
      audit: activeIdentity().audit,
    });
    expect(stored.rawSnapshot).toBe(snapshotString);
    expect(stored.report.importId).toBe(report.importId);
    expect(stored.importedBy).toEqual(activeIdentity().audit);

    const audit = await active().storage.listAuditEvents({
      projectId: activeIdentity().project.id,
      audit: activeIdentity().audit,
      limit: 1,
    });
    expect(audit.items[0]).toMatchObject({
      action: "project.update",
      revision: 2,
      entityType: null,
      entityId: null,
      actor: activeIdentity().audit,
    });
    expect(audit.items[0]?.details).toMatchObject({
      commandType: "legacy.import",
      importId: report.importId,
      sourceFingerprint: report.sourceFingerprint,
      legacyEventCount: 8,
    });

    const project = await active().storage.getProject({
      projectId: activeIdentity().project.id,
      audit: activeIdentity().audit,
    });
    expect(project.revision).toBe(2);
    expect(project.project.id).toBe(activeIdentity().project.id);
    expect(project.project.name).toBe(activeIdentity().project.name);
  });

  it("normalises a provable v1 snapshot while preserving ids and timestamps", async () => {
    const snapshot = legacySnapshotV1();
    const report = await importSnapshot(snapshot, 1);

    expect(report.entityCounts.brief).toBe(0);
    expect(report.entityCounts.item).toBe(3);
    expect(report.legacyEventCount).toBe(7);
    expect(report.warnings.join(" ")).toContain("schemaVersion 1");

    const item = await active().storage.getEntity({
      projectId: activeIdentity().project.id,
      entityType: "item",
      entityId: "I-1",
      audit: activeIdentity().audit,
    });
    expect(item.data["branch"]).toBeNull();
    expect(item.data["completion"]).not.toHaveProperty("closedBy");
    expect(
      (item.data["legacyMetadata"] as Record<string, unknown>)[
        "completionClosedBy"
      ],
    ).toBe("Alice");
    expect(item.createdAt).toBe("2026-01-01T00:00:00.000Z");

    const milestone = await active().storage.getEntity({
      projectId: activeIdentity().project.id,
      entityType: "milestone",
      entityId: "M-1",
      audit: activeIdentity().audit,
    });
    expect(
      (milestone.data["legacyMetadata"] as Record<string, unknown>)["releaseId"],
    ).toBe("R-1");
    const release = await active().storage.getEntity({
      projectId: activeIdentity().project.id,
      entityType: "release",
      entityId: "R-1",
      audit: activeIdentity().audit,
    });
    expect(
      (release.data["legacyMetadata"] as Record<string, unknown>)["publishedAt"],
    ).toBe("2026-01-04T00:00:00.000Z");

    const decision = await active().storage.getEntity({
      projectId: activeIdentity().project.id,
      entityType: "decision",
      entityId: "D-1",
      audit: activeIdentity().audit,
    });
    expect(decision.data["createdAt"]).toBe("2026-01-03T00:00:00.000Z");
    expect(decision.data["updatedAt"]).toBe("2026-01-03T00:00:00.000Z");
    expect(
      (decision.data["legacyMetadata"] as Record<string, unknown>)["actor"],
    ).toBe("legacy-bot");
  });

  it("maps only existing same-tenant Principals and never creates Principals or Memberships", async () => {
    const alice = createPrincipal({
      id: "user-alice",
      kind: "user",
      tenantId: activeIdentity().project.tenantId,
      displayName: "Alice",
      authSubject: "oidc|alice",
      createdAt: OCCURRED,
    });
    await insertPrincipalRow(active().db, alice);
    expect(await countRows(active().db, "principals")).toBe(2);

    const report = await importSnapshot(legacySnapshotV2(), 1, {
      actorMappings: [{ legacyActor: "Alice", principalId: alice.id }],
    });
    expect(report.mappedActorCount).toBe(1);
    expect(report.unmappedActorCount).toBe(1);
    expect(report.actors).toContainEqual({
      legacyActor: "Alice",
      actorKind: "mapped",
      legacyActorId: alice.id,
      mappedPrincipalId: alice.id,
    });

    const events = await legacy.listLegacyEvents({
      projectId: activeIdentity().project.id,
      audit: activeIdentity().audit,
      limit: 100,
    });
    const aliceEvent = events.items.find(
      (event) => event.legacyActor === "Alice",
    );
    const botEvent = events.items.find(
      (event) => event.legacyActor === "legacy-bot",
    );
    expect(aliceEvent).toMatchObject({
      actorKind: "mapped",
      mappedPrincipalId: alice.id,
      legacyActorId: alice.id,
      legacyActor: "Alice",
    });
    expect(botEvent).toMatchObject({
      actorKind: "legacy",
      mappedPrincipalId: null,
      legacyActor: "legacy-bot",
    });
    expect(botEvent?.legacyActorId).toMatch(/^legacy:/u);

    expect(await countRows(active().db, "principals")).toBe(2);
    expect(await countRows(active().db, "memberships")).toBe(1);

    const before = await importCounts(activeIdentity().project.id);
    const missing = await expectCode(
      importSnapshot(
        emptyLegacySnapshot({ name: "Invalid actor mapping" }),
        2,
        {
          eventId: "invalid-mapping-event",
          key: "invalid-mapping-key",
          actorMappings: [
            { legacyActor: "Alice", principalId: "user-does-not-exist" },
          ],
        },
      ),
      "INVALID_WRITE",
    );
    expect(missing.message).not.toContain("user-does-not-exist");
    expect(await importCounts(activeIdentity().project.id)).toEqual(before);

    const otherTenant = createPrincipal({
      id: "user-other-tenant",
      kind: "user",
      tenantId: "tenant-other",
      displayName: "Other tenant",
      authSubject: "oidc|other-tenant",
      createdAt: OCCURRED,
    });
    await insertPrincipalRow(active().db, otherTenant);
    const wrongTenant = await expectCode(
      importSnapshot(
        emptyLegacySnapshot({ name: "Wrong tenant mapping" }),
        2,
        {
          eventId: "wrong-tenant-mapping-event",
          key: "wrong-tenant-mapping-key",
          actorMappings: [
            { legacyActor: "legacy-bot", principalId: otherTenant.id },
          ],
        },
      ),
      "INVALID_WRITE",
    );
    expect(wrongTenant.message).toContain("target tenant");
    expect(await importCounts(activeIdentity().project.id)).toEqual(before);
  });

  it("replays the same key and the same fingerprint under a different key", async () => {
    const snapshot = legacySnapshotV2();
    const first = await importSnapshot(snapshot, 1, {
      key: "replay-key",
      eventId: "replay-event",
      occurredAt: "2026-12-02T04:00:00.000Z",
    });
    const before = await importCounts(activeIdentity().project.id);
    expect(before.revision).toBe(2);

    const sameKey = await importSnapshot(snapshot, 1, {
      key: "replay-key",
      eventId: "replay-event",
      occurredAt: "2026-12-02T04:00:00.000Z",
      audit: createAudit(activeIdentity().principal, {
        requestId: "replay-request",
        correlationId: "replay-correlation",
      }),
    });
    expect(sameKey).toEqual({ ...first, replay: true });
    expect(await importCounts(activeIdentity().project.id)).toEqual(before);

    const differentKey = await importSnapshot(snapshot, 1);
    expect(differentKey).toEqual({ ...first, replay: true });
    const afterNaturalReplay = await importCounts(activeIdentity().project.id);
    expect(afterNaturalReplay).toEqual({
      ...before,
      idempotency: before.idempotency + 1,
    });
    expect(afterNaturalReplay.revision).toBe(2);

    const changed = cloneLegacySnapshot(snapshot);
    changed["name"] = "Changed snapshot";
    await expectCode(
      importSnapshot(changed, 2, {
        key: "replay-key",
        eventId: "replay-event",
        occurredAt: "2026-12-02T04:00:00.000Z",
      }),
      "IDEMPOTENCY_CONFLICT",
    );
    expect(await importCounts(activeIdentity().project.id)).toEqual(
      afterNaturalReplay,
    );

    await expectCode(
      importSnapshot(
        emptyLegacySnapshot({ name: "Revision conflict" }),
        9,
      ),
      "REVISION_CONFLICT",
    );
    expect(await importCounts(activeIdentity().project.id)).toEqual(
      afterNaturalReplay,
    );
  });

  itHeavy("replays after a restart of the PGlite file database", async () => {
    await fixture?.cleanup();
    await setupLegacyFixture({ fileBacked: true });
    const snapshot = legacySnapshotV2();
    const first = await importSnapshot(snapshot, 1);
    expect(first.replay).toBe(false);

    const dataDir = active().dataDir;
    await active().close();
    const reopened = await createStorageFixture({ dataDir });
    fixture = reopened;
    legacy = new LegacyImportExportStorage(reopened.runner);
    const migration = await legacy.migrate();
    expect(migration.currentVersion).toBe(11);

    const replay = await importSnapshot(snapshot, 1, {
      key: "restart-key",
      eventId: "restart-event",
      occurredAt: "2026-12-02T05:00:00.000Z",
    });
    expect(replay).toEqual({ ...first, replay: true });
    expect(await readRevision(reopened.db, activeIdentity().project.id)).toBe(2);
    expect(
      await countTable("legacy_imports", activeIdentity().project.id),
    ).toBe(1);
    expect(
      await countTable("legacy_events", activeIdentity().project.id),
    ).toBe(8);
  });

  it("fails atomically on entity, revision and audit id conflicts", async () => {
    await active().storage.write(
      writeInput(activeIdentity(), {
        expectedRevision: 1,
        idempotencyKey: "seed-item-key",
        eventId: "seed-item-event",
        changes: [itemInsert("I-1")],
      }),
    );
    const seeded = await importCounts(activeIdentity().project.id);
    expect(seeded).toEqual({
      revision: 2,
      entities: 1,
      legacyImports: 0,
      legacyEvents: 0,
      audit: 2,
      idempotency: 2,
      outbox: 0,
    });

    await expectCode(
      importSnapshot(legacySnapshotV2(), 2),
      "ENTITY_EXISTS",
    );
    expect(await importCounts(activeIdentity().project.id)).toEqual(seeded);

    await expectCode(
      importSnapshot(
        emptyLegacySnapshot({ name: "Revision mismatch" }),
        7,
      ),
      "REVISION_CONFLICT",
    );
    expect(await importCounts(activeIdentity().project.id)).toEqual(seeded);

    const auditError = await expectCode(
      importSnapshot(emptyLegacySnapshot({ name: "Audit collision" }), 2, {
        eventId: "bootstrap-event-project-one",
      }),
      "AUDIT_EVENT_EXISTS",
    );
    expect(auditError.message).not.toContain("bootstrap-event-project-one");
    expect(await importCounts(activeIdentity().project.id)).toEqual(seeded);
  });

  it("rejects conflicting or corrupt legacy snapshots without partial writes", async () => {
    const first = await importSnapshot(legacySnapshotV2(), 1);
    expect(first.replay).toBe(false);
    const before = await importCounts(activeIdentity().project.id);

    const second = emptyLegacySnapshot({
      name: "Second legacy source",
      revision: 1,
      events: [
        {
          id: "SECOND-EV-1",
          seq: 1,
          at: "2026-01-01T00:00:00.000Z",
          actor: "legacy-bot",
          action: "project.created",
          entityType: "project",
          entityId: LEGACY_SOURCE_PROJECT_ID,
          details: {},
        },
      ],
    });
    await expectCode(importSnapshot(second, 2), "INVALID_WRITE");
    expect(await importCounts(activeIdentity().project.id)).toEqual(before);

    const duplicateSeq = cloneLegacySnapshot(legacySnapshotV2());
    const duplicateEvents = duplicateSeq["events"] as LegacyFixtureObject[];
    duplicateEvents[1]!["seq"] = 1;
    await expectCode(
      importSnapshot(duplicateSeq, 2, { key: "invalid-seq-key" }),
      "INVALID_WRITE",
    );

    const dangling = cloneLegacySnapshot(legacySnapshotV2());
    (dangling["events"] as LegacyFixtureObject[])[0]!["entityId"] = "missing";
    await expectCode(
      importSnapshot(dangling, 2, { key: "dangling-key" }),
      "INVALID_WRITE",
    );

    const sensitive = cloneLegacySnapshot(legacySnapshotV2());
    (sensitive["events"] as LegacyFixtureObject[])[0]!["details"] = {
      apiToken: "do-not-echo-this-value",
    };
    const sensitiveError = await expectCode(
      importSnapshot(sensitive, 2, { key: "sensitive-key" }),
      "INVALID_WRITE",
    );
    expect(sensitiveError.message).not.toContain("do-not-echo-this-value");
    expect(sensitiveError.message).not.toContain("apiToken");

    const prototype = cloneLegacySnapshot(legacySnapshotV2());
    (prototype["events"] as LegacyFixtureObject[])[0]!["details"] =
      JSON.parse('{"__proto__":{"polluted":true}}') as unknown;
    await expectCode(
      importSnapshot(prototype, 2, { key: "prototype-key" }),
      "INVALID_WRITE",
    );

    expect(await importCounts(activeIdentity().project.id)).toEqual(before);
  });

  itHeavy("rejects more distinct event actors than the bounded actor report with zero writes", async () => {
    const before = await importCounts(activeIdentity().project.id);
    const error = await expectCode(
      importSnapshot(manyActorSnapshot(201), 1, {
        key: "too-many-actors-key",
        eventId: "too-many-actors-event",
      }),
      "INVALID_WRITE",
    );
    expect(error.message).toContain("distinct actors");
    expect(await importCounts(activeIdentity().project.id)).toEqual(before);
    expect(await countTable("legacy_imports")).toBe(0);
    expect(await countTable("legacy_events")).toBe(0);
  });

  it("round-trips central mapped Principal ids and keeps the source metadata out of the target project", async () => {
    const tenantId = activeIdentity().project.tenantId;
    const emailPrincipal = createPrincipal({
      id: "user@example.com",
      kind: "user",
      tenantId,
      displayName: "Email user",
      authSubject: "oidc|email-user",
      createdAt: CREATED,
    });
    const longPrincipalId = `user-${"b".repeat(150)}`;
    const longPrincipal = createPrincipal({
      id: longPrincipalId,
      kind: "user",
      tenantId,
      displayName: "Long id user",
      authSubject: "oidc|long-id-user",
      createdAt: CREATED,
    });
    await insertPrincipalRow(active().db, emailPrincipal);
    await insertPrincipalRow(active().db, longPrincipal);

    const key = "central-id-replay-key";
    const eventId = "central-id-replay-event";
    const occurredAt = "2026-12-02T04:30:00.000Z";
    const first = await importSnapshot(legacySnapshotV2(), 1, {
      key,
      eventId,
      occurredAt,
      actorMappings: [
        { legacyActor: "Alice", principalId: emailPrincipal.id },
        { legacyActor: "legacy-bot", principalId: longPrincipalId },
      ],
    });
    expect(first.actors).toContainEqual({
      legacyActor: "Alice",
      actorKind: "mapped",
      legacyActorId: emailPrincipal.id,
      mappedPrincipalId: emailPrincipal.id,
    });
    expect(first.actors).toContainEqual({
      legacyActor: "legacy-bot",
      actorKind: "mapped",
      legacyActorId: longPrincipalId,
      mappedPrincipalId: longPrincipalId,
    });
    expect(first.warnings.join(" ")).toContain("not applied to the target project");

    const replay = await importSnapshot(legacySnapshotV2(), 1, {
      key,
      eventId,
      occurredAt,
      actorMappings: [
        { legacyActor: "Alice", principalId: emailPrincipal.id },
        { legacyActor: "legacy-bot", principalId: longPrincipalId },
      ],
    });
    expect(replay).toEqual({ ...first, replay: true });

    const listed = await legacy.listLegacyImports({
      projectId: activeIdentity().project.id,
      audit: activeIdentity().audit,
    });
    expect(listed.items[0]?.report.actors).toContainEqual({
      legacyActor: "Alice",
      actorKind: "mapped",
      legacyActorId: emailPrincipal.id,
      mappedPrincipalId: emailPrincipal.id,
    });
    const stored = await legacy.getLegacyImport({
      projectId: activeIdentity().project.id,
      importId: first.importId,
      audit: activeIdentity().audit,
    });
    expect(stored.report.actors).toContainEqual({
      legacyActor: "legacy-bot",
      actorKind: "mapped",
      legacyActorId: longPrincipalId,
      mappedPrincipalId: longPrincipalId,
    });
    const events = await legacy.listLegacyEvents({
      projectId: activeIdentity().project.id,
      audit: activeIdentity().audit,
      limit: 100,
    });
    expect(
      events.items.find((event) => event.legacyActor === "Alice"),
    ).toMatchObject({
      actorKind: "mapped",
      mappedPrincipalId: emailPrincipal.id,
    });
    expect(
      events.items.find((event) => event.legacyActor === "legacy-bot"),
    ).toMatchObject({
      actorKind: "mapped",
      mappedPrincipalId: longPrincipalId,
    });

    const project = await active().storage.getProject({
      projectId: activeIdentity().project.id,
      audit: activeIdentity().audit,
    });
    expect(project.project.name).toBe(activeIdentity().project.name);
    expect(project.project.objective).toBe(activeIdentity().project.objective);
  });
});

describe("exportLegacySnapshot", () => {
  it("builds a deterministic read-only snapshot and re-imports it into another project without writing back", async () => {
    const imported = await importSnapshot(legacySnapshotV2(), 1);
    const before = await importCounts(activeIdentity().project.id);
    expect(before.revision).toBe(2);

    const exported = await legacy.exportLegacySnapshot({
      projectId: activeIdentity().project.id,
      audit: activeIdentity().audit,
      repositoryRoot: "D:/target/repository",
      exportedAt: "2026-12-02T06:00:00.000Z",
    });
    expect("schemaVersion" in exported).toBe(false);
    expect(exported.snapshot.schemaVersion).toBe(2);
    expect(exported.snapshot.id).toBe(activeIdentity().project.id);
    expect(exported.snapshot.revision).toBe(2);
    expect(exported.sourceCentralRevision).toBe(2);
    expect(exported.exportedAt).toBe("2026-12-02T06:00:00.000Z");
    expect(exported.fingerprint).toMatch(/^[0-9a-f]{64}$/u);
    expect(exported.snapshot.objective).toBe(activeIdentity().project.name);
    expect(exported.snapshot.policy).toEqual({
      overviewStrategy: "derive-before-write",
      enforceDependencies: false,
      requireBriefForItems: false,
    });
    expect(exported.warnings.join(" ")).toContain("policy");
    expect(exported.warnings.length).toBeLessThanOrEqual(20);

    expect(exported.snapshot.items).toHaveLength(3);
    expect(exported.snapshot.events).toHaveLength(10);
    expect(exported.snapshot.events.map((event) => event["seq"])).toEqual(
      Array.from({ length: 10 }, (_, index) => index + 1),
    );
    const legacyEvent = exported.snapshot.events.find(
      (event) => event["id"] === "EV-1",
    );
    expect(
      (legacyEvent?.["details"] as Record<string, unknown>)[
        "legacyImportSource"
      ],
    ).toMatchObject({
      kind: "legacy",
      legacySeq: 1,
      importId: imported.importId,
      legacyEntityId: LEGACY_SOURCE_PROJECT_ID,
    });
    expect(legacyEvent?.["entityId"]).toBe(activeIdentity().project.id);
    const centralEvent = exported.snapshot.events.find(
      (event) => event["id"] === "bootstrap-event-project-one",
    );
    expect(
      (centralEvent?.["details"] as Record<string, unknown>)[
        "centralAuditSource"
      ],
    ).toMatchObject({ kind: "central", sequence: 1, revision: 1 });
    const item = exported.snapshot.items.find(
      (entry) => entry["id"] === "I-1",
    ) as Record<string, unknown>;
    expect(
      (item["completion"] as Record<string, unknown>)["closedBy"],
    ).toBe("Alice");
    const brief = exported.snapshot.briefs.find(
      (entry) => entry["id"] === "B-1",
    ) as Record<string, unknown>;
    expect((brief["notes"] as unknown[]).length).toBe(1);
    expect(
      ((brief["expectations"] as Record<string, unknown>[])[0] ?? {})[
        "confirmedBy"
      ],
    ).toBe("Alice");

    expect(await importCounts(activeIdentity().project.id)).toEqual(before);

    const repeat = await legacy.exportLegacySnapshot({
      projectId: activeIdentity().project.id,
      audit: activeIdentity().audit,
      repositoryRoot: "D:/target/repository",
      exportedAt: "2026-12-02T06:00:00.000Z",
    });
    expect(repeat).toEqual(exported);

    const later = await legacy.exportLegacySnapshot({
      projectId: activeIdentity().project.id,
      audit: activeIdentity().audit,
      repositoryRoot: "D:/target/repository",
      exportedAt: "2026-12-02T06:30:00.000Z",
    });
    expect(later.fingerprint).toBe(exported.fingerprint);
    expect(later.snapshot).toEqual(exported.snapshot);
    expect(later.exportedAt).not.toBe(exported.exportedAt);
    expect(await importCounts(activeIdentity().project.id)).toEqual(before);

    const sourceBefore = await importCounts(activeIdentity().project.id);
    const second = createIdentity({
      suffix: "two",
      tenantId: activeIdentity().project.tenantId,
    });
    await active().storage.bootstrapProject(bootstrapInput(second));

    const crossProjectExport = await legacy.exportLegacySnapshot({
      projectId: activeIdentity().project.id,
      audit: activeIdentity().audit,
      repositoryRoot: "D:/target/repository",
      exportedAt: "2026-12-02T07:00:00.000Z",
    });
    const importedIntoSecond = await importSnapshot(
      crossProjectExport.snapshot,
      1,
      {
        projectId: second.project.id,
        audit: second.audit,
        key: "export-to-second-project",
        eventId: "export-to-second-project-event",
        occurredAt: "2026-12-02T07:30:00.000Z",
      },
    );
    expect(importedIntoSecond.targetProjectId).toBe(second.project.id);
    expect(importedIntoSecond.sourceProjectId).toBe(
      activeIdentity().project.id,
    );
    expect(importedIntoSecond.sourceRevision).toBe(2);
    expect(importedIntoSecond.legacyEventCount).toBe(10);
    expect(importedIntoSecond.entityCounts).toEqual({
      brief: 1,
      item: 3,
      milestone: 1,
      release: 1,
      decision: 1,
    });
    expect(await readRevision(active().db, second.project.id)).toBe(2);
    expect(await importCounts(activeIdentity().project.id)).toEqual(
      sourceBefore,
    );
  });
});

describe("legacy export after entity deletion", () => {
  it("rewrites central and legacy events for deleted entities and re-imports cleanly", async () => {
    await active().storage.write(
      writeInput(activeIdentity(), {
        expectedRevision: 1,
        idempotencyKey: "seed-temp-item-key",
        eventId: "seed-temp-item-event",
        changes: [itemInsert("I-TEMP")],
        auditEntityType: "item",
        auditEntityId: "I-TEMP",
      }),
    );
    await active().storage.write(
      writeInput(activeIdentity(), {
        expectedRevision: 2,
        idempotencyKey: "delete-temp-item-key",
        eventId: "delete-temp-item-event",
        changes: [itemDelete("I-TEMP")],
        auditEntityType: "item",
        auditEntityId: "I-TEMP",
      }),
    );
    await importSnapshot(snapshotWithDeletableItem(), 3, {
      key: "deletable-item-import",
      eventId: "deletable-item-import-event",
      occurredAt: "2026-12-02T10:00:00.000Z",
    });
    await active().storage.write(
      writeInput(activeIdentity(), {
        expectedRevision: 4,
        idempotencyKey: "delete-legacy-item-key",
        eventId: "delete-legacy-item-event",
        changes: [itemDelete("I-DEL")],
        auditEntityType: "item",
        auditEntityId: "I-DEL",
      }),
    );
    const sourceBefore = await importCounts(activeIdentity().project.id);

    const exported = await legacy.exportLegacySnapshot({
      projectId: activeIdentity().project.id,
      audit: activeIdentity().audit,
      repositoryRoot: "D:/target/after-delete",
      exportedAt: "2026-12-02T11:00:00.000Z",
    });
    expect(exported.warnings.join(" ")).toContain("no longer exist");
    const deletedEvents = exported.snapshot.events.filter(
      (event) =>
        (event["details"] as Record<string, unknown>)["deletedEntity"] !==
        undefined,
    );
    expect(deletedEvents.length).toBeGreaterThanOrEqual(2);
    for (const event of deletedEvents) {
      expect(event["entityType"]).toBe("project");
      expect(event["entityId"]).toBe(activeIdentity().project.id);
    }
    const legacyDeleted = deletedEvents.find(
      (event) =>
        (
          (event["details"] as Record<string, unknown>)[
            "legacyImportSource"
          ] as Record<string, unknown> | undefined
        )?.["legacyEventId"] === "EV-DEL-1",
    );
    expect(
      (legacyDeleted?.["details"] as Record<string, unknown>)["deletedEntity"],
    ).toEqual({ entityType: "item", entityId: "I-DEL" });

    const second = createIdentity({
      suffix: "after-delete",
      tenantId: activeIdentity().project.tenantId,
    });
    await active().storage.bootstrapProject(bootstrapInput(second));
    const imported = await importSnapshot(exported.snapshot, 1, {
      projectId: second.project.id,
      audit: second.audit,
      key: "reimport-after-delete",
      eventId: "reimport-after-delete-event",
      occurredAt: "2026-12-02T11:30:00.000Z",
    });
    expect(imported.replay).toBe(false);
    expect(imported.legacyEventCount).toBe(exported.snapshot.events.length);

    const importedEvents = await legacy.listLegacyEvents({
      projectId: second.project.id,
      audit: second.audit,
      limit: 100,
    });
    const reprojected = importedEvents.items.find(
      (event) =>
        (event.details as Record<string, unknown> | null)?.["deletedEntity"] !==
        undefined,
    );
    expect(reprojected).toMatchObject({
      entityType: "project",
      entityId: activeIdentity().project.id,
    });
    expect(
      (reprojected?.details as Record<string, unknown>)["deletedEntity"],
    ).toEqual({ entityType: "item", entityId: "I-DEL" });
    expect(await importCounts(activeIdentity().project.id)).toEqual(
      sourceBefore,
    );
  });

  itHeavy("refuses to export a central id that legacy schemaVersion 2 cannot represent", async () => {
    await active().storage.write(
      writeInput(activeIdentity(), {
        expectedRevision: 1,
        idempotencyKey: "bad-id-item-key",
        eventId: "bad-id-item-event",
        changes: [itemInsert("bad id")],
      }),
    );
    const error = await expectCode(
      legacy.exportLegacySnapshot({
        projectId: activeIdentity().project.id,
        audit: activeIdentity().audit,
        repositoryRoot: "D:/target/bad-id",
        exportedAt: "2026-12-02T12:00:00.000Z",
      }),
      "INVALID_READ",
    );
    expect(error.message).not.toContain("bad id");
  });

  itHeavy("self-checks invalid central timestamps into a safe INVALID_READ", async () => {
    const invalidTimeData: JsonObject = {
      id: "I-TIME",
      kind: "task",
      status: "done",
      priority: "low",
      title: "Invalid completion time",
      objective: null,
      parentId: null,
      dependencies: [],
      milestoneId: null,
      branch: null,
      acceptance: [],
      blocked: false,
      blockReason: null,
      completion: {
        resolution: "completed",
        evidenceRefs: ["evidence-1"],
        closedAt: "2026-02-30T00:00:00.000Z",
        duplicateOf: null,
      },
      createdAt: OCCURRED,
      updatedAt: OCCURRED,
    };
    await active().storage.write(
      writeInput(activeIdentity(), {
        expectedRevision: 1,
        idempotencyKey: "bad-time-item-key",
        eventId: "bad-time-item-event",
        changes: [
          itemInsert("I-TIME", {
            data: invalidTimeData,
            createdAt: OCCURRED,
            updatedAt: OCCURRED,
          }),
        ],
      }),
    );
    const error = await expectCode(
      legacy.exportLegacySnapshot({
        projectId: activeIdentity().project.id,
        audit: activeIdentity().audit,
        repositoryRoot: "D:/target/bad-time",
        exportedAt: "2026-12-02T12:10:00.000Z",
      }),
      "INVALID_READ",
    );
    expect(error.message).toContain("cannot be represented");
  });
});

describe("legacy import authorization gates", () => {
  it("requires release.publish for publishing snapshots but not for prepared snapshots", async () => {
    const maintainer = await insertUserWithRole(
      active().db,
      activeIdentity(),
      "maintainer",
      "legacy-maintainer",
    );
    const agent = await insertAgent(
      activeIdentity().project.id,
      activeIdentity().project.tenantId,
      "legacy",
    );
    const before = await importCounts(activeIdentity().project.id);

    await expectCode(
      importSnapshot(legacySnapshotV2(), 1, {
        audit: maintainer.audit,
        key: "maintainer-published",
        eventId: "maintainer-published-event",
      }),
      "AUTHORIZATION_DENIED",
    );
    await expectCode(
      importSnapshot(legacySnapshotV2(), 1, {
        audit: agent.audit,
        key: "agent-published",
        eventId: "agent-published-event",
      }),
      "AUTHORIZATION_DENIED",
    );
    expect(await importCounts(activeIdentity().project.id)).toEqual(before);
    expect(await countTable("legacy_imports")).toBe(0);
    expect(await countTable("legacy_events")).toBe(0);

    const prepared = await importSnapshot(preparedLegacySnapshot(), 1, {
      audit: maintainer.audit,
      key: "maintainer-prepared",
      eventId: "maintainer-prepared-event",
      occurredAt: "2026-12-02T09:00:00.000Z",
    });
    expect(prepared.replay).toBe(false);
    expect(await readRevision(active().db, activeIdentity().project.id)).toBe(2);
    expect(await countTable("legacy_imports")).toBe(1);

    const owned = await importSnapshot(legacySnapshotV2(), 2, {
      key: "owner-published",
      eventId: "owner-published-event",
      occurredAt: "2026-12-02T09:30:00.000Z",
    });
    expect(owned.replay).toBe(false);
    expect(owned.legacyEventCount).toBe(8);
  });
});

describe("legacy release partition drift", () => {
  function driftedDiscardedSnapshot(): LegacyFixtureObject {
    const snapshot = legacySnapshotV2();
    const milestone = (snapshot["milestones"] as LegacyFixtureObject[])[0]!;
    milestone["status"] = "open";
    milestone["releaseId"] = null;
    const release = (snapshot["releases"] as LegacyFixtureObject[])[0]!;
    release["status"] = "discarded";
    release["publishedAt"] = null;
    // M-1 still owns I-1 and I-2, but the discarded slice only kept I-1.
    release["includedItemIds"] = ["I-1"];
    release["excludedItems"] = [];
    return snapshot;
  }

  itHeavy("imports and exports a discarded slice whose milestone gained work", async () => {
    await importSnapshot(driftedDiscardedSnapshot(), 1, {
      key: "discarded-drift-import",
      eventId: "discarded-drift-import-event",
      occurredAt: "2026-12-02T04:00:00.000Z",
    });

    const exported = await legacy.exportLegacySnapshot({
      projectId: activeIdentity().project.id,
      audit: activeIdentity().audit,
      repositoryRoot: "D:/target/discarded-drift",
      exportedAt: "2026-12-02T04:30:00.000Z",
    });
    const release = (exported.snapshot["releases"] as LegacyFixtureObject[])[0]!;
    expect(release["status"]).toBe("discarded");
    expect(release["includedItemIds"]).toEqual(["I-1"]);
  });

  itHeavy("exports a discarded slice after its included item moved out of the milestone", async () => {
    const snapshot = driftedDiscardedSnapshot();
    const moved = (snapshot["items"] as LegacyFixtureObject[]).find(
      (item) => item["id"] === "I-1",
    )!;
    moved["milestoneId"] = null;
    await importSnapshot(snapshot, 1, {
      key: "discarded-moved-item-import",
      eventId: "discarded-moved-item-import-event",
      occurredAt: "2026-12-02T04:00:00.000Z",
    });

    const exported = await legacy.exportLegacySnapshot({
      projectId: activeIdentity().project.id,
      audit: activeIdentity().audit,
      repositoryRoot: "D:/target/discarded-moved-item",
      exportedAt: "2026-12-02T04:30:00.000Z",
    });
    const release = (exported.snapshot["releases"] as LegacyFixtureObject[])[0]!;
    expect(release["includedItemIds"]).toEqual(["I-1"]);
    const item = (exported.snapshot["items"] as LegacyFixtureObject[]).find(
      (entry) => entry["id"] === "I-1",
    )!;
    expect(item["milestoneId"]).toBeNull();
  });

  it("still refuses to export a published slice that no longer partitions its milestone", async () => {
    await importSnapshot(legacySnapshotV2(), 1, {
      key: "published-drift-import",
      eventId: "published-drift-import-event",
      occurredAt: "2026-12-02T04:00:00.000Z",
    });

    const lateItem: JsonObject = {
      id: "I-4",
      kind: "task",
      status: "done",
      priority: "medium",
      title: "Late done item",
      objective: null,
      parentId: null,
      dependencies: [],
      milestoneId: "M-1",
      branch: null,
      acceptance: [],
      blocked: false,
      blockReason: null,
      completion: {
        resolution: "completed",
        evidenceRefs: [],
        closedAt: OCCURRED,
        duplicateOf: null,
      },
      createdAt: OCCURRED,
      updatedAt: OCCURRED,
    };
    await active().storage.write(
      writeInput(activeIdentity(), {
        expectedRevision: 2,
        idempotencyKey: "published-drift-late-item",
        eventId: "published-drift-late-item-event",
        changes: [
          itemInsert("I-4", {
            data: lateItem,
            createdAt: OCCURRED,
            updatedAt: OCCURRED,
          }),
        ],
        auditEntityType: "item",
        auditEntityId: "I-4",
      }),
    );

    await expectCode(
      legacy.exportLegacySnapshot({
        projectId: activeIdentity().project.id,
        audit: activeIdentity().audit,
        repositoryRoot: "D:/target/published-drift",
        exportedAt: "2026-12-02T04:30:00.000Z",
      }),
      "INVALID_READ",
    );
  });

  itHeavy("still rejects a discarded slice with overlap or an unknown item", async () => {
    const overlap = driftedDiscardedSnapshot();
    (overlap["releases"] as LegacyFixtureObject[])[0]!["excludedItems"] = [
      { itemId: "I-1", reason: "duplicate" },
    ];
    await expectCode(
      importSnapshot(overlap, 1, {
        key: "discarded-overlap-import",
        eventId: "discarded-overlap-import-event",
        occurredAt: "2026-12-02T04:00:00.000Z",
      }),
      "INVALID_WRITE",
    );

    const unknown = driftedDiscardedSnapshot();
    (unknown["releases"] as LegacyFixtureObject[])[0]!["includedItemIds"] = [
      "I-404",
    ];
    await expectCode(
      importSnapshot(unknown, 1, {
        key: "discarded-unknown-import",
        eventId: "discarded-unknown-import-event",
        occurredAt: "2026-12-02T04:00:00.000Z",
      }),
      "INVALID_WRITE",
    );
  });
});

describe("legacy import time bounds", () => {
  it("rejects a backdated occurredAt and never regresses project updatedAt", async () => {
    const before = await importCounts(activeIdentity().project.id);
    const error = await expectCode(
      importSnapshot(emptyLegacySnapshot({ name: "Backdated" }), 1, {
        occurredAt: "2026-12-01T23:59:59.999Z",
        key: "backdated-key",
        eventId: "backdated-event",
      }),
      "INVALID_WRITE",
    );
    expect(error.message).toContain("occurredAt");
    expect(await importCounts(activeIdentity().project.id)).toEqual(before);

    await importSnapshot(emptyLegacySnapshot({ name: "Latest" }), 1, {
      occurredAt: "2026-12-02T10:00:00.000Z",
      key: "latest-key",
      eventId: "latest-event",
    });
    let project = await active().storage.getProject({
      projectId: activeIdentity().project.id,
      audit: activeIdentity().audit,
    });
    expect(project.project.updatedAt).toBe("2026-12-02T10:00:00.000Z");

    await importSnapshot(
      emptyLegacySnapshot({ name: "Earlier but valid" }),
      2,
      {
        occurredAt: "2026-12-02T05:00:00.000Z",
        key: "earlier-key",
        eventId: "earlier-event",
      },
    );
    project = await active().storage.getProject({
      projectId: activeIdentity().project.id,
      audit: activeIdentity().audit,
    });
    expect(project.project.updatedAt).toBe("2026-12-02T10:00:00.000Z");
    expect(await readRevision(active().db, activeIdentity().project.id)).toBe(3);
  });
});

describe("legacy natural replay key binding", () => {
  itHeavy("binds each new idempotency key to the existing report without extra writes", async () => {
    const snapshot = legacySnapshotV2();
    const first = await importSnapshot(snapshot, 1, {
      key: "key-a",
      eventId: "event-a",
      occurredAt: "2026-12-02T04:00:00.000Z",
    });
    const afterFirst = await importCounts(activeIdentity().project.id);
    expect(first.replay).toBe(false);
    expect(afterFirst.revision).toBe(2);
    expect(afterFirst.idempotency).toBe(2);

    const second = await importSnapshot(snapshot, 1, {
      key: "key-b",
      eventId: "event-b",
      occurredAt: "2026-12-02T04:10:00.000Z",
    });
    expect(second).toEqual({ ...first, replay: true });
    const afterSecond = await importCounts(activeIdentity().project.id);
    expect(afterSecond).toEqual({
      ...afterFirst,
      idempotency: afterFirst.idempotency + 1,
    });
    expect(afterSecond.revision).toBe(2);
    expect(afterSecond.entities).toBe(afterFirst.entities);
    expect(afterSecond.legacyEvents).toBe(afterFirst.legacyEvents);

    const retryB = await importSnapshot(snapshot, 1, {
      key: "key-b",
      eventId: "event-b",
      occurredAt: "2026-12-02T04:10:00.000Z",
    });
    expect(retryB).toEqual({ ...first, replay: true });
    expect(await importCounts(activeIdentity().project.id)).toEqual(
      afterSecond,
    );

    const retryA = await importSnapshot(snapshot, 1, {
      key: "key-a",
      eventId: "event-a",
      occurredAt: "2026-12-02T04:00:00.000Z",
    });
    expect(retryA).toEqual({ ...first, replay: true });

    await expectCode(
      importSnapshot(snapshot, 2, {
        key: "key-b",
        eventId: "event-b",
        occurredAt: "2026-12-02T04:10:00.000Z",
      }),
      "IDEMPOTENCY_CONFLICT",
    );
    expect(await importCounts(activeIdentity().project.id)).toEqual(
      afterSecond,
    );

    const third = await importSnapshot(snapshot, 1, {
      key: "key-c",
      eventId: "event-c",
      occurredAt: "2026-12-02T04:20:00.000Z",
    });
    expect(third).toEqual({ ...first, replay: true });
    expect(
      (await importCounts(activeIdentity().project.id)).idempotency,
    ).toBe(afterSecond.idempotency + 1);

    const stored = await active().db.query<Record<string, unknown>>(
      `SELECT response FROM idempotency_records
       WHERE project_id = $1 AND key = $2`,
      [activeIdentity().project.id, "key-b"],
    );
    expect(
      (stored.rows[0]?.["response"] as Record<string, unknown>)["replay"],
    ).toBe(false);
  });
});

describe("legacy object snapshot isolation", () => {
  itHeavy("persists an isolated deep copy when the caller mutates nested details late", async () => {
    const snapshot = legacySnapshotV2();
    const details = (snapshot["events"] as LegacyFixtureObject[])[0]![
      "details"
    ] as LegacyFixtureObject;
    details["nested"] = { value: "original" };
    const promise = legacy.importLegacySnapshot({
      projectId: activeIdentity().project.id,
      expectedRevision: 1,
      idempotencyKey: "toctou-key",
      audit: activeIdentity().audit,
      eventId: "toctou-event",
      occurredAt: "2026-12-02T10:30:00.000Z",
      snapshot: snapshot as unknown as JsonObject,
    });
    (details["nested"] as LegacyFixtureObject)["value"] = "mutated";
    details["apiToken"] = "late-secret";
    const report = await promise;
    expect(report.replay).toBe(false);

    const events = await legacy.listLegacyEvents({
      projectId: activeIdentity().project.id,
      audit: activeIdentity().audit,
      limit: 100,
    });
    const firstEvent = events.items.find(
      (event) => event.legacyEventId === "EV-1",
    );
    expect(firstEvent?.details).toMatchObject({
      source: "legacy",
      nested: { value: "original" },
    });
    expect(JSON.stringify(firstEvent?.details)).not.toContain("apiToken");
    expect(JSON.stringify(firstEvent?.details)).not.toContain("late-secret");

    const stored = await legacy.getLegacyImport({
      projectId: activeIdentity().project.id,
      importId: report.importId,
      audit: activeIdentity().audit,
    });
    expect(
      (
        (JSON.parse(stored.rawSnapshot) as LegacyFixtureObject)[
          "events"
        ] as LegacyFixtureObject[]
      )[0]!["details"],
    ).toEqual({ source: "legacy", nested: { value: "original" } });
  });
});

describe("legacy bounded SQL and tenant scope", () => {
  itHeavy("uses candidate-scoped conflict checks and limited export reads", async () => {
    const recorded = recordingStorage();
    const report = await recorded.storage.importLegacySnapshot({
      projectId: activeIdentity().project.id,
      expectedRevision: 1,
      idempotencyKey: "sql-shape-key",
      audit: activeIdentity().audit,
      eventId: "sql-shape-event",
      occurredAt: "2026-12-02T10:40:00.000Z",
      snapshot: legacySnapshotV2() as unknown as JsonObject,
    });
    expect(report.replay).toBe(false);

    const entityConflict = recorded.queries.find((query) =>
      query.text.includes("(entity_type, entity_id) IN ("),
    );
    expect(entityConflict).toBeDefined();
    expect(entityConflict?.text).toContain("project_id = $1");
    expect(
      recorded.queries.some(
        (query) =>
          query.text.trim() ===
          "SELECT entity_type, entity_id FROM entities WHERE project_id = $1",
      ),
    ).toBe(false);
    const eventConflict = recorded.queries.find((query) =>
      query.text.includes("FROM legacy_events"),
    );
    expect(eventConflict?.text).toContain("legacy_event_id IN (");
    expect(eventConflict?.text).toContain("legacy_seq IN (");
    expect(eventConflict?.text).toContain("LIMIT 1");

    const exportStart = recorded.queries.length;
    await recorded.storage.exportLegacySnapshot({
      projectId: activeIdentity().project.id,
      audit: activeIdentity().audit,
      repositoryRoot: "D:/target/sql-shape",
      exportedAt: "2026-12-02T10:50:00.000Z",
    });
    const exportQueries = recorded.queries.slice(exportStart);
    expect(exportQueries[0]?.text).toBe(
      "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
    );
    const entitySelect = exportQueries.find((query) =>
      query.text.includes("FROM entities"),
    );
    expect(entitySelect?.text).toContain("LIMIT $2");
    expect(entitySelect?.params).toEqual([
      activeIdentity().project.id,
      5_001,
    ]);
    const auditSelect = exportQueries.find((query) =>
      query.text.includes("FROM audit_events"),
    );
    expect(auditSelect?.text).toContain("LIMIT $2");
    expect(auditSelect?.params).toEqual([
      activeIdentity().project.id,
      10_001,
    ]);
    const legacySelect = exportQueries.find(
      (query) =>
        query.text.includes("FROM legacy_events") &&
        query.text.includes("ORDER BY legacy_seq ASC LIMIT $2"),
    );
    expect(legacySelect?.params).toEqual([
      activeIdentity().project.id,
      10_001,
    ]);
  });

  it("stores the target tenant on legacy events and enforces the composite Principal FK", async () => {
    const tenantId = activeIdentity().project.tenantId;
    const report = await importSnapshot(legacySnapshotV2(), 1, {
      key: "tenant-scope-key",
      eventId: "tenant-scope-event",
    });
    const rows = await active().db.query<{ tenant_id: string }>(
      `SELECT DISTINCT tenant_id FROM legacy_events WHERE project_id = $1`,
      [activeIdentity().project.id],
    );
    expect(rows.rows.map((row) => row.tenant_id)).toEqual([tenantId]);

    const otherTenantPrincipal = createPrincipal({
      id: "user-other-tenant-event",
      kind: "user",
      tenantId: "tenant-other",
      displayName: "Other tenant event actor",
      authSubject: "oidc|other-tenant-event",
      createdAt: CREATED,
    });
    await insertPrincipalRow(active().db, otherTenantPrincipal);
    await expect(
      active().db.query(
        `INSERT INTO legacy_events (
           project_id, tenant_id, import_id, legacy_event_id, legacy_seq,
           occurred_at, legacy_actor, legacy_actor_id, actor_kind,
           mapped_principal_id, action, entity_type, entity_id, details,
           imported_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'mapped', $9,
                   'item.created', 'project', $1, NULL, $6)`,
        [
          activeIdentity().project.id,
          tenantId,
          report.importId,
          "EV-CROSS-TENANT",
          999,
          OCCURRED,
          "legacy-bot",
          otherTenantPrincipal.id,
          otherTenantPrincipal.id,
        ],
      ),
    ).rejects.toThrow();
  });

  itHeavy("rejects an export above the entity limit read through a bounded query", async () => {
    await active().db.query(
      `INSERT INTO entities (
         project_id, entity_type, entity_id, data, created_at, updated_at
       )
       SELECT $1, 'item', 'seed-' || g, jsonb_build_object('id', 'seed-' || g),
              $2, $2
       FROM generate_series(1, 5001) AS g`,
      [activeIdentity().project.id, OCCURRED],
    );
    const error = await expectCode(
      legacy.exportLegacySnapshot({
        projectId: activeIdentity().project.id,
        audit: activeIdentity().audit,
        repositoryRoot: "D:/target/too-many-entities",
        exportedAt: "2026-12-02T13:00:00.000Z",
      }),
      "INVALID_READ",
    );
    expect(error.message).toContain("export entities");
  });

  itHeavy("self-checks the importer entity bound instead of returning an unimportable snapshot", async () => {
    await active().db.query(
      `INSERT INTO entities (
         project_id, entity_type, entity_id, data, created_at, updated_at
       )
       SELECT $1, 'item', 'valid-' || g,
              jsonb_build_object(
                'id', 'valid-' || g,
                'kind', 'task',
                'status', 'todo',
                'priority', 'low',
                'title', 'Seeded item',
                'objective', NULL::text,
                'parentId', NULL::text,
                'dependencies', '[]'::jsonb,
                'milestoneId', NULL::text,
                'branch', NULL::text,
                'acceptance', '[]'::jsonb,
                'blocked', false,
                'blockReason', NULL::text,
                'completion', NULL::jsonb,
                'createdAt', $2::text,
                'updatedAt', $2::text
              ),
              $2, $2
       FROM generate_series(1, 1001) AS g`,
      [activeIdentity().project.id, OCCURRED],
    );
    const error = await expectCode(
      legacy.exportLegacySnapshot({
        projectId: activeIdentity().project.id,
        audit: activeIdentity().audit,
        repositoryRoot: "D:/target/self-check",
        exportedAt: "2026-12-02T13:05:00.000Z",
      }),
      "INVALID_READ",
    );
    expect(error.message).toContain("cannot be represented");
  });

  itHeavy("rejects an export above the merged event limit read through bounded queries", async () => {
    await active().db.query(
      `INSERT INTO audit_events (
         event_id, project_id, revision, action, actor, entity_type, entity_id,
         details, occurred_at
       )
       SELECT 'bulk-audit-' || g, $1, 1, 'project.update', $2::jsonb, NULL,
              NULL, NULL, $3
       FROM generate_series(1, 10001) AS g`,
      [
        activeIdentity().project.id,
        JSON.stringify(activeIdentity().audit),
        OCCURRED,
      ],
    );
    const error = await expectCode(
      legacy.exportLegacySnapshot({
        projectId: activeIdentity().project.id,
        audit: activeIdentity().audit,
        repositoryRoot: "D:/target/too-many-events",
        exportedAt: "2026-12-02T13:10:00.000Z",
      }),
      "INVALID_READ",
    );
    expect(error.message).toContain("export events");
  });
});

describe("bounded legacy reads", () => {
  itHeavy("paginates imports with a stable cursor and bounded limits", async () => {
    const names = ["First", "Second", "Third"];
    for (const [index, name] of names.entries()) {
      await importSnapshot(
        emptyLegacySnapshot({ name, revision: index + 1 }),
        index + 1,
        { occurredAt: `2026-12-02T08:00:0${String(index)}.000Z` },
      );
    }
    const projectId = activeIdentity().project.id;
    const all = await legacy.listLegacyImports({
      projectId,
      audit: activeIdentity().audit,
    });
    expect(all.items).toHaveLength(3);
    expect(all.nextCursor).toBeNull();
    expect(all.items.map((item) => item.report.sourceProjectId)).toEqual([
      LEGACY_SOURCE_PROJECT_ID,
      LEGACY_SOURCE_PROJECT_ID,
      LEGACY_SOURCE_PROJECT_ID,
    ]);

    const firstPage = await legacy.listLegacyImports({
      projectId,
      audit: activeIdentity().audit,
      limit: 2,
    });
    expect(firstPage.items).toHaveLength(2);
    expect(firstPage.nextCursor).not.toBeNull();
    const secondPage = await legacy.listLegacyImports({
      projectId,
      audit: activeIdentity().audit,
      limit: 2,
      ...(firstPage.nextCursor === null
        ? {}
        : { cursor: firstPage.nextCursor }),
    });
    expect(secondPage.items).toHaveLength(1);
    expect(secondPage.nextCursor).toBeNull();
    const firstIds = firstPage.items.map((item) => item.report.importId);
    const secondIds = secondPage.items.map((item) => item.report.importId);
    expect(new Set([...firstIds, ...secondIds]).size).toBe(3);

    await expectCode(
      legacy.listLegacyImports({
        projectId,
        audit: activeIdentity().audit,
        limit: 101,
      }),
      "INVALID_READ",
    );
    await expectCode(
      legacy.listLegacyImports({
        projectId,
        audit: activeIdentity().audit,
        limit: 0,
      }),
      "INVALID_READ",
    );
    await expectCode(
      legacy.listLegacyImports({
        projectId,
        audit: activeIdentity().audit,
        cursor: "not-a-cursor",
      }),
      "INVALID_READ",
    );

    const summary = all.items[0];
    expect(summary).toBeDefined();
    const stored = await legacy.getLegacyImport({
      projectId,
      importId: summary?.report.importId ?? "",
      audit: activeIdentity().audit,
    });
    expect(stored.rawSnapshot.length).toBeGreaterThan(0);
    expect(stored.report.importId).toBe(summary?.report.importId);
    await expectCode(
      legacy.getLegacyImport({
        projectId,
        importId: "legacy-import-missing",
        audit: activeIdentity().audit,
      }),
      "ENTITY_NOT_FOUND",
    );
  });

  itHeavy("paginates legacy events in sequence order", async () => {
    const report = await importSnapshot(legacySnapshotV2(), 1);
    const projectId = activeIdentity().project.id;
    const firstPage = await legacy.listLegacyEvents({
      projectId,
      audit: activeIdentity().audit,
      limit: 3,
    });
    expect(firstPage.items.map((event) => event.legacySeq)).toEqual([1, 2, 3]);
    expect(firstPage.nextCursor).not.toBeNull();
    const secondPage = await legacy.listLegacyEvents({
      projectId,
      audit: activeIdentity().audit,
      limit: 3,
      ...(firstPage.nextCursor === null
        ? {}
        : { cursor: firstPage.nextCursor }),
    });
    expect(secondPage.items.map((event) => event.legacySeq)).toEqual([4, 5, 6]);
    const thirdPage = await legacy.listLegacyEvents({
      projectId,
      audit: activeIdentity().audit,
      limit: 3,
      ...(secondPage.nextCursor === null
        ? {}
        : { cursor: secondPage.nextCursor }),
    });
    expect(thirdPage.items.map((event) => event.legacySeq)).toEqual([7, 8]);
    expect(thirdPage.nextCursor).toBeNull();

    const filtered = await legacy.listLegacyEvents({
      projectId,
      audit: activeIdentity().audit,
      importId: report.importId,
      limit: 1,
    });
    expect(filtered.items).toHaveLength(1);
    expect(filtered.items[0]?.importId).toBe(report.importId);

    await expectCode(
      legacy.listLegacyEvents({
        projectId,
        audit: activeIdentity().audit,
        cursor: "not-a-cursor",
      }),
      "INVALID_READ",
    );
  });
});

describe("legacy authorization and append-only", () => {
  it("re-authorizes every import/read and hides cross-tenant data", async () => {
    const contributor = await insertUserWithRole(
      active().db,
      activeIdentity(),
      "contributor",
      "contributor",
    );
    await expectCode(
      importSnapshot(legacySnapshotV2(), 1, { audit: contributor.audit }),
      "AUTHORIZATION_DENIED",
    );
    expect(await countTable("legacy_imports")).toBe(0);

    const viewer = await insertUserWithRole(
      active().db,
      activeIdentity(),
      "viewer",
      "viewer",
    );
    const emptyList = await legacy.listLegacyImports({
      projectId: activeIdentity().project.id,
      audit: viewer.audit,
    });
    expect(emptyList.items).toEqual([]);
    const exported = await legacy.exportLegacySnapshot({
      projectId: activeIdentity().project.id,
      audit: viewer.audit,
      repositoryRoot: "D:/viewer",
      exportedAt: "2026-12-02T09:00:00.000Z",
    });
    expect(exported.snapshot.items).toEqual([]);

    const other = createIdentity({ suffix: "other", tenantId: "tenant-other" });
    await active().storage.bootstrapProject(bootstrapInput(other));
    await expectCode(
      importSnapshot(legacySnapshotV2(), 1, {
        audit: other.audit,
        key: "cross-tenant-import",
      }),
      "AUTHORIZATION_DENIED",
    );
    await expectCode(
      legacy.listLegacyImports({
        projectId: activeIdentity().project.id,
        audit: other.audit,
      }),
      "AUTHORIZATION_DENIED",
    );
    await expectCode(
      legacy.exportLegacySnapshot({
        projectId: activeIdentity().project.id,
        audit: other.audit,
        repositoryRoot: "D:/other",
        exportedAt: "2026-12-02T09:00:00.000Z",
      }),
      "AUTHORIZATION_DENIED",
    );

    await revokeMembershipRow(active().db, activeIdentity().membership);
    await expectCode(
      importSnapshot(legacySnapshotV2(), 1, {
        audit: activeIdentity().audit,
        key: "revoked-import",
      }),
      "AUTHORIZATION_DENIED",
    );
    await expectCode(
      legacy.listLegacyImports({
        projectId: activeIdentity().project.id,
        audit: activeIdentity().audit,
      }),
      "AUTHORIZATION_DENIED",
    );
    expect(await countTable("legacy_imports")).toBe(0);
  });

  itHeavy("rejects UPDATE/DELETE/TRUNCATE on persisted legacy rows", async () => {
    await importSnapshot(legacySnapshotV2(), 1);
    const projectId = activeIdentity().project.id;
    const before = await importCounts(projectId);

    await expect(
      active().db.query(
        "UPDATE legacy_imports SET source_revision = source_revision + 1",
      ),
    ).rejects.toThrow(/append-only/u);
    await expect(
      active().db.query("DELETE FROM legacy_imports"),
    ).rejects.toThrow(/append-only/u);
    await expect(
      active().db.query(
        "UPDATE legacy_events SET action = 'tampered'",
      ),
    ).rejects.toThrow(/append-only/u);
    await expect(
      active().db.query("DELETE FROM legacy_events"),
    ).rejects.toThrow(/append-only/u);
    await expect(
      active().db.query("TRUNCATE legacy_events"),
    ).rejects.toThrow(/append-only/u);
    await expect(
      active().db.query("TRUNCATE legacy_imports CASCADE"),
    ).rejects.toThrow(/append-only/u);

    expect(await importCounts(projectId)).toEqual(before);
  });
});

describe("legacy public surface", () => {
  itHeavy("exposes no raw SQL entry point", () => {
    const probe = legacy as unknown as Record<string, unknown>;
    expect(probe["rawQuery"]).toBeUndefined();
    expect(probe["query"]).toBeUndefined();
    expect(probe["transaction"]).toBeUndefined();
    expect(probe["runner"]).toBeUndefined();
    expect(Reflect.ownKeys(legacy)).toEqual([]);
  });
});