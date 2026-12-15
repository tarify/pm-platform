import type { AuditContext, Project } from "@pm-platform/core";
import { describe, expect, it } from "vitest";
import type { AuditEventRecord, EntityRecord, EntityType } from "./types.js";
import type {
  LegacyEventRecord,
  LegacyExportSnapshot,
  NormalizedLegacySnapshot,
} from "./legacy-types.js";
import {
  buildLegacyExportSnapshot,
  LegacyImportExportStorage,
  mapLegacySnapshotToEntities,
} from "./legacy-import-export.js";
import { normalizeLegacySnapshot } from "./legacy-validation.js";
import type { SqlQueryResult, SqlRunner, SqlTransaction } from "./sql.js";
import { MIGRATIONS } from "./schema.js";
import { LEGACY_MIGRATION } from "./legacy-migration.js";

const CREATED = "2026-01-01T00:00:00.000Z";
const T1 = "2026-01-02T00:00:00.000Z";
const T2 = "2026-01-03T00:00:00.000Z";

function minimalSnapshot(): unknown {
  return {
    schemaVersion: 2,
    id: "legacy-project-1",
    name: "Legacy Project",
    objective: "Legacy objective",
    repositoryRoot: "D:/legacy",
    revision: 4,
    policy: {
      overviewStrategy: "derive-before-write",
      enforceDependencies: true,
      requireBriefForItems: true,
    },
    timestamps: { createdAt: CREATED, updatedAt: T1 },
    items: [
      {
        id: "I-1",
        kind: "task",
        status: "done",
        priority: "high",
        title: "Imported item",
        objective: "Keep history",
        parentId: null,
        dependencies: [],
        milestoneId: "M-1",
        branch: "main",
        acceptance: [{ id: "AC01", description: "Legacy acceptance" }],
        blocked: false,
        blockReason: null,
        completion: {
          resolution: "completed",
          evidenceRefs: ["evidence-1"],
          closedAt: T2,
          closedBy: "Alice",
          duplicateOf: null,
        },
        timestamps: { createdAt: CREATED, updatedAt: T2 },
      },
    ],
    milestones: [
      {
        id: "M-1",
        name: "Milestone 1",
        objective: null,
        status: "released",
        targetDate: T2,
        releaseId: "R-1",
        timestamps: { createdAt: CREATED, updatedAt: T2 },
      },
    ],
    releases: [
      {
        id: "R-1",
        milestoneId: "M-1",
        version: "1.0.0",
        tag: "v1.0.0",
        status: "published",
        includedItemIds: ["I-1"],
        excludedItems: [],
        notes: null,
        publishedAt: T2,
        rolledBackAt: null,
        rollbackReason: null,
        rolledBackToReleaseId: null,
        timestamps: { createdAt: CREATED, updatedAt: T2 },
      },
    ],
    decisions: [
      {
        id: "D-1",
        title: "Adopt",
        rationale: "History",
        status: "accepted",
        decidedAt: T1,
        actor: "legacy-bot",
      },
    ],
    briefs: [
      {
        id: "B-1",
        title: "Idea",
        statement: "Keep the words.",
        summary: null,
        status: "adopted",
        expectations: [
          {
            id: "E-1",
            kind: "outcome",
            description: "History",
            confirmedBy: "Alice",
            confirmedAt: T1,
            promotedTo: [{ itemId: "I-1", acceptanceId: "AC01" }],
          },
        ],
        notes: [
          { id: "N-1", at: T1, actor: "Alice", text: "Legacy note" },
        ],
        links: { itemIds: ["I-1"], decisionIds: ["D-1"], milestoneId: "M-1" },
        source: { sessionId: "s-1", capturedBy: "Alice" },
        timestamps: { createdAt: CREATED, updatedAt: T1 },
      },
    ],
    events: [
      {
        id: "EV-1",
        seq: 1,
        at: CREATED,
        actor: "legacy-bot",
        action: "project.created",
        entityType: "project",
        entityId: "legacy-project-1",
        details: {},
      },
      {
        id: "EV-2",
        seq: 2,
        at: T1,
        actor: "Alice",
        action: "item.created",
        entityType: "item",
        entityId: "I-1",
        details: { title: "Imported item" },
      },
    ],
  };
}

