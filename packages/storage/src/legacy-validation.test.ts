import { describe, expect, it } from "vitest";
import { StorageError } from "./errors.js";
import {
  computeLegacyImportRequestHash,
  decodeLegacyEventCursor,
  decodeLegacyImportCursor,
  deterministicLegacyActorId,
  encodeLegacyEventCursor,
  encodeLegacyImportCursor,
  normalizeLegacyImportRequest,
  normalizeLegacySnapshot,
  parseStoredLegacyImportReport,
} from "./legacy-validation.js";

const CREATED = "2026-01-01T00:00:00.000Z";
const T1 = "2026-01-02T00:00:00.000Z";
const T2 = "2026-01-03T00:00:00.000Z";
const T3 = "2026-01-04T00:00:00.000Z";

type Obj = Record<string, unknown>;

function timestamps(): Obj {
  return { createdAt: CREATED, updatedAt: T1 };
}

function item(
  id: string,
  overrides: Obj = {},
): Obj {
  return {
    id,
    kind: "task",
    status: "todo",
    priority: "medium",
    title: `Item ${id}`,
    objective: null,
    parentId: null,
    dependencies: [],
    milestoneId: null,
    branch: null,
    acceptance: [],
    blocked: false,
    blockReason: null,
    completion: null,
    timestamps: timestamps(),
    ...overrides,
  };
}

