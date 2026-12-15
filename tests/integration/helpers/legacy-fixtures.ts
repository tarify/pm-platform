/**
 * I008 integration fixtures.
 *
 * One complete schemaVersion 2 legacy snapshot covers Brief, Item, Milestone,
 * Release, Decision, legacy events, a mapped-actor candidate ("Alice") and an
 * unknown actor ("legacy-bot"). The v1 fixture removes only the provable v1/v2
 * differences: the Brief collection, `policy.requireBriefForItems` and the Item
 * `branch` field.
 *
 * These are plain JSON values: no Storage internal helper is imported, so the
 * fixture proves the public import boundary rather than a test-only shortcut.
 */

const CREATED = "2026-01-01T00:00:00.000Z";
const T1 = "2026-01-02T00:00:00.000Z";
const T2 = "2026-01-03T00:00:00.000Z";
const T3 = "2026-01-04T00:00:00.000Z";

export type LegacyFixtureObject = Record<string, unknown>;

function timestamps(updatedAt = T1): LegacyFixtureObject {
  return { createdAt: CREATED, updatedAt };
}

export const LEGACY_SOURCE_PROJECT_ID = "legacy-project-1";

export function legacySnapshotV2(): LegacyFixtureObject {
  return {
    schemaVersion: 2,
    id: LEGACY_SOURCE_PROJECT_ID,
    name: "Legacy Project",
    objective: "Imported legacy project",
    repositoryRoot: "D:/legacy/project",
    revision: 7,
    policy: {
      overviewStrategy: "derive-before-write",
      enforceDependencies: true,
      requireBriefForItems: true,
    },
    timestamps: timestamps(T1),
    items: [
      {
        id: "I-1",
        kind: "task",
        status: "done",
        priority: "high",
        title: "Imported done item",
        objective: "Keep legacy history",
        parentId: null,
        dependencies: [],
        milestoneId: "M-1",
        branch: "main",
        acceptance: [
          { id: "AC01", description: "Legacy acceptance retained" },
        ],
        blocked: false,
        blockReason: null,
        completion: {
          resolution: "completed",
          evidenceRefs: ["evidence-1"],
          closedAt: T2,
          closedBy: "Alice",
          duplicateOf: null,
        },
        timestamps: timestamps(T2),
      },
      {
        id: "I-2",
        kind: "bug",
        status: "done",
        priority: "medium",
        title: "Imported dependent item",
        objective: null,
        parentId: null,
        dependencies: ["I-1"],
        milestoneId: "M-1",
        branch: null,
        acceptance: [],
        blocked: false,
        blockReason: null,
        completion: {
          resolution: "not_required",
          evidenceRefs: [],
          closedAt: T3,
          closedBy: "legacy-bot",
          duplicateOf: null,
        },
        timestamps: { createdAt: T1, updatedAt: T3 },
      },
      {
        id: "I-3",
        kind: "feature",
        status: "todo",
        priority: "low",
        title: "Imported open item",
        objective: null,
        parentId: "I-1",
        dependencies: [],
        milestoneId: null,
        branch: "feature/legacy",
        acceptance: [],
        blocked: false,
        blockReason: null,
        completion: null,
        timestamps: { createdAt: T1, updatedAt: T1 },
      },
    ],
    milestones: [
      {
        id: "M-1",
        name: "Legacy Milestone",
        objective: "Release the legacy work",
        status: "released",
        targetDate: T2,
        releaseId: "R-1",
        timestamps: { createdAt: CREATED, updatedAt: T3 },
      },
    ],
    releases: [
      {
        id: "R-1",
        milestoneId: "M-1",
        version: "1.2.3",
        tag: "v1.2.3",
        status: "published",
        includedItemIds: ["I-1", "I-2"],
        excludedItems: [],
        notes: "Legacy release notes",
        publishedAt: T3,
        rolledBackAt: null,
        rollbackReason: null,
        rolledBackToReleaseId: null,
        timestamps: { createdAt: T2, updatedAt: T3 },
      },
    ],
    decisions: [
      {
        id: "D-1",
        title: "Adopt legacy snapshot",
        rationale: "Keep historical decisions",
        status: "accepted",
        decidedAt: T2,
        actor: "legacy-bot",
      },
    ],
    briefs: [
      {
        id: "B-1",
        title: "Legacy idea",
        statement: "Keep the verbatim user idea.",
        summary: "Legacy summary",
        status: "adopted",
        expectations: [
          {
            id: "E-1",
            kind: "outcome",
            description: "Preserve migration history",
            confirmedBy: "Alice",
            confirmedAt: T2,
            promotedTo: [{ itemId: "I-1", acceptanceId: "AC01" }],
          },
        ],
        notes: [
          {
            id: "N-1",
            at: T2,
            actor: "Alice",
            text: "Legacy discussion note",
          },
        ],
        links: {
          itemIds: ["I-1"],
          decisionIds: ["D-1"],
          milestoneId: "M-1",
        },
        source: { sessionId: "session-1", capturedBy: "Alice" },
        timestamps: { createdAt: CREATED, updatedAt: T2 },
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
        entityId: LEGACY_SOURCE_PROJECT_ID,
        details: { source: "legacy" },
      },
      {
        id: "EV-2",
        seq: 2,
        at: T1,
        actor: "Alice",
        action: "brief.captured",
        entityType: "brief",
        entityId: "B-1",
        details: { title: "Legacy idea" },
      },
      {
        id: "EV-3",
        seq: 3,
        at: T1,
        actor: "Alice",
        action: "item.created",
        entityType: "item",
        entityId: "I-1",
        details: {},
      },
      {
        id: "EV-4",
        seq: 4,
        at: T2,
        actor: "legacy-bot",
        action: "item.done",
        entityType: "item",
        entityId: "I-1",
        details: { evidence: "evidence-1" },
      },
      {
        id: "EV-5",
        seq: 5,
        at: T2,
        actor: "Alice",
        action: "milestone.created",
        entityType: "milestone",
        entityId: "M-1",
        details: {},
      },
      {
        id: "EV-6",
        seq: 6,
        at: T3,
        actor: "Alice",
        action: "release.prepared",
        entityType: "release",
        entityId: "R-1",
        details: {},
      },
      {
        id: "EV-7",
        seq: 7,
        at: T3,
        actor: "Alice",
        action: "release.published",
        entityType: "release",
        entityId: "R-1",
        details: { version: "1.2.3" },
      },
      {
        id: "EV-8",
        seq: 8,
        at: T3,
        actor: "Alice",
        action: "decision.recorded",
        entityType: "decision",
        entityId: "D-1",
        details: {},
      },
    ],
  };
}