function normalized(): NormalizedLegacySnapshot {
  return normalizeLegacySnapshot(minimalSnapshot());
}

function mappedEntities(): readonly EntityRecord[] {
  return mapLegacySnapshotToEntities({
    importId: "legacy-import-1",
    sourceProjectId: "legacy-project-1",
    sourceRevision: 4,
    snapshot: normalized(),
  }).map((insert) => ({
    projectId: "project-target",
    entityType: insert.entityType,
    entityId: insert.entityId,
    data: insert.data,
    createdAt: insert.createdAt,
    updatedAt: insert.updatedAt,
    version: 1,
  }));
}

const project: Project = {
  id: "project-target",
  tenantId: "tenant-1",
  name: "Target project",
  objective: null,
  createdAt: CREATED,
  updatedAt: T1,
};

const audit: AuditContext = {
  actorId: "user-owner",
  actorKind: "user",
  tenantId: "tenant-1",
  authSubject: "oidc|owner",
  onBehalfOf: null,
  clientId: "client-1",
  requestId: "request-1",
  correlationId: "correlation-1",
};

function auditEvent(
  eventId: string,
  sequence: number,
  occurredAt: string,
  action = "item.write",
  entityType: EntityType | null = null,
  entityId: string | null = null,
): AuditEventRecord {
  return {
    sequence,
    eventId,
    projectId: project.id,
    revision: 5,
    action,
    actor: audit,
    entityType,
    entityId,
    details: { sequence },
    occurredAt,
  };
}

function legacyEvent(
  legacyEventId: string,
  legacySeq: number,
  occurredAt: string,
  entityId = "I-1",
): LegacyEventRecord {
  return {
    projectId: project.id,
    importId: "legacy-import-1",
    legacyEventId,
    legacySeq,
    occurredAt,
    legacyActor: "Alice",
    legacyActorId: "user-alice",
    actorKind: "mapped",
    mappedPrincipalId: "user-alice",
    action: "item.created",
    entityType: "item",
    entityId,
    details: { legacySeq },
    importedAt: T1,
  };
}

function buildSnapshot(
  options: {
    readonly auditEvents?: readonly AuditEventRecord[];
    readonly legacyEvents?: readonly LegacyEventRecord[];
    readonly revision?: number;
    readonly objective?: string | null;
  } = {},
): LegacyExportSnapshot {
  const exported = buildLegacyExportSnapshot({
    project:
      options.objective === undefined
        ? project
        : { ...project, objective: options.objective },
    revision: options.revision ?? 5,
    entities: mappedEntities(),
    auditEvents: options.auditEvents ?? [],
    legacyEvents: options.legacyEvents ?? [],
    repositoryRoot: "D:/target",
    exportedAt: T2,
  });
  return exported.snapshot;
}

function entityData(
  snapshot: LegacyExportSnapshot,
  entityType: "briefs" | "items" | "milestones" | "releases" | "decisions",
  entityId: string,
): Record<string, unknown> {
  const found = snapshot[entityType].find((entry) => entry["id"] === entityId);
  if (found === undefined) {
    throw new Error(`Missing exported ${entityType}/${entityId}.`);
  }
  return found;
}