function baseSnapshot(): Obj {
  return {
    schemaVersion: 2,
    id: "legacy-project-1",
    name: "Legacy Project",
    objective: "Imported legacy project",
    repositoryRoot: "D:/legacy/project",
    revision: 7,
    policy: {
      overviewStrategy: "derive-before-write",
      enforceDependencies: true,
      requireBriefForItems: true,
    },
    timestamps: timestamps(),
    items: [
      item("I-1", {
        status: "done",
        milestoneId: "M-1",
        branch: "main",
        acceptance: [
          { id: "AC01", description: "Legacy acceptance criterion" },
        ],
        completion: {
          resolution: "completed",
          evidenceRefs: ["evidence-1"],
          closedAt: T2,
          closedBy: "Alice",
          duplicateOf: null,
        },
        timestamps: { createdAt: CREATED, updatedAt: T2 },
      }),
      item("I-2", {
        status: "done",
        milestoneId: "M-1",
        dependencies: ["I-1"],
        completion: {
          resolution: "not_required",
          evidenceRefs: [],
          closedAt: T3,
          closedBy: "legacy-bot",
          duplicateOf: null,
        },
        timestamps: { createdAt: T1, updatedAt: T3 },
      }),
      item("I-3", {
        timestamps: { createdAt: T1, updatedAt: T1 },
      }),
    ],
    milestones: [
      {
        id: "M-1",
        name: "Milestone 1",
        objective: null,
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
        notes: "First legacy release",
        publishedAt: T3,
        rolledBackAt: null,
        rollbackReason: null,
        rolledBackToReleaseId: null,
        timestamps: { createdAt: T3, updatedAt: T3 },
      },
    ],
    decisions: [
      {
        id: "D-1",
        title: "Adopt legacy snapshot",
        rationale: "Keep history",
        status: "accepted",
        decidedAt: T2,
        actor: "Alice",
      },
    ],
    briefs: [
      {
        id: "B-1",
        title: "Legacy idea",
        statement: "Keep the verbatim idea.",
        summary: "Short summary",
        status: "adopted",
        expectations: [
          {
            id: "E-1",
            kind: "outcome",
            description: "Preserve history",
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
            text: "Discussed in legacy session",
          },
        ],
        links: {
          itemIds: ["I-1"],
          decisionIds: ["D-1"],
          milestoneId: "M-1",
        },
        source: {
          sessionId: "session-1",
          capturedBy: "Alice",
        },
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
        entityId: "legacy-project-1",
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

function cloneSnapshot(): Obj {
  return structuredClone(baseSnapshot());
}

function v1Snapshot(): Obj {
  const snapshot = cloneSnapshot();
  snapshot["schemaVersion"] = 1;
  delete snapshot["briefs"];
  const policy = snapshot["policy"] as Obj;
  delete policy["requireBriefForItems"];
  const items = snapshot["items"] as Obj[];
  for (const entry of items) {
    delete entry["branch"];
  }
  const events = snapshot["events"] as Obj[];
  snapshot["events"] = events
    .filter((event) => event["entityType"] !== "brief")
    .map((event, index) => ({ ...event, seq: index + 1 }));
  return snapshot;
}

function asObj(value: unknown): Obj {
  return value as Obj;
}

function asObjArray(value: unknown): Obj[] {
  return value as Obj[];
}

function expectInvalid(action: () => unknown): StorageError {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(StorageError);
    const storageError = error as StorageError;
    expect(storageError.code).toBe("INVALID_WRITE");
    return storageError;
  }
  throw new Error("Expected INVALID_WRITE.");
}

const audit = {
  actorId: "user-owner",
  actorKind: "user" as const,
  tenantId: "tenant-1",
  authSubject: "oidc|owner",
  onBehalfOf: null,
  clientId: "client-1",
  requestId: "request-1",
  correlationId: "correlation-1",
};

function importRequest(snapshot: unknown): Obj {
  return {
    projectId: "project-target",
    expectedRevision: 1,
    idempotencyKey: "import-key-1",
    eventId: "import-event-1",
    occurredAt: T3,
    audit,
    snapshot,
  };
}

describe("legacy snapshot normalisation", () => {
  it("preserves ids, timestamps and all entity/event fields for schemaVersion 2", () => {
    const normalized = normalizeLegacySnapshot(baseSnapshot());
    expect(normalized.schemaVersion).toBe(2);
    expect(normalized.id).toBe("legacy-project-1");
    expect(normalized.revision).toBe(7);
    expect(normalized.policy).toEqual({
      overviewStrategy: "derive-before-write",
      enforceDependencies: true,
      requireBriefForItems: true,
    });
    expect(normalized.items.map((entry) => entry.id)).toEqual([
      "I-1",
      "I-2",
      "I-3",
    ]);
    expect(normalized.items[0]?.timestamps).toEqual({
      createdAt: CREATED,
      updatedAt: T2,
    });
    expect(normalized.items[0]?.completion?.closedBy).toBe("Alice");
    expect(normalized.items[1]?.dependencies).toEqual(["I-1"]);
    expect(normalized.milestones[0]?.releaseId).toBe("R-1");
    expect(normalized.releases[0]?.publishedAt).toBe(T3);
    expect(normalized.decisions[0]?.timestamps.createdAt).toBe(T2);
    expect(normalized.briefs[0]?.notes[0]?.text).toBe(
      "Discussed in legacy session",
    );
    expect(normalized.briefs[0]?.expectations[0]?.confirmedBy).toBe("Alice");
    expect(normalized.events.map((event) => event.seq)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ]);
    expect(normalized.events[3]?.at).toBe(T2);
    expect(normalized.warnings).toEqual([
      "1 decision(s) had no timestamps; createdAt/updatedAt were normalized to decidedAt.",
    ]);
  });

  it("normalises a provable schemaVersion 1 snapshot without changing ids or times", () => {
    const normalized = normalizeLegacySnapshot(v1Snapshot());
    expect(normalized.schemaVersion).toBe(1);
    expect(normalized.briefs).toEqual([]);
    expect(normalized.policy.requireBriefForItems).toBe(false);
    expect(normalized.items[0]?.branch).toBeNull();
    expect(normalized.items[0]?.id).toBe("I-1");
    expect(normalized.items[0]?.timestamps.createdAt).toBe(CREATED);
    expect(normalized.events[0]?.seq).toBe(1);
    expect(normalized.events[3]?.id).toBe("EV-5");
    expect(normalized.warnings[0]).toContain("schemaVersion 1");
  });

  it("defaults Decision timestamps to decidedAt and records a bounded warning", () => {
    const normalized = normalizeLegacySnapshot(baseSnapshot());
    expect(normalized.decisions[0]?.timestamps.createdAt).toBe(T2);
    expect(normalized.warnings).toEqual([
      "1 decision(s) had no timestamps; createdAt/updatedAt were normalized to decidedAt.",
    ]);
  });

  it("rejects unknown schema versions and corrupt top-level shapes", () => {
    const wrongVersion = cloneSnapshot();
    wrongVersion["schemaVersion"] = 3;
    expectInvalid(() => normalizeLegacySnapshot(wrongVersion));

    const missingEvents = cloneSnapshot();
    delete missingEvents["events"];
    expectInvalid(() => normalizeLegacySnapshot(missingEvents));

    const wrongObjective = cloneSnapshot();
    wrongObjective["objective"] = null;
    expectInvalid(() => normalizeLegacySnapshot(wrongObjective));

    const v1WithBriefs = v1Snapshot();
    v1WithBriefs["briefs"] = [];
    expectInvalid(() => normalizeLegacySnapshot(v1WithBriefs));

    const v1WithPolicyDefault = v1Snapshot();
    asObj(v1WithPolicyDefault["policy"])["requireBriefForItems"] = false;
    expectInvalid(() => normalizeLegacySnapshot(v1WithPolicyDefault));
  });

  it("rejects invalid timestamps and SemVer values", () => {
    const invalidTime = cloneSnapshot();
    asObjArray(invalidTime["items"])[0]!["timestamps"] = {
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: T1,
    };
    expectInvalid(() => normalizeLegacySnapshot(invalidTime));

    const impossibleTime = cloneSnapshot();
    asObjArray(impossibleTime["items"])[0]!["timestamps"] = {
      createdAt: "2026-02-30T00:00:00.000Z",
      updatedAt: T1,
    };
    expectInvalid(() => normalizeLegacySnapshot(impossibleTime));

    const badVersion = cloneSnapshot();
    asObjArray(badVersion["releases"])[0]!["version"] = "v1.2.3";
    expectInvalid(() => normalizeLegacySnapshot(badVersion));
  });

  it("rejects duplicate entity ids and duplicate/non-contiguous event identities", () => {
    const duplicateItems = cloneSnapshot();
    asObjArray(duplicateItems["items"])[1]!["id"] = "I-1";
    expectInvalid(() => normalizeLegacySnapshot(duplicateItems));

    const duplicateEventId = cloneSnapshot();
    asObjArray(duplicateEventId["events"])[1]!["id"] = "EV-1";
    expectInvalid(() => normalizeLegacySnapshot(duplicateEventId));

    const duplicateSeq = cloneSnapshot();
    asObjArray(duplicateSeq["events"])[1]!["seq"] = 1;
    expectInvalid(() => normalizeLegacySnapshot(duplicateSeq));

    const nonContiguous = cloneSnapshot();
    asObjArray(nonContiguous["events"])[2]!["seq"] = 9;
    expectInvalid(() => normalizeLegacySnapshot(nonContiguous));
  });

  it("rejects dangling references, self edges and cycles", () => {
    const danglingItem = cloneSnapshot();
    asObjArray(danglingItem["items"])[2]!["parentId"] = "missing-item";
    expectInvalid(() => normalizeLegacySnapshot(danglingItem));

    const danglingMilestone = cloneSnapshot();
    asObjArray(danglingMilestone["items"])[2]!["milestoneId"] = "missing";
    expectInvalid(() => normalizeLegacySnapshot(danglingMilestone));

    const selfDependency = cloneSnapshot();
    asObjArray(selfDependency["items"])[2]!["dependencies"] = ["I-3"];
    expectInvalid(() => normalizeLegacySnapshot(selfDependency));

    const dependencyCycle = cloneSnapshot();
    asObjArray(dependencyCycle["items"])[2]!["dependencies"] = ["I-1"];
    asObjArray(dependencyCycle["items"])[0]!["dependencies"] = ["I-3"];
    expectInvalid(() => normalizeLegacySnapshot(dependencyCycle));

    const parentCycle = cloneSnapshot();
    asObjArray(parentCycle["items"])[1]!["parentId"] = "I-3";
    asObjArray(parentCycle["items"])[2]!["parentId"] = "I-2";
    expectInvalid(() => normalizeLegacySnapshot(parentCycle));

    const danglingEvent = cloneSnapshot();
    asObjArray(danglingEvent["events"])[2]!["entityId"] = "missing";
    expectInvalid(() => normalizeLegacySnapshot(danglingEvent));

    const wrongProjectEvent = cloneSnapshot();
    asObjArray(wrongProjectEvent["events"])[0]!["entityId"] = "other-project";
    expectInvalid(() => normalizeLegacySnapshot(wrongProjectEvent));
  });

  it("rejects wrong completion and release partitions", () => {
    const doneWithoutCompletion = cloneSnapshot();
    asObjArray(doneWithoutCompletion["items"])[0]!["completion"] = null;
    expectInvalid(() => normalizeLegacySnapshot(doneWithoutCompletion));

    const todoWithCompletion = cloneSnapshot();
    asObjArray(todoWithCompletion["items"])[2]!["completion"] =
      asObj(asObjArray(todoWithCompletion["items"])[0]!["completion"]);
    expectInvalid(() => normalizeLegacySnapshot(todoWithCompletion));

    const blockedWithoutReason = cloneSnapshot();
    asObjArray(blockedWithoutReason["items"])[2]!["blocked"] = true;
    expectInvalid(() => normalizeLegacySnapshot(blockedWithoutReason));

    const badReleasePartition = cloneSnapshot();
    asObjArray(badReleasePartition["releases"])[0]!["includedItemIds"] = ["I-1"];
    expectInvalid(() => normalizeLegacySnapshot(badReleasePartition));

    const includedNotDone = cloneSnapshot();
    asObjArray(includedNotDone["releases"])[0]!["includedItemIds"] = ["I-1", "I-3"];
    asObjArray(includedNotDone["items"])[2]!["milestoneId"] = "M-1";
    expectInvalid(() => normalizeLegacySnapshot(includedNotDone));

    const releasedWithoutRelease = cloneSnapshot();
    asObjArray(releasedWithoutRelease["milestones"])[0]!["releaseId"] = null;
    expectInvalid(() => normalizeLegacySnapshot(releasedWithoutRelease));

    const missingRollbackTarget = cloneSnapshot();
    asObjArray(missingRollbackTarget["releases"])[0]!["rolledBackAt"] = T3;
    asObjArray(missingRollbackTarget["releases"])[0]!["rollbackReason"] = "no";
    asObjArray(missingRollbackTarget["releases"])[0]!["rolledBackToReleaseId"] =
      "R-404";
    expectInvalid(() => normalizeLegacySnapshot(missingRollbackTarget));
  });

  it("allows prepared and discarded slices to drift beyond their milestone", () => {
    for (const status of ["prepared", "discarded"] as const) {
      const snapshot = cloneSnapshot();
      const milestone = asObjArray(snapshot["milestones"])[0]!;
      milestone["status"] = "open";
      milestone["releaseId"] = null;
      const release = asObjArray(snapshot["releases"])[0]!;
      release["status"] = status;
      release["publishedAt"] = null;
      // M-1 has two done items; including only I-1 leaves the slice partial.
      release["includedItemIds"] = ["I-1"];
      release["excludedItems"] = [];

      const normalized = normalizeLegacySnapshot(snapshot);
      expect(normalized.releases[0]?.status).toBe(status);
      expect(normalized.releases[0]?.includedItemIds).toEqual(["I-1"]);
    }

    for (const status of ["prepared", "discarded"] as const) {
      const moved = cloneSnapshot();
      asObjArray(moved["milestones"])[0]!["status"] = "open";
      asObjArray(moved["milestones"])[0]!["releaseId"] = null;
      const release = asObjArray(moved["releases"])[0]!;
      release["status"] = status;
      release["publishedAt"] = null;
      // I-3 still exists in the project but no longer belongs to M-1.
      release["includedItemIds"] = ["I-3"];
      release["excludedItems"] = [];

      const normalized = normalizeLegacySnapshot(moved);
      expect(normalized.releases[0]?.status).toBe(status);
      expect(normalized.releases[0]?.includedItemIds).toEqual(["I-3"]);
    }
  });

  it("still rejects discarded slices with overlap or unknown items", () => {
    const overlap = cloneSnapshot();
    asObjArray(overlap["milestones"])[0]!["status"] = "open";
    asObjArray(overlap["milestones"])[0]!["releaseId"] = null;
    const overlapRelease = asObjArray(overlap["releases"])[0]!;
    overlapRelease["status"] = "discarded";
    overlapRelease["publishedAt"] = null;
    overlapRelease["includedItemIds"] = ["I-1"];
    overlapRelease["excludedItems"] = [{ itemId: "I-1", reason: "duplicate" }];
    expectInvalid(() => normalizeLegacySnapshot(overlap));

    const unknown = cloneSnapshot();
    asObjArray(unknown["milestones"])[0]!["status"] = "open";
    asObjArray(unknown["milestones"])[0]!["releaseId"] = null;
    const unknownRelease = asObjArray(unknown["releases"])[0]!;
    unknownRelease["status"] = "discarded";
    unknownRelease["publishedAt"] = null;
    unknownRelease["includedItemIds"] = ["I-404"];
    unknownRelease["excludedItems"] = [];
    expectInvalid(() => normalizeLegacySnapshot(unknown));
  });

  it("still requires a published slice to reference milestone items", () => {
    const outside = cloneSnapshot();
    asObjArray(outside["releases"])[0]!["includedItemIds"] = ["I-3"];
    expectInvalid(() => normalizeLegacySnapshot(outside));
  });

  it("requires every schemaVersion 2 field added after v1", () => {
    const mutations: readonly (readonly [string, (snapshot: Obj) => void])[] = [
      [
        "brief.summary",
        (snapshot) => {
          delete asObjArray(snapshot["briefs"])[0]!["summary"];
        },
      ],
      [
        "item.objective",
        (snapshot) => {
          delete asObjArray(snapshot["items"])[0]!["objective"];
        },
      ],
      [
        "item.blockReason",
        (snapshot) => {
          delete asObjArray(snapshot["items"])[0]!["blockReason"];
        },
      ],
      [
        "milestone.objective",
        (snapshot) => {
          delete asObjArray(snapshot["milestones"])[0]!["objective"];
        },
      ],
      [
        "milestone.targetDate",
        (snapshot) => {
          delete asObjArray(snapshot["milestones"])[0]!["targetDate"];
        },
      ],
      [
        "milestone.releaseId",
        (snapshot) => {
          delete asObjArray(snapshot["milestones"])[0]!["releaseId"];
        },
      ],
      [
        "release.notes",
        (snapshot) => {
          delete asObjArray(snapshot["releases"])[0]!["notes"];
        },
      ],
      [
        "release.publishedAt",
        (snapshot) => {
          delete asObjArray(snapshot["releases"])[0]!["publishedAt"];
        },
      ],
    ];
    for (const [, mutate] of mutations) {
      const snapshot = cloneSnapshot();
      mutate(snapshot);
      expectInvalid(() => normalizeLegacySnapshot(snapshot));
    }
  });

  it("allows only the documented v1 optional-field defaults", () => {
    const snapshot = v1Snapshot();
    const milestone = asObjArray(snapshot["milestones"])[0]!;
    milestone["status"] = "open";
    delete milestone["objective"];
    delete milestone["targetDate"];
    delete milestone["releaseId"];
    const release = asObjArray(snapshot["releases"])[0]!;
    release["status"] = "prepared";
    delete release["notes"];
    delete release["publishedAt"];
    for (const item of asObjArray(snapshot["items"])) {
      delete item["objective"];
      delete item["blockReason"];
    }
    const normalized = normalizeLegacySnapshot(snapshot);
    expect(normalized.schemaVersion).toBe(1);
    expect(normalized.briefs).toEqual([]);
    expect(normalized.items[0]?.objective).toBeNull();
    expect(normalized.items[0]?.blockReason).toBeNull();
    expect(normalized.milestones[0]).toMatchObject({
      status: "open",
      objective: null,
      targetDate: null,
      releaseId: null,
    });
    expect(normalized.releases[0]).toMatchObject({
      status: "prepared",
      notes: null,
      publishedAt: null,
    });
  });

  it("keeps the documented v1 publishedAt default nullable", () => {
    const snapshot = v1Snapshot();
    delete asObjArray(snapshot["releases"])[0]!["publishedAt"];
    const normalized = normalizeLegacySnapshot(snapshot);
    expect(normalized.releases[0]?.status).toBe("published");
    expect(normalized.releases[0]?.publishedAt).toBeNull();
  });

  it("validates expectation promotions, release version length and published state", () => {
    const missingPromotionItem = cloneSnapshot();
    asObjArray(asObjArray(missingPromotionItem["briefs"])[0]!["expectations"])[0]![
      "promotedTo"
    ] = [{ itemId: "I-404", acceptanceId: "AC01" }];
    expectInvalid(() => normalizeLegacySnapshot(missingPromotionItem));

    const missingAcceptance = cloneSnapshot();
    asObjArray(asObjArray(missingAcceptance["briefs"])[0]!["expectations"])[0]![
      "promotedTo"
    ] = [{ itemId: "I-1", acceptanceId: "AC-404" }];
    expectInvalid(() => normalizeLegacySnapshot(missingAcceptance));

    const longVersion = cloneSnapshot();
    asObjArray(longVersion["releases"])[0]!["version"] =
      `1.0.0-${"a".repeat(120)}`;
    expectInvalid(() => normalizeLegacySnapshot(longVersion));

    const publishedOnOpenMilestone = cloneSnapshot();
    const milestone = asObjArray(publishedOnOpenMilestone["milestones"])[0]!;
    milestone["status"] = "open";
    milestone["releaseId"] = null;
    expectInvalid(() => normalizeLegacySnapshot(publishedOnOpenMilestone));
  });

  it("rejects more distinct event actors than the bounded actor report", () => {
    const snapshot = cloneSnapshot();
    snapshot["events"] = Array.from({ length: 201 }, (_, index) => ({
      id: `EV-${String(index + 1)}`,
      seq: index + 1,
      at: CREATED,
      actor: `actor-${String(index + 1)}`,
      action: "project.updated",
      entityType: "project",
      entityId: "legacy-project-1",
      details: {},
    }));
    const error = expectInvalid(() => normalizeLegacySnapshot(snapshot));
    expect(error.message).toContain("distinct actors");
  });

  it("deep-copies object input so nested caller mutation cannot bypass validation", () => {
    const snapshot = baseSnapshot();
    const originalDetails = asObj(asObjArray(snapshot["events"])[0]!["details"]);
    originalDetails["nested"] = { value: "original" };
    const request = normalizeLegacyImportRequest(importRequest(snapshot));
    const rawBefore = request.rawSnapshot;
    const normalizedDetails = asObj(request.snapshot.events[0]!.details);
    expect(normalizedDetails).toMatchObject({
      source: "legacy",
      nested: { value: "original" },
    });

    asObj(originalDetails["nested"])["value"] = "mutated";
    originalDetails["apiToken"] = "post-validation-secret";
    originalDetails["nested"] = { value: "replaced" };

    expect(request.rawSnapshot).toBe(rawBefore);
    expect(asObj(request.snapshot.events[0]!.details)).toMatchObject({
      source: "legacy",
      nested: { value: "original" },
    });
    expect(JSON.stringify(request.snapshot.events)).not.toContain("apiToken");
    expect(JSON.stringify(request.snapshot.events)).not.toContain(
      "post-validation-secret",
    );
  });

  it("rejects sensitive keys nested in object input before normalisation", () => {
    const snapshot = baseSnapshot();
    const details = asObj(asObjArray(snapshot["events"])[0]!["details"]);
    details["nested"] = { apiToken: "nested-secret" };
    expectInvalid(() => normalizeLegacySnapshot(snapshot));
  });

  it("rejects sensitive keys, prototype-polluting keys, excessive depth and size", () => {
    const sensitive = cloneSnapshot();
    asObj(asObjArray(sensitive["events"])[0]!["details"])["apiToken"] = "secret";
    const sensitiveError = expectInvalid(() => normalizeLegacySnapshot(sensitive));
    expect(sensitiveError.message).not.toContain("apiToken");

    const prototype = cloneSnapshot();
    asObjArray(prototype["events"])[0]!["details"] = JSON.parse(
      '{"__proto__":{"polluted":true}}',
    ) as unknown;
    expectInvalid(() => normalizeLegacySnapshot(prototype));

    const deep = cloneSnapshot();
    let nested: Obj = { leaf: true };
    for (let depth = 0; depth < 40; depth += 1) {
      nested = { nested };
    }
    deep["padding"] = nested;
    expectInvalid(() => normalizeLegacySnapshot(deep));

    const huge = cloneSnapshot();
    huge["padding"] = "x".repeat(1_048_577);
    expectInvalid(() => normalizeLegacySnapshot(huge));

    const tooManyEvents = cloneSnapshot();
    tooManyEvents["events"] = Array.from({ length: 2_001 }, (_, index) => ({
      id: `EV-${String(index + 1)}`,
      seq: index + 1,
      at: CREATED,
      actor: "Alice",
      action: "item.created",
      entityType: "project",
      entityId: "legacy-project-1",
      details: {},
    }));
    expectInvalid(() => normalizeLegacySnapshot(tooManyEvents));
  });
});

describe("legacy import request", () => {
  it("bounds JSON strings, accepts objects and computes a raw fingerprint", () => {
    const objectRequest = normalizeLegacyImportRequest(
      importRequest(baseSnapshot()),
    );
    expect(objectRequest.sourceFingerprint).toMatch(/^[0-9a-f]{64}$/u);
    expect(JSON.parse(objectRequest.rawSnapshot)).toMatchObject({
      schemaVersion: 2,
      id: "legacy-project-1",
    });
    expect(objectRequest.audit).toEqual(audit);

    const stringRequest = normalizeLegacyImportRequest(
      importRequest(JSON.stringify(baseSnapshot())),
    );
    expect(stringRequest.sourceFingerprint).not.toBe(
      objectRequest.sourceFingerprint,
    );

    const reordered = baseSnapshot();
    const reorderedEntries = Object.entries(reordered).reverse();
    const reorderedObject = Object.fromEntries(reorderedEntries);
    const reorderedRequest = normalizeLegacyImportRequest(
      importRequest(reorderedObject),
    );
    expect(reorderedRequest.sourceFingerprint).toBe(
      objectRequest.sourceFingerprint,
    );
  });

  it("rejects malformed JSON and invalid request fields", () => {
    expectInvalid(() =>
      normalizeLegacyImportRequest(importRequest("{not json")),
    );
    expectInvalid(() =>
      normalizeLegacyImportRequest({
        ...importRequest(baseSnapshot()),
        expectedRevision: 0,
      }),
    );
    expectInvalid(() =>
      normalizeLegacyImportRequest({
        ...importRequest(baseSnapshot()),
        snapshot: 42,
      }),
    );
    expectInvalid(() =>
      normalizeLegacyImportRequest({
        ...importRequest(baseSnapshot()),
        extra: true,
      }),
    );
  });

  it("normalises actor mappings deterministically and rejects duplicates", () => {
    const request = normalizeLegacyImportRequest({
      ...importRequest(baseSnapshot()),
      actorMappings: [
        { legacyActor: "legacy-bot", principalId: "user-bot" },
        { legacyActor: "Alice", principalId: "user-alice" },
      ],
    });
    expect(request.actorMappings.map((mapping) => mapping.legacyActor)).toEqual([
      "Alice",
      "legacy-bot",
    ]);
    expect(
      deterministicLegacyActorId("project-target", "legacy-bot"),
    ).toBe(
      deterministicLegacyActorId("project-target", "legacy-bot"),
    );
    expect(
      deterministicLegacyActorId("project-target", "legacy-bot"),
    ).not.toBe(
      deterministicLegacyActorId("other-project", "legacy-bot"),
    );

    expectInvalid(() =>
      normalizeLegacyImportRequest({
        ...importRequest(baseSnapshot()),
        actorMappings: [
          { legacyActor: "Alice", principalId: "user-1" },
          { legacyActor: "Alice", principalId: "user-2" },
        ],
      }),
    );
  });

  it("computes a stable request hash that ignores correlation ids", () => {
    const request = normalizeLegacyImportRequest(
      importRequest(baseSnapshot()),
    );
    const sameRequest = normalizeLegacyImportRequest({
      ...importRequest(baseSnapshot()),
      audit: {
        ...audit,
        clientId: "client-2",
        requestId: "request-2",
        correlationId: "correlation-2",
      },
    });
    expect(computeLegacyImportRequestHash(request)).toBe(
      computeLegacyImportRequestHash(sameRequest),
    );

    const differentRevision = normalizeLegacyImportRequest({
      ...importRequest(baseSnapshot()),
      expectedRevision: 2,
    });
    expect(computeLegacyImportRequestHash(differentRevision)).not.toBe(
      computeLegacyImportRequestHash(request),
    );
  });
});

const report = {
  kind: "legacy.import",
  importId: "legacy-import-1",
  sourceFingerprint: "a".repeat(64),
  sourceProjectId: "legacy-project-1",
  sourceRevision: 7,
  targetProjectId: "project-target",
  centralRevision: 2,
  entityCounts: {
    brief: 1,
    item: 3,
    milestone: 1,
    release: 1,
    decision: 1,
  },
  legacyEventCount: 8,
  mappedActorCount: 1,
  unmappedActorCount: 1,
  actors: [
    {
      legacyActor: "Alice",
      actorKind: "mapped",
      legacyActorId: "user-alice",
      mappedPrincipalId: "user-alice",
    },
    {
      legacyActor: "legacy-bot",
      actorKind: "legacy",
      legacyActorId: "legacy:abc",
      mappedPrincipalId: null,
    },
  ],
  warnings: [],
  importedAt: T3,
  importedByActorId: "user-owner",
  replay: false,
};

describe("stored legacy report parsing", () => {
  it("round-trips central Principal ids rather than legacy schema id patterns", () => {
    const longId = `user-${"a".repeat(150)}`;
    const stored = {
      ...report,
      mappedActorCount: 2,
      unmappedActorCount: 0,
      actors: [
        {
          legacyActor: "Alice",
          actorKind: "mapped",
          legacyActorId: "user@example.com",
          mappedPrincipalId: "user@example.com",
        },
        {
          legacyActor: "legacy-bot",
          actorKind: "mapped",
          legacyActorId: longId,
          mappedPrincipalId: longId,
        },
      ],
    };
    expect(parseStoredLegacyImportReport(stored, "project-target")).toEqual(
      stored,
    );
    expect(() =>
      parseStoredLegacyImportReport(
        {
          ...stored,
          actors: [
            {
              legacyActor: "Alice",
              actorKind: "mapped",
              legacyActorId: "user@example.com",
              mappedPrincipalId: "user@example.com ",
            },
          ],
        },
        "project-target",
      ),
    ).toThrowError(StorageError);
  });

  it("round-trips a valid report and rejects malformed stored payloads", () => {
    expect(parseStoredLegacyImportReport(report, "project-target")).toEqual(
      report,
    );
    expect(() =>
      parseStoredLegacyImportReport(
        { ...report, targetProjectId: "other-project" },
        "project-target",
      ),
    ).toThrowError(StorageError);
    expect(() =>
      parseStoredLegacyImportReport({ ...report, actors: [] }, "project-target"),
    ).not.toThrow();
    expect(() =>
      parseStoredLegacyImportReport({ ...report, entityCounts: {} }, "project-target"),
    ).toThrowError(StorageError);
  });
});

describe("legacy cursors", () => {
  it("round-trips import and event cursors and rejects other kinds", () => {
    const importCursor = encodeLegacyImportCursor({
      importedAt: T3,
      id: "legacy-import-1",
    });
    expect(decodeLegacyImportCursor(importCursor)).toEqual({
      importedAt: T3,
      id: "legacy-import-1",
    });
    const eventCursor = encodeLegacyEventCursor(4);
    expect(decodeLegacyEventCursor(eventCursor)).toBe(4);

    expect(() =>
      decodeLegacyEventCursor(importCursor),
    ).toThrowError(StorageError);
    expect(() => decodeLegacyImportCursor("not-a-cursor")).toThrowError(
      StorageError,
    );
  });
});