export function cloneLegacySnapshot(
  snapshot: LegacyFixtureObject,
): LegacyFixtureObject {
  return structuredClone(snapshot);
}

/**
 * Provable v1 -> v2 differences only: no Brief collection, no
 * `requireBriefForItems`, no Item branch. Event Brief rows are removed and the
 * remaining sequence is renumbered, as a v1 snapshot cannot reference a Brief.
 */
export function legacySnapshotV1(): LegacyFixtureObject {
  const snapshot = cloneLegacySnapshot(legacySnapshotV2());
  snapshot["schemaVersion"] = 1;
  delete snapshot["briefs"];
  delete (snapshot["policy"] as LegacyFixtureObject)["requireBriefForItems"];
  for (const item of snapshot["items"] as LegacyFixtureObject[]) {
    delete item["branch"];
  }
  const events = snapshot["events"] as LegacyFixtureObject[];
  snapshot["events"] = events
    .filter((event) => event["entityType"] !== "brief")
    .map((event, index) => ({ ...event, seq: index + 1 }));
  return snapshot;
}

export function emptyLegacySnapshot(
  options: {
    readonly name?: string;
    readonly revision?: number;
    readonly events?: readonly LegacyFixtureObject[];
  } = {},
): LegacyFixtureObject {
  return {
    schemaVersion: 2,
    id: LEGACY_SOURCE_PROJECT_ID,
    name: options.name ?? "Empty legacy project",
    objective: "Empty import used for bounded pagination",
    repositoryRoot: "D:/legacy/empty",
    revision: options.revision ?? 0,
    policy: {
      overviewStrategy: "derive-before-write",
      enforceDependencies: false,
      requireBriefForItems: false,
    },
    timestamps: timestamps(),
    items: [],
    milestones: [],
    releases: [],
    decisions: [],
    briefs: [],
    events: [...(options.events ?? [])],
  };
}