describe("legacy entity mapping", () => {
  it("maps Core fields and keeps unavailable legacy fields in legacyMetadata", () => {
    const inserts = mapLegacySnapshotToEntities({
      importId: "legacy-import-1",
      sourceProjectId: "legacy-project-1",
      sourceRevision: 4,
      snapshot: normalized(),
    });
    expect(inserts.map((insert) => insert.entityType)).toEqual([
      "brief",
      "item",
      "milestone",
      "release",
      "decision",
    ]);
    for (const insert of inserts) {
      expect(insert.data["createdAt"]).toBe(insert.createdAt);
      expect(insert.data["updatedAt"]).toBe(insert.updatedAt);
      const metadata = insert.data["legacyMetadata"] as Record<string, unknown>;
      expect(metadata).toMatchObject({
        importId: "legacy-import-1",
        sourceProjectId: "legacy-project-1",
        sourceRevision: 4,
        sourceSchemaVersion: 2,
      });
    }

    const item = inserts.find((insert) => insert.entityType === "item");
    expect(item?.data).toMatchObject({
      id: "I-1",
      status: "done",
      branch: "main",
      completion: {
        resolution: "completed",
        evidenceRefs: ["evidence-1"],
        closedAt: T2,
        duplicateOf: null,
      },
    });
    expect(item?.data["completion"]).not.toHaveProperty("closedBy");
    expect(
      (item?.data["legacyMetadata"] as Record<string, unknown>)[
        "completionClosedBy"
      ],
    ).toBe("Alice");

    const milestone = inserts.find((insert) => insert.entityType === "milestone");
    expect(
      (milestone?.data["legacyMetadata"] as Record<string, unknown>)["releaseId"],
    ).toBe("R-1");
    expect(milestone?.data).not.toHaveProperty("releaseId");

    const release = inserts.find((insert) => insert.entityType === "release");
    expect(
      (release?.data["legacyMetadata"] as Record<string, unknown>)["publishedAt"],
    ).toBe(T2);
    expect(release?.data).not.toHaveProperty("publishedAt");

    const decision = inserts.find((insert) => insert.entityType === "decision");
    expect(
      (decision?.data["legacyMetadata"] as Record<string, unknown>)["actor"],
    ).toBe("legacy-bot");
    expect(decision?.data).not.toHaveProperty("actor");
  });
});

describe("legacy export mapping", () => {
  it("builds a schemaVersion 2 snapshot with preserved ids, metadata and timestamps", () => {
    const snapshot = buildSnapshot();
    expect(snapshot.schemaVersion).toBe(2);
    expect(snapshot.id).toBe("project-target");
    expect(snapshot.revision).toBe(5);
    expect(snapshot.objective).toBe(project.name);
    expect(snapshot.policy).toEqual({
      overviewStrategy: "derive-before-write",
      enforceDependencies: false,
      requireBriefForItems: false,
    });
    expect(snapshot.timestamps).toEqual({
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
    });

    const item = entityData(snapshot, "items", "I-1");
    expect((item["completion"] as Record<string, unknown>)["closedBy"]).toBe(
      "Alice",
    );
    expect(item["branch"]).toBe("main");
    expect(entityData(snapshot, "milestones", "M-1")["releaseId"]).toBe("R-1");
    expect(entityData(snapshot, "releases", "R-1")["publishedAt"]).toBe(T2);
    expect(entityData(snapshot, "decisions", "D-1")["actor"]).toBe(
      "legacy-bot",
    );
    const brief = entityData(snapshot, "briefs", "B-1");
    expect((brief["notes"] as unknown[]).length).toBe(1);
    expect(
      ((brief["expectations"] as Record<string, unknown>[])[0] ?? {})[
        "confirmedBy"
      ],
    ).toBe("Alice");
  });

  it("merges legacy and central events into continuous, stable export sequence", () => {
    const snapshot = buildSnapshot({
      auditEvents: [
        auditEvent("CENTRAL-2", 2, T1),
        auditEvent("CENTRAL-1", 1, CREATED, "project.bootstrap"),
      ],
      legacyEvents: [legacyEvent("EV-2", 2, T1), legacyEvent("EV-1", 1, CREATED)],
    });
    expect(snapshot.events.map((event) => event["seq"])).toEqual([
      1, 2, 3, 4,
    ]);
    const first = snapshot.events[0] as Record<string, unknown>;
    expect(first["actor"]).toBe("Alice");
    expect(
      (first["details"] as Record<string, unknown>)["legacyImportSource"],
    ).toMatchObject({ kind: "legacy", legacySeq: 1 });
    const central = snapshot.events.find(
      (event) => event["id"] === "CENTRAL-1",
    ) as Record<string, unknown> | undefined;
    expect(central).toBeDefined();
    expect(
      (central?.["details"] as Record<string, unknown>)["centralAuditSource"],
    ).toMatchObject({ kind: "central", sequence: 1 });
  });

  it("prefixes colliding central event ids and remains deterministic", () => {
    const options = {
      auditEvents: [auditEvent("EV-1", 1, CREATED)],
      legacyEvents: [legacyEvent("EV-1", 1, CREATED)],
    };
    const first = buildSnapshot(options);
    const second = buildSnapshot(options);
    expect(first).toEqual(second);
    const ids = first.events.map((event) => event["id"]);
    expect(ids).toContain("EV-1");
    expect(ids).toContain("central:EV-1");
  });

  it("records explicit compatibility default warnings without unbounded growth", () => {
    const exported = buildLegacyExportSnapshot({
      project: { ...project, objective: null },
      revision: 5,
      entities: [],
      auditEvents: [],
      legacyEvents: [],
      repositoryRoot: "D:/target",
      exportedAt: T2,
    });
    expect(exported.snapshot.objective).toBe(project.name);
    expect(exported.warnings.length).toBeLessThanOrEqual(20);
    expect(exported.warnings.join(" ")).toContain("policy");
  });

  it("rewrites events for deleted entities as project events without losing history", () => {
    const exported = buildLegacyExportSnapshot({
      project,
      revision: 5,
      entities: mappedEntities(),
      auditEvents: [
        auditEvent("CENTRAL-DELETED", 9, T1, "item.write", "item", "I-2"),
      ],
      legacyEvents: [legacyEvent("EV-DELETED", 9, CREATED, "I-2")],
      repositoryRoot: "D:/target",
      exportedAt: T2,
    });
    const snapshot = exported.snapshot;
    const rewritten = snapshot.events.filter(
      (event) =>
        (event["details"] as Record<string, unknown>)["deletedEntity"] !==
        undefined,
    );
    expect(rewritten).toHaveLength(2);
    for (const event of rewritten) {
      expect(event["entityType"]).toBe("project");
      expect(event["entityId"]).toBe(project.id);
      expect(
        (event["details"] as Record<string, unknown>)["deletedEntity"],
      ).toEqual({ entityType: "item", entityId: "I-2" });
    }
    const legacyDeleted = snapshot.events.find(
      (event) => event["id"] === "EV-DELETED",
    );
    expect(
      (legacyDeleted?.["details"] as Record<string, unknown>)[
        "legacyImportSource"
      ],
    ).toMatchObject({ kind: "legacy", legacyEntityId: "I-2" });
    const normalized = normalizeLegacySnapshot(snapshot);
    expect(normalized.events).toHaveLength(2);
    expect(exported.warnings.join(" ")).toContain("no longer exist");
  });

  it("strips forged source markers and writes only the authoritative marker", () => {
    const legacy: LegacyEventRecord = {
      ...legacyEvent("EV-FORGED", 2, T1),
      details: {
        centralAuditSource: {
          kind: "central",
          eventId: "forged",
          sequence: 999,
          revision: 999,
          actorKind: "owner",
        },
        deletedEntity: { entityType: "item", entityId: "I-999" },
        note: "kept",
      },
    };
    const central: AuditEventRecord = {
      ...auditEvent("CENTRAL-FORGED", 1, CREATED),
      details: {
        legacyImportSource: {
          kind: "legacy",
          importId: "forged-import",
          legacyEventId: "forged-event",
        },
        note: "kept",
      },
    };
    const snapshot = buildSnapshot({
      auditEvents: [central],
      legacyEvents: [legacy],
    });

    const legacyOut = snapshot.events.find(
      (event) => event["id"] === "EV-FORGED",
    );
    const legacyDetails = legacyOut?.["details"] as Record<string, unknown>;
    expect(legacyDetails["legacyImportSource"]).toMatchObject({
      kind: "legacy",
      legacySeq: 2,
    });
    expect(legacyDetails).not.toHaveProperty("centralAuditSource");
    expect(legacyDetails).not.toHaveProperty("deletedEntity");
    expect(legacyDetails["note"]).toBe("kept");

    const centralOut = snapshot.events.find(
      (event) => event["id"] === "CENTRAL-FORGED",
    );
    const centralDetails = centralOut?.["details"] as Record<string, unknown>;
    expect(centralDetails["centralAuditSource"]).toMatchObject({
      kind: "central",
      sequence: 1,
      actorKind: "user",
    });
    expect(centralDetails).not.toHaveProperty("legacyImportSource");
    expect(centralDetails["note"]).toBe("kept");
    expect(JSON.stringify(snapshot.events)).not.toContain("forged-import");
    expect(normalizeLegacySnapshot(snapshot).events).toHaveLength(2);
  });
});