/**
 * A snapshot whose event actors all differ. Used to prove that more distinct
 * actors than MAX_LEGACY_ACTOR_MAPPINGS are rejected before the write
 * transaction, instead of producing a report that cannot be persisted.
 */
export function manyActorSnapshot(actorCount: number): LegacyFixtureObject {
  const events = Array.from({ length: actorCount }, (_, index) => ({
    id: `EV-ACTOR-${String(index + 1)}`,
    seq: index + 1,
    at: CREATED,
    actor: `legacy-actor-${String(index + 1)}`,
    action: "project.updated",
    entityType: "project",
    entityId: LEGACY_SOURCE_PROJECT_ID,
    details: {},
  }));
  return emptyLegacySnapshot({
    name: "Many legacy actors",
    revision: 1,
    events,
  });
}

/**
 * A non-publishing snapshot: one open Milestone and one prepared Release. This
 * stays on the ordinary `project.update` gate.
 */
export function preparedLegacySnapshot(): LegacyFixtureObject {
  const snapshot = emptyLegacySnapshot({
    name: "Prepared legacy project",
    revision: 1,
  });
  (snapshot["milestones"] as LegacyFixtureObject[]).push({
    id: "M-9",
    name: "Open milestone",
    objective: null,
    status: "open",
    targetDate: null,
    releaseId: null,
    timestamps: { createdAt: CREATED, updatedAt: T1 },
  });
  (snapshot["releases"] as LegacyFixtureObject[]).push({
    id: "R-9",
    milestoneId: "M-9",
    version: "0.1.0",
    tag: "v0.1.0",
    status: "prepared",
    includedItemIds: [],
    excludedItems: [],
    notes: null,
    publishedAt: null,
    rolledBackAt: null,
    rollbackReason: null,
    rolledBackToReleaseId: null,
    timestamps: { createdAt: CREATED, updatedAt: T1 },
  });
  return snapshot;
}

/**
 * A snapshot with one open Item and one historical event for it. Deleting the
 * Item after import leaves a legacy event whose target no longer exists.
 */
export function snapshotWithDeletableItem(): LegacyFixtureObject {
  const snapshot = emptyLegacySnapshot({
    name: "Legacy delete target",
    revision: 1,
  });
  (snapshot["items"] as LegacyFixtureObject[]).push({
    id: "I-DEL",
    kind: "task",
    status: "todo",
    priority: "low",
    title: "Deleted legacy item",
    objective: null,
    parentId: null,
    dependencies: [],
    milestoneId: null,
    branch: null,
    acceptance: [],
    blocked: false,
    blockReason: null,
    completion: null,
    timestamps: { createdAt: CREATED, updatedAt: T1 },
  });
  (snapshot["events"] as LegacyFixtureObject[]).push(
    {
      id: "EV-DEL-1",
      seq: 1,
      at: CREATED,
      actor: "legacy-bot",
      action: "item.created",
      entityType: "item",
      entityId: "I-DEL",
      details: {},
    },
    {
      id: "EV-DEL-2",
      seq: 2,
      at: T1,
      actor: "legacy-bot",
      action: "project.updated",
      entityType: "project",
      entityId: LEGACY_SOURCE_PROJECT_ID,
      details: {},
    },
  );
  return snapshot;
}

export { CREATED, T1, T2, T3 };