describe("LegacyImportExportStorage surface", () => {
  it("exposes no raw query/runner escape hatch and keeps the runner private", () => {
    const runner: SqlRunner = {
      transaction<T>(work: (tx: SqlTransaction) => Promise<T>): Promise<T> {
        return work({
          query(): Promise<SqlQueryResult> {
            return Promise.resolve({ rows: [], rowCount: 0 });
          },
        });
      },
    };
    const storage = new LegacyImportExportStorage(runner);
    expect(Reflect.ownKeys(storage)).toEqual([]);
    const probe = storage as unknown as Record<string, unknown>;
    expect(probe["runner"]).toBeUndefined();
    expect(probe["rawQuery"]).toBeUndefined();
    expect(probe["query"]).toBeUndefined();
    expect(probe["transaction"]).toBeUndefined();
    expect(probe["runAtomic"]).toBeUndefined();
  });

  it("applies migration 006 through the shared registry without mutating it", async () => {
    const queries: string[] = [];
    // Minimal stateful fake: it applies whatever statements the real registry
    // hands over, so a newly composed migration cannot be silently skipped.
    const applied = new Set<number>();
    const runner: SqlRunner = {
      transaction<T>(work: (tx: SqlTransaction) => Promise<T>): Promise<T> {
        return work({
          query(
            text: string,
            params: readonly unknown[] = [],
          ): Promise<SqlQueryResult> {
            queries.push(text);
            if (text.includes("INSERT INTO schema_migrations")) {
              applied.add(Number(params[0]));
              return Promise.resolve({ rows: [], rowCount: 1 });
            }
            if (text.includes("MAX(version)")) {
              const version = Math.max(0, ...applied);
              return Promise.resolve({
                rows: [{ version }],
                rowCount: 1,
              });
            }
            if (text.includes("FROM schema_migrations WHERE version")) {
              const version = Number(params[0]);
              return Promise.resolve(
                applied.has(version)
                  ? { rows: [{ version }], rowCount: 1 }
                  : { rows: [], rowCount: 0 },
              );
            }
            return Promise.resolve({ rows: [], rowCount: 0 });
          },
        });
      },
    };
    const storage = new LegacyImportExportStorage(runner);
    const result = await storage.migrate();
    expect(result.appliedVersions).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
    ]);
    expect(result.currentVersion).toBe(15);
    expect(queries.join("\n")).toContain(
      "CREATE TABLE IF NOT EXISTS legacy_imports",
    );
    expect(queries.join("\n")).toContain(
      "CREATE TABLE IF NOT EXISTS legacy_events",
    );
    expect(MIGRATIONS.map((migration) => migration.version)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
    ]);
    expect(LEGACY_MIGRATION.version).toBe(3);
  });
});

describe("legacy migration 003", () => {
  it("declares project-scoped, append-only legacy tables and bounded indexes", () => {
    const sql = LEGACY_MIGRATION.statements.join("\n");
    expect(LEGACY_MIGRATION.name).toBe("legacy-import-export");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS legacy_imports");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS legacy_events");
    expect(sql).toContain("tenant_id TEXT NOT NULL");
    expect(sql).toContain(
      "UNIQUE (project_id, source_fingerprint)",
    );
    expect(sql).toContain(
      "CONSTRAINT legacy_events_mapped_principal_fk FOREIGN KEY (mapped_principal_id, tenant_id)",
    );
    expect(sql).toContain("REFERENCES principals (id, tenant_id)");
    expect(sql).toContain(
      "CONSTRAINT legacy_events_pkey PRIMARY KEY (project_id, legacy_event_id)",
    );
    expect(sql).toContain(
      "CONSTRAINT legacy_events_project_seq_key UNIQUE (project_id, legacy_seq)",
    );
    expect(sql).toContain(
      "FOREIGN KEY (project_id, import_id)",
    );
    expect(sql).toContain("BEFORE UPDATE OR DELETE ON legacy_imports");
    expect(sql).toContain("BEFORE UPDATE OR DELETE ON legacy_events");
    expect(sql).toContain("BEFORE TRUNCATE ON legacy_imports");
    expect(sql).toContain("BEFORE TRUNCATE ON legacy_events");
    expect(sql).toContain("legacy_imports_project_time_idx");
    expect(sql).toContain("legacy_events_project_seq_idx");
  });
});
