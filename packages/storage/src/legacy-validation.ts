/**
 * I008 strict legacy snapshot validation, normalisation and bounded read input.
 *
 * Corrupt snapshots are rejected rather than repaired. The only accepted
 * normalisation is the provable schemaVersion 1 -> 2 step (empty Brief
 * collection, `requireBriefForItems` default, later optional fields defaulting
 * to null) plus the documented Decision timestamp default. IDs, event ids/seqs
 * and every supplied timestamp are preserved.
 *
 * schemaVersion 2 is strict: fields introduced after v1 (Brief summary, Item
 * objective/blockReason, Milestone objective/targetDate/releaseId, Release
 * notes/publishedAt) are required keys and are never silently defaulted. A v1
 * snapshot may omit those later optional fields because they did not exist in
 * the v1 schema; the explicitly documented v1 defaults are the only repairs.
 *
 * Raw input is scanned for credential-like keys, prototype-polluting keys and
 * excess nesting before it can reach a transaction. Object input is first
 * canonicalised and then reparsed into a detached deep copy, so caller-side
 * mutation after the call cannot change what was validated, fingerprinted or
 * later persisted (TOCTOU). The number of distinct event actors is bounded by
 * MAX_LEGACY_ACTOR_MAPPINGS so an oversized actor set cannot reach a write
 * transaction. Error messages never echo raw snapshot content or the offending
 * key/value.
 */
import { createHash } from "node:crypto";
import type { IsoUtcTimestamp } from "@pm-platform/core";
import { encodeCursor } from "./cursor.js";
import {
  StorageError,
  invalidRead,
  invalidWrite,
  storageFailure,
} from "./errors.js";
import {
  canonicalJson,
  computeRequestHash,
  isJsonObject,
  isSensitiveKey,
} from "./json.js";
import type { JsonObject } from "./json.js";
import {
  LEGACY_IMPORT_COMMAND_TYPE,
  LEGACY_SCHEMA_VERSION,
  MAX_LEGACY_ACTOR_MAPPINGS,
  MAX_LEGACY_ENTITIES,
  MAX_LEGACY_EVENTS,
  MAX_LEGACY_JSON_DEPTH,
  MAX_LEGACY_SNAPSHOT_BYTES,
  MAX_LEGACY_WARNINGS,
} from "./legacy-types.js";
import type {
  ExportLegacySnapshotInput,
  GetLegacyImportInput,
  LegacyBrief,
  LegacyBriefNote,
  LegacyDecision,
  LegacyExpectation,
  LegacyImportActorRecord,
  LegacyImportEntityCounts,
  LegacyImportReport,
  LegacyItem,
  LegacyItemCompletion,
  LegacyMilestone,
  LegacyPolicy,
  LegacyRelease,
  LegacySnapshotEvent,
  LegacySnapshotEventEntityType,
  LegacyTimestamps,
  NormalizedLegacyActorMapping,
  NormalizedLegacyImportRequest,
  NormalizedLegacySnapshot,
} from "./legacy-types.js";
import {
  assertAuditContext,
  assertExpectedRevision,
  assertId,
  assertListLimit,
  assertOptionalCursor,
  assertUtcTimestamp,
} from "./validation.js";

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u;
const ISO_UTC_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/u;
const TAG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/+-]*$/u;
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/u;

const LEGACY_EVENT_ENTITY_TYPES: readonly LegacySnapshotEventEntityType[] = [
  "project",
  "brief",
  "item",
  "milestone",
  "release",
  "decision",
];
const FORBIDDEN_PROTOTYPE_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "prototype",
  "constructor",
]);

type UnknownRecord = Readonly<Record<string, unknown>>;

function fail(message: string, field: string): never {
  throw invalidWrite(message, field);
}

function asObject(value: unknown, field: string): JsonObject {
  if (!isJsonObject(value)) {
    fail(`${field} must be an object.`, field);
  }
  return { ...value };
}

function requireValue(
  object: UnknownRecord,
  key: string,
  field: string,
): unknown {
  const value = object[key];
  if (value === undefined) {
    fail(`${field} is required.`, field);
  }
  return value;
}

function assertOnlyKeys(
  object: UnknownRecord,
  allowed: readonly string[],
  field: string,
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(object)) {
    if (!allowedSet.has(key)) {
      fail(`${field} contains an unsupported field.`, field);
    }
  }
}

function asArray(
  value: unknown,
  field: string,
  maxItems: number,
): readonly unknown[] {
  if (!Array.isArray(value)) {
    fail(`${field} must be an array.`, field);
  }
  if (value.length > maxItems) {
    fail(
      `${field} exceeds the maximum of ${String(maxItems)} entries.`,
      field,
    );
  }
  return value;
}

function asText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string") {
    fail(`${field} must be a string.`, field);
  }
  if (value.trim().length === 0) {
    fail(`${field} must not be empty.`, field);
  }
  if (value.length > maxLength) {
    fail(
      `${field} exceeds the maximum length of ${String(maxLength)}.`,
      field,
    );
  }
  if (value.includes("\u0000")) {
    fail(`${field} must not contain NUL characters.`, field);
  }
  return value;
}

function asNullableText(
  value: unknown,
  field: string,
  maxLength: number,
): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return asText(value, field, maxLength);
}

function asOptionalNullableText(
  object: UnknownRecord,
  key: string,
  field: string,
  maxLength: number,
): string | null {
  return asNullableText(object[key], field, maxLength);
}

function asBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    fail(`${field} must be a boolean.`, field);
  }
  return value;
}

function asInteger(
  value: unknown,
  field: string,
  minimum: number,
  maximum = Number.MAX_SAFE_INTEGER,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    fail(
      `${field} must be an integer between ${String(minimum)} and ${String(maximum)}.`,
      field,
    );
  }
  return value;
}

function asId(value: unknown, field: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 96 ||
    !ID_PATTERN.test(value)
  ) {
    fail(`${field} must be a valid legacy identifier.`, field);
  }
  return value;
}

function asNullableId(value: unknown, field: string): string | null {
  if (value === null) {
    return null;
  }
  return asId(value, field);
}

/**
 * Central Principal identifiers follow the Storage `assertId` rule (bounded
 * text), not the narrower legacy schema identifier pattern. A mapped principal
 * id such as `user@example.com` or a central id longer than 96 characters is a
 * valid stored mapping and must round-trip through persisted ImportReports.
 */
function asCentralId(value: unknown, field: string): string {
  return assertId(value, field);
}

function asNullableCentralId(value: unknown, field: string): string | null {
  if (value === null) {
    return null;
  }
  return asCentralId(value, field);
}

function asUtc(
  value: unknown,
  field: string,
): IsoUtcTimestamp {
  if (typeof value !== "string" || !ISO_UTC_PATTERN.test(value)) {
    fail(`${field} must be an ISO-8601 UTC timestamp.`, field);
  }
  try {
    return assertUtcTimestamp(value, field);
  } catch {
    fail(`${field} must be a real ISO-8601 UTC calendar time.`, field);
  }
}

function asNullableUtc(
  value: unknown,
  field: string,
): IsoUtcTimestamp | null {
  if (value === null || value === undefined) {
    return null;
  }
  return asUtc(value, field);
}

function asOptionalNullableUtc(
  object: UnknownRecord,
  key: string,
  field: string,
): IsoUtcTimestamp | null {
  return asNullableUtc(object[key], field);
}

/**
 * Reads a field that is a required key in schemaVersion 2 and one of the
 * documented later-optional v1 fields. In v1 an absent key means null; in v2
 * an absent key is a corrupt snapshot and is rejected instead of repaired.
 */
function requiredNullableText(
  object: UnknownRecord,
  key: string,
  field: string,
  maxLength: number,
  schemaVersion: 1 | 2,
): string | null {
  if (schemaVersion === 1) {
    return asOptionalNullableText(object, key, field, maxLength);
  }
  return asNullableText(requireValue(object, key, field), field, maxLength);
}

function requiredNullableUtc(
  object: UnknownRecord,
  key: string,
  field: string,
  schemaVersion: 1 | 2,
): IsoUtcTimestamp | null {
  if (schemaVersion === 1) {
    return asOptionalNullableUtc(object, key, field);
  }
  return asNullableUtc(requireValue(object, key, field), field);
}

function requiredNullableId(
  object: UnknownRecord,
  key: string,
  field: string,
  schemaVersion: 1 | 2,
): string | null {
  if (schemaVersion === 1) {
    return asNullableId(object[key] ?? null, field);
  }
  return asNullableId(requireValue(object, key, field), field);
}

function oneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  field: string,
): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    fail(`${field} has an unsupported value.`, field);
  }
  return value as T;
}

function assertUniqueIds(
  values: readonly string[],
  field: string,
): void {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) {
      fail(`${field} must not contain duplicate identifiers.`, field);
    }
    seen.add(value);
  }
}

function assertIdArray(
  value: unknown,
  field: string,
  maxItems: number,
): readonly string[] {
  const array = asArray(value, field, maxItems);
  const ids = array.map((entry, index) =>
    asId(entry, `${field}[${String(index)}]`),
  );
  assertUniqueIds(ids, field);
  return ids;
}

function assertLegacyJsonSafety(
  value: unknown,
  field: string,
  depth = 0,
): void {
  if (depth > MAX_LEGACY_JSON_DEPTH) {
    fail(`${field} exceeds the maximum JSON nesting depth.`, field);
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      assertLegacyJsonSafety(entry, field, depth + 1);
    }
    return;
  }
  if (!isJsonObject(value)) {
    return;
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_PROTOTYPE_KEYS.has(key)) {
      fail("A prototype-polluting field was rejected.", field);
    }
    if (isSensitiveKey(key)) {
      fail("A credential-like field was rejected.", field);
    }
    assertLegacyJsonSafety(value[key], field, depth + 1);
  }
}

function readTimestamps(
  value: unknown,
  field: string,
): LegacyTimestamps {
  const object = asObject(value, field);
  return {
    createdAt: asUtc(requireValue(object, "createdAt", `${field}.createdAt`), `${field}.createdAt`),
    updatedAt: asUtc(requireValue(object, "updatedAt", `${field}.updatedAt`), `${field}.updatedAt`),
  };
}

function assertTimestampsOrdered(
  timestamps: LegacyTimestamps,
  field: string,
): void {
  if (timestamps.updatedAt < timestamps.createdAt) {
    fail(`${field}.updatedAt must not be before createdAt.`, `${field}.updatedAt`);
  }
}

function readPolicy(value: unknown, schemaVersion: 1 | 2): LegacyPolicy {
  const field = "policy";
  const object = asObject(value, field);
  if (schemaVersion === 1) {
    assertOnlyKeys(object, ["overviewStrategy", "enforceDependencies"], field);
    return {
      overviewStrategy: oneOf(
        requireValue(object, "overviewStrategy", `${field}.overviewStrategy`),
        ["derive-before-write"] as const,
        `${field}.overviewStrategy`,
      ),
      enforceDependencies: asBoolean(
        requireValue(object, "enforceDependencies", `${field}.enforceDependencies`),
        `${field}.enforceDependencies`,
      ),
      requireBriefForItems: false,
    };
  }
  assertOnlyKeys(
    object,
    ["overviewStrategy", "enforceDependencies", "requireBriefForItems"],
    field,
  );
  return {
    overviewStrategy: oneOf(
      requireValue(object, "overviewStrategy", `${field}.overviewStrategy`),
      ["derive-before-write"] as const,
      `${field}.overviewStrategy`,
    ),
    enforceDependencies: asBoolean(
      requireValue(object, "enforceDependencies", `${field}.enforceDependencies`),
      `${field}.enforceDependencies`,
    ),
    requireBriefForItems: asBoolean(
      requireValue(
        object,
        "requireBriefForItems",
        `${field}.requireBriefForItems`,
      ),
      `${field}.requireBriefForItems`,
    ),
  };
}

function readPromotions(
  value: unknown,
  field: string,
): readonly Readonly<{ itemId: string; acceptanceId: string }>[] {
  const array = asArray(value, field, 100);
  const seen = new Set<string>();
  return array.map((entry, index) => {
    const entryField = `${field}[${String(index)}]`;
    const object = asObject(entry, entryField);
    assertOnlyKeys(object, ["itemId", "acceptanceId"], entryField);
    const itemId = asId(
      requireValue(object, "itemId", `${entryField}.itemId`),
      `${entryField}.itemId`,
    );
    if (seen.has(itemId)) {
      fail(`${field} must not contain duplicate item identifiers.`, field);
    }
    seen.add(itemId);
    return {
      itemId,
      acceptanceId: asId(
        requireValue(object, "acceptanceId", `${entryField}.acceptanceId`),
        `${entryField}.acceptanceId`,
      ),
    };
  });
}

function readExpectations(
  value: unknown,
  field: string,
): readonly LegacyExpectation[] {
  const array = asArray(value, field, 20);
  const seen = new Set<string>();
  return array.map((entry, index) => {
    const entryField = `${field}[${String(index)}]`;
    const object = asObject(entry, entryField);
    assertOnlyKeys(
      object,
      ["id", "kind", "description", "confirmedBy", "confirmedAt", "promotedTo"],
      entryField,
    );
    const id = asId(
      requireValue(object, "id", `${entryField}.id`),
      `${entryField}.id`,
    );
    if (seen.has(id)) {
      fail(`${field} must not contain duplicate identifiers.`, field);
    }
    seen.add(id);
    const confirmedBy = asOptionalNullableText(
      object,
      "confirmedBy",
      `${entryField}.confirmedBy`,
      200,
    );
    const confirmedAt = asOptionalNullableUtc(
      object,
      "confirmedAt",
      `${entryField}.confirmedAt`,
    );
    if ((confirmedBy === null) !== (confirmedAt === null)) {
      fail(
        `${entryField}.confirmedBy and confirmedAt must be provided together.`,
        entryField,
      );
    }
    return {
      id,
      kind: oneOf(
        requireValue(object, "kind", `${entryField}.kind`),
        ["outcome", "constraint", "non_goal"] as const,
        `${entryField}.kind`,
      ),
      description: asText(
        requireValue(object, "description", `${entryField}.description`),
        `${entryField}.description`,
        4_000,
      ),
      confirmedBy,
      confirmedAt,
      promotedTo: readPromotions(
        requireValue(object, "promotedTo", `${entryField}.promotedTo`),
        `${entryField}.promotedTo`,
      ),
    };
  });
}

function readNotes(
  value: unknown,
  field: string,
): readonly LegacyBriefNote[] {
  const array = asArray(value, field, 100);
  const seen = new Set<string>();
  return array.map((entry, index) => {
    const entryField = `${field}[${String(index)}]`;
    const object = asObject(entry, entryField);
    assertOnlyKeys(object, ["id", "at", "actor", "text"], entryField);
    const id = asId(
      requireValue(object, "id", `${entryField}.id`),
      `${entryField}.id`,
    );
    if (seen.has(id)) {
      fail(`${field} must not contain duplicate identifiers.`, field);
    }
    seen.add(id);
    return {
      id,
      at: asUtc(
        requireValue(object, "at", `${entryField}.at`),
        `${entryField}.at`,
      ),
      actor: asText(
        requireValue(object, "actor", `${entryField}.actor`),
        `${entryField}.actor`,
        200,
      ),
      text: asText(
        requireValue(object, "text", `${entryField}.text`),
        `${entryField}.text`,
        4_000,
      ),
    };
  });
}

function readBrief(
  value: unknown,
  field: string,
  schemaVersion: 1 | 2,
): LegacyBrief {
  const object = asObject(value, field);
  assertOnlyKeys(
    object,
    [
      "id",
      "title",
      "statement",
      "summary",
      "status",
      "expectations",
      "notes",
      "links",
      "source",
      "timestamps",
    ],
    field,
  );
  const timestamps = readTimestamps(
    requireValue(object, "timestamps", `${field}.timestamps`),
    `${field}.timestamps`,
  );
  assertTimestampsOrdered(timestamps, `${field}.timestamps`);
  const links = asObject(
    requireValue(object, "links", `${field}.links`),
    `${field}.links`,
  );
  assertOnlyKeys(links, ["itemIds", "decisionIds", "milestoneId"], `${field}.links`);
  const itemIds = assertIdArray(
    requireValue(links, "itemIds", `${field}.links.itemIds`),
    `${field}.links.itemIds`,
    100,
  );
  const decisionIds = assertIdArray(
    requireValue(links, "decisionIds", `${field}.links.decisionIds`),
    `${field}.links.decisionIds`,
    50,
  );
  const milestoneId = asNullableId(
    requireValue(links, "milestoneId", `${field}.links.milestoneId`),
    `${field}.links.milestoneId`,
  );
  const source = asObject(
    requireValue(object, "source", `${field}.source`),
    `${field}.source`,
  );
  assertOnlyKeys(source, ["sessionId", "capturedBy"], `${field}.source`);
  const status = oneOf(
    requireValue(object, "status", `${field}.status`),
    [
      "captured",
      "discussing",
      "shaped",
      "adopted",
      "parked",
      "rejected",
    ] as const,
    `${field}.status`,
  );
  if (
    status === "adopted" &&
    itemIds.length === 0 &&
    decisionIds.length === 0
  ) {
    fail(
      `${field} can only be adopted with at least one Item or Decision link.`,
      `${field}.status`,
    );
  }
  return {
    id: asId(requireValue(object, "id", `${field}.id`), `${field}.id`),
    title: asText(
      requireValue(object, "title", `${field}.title`),
      `${field}.title`,
      500,
    ),
    statement: asText(
      requireValue(object, "statement", `${field}.statement`),
      `${field}.statement`,
      20_000,
    ),
    summary: requiredNullableText(
      object,
      "summary",
      `${field}.summary`,
      20_000,
      schemaVersion,
    ),
    status,
    expectations: readExpectations(
      requireValue(object, "expectations", `${field}.expectations`),
      `${field}.expectations`,
    ),
    notes: readNotes(
      requireValue(object, "notes", `${field}.notes`),
      `${field}.notes`,
    ),
    links: { itemIds, decisionIds, milestoneId },
    source: {
      sessionId: asNullableId(
        requireValue(source, "sessionId", `${field}.source.sessionId`),
        `${field}.source.sessionId`,
      ),
      capturedBy: asText(
        requireValue(source, "capturedBy", `${field}.source.capturedBy`),
        `${field}.source.capturedBy`,
        200,
      ),
    },
    timestamps,
  };
}

function readAcceptance(
  value: unknown,
  field: string,
): readonly Readonly<{ id: string; description: string }>[] {
  const array = asArray(value, field, 20);
  const seen = new Set<string>();
  return array.map((entry, index) => {
    const entryField = `${field}[${String(index)}]`;
    const object = asObject(entry, entryField);
    assertOnlyKeys(object, ["id", "description"], entryField);
    const id = asId(
      requireValue(object, "id", `${entryField}.id`),
      `${entryField}.id`,
    );
    if (seen.has(id)) {
      fail(`${field} must not contain duplicate identifiers.`, field);
    }
    seen.add(id);
    return {
      id,
      description: asText(
        requireValue(object, "description", `${entryField}.description`),
        `${entryField}.description`,
        4_000,
      ),
    };
  });
}

function readCompletion(
  value: unknown,
  field: string,
  itemId: string,
): LegacyItemCompletion | null {
  if (value === null) {
    return null;
  }
  const object = asObject(value, field);
  assertOnlyKeys(
    object,
    ["resolution", "evidenceRefs", "closedAt", "closedBy", "duplicateOf"],
    field,
  );
  const resolution = oneOf(
    requireValue(object, "resolution", `${field}.resolution`),
    ["completed", "not_required", "duplicate"] as const,
    `${field}.resolution`,
  );
  const evidenceRefs = asArray(
    requireValue(object, "evidenceRefs", `${field}.evidenceRefs`),
    `${field}.evidenceRefs`,
    50,
  ).map((entry, index) =>
    asText(entry, `${field}.evidenceRefs[${String(index)}]`, 500),
  );
  const duplicateOf = asNullableId(
    requireValue(object, "duplicateOf", `${field}.duplicateOf`),
    `${field}.duplicateOf`,
  );
  if (resolution === "completed" && evidenceRefs.length === 0) {
    fail(
      `${field}.evidenceRefs must not be empty for completed resolution.`,
      `${field}.evidenceRefs`,
    );
  }
  if (resolution === "duplicate") {
    if (duplicateOf === null) {
      fail(
        `${field}.duplicateOf is required for duplicate resolution.`,
        `${field}.duplicateOf`,
      );
    }
    if (duplicateOf === itemId) {
      fail(
        `${field}.duplicateOf must not reference the item itself.`,
        `${field}.duplicateOf`,
      );
    }
  } else if (duplicateOf !== null) {
    fail(
      `${field}.duplicateOf must be null unless resolution is duplicate.`,
      `${field}.duplicateOf`,
    );
  }
  return {
    resolution,
    evidenceRefs,
    closedAt: asUtc(
      requireValue(object, "closedAt", `${field}.closedAt`),
      `${field}.closedAt`,
    ),
    closedBy: asText(
      requireValue(object, "closedBy", `${field}.closedBy`),
      `${field}.closedBy`,
      200,
    ),
    duplicateOf,
  };
}

function readItem(
  value: unknown,
  field: string,
  schemaVersion: 1 | 2,
): LegacyItem {
  const object = asObject(value, field);
  const id = asId(requireValue(object, "id", `${field}.id`), `${field}.id`);
  const timestamps = readTimestamps(
    requireValue(object, "timestamps", `${field}.timestamps`),
    `${field}.timestamps`,
  );
  assertTimestampsOrdered(timestamps, `${field}.timestamps`);
  const status = oneOf(
    requireValue(object, "status", `${field}.status`),
    ["todo", "in_progress", "done", "cancelled"] as const,
    `${field}.status`,
  );
  const completion = readCompletion(
    requireValue(object, "completion", `${field}.completion`),
    `${field}.completion`,
    id,
  );
  if (status === "done" && completion === null) {
    fail(
      `${field}.completion is required when the item is done.`,
      `${field}.completion`,
    );
  }
  if (status !== "done" && completion !== null) {
    fail(
      `${field}.completion must be null unless the item is done.`,
      `${field}.completion`,
    );
  }
  const blocked = asBoolean(
    requireValue(object, "blocked", `${field}.blocked`),
    `${field}.blocked`,
  );
  const blockReason = requiredNullableText(
    object,
    "blockReason",
    `${field}.blockReason`,
    4_000,
    schemaVersion,
  );
  if (blocked && blockReason === null) {
    fail(
      `${field}.blockReason is required when blocked is true.`,
      `${field}.blockReason`,
    );
  }
  if (!blocked && blockReason !== null) {
    fail(
      `${field}.blockReason must be null when blocked is false.`,
      `${field}.blockReason`,
    );
  }
  if ((status === "done" || status === "cancelled") && blocked) {
    fail(
      `${field}.blocked must be false for done or cancelled items.`,
      `${field}.blocked`,
    );
  }
  const parentId = asNullableId(
    requireValue(object, "parentId", `${field}.parentId`),
    `${field}.parentId`,
  );
  const dependencies = assertIdArray(
    requireValue(object, "dependencies", `${field}.dependencies`),
    `${field}.dependencies`,
    100,
  );
  if (parentId === id) {
    fail(`${field}.parentId must not reference the item itself.`, `${field}.parentId`);
  }
  if (dependencies.includes(id)) {
    fail(
      `${field}.dependencies must not reference the item itself.`,
      `${field}.dependencies`,
    );
  }
  return {
    id,
    kind: oneOf(
      requireValue(object, "kind", `${field}.kind`),
      ["feature", "task", "bug", "chore", "epic"] as const,
      `${field}.kind`,
    ),
    status,
    priority: oneOf(
      requireValue(object, "priority", `${field}.priority`),
      ["low", "medium", "high", "urgent"] as const,
      `${field}.priority`,
    ),
    title: asText(
      requireValue(object, "title", `${field}.title`),
      `${field}.title`,
      500,
    ),
    objective: requiredNullableText(
      object,
      "objective",
      `${field}.objective`,
      20_000,
      schemaVersion,
    ),
    parentId,
    dependencies,
    milestoneId: asNullableId(
      requireValue(object, "milestoneId", `${field}.milestoneId`),
      `${field}.milestoneId`,
    ),
    branch: asOptionalNullableText(object, "branch", `${field}.branch`, 500),
    acceptance: readAcceptance(
      requireValue(object, "acceptance", `${field}.acceptance`),
      `${field}.acceptance`,
    ),
    blocked,
    blockReason,
    completion,
    timestamps,
  };
}

function readMilestone(
  value: unknown,
  field: string,
  schemaVersion: 1 | 2,
): LegacyMilestone {
  const object = asObject(value, field);
  const timestamps = readTimestamps(
    requireValue(object, "timestamps", `${field}.timestamps`),
    `${field}.timestamps`,
  );
  assertTimestampsOrdered(timestamps, `${field}.timestamps`);
  return {
    id: asId(requireValue(object, "id", `${field}.id`), `${field}.id`),
    name: asText(
      requireValue(object, "name", `${field}.name`),
      `${field}.name`,
      500,
    ),
    objective: requiredNullableText(
      object,
      "objective",
      `${field}.objective`,
      20_000,
      schemaVersion,
    ),
    status: oneOf(
      requireValue(object, "status", `${field}.status`),
      ["open", "released", "cancelled"] as const,
      `${field}.status`,
    ),
    targetDate: requiredNullableUtc(
      object,
      "targetDate",
      `${field}.targetDate`,
      schemaVersion,
    ),
    releaseId: requiredNullableId(
      object,
      "releaseId",
      `${field}.releaseId`,
      schemaVersion,
    ),
    timestamps,
  };
}

function readRelease(
  value: unknown,
  field: string,
  schemaVersion: 1 | 2,
): LegacyRelease {
  const object = asObject(value, field);
  const timestamps = readTimestamps(
    requireValue(object, "timestamps", `${field}.timestamps`),
    `${field}.timestamps`,
  );
  assertTimestampsOrdered(timestamps, `${field}.timestamps`);
  const version = requireValue(object, "version", `${field}.version`);
  if (
    typeof version !== "string" ||
    version.length > 120 ||
    !SEMVER_PATTERN.test(version)
  ) {
    fail(
      `${field}.version must be a complete SemVer 2.0 version of at most 120 characters.`,
      `${field}.version`,
    );
  }
  const tag = requireValue(object, "tag", `${field}.tag`);
  if (
    typeof tag !== "string" ||
    tag.length > 120 ||
    !TAG_PATTERN.test(tag)
  ) {
    fail(`${field}.tag must be a valid release tag.`, `${field}.tag`);
  }
  const status = oneOf(
    requireValue(object, "status", `${field}.status`),
    ["prepared", "published", "discarded"] as const,
    `${field}.status`,
  );
  const includedItemIds = assertIdArray(
    requireValue(object, "includedItemIds", `${field}.includedItemIds`),
    `${field}.includedItemIds`,
    MAX_LEGACY_ENTITIES,
  );
  const excludedItems = asArray(
    requireValue(object, "excludedItems", `${field}.excludedItems`),
    `${field}.excludedItems`,
    MAX_LEGACY_ENTITIES,
  ).map((entry, index) => {
    const entryField = `${field}.excludedItems[${String(index)}]`;
    const exclusion = asObject(entry, entryField);
    assertOnlyKeys(exclusion, ["itemId", "reason"], entryField);
    return {
      itemId: asId(
        requireValue(exclusion, "itemId", `${entryField}.itemId`),
        `${entryField}.itemId`,
      ),
      reason: asText(
        requireValue(exclusion, "reason", `${entryField}.reason`),
        `${entryField}.reason`,
        4_000,
      ),
    };
  });
  const excludedIds = excludedItems.map((exclusion) => exclusion.itemId);
  assertUniqueIds(excludedIds, `${field}.excludedItems`);
  const publishedAt = requiredNullableUtc(
    object,
    "publishedAt",
    `${field}.publishedAt`,
    schemaVersion,
  );
  const rolledBackAt = asOptionalNullableUtc(
    object,
    "rolledBackAt",
    `${field}.rolledBackAt`,
  );
  const rollbackReason = asOptionalNullableText(
    object,
    "rollbackReason",
    `${field}.rollbackReason`,
    4_000,
  );
  const rolledBackToReleaseId = asNullableId(
    object["rolledBackToReleaseId"] ?? null,
    `${field}.rolledBackToReleaseId`,
  );
  if (schemaVersion === 2 && status === "published" && publishedAt === null) {
    fail(
      `${field}.publishedAt is required for a published release.`,
      `${field}.publishedAt`,
    );
  }
  if (rolledBackAt === null) {
    if (rollbackReason !== null || rolledBackToReleaseId !== null) {
      fail(
        `${field} rollback metadata requires rolledBackAt.`,
        `${field}.rolledBackAt`,
      );
    }
  } else {
    if (rollbackReason === null) {
      fail(
        `${field}.rollbackReason is required when rolledBackAt is set.`,
        `${field}.rollbackReason`,
      );
    }
    if (status !== "published") {
      fail(
        `${field} can only be rolled back when published.`,
        `${field}.status`,
      );
    }
    if (publishedAt !== null && rolledBackAt < publishedAt) {
      fail(
        `${field}.rolledBackAt must not be before publishedAt.`,
        `${field}.rolledBackAt`,
      );
    }
  }
  return {
    id: asId(requireValue(object, "id", `${field}.id`), `${field}.id`),
    milestoneId: asId(
      requireValue(object, "milestoneId", `${field}.milestoneId`),
      `${field}.milestoneId`,
    ),
    version,
    tag,
    status,
    includedItemIds,
    excludedItems,
    notes: requiredNullableText(
      object,
      "notes",
      `${field}.notes`,
      20_000,
      schemaVersion,
    ),
    publishedAt,
    rolledBackAt,
    rollbackReason,
    rolledBackToReleaseId,
    timestamps,
  };
}

function readDecision(
  value: unknown,
  field: string,
): Readonly<{ decision: LegacyDecision; defaultedTimestamps: boolean }> {
  const object = asObject(value, field);
  const decidedAt = asUtc(
    requireValue(object, "decidedAt", `${field}.decidedAt`),
    `${field}.decidedAt`,
  );
  let timestamps: LegacyTimestamps;
  let defaultedTimestamps = false;
  const timestampsValue = object["timestamps"];
  if (timestampsValue === undefined) {
    timestamps = { createdAt: decidedAt, updatedAt: decidedAt };
    defaultedTimestamps = true;
  } else {
    timestamps = readTimestamps(timestampsValue, `${field}.timestamps`);
    assertTimestampsOrdered(timestamps, `${field}.timestamps`);
  }
  return {
    decision: {
      id: asId(requireValue(object, "id", `${field}.id`), `${field}.id`),
      title: asText(
        requireValue(object, "title", `${field}.title`),
        `${field}.title`,
        500,
      ),
      rationale: asText(
        requireValue(object, "rationale", `${field}.rationale`),
        `${field}.rationale`,
        20_000,
      ),
      status: oneOf(
        requireValue(object, "status", `${field}.status`),
        ["proposed", "accepted", "superseded"] as const,
        `${field}.status`,
      ),
      decidedAt,
      actor: asText(
        requireValue(object, "actor", `${field}.actor`),
        `${field}.actor`,
        200,
      ),
      timestamps,
    },
    defaultedTimestamps,
  };
}

function readEvent(value: unknown, field: string): LegacySnapshotEvent {
  const object = asObject(value, field);
  return {
    id: asId(requireValue(object, "id", `${field}.id`), `${field}.id`),
    seq: asInteger(
      requireValue(object, "seq", `${field}.seq`),
      `${field}.seq`,
      1,
      MAX_LEGACY_EVENTS,
    ),
    at: asUtc(requireValue(object, "at", `${field}.at`), `${field}.at`),
    actor: asText(
      requireValue(object, "actor", `${field}.actor`),
      `${field}.actor`,
      200,
    ),
    action: asText(
      requireValue(object, "action", `${field}.action`),
      `${field}.action`,
      120,
    ),
    entityType: oneOf(
      requireValue(object, "entityType", `${field}.entityType`),
      LEGACY_EVENT_ENTITY_TYPES,
      `${field}.entityType`,
    ),
    entityId: asId(
      requireValue(object, "entityId", `${field}.entityId`),
      `${field}.entityId`,
    ),
    details: asObject(
      requireValue(object, "details", `${field}.details`),
      `${field}.details`,
    ),
  };
}

function assertReference(
  targetId: string | null,
  known: ReadonlySet<string>,
  field: string,
): void {
  if (targetId !== null && !known.has(targetId)) {
    fail(`${field} references an entity that is not in this snapshot.`, field);
  }
}

function assertItemGraph(items: readonly LegacyItem[]): void {
  const byId = new Map(items.map((item) => [item.id, item]));
  const knownIds = new Set(byId.keys());
  for (const item of items) {
    assertReference(item.parentId, knownIds, `item ${item.id}.parentId`);
    for (const dependency of item.dependencies) {
      assertReference(
        dependency,
        knownIds,
        `item ${item.id}.dependencies`,
      );
    }
    // Parent chain cycle detection.
    const seen = new Set<string>([item.id]);
    let current = item.parentId;
    while (current !== null) {
      if (seen.has(current)) {
        fail("Item parent references form a cycle.", "items");
      }
      seen.add(current);
      current = byId.get(current)?.parentId ?? null;
    }
  }

  // Dependency graph cycle detection.
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const visit = (id: string): void => {
    if (visited.has(id)) {
      return;
    }
    if (visiting.has(id)) {
      fail("Item dependency references form a cycle.", "items");
    }
    visiting.add(id);
    const item = byId.get(id);
    if (item !== undefined) {
      for (const dependency of item.dependencies) {
        visit(dependency);
      }
    }
    visiting.delete(id);
    visited.add(id);
  };
  for (const item of items) {
    visit(item.id);
  }
  for (const item of items) {
    if (item.completion !== null && item.completion.duplicateOf !== null) {
      assertReference(
        item.completion.duplicateOf,
        knownIds,
        `item ${item.id}.completion.duplicateOf`,
      );
    }
  }
}

function assertReleasePartitions(
  items: readonly LegacyItem[],
  milestones: readonly LegacyMilestone[],
  releases: readonly LegacyRelease[],
): void {
  const itemsById = new Map(items.map((item) => [item.id, item]));
  const milestonesById = new Map(
    milestones.map((milestone) => [milestone.id, milestone]),
  );
  const releasesById = new Map(releases.map((release) => [release.id, release]));
  const itemsByMilestone = new Map<string, string[]>();
  for (const item of items) {
    if (item.milestoneId !== null) {
      const list = itemsByMilestone.get(item.milestoneId) ?? [];
      list.push(item.id);
      itemsByMilestone.set(item.milestoneId, list);
    }
  }

  for (const release of releases) {
    const milestone = milestonesById.get(release.milestoneId);
    if (milestone === undefined) {
      fail(
        `Release ${release.id} references a missing milestone.`,
        "releases",
      );
    }
    const expected = itemsByMilestone.get(release.milestoneId) ?? [];
    const expectedSet = new Set(expected);
    const included = new Set(release.includedItemIds);
    const excluded = new Set(
      release.excludedItems.map((exclusion) => exclusion.itemId),
    );
    // Only a published slice claims to be the milestone's final release, so
    // only it must stay an exact partition of its current done items. Prepared
    // and discarded slices may drift while work continues: items can be added,
    // reopened or moved to another milestone, so they only need to exist.
    const isPublished = release.status === "published";
    for (const itemId of included) {
      if (excluded.has(itemId)) {
        fail(
          `Release ${release.id} cannot both include and exclude an item.`,
          "releases",
        );
      }
      if (isPublished ? !expectedSet.has(itemId) : !itemsById.has(itemId)) {
        fail(
          isPublished
            ? `Release ${release.id} includes an item outside its milestone.`
            : `Release ${release.id} includes an unknown item.`,
          "releases",
        );
      }
      if (isPublished && itemsById.get(itemId)?.status !== "done") {
        fail(
          `Release ${release.id} includes an item that is not done.`,
          "releases",
        );
      }
    }
    for (const itemId of excluded) {
      if (isPublished ? !expectedSet.has(itemId) : !itemsById.has(itemId)) {
        fail(
          isPublished
            ? `Release ${release.id} excludes an item outside its milestone.`
            : `Release ${release.id} excludes an unknown item.`,
          "releases",
        );
      }
    }
    if (
      isPublished &&
      included.size + excluded.size !== expected.length
    ) {
      fail(
        `Release ${release.id} must exactly partition its milestone items.`,
        "releases",
      );
    }
    if (
      release.status === "published" &&
      milestone !== undefined &&
      milestone.status !== "released"
    ) {
      fail(
        `Published release ${release.id} requires a released milestone.`,
        "releases",
      );
    }
  }

  for (const milestone of milestones) {
    if (milestone.status === "released") {
      if (milestone.releaseId === null) {
        fail(
          `Released milestone ${milestone.id} requires a release id.`,
          "milestones",
        );
      }
      const release = releasesById.get(milestone.releaseId);
      if (release === undefined) {
        fail(
          `Milestone ${milestone.id} references a missing release.`,
          "milestones",
        );
      }
      if (release.milestoneId !== milestone.id) {
        fail(
          `Milestone ${milestone.id} and release ${release.id} do not match.`,
          "milestones",
        );
      }
      if (release.status !== "published") {
        fail(
          `Milestone ${milestone.id} references an unpublished release.`,
          "milestones",
        );
      }
    } else if (milestone.releaseId !== null) {
      fail(
        `Milestone ${milestone.id} must not have a release id while ${milestone.status}.`,
        "milestones",
      );
    }
  }

  for (const release of releases) {
    if (release.rolledBackToReleaseId !== null) {
      if (release.rolledBackToReleaseId === release.id) {
        fail(
          `Release ${release.id} cannot roll back to itself.`,
          "releases",
        );
      }
      const target = releasesById.get(release.rolledBackToReleaseId);
      if (target === undefined) {
        fail(
          `Release ${release.id} references a missing rollback target.`,
          "releases",
        );
      }
      if (target.status !== "published") {
        fail(
          `Release ${release.id} rollback target must be published.`,
          "releases",
        );
      }
      if (release.rolledBackAt === null) {
        fail(
          `Release ${release.id} rollback target requires rolledBackAt.`,
          "releases",
        );
      }
    }
  }
}

function assertBriefLinks(
  briefs: readonly LegacyBrief[],
  itemIds: ReadonlySet<string>,
  decisionIds: ReadonlySet<string>,
  milestoneIds: ReadonlySet<string>,
): void {
  for (const brief of briefs) {
    for (const itemId of brief.links.itemIds) {
      assertReference(itemId, itemIds, `brief ${brief.id}.links.itemIds`);
    }
    for (const decisionId of brief.links.decisionIds) {
      assertReference(decisionId, decisionIds, `brief ${brief.id}.links.decisionIds`);
    }
    assertReference(
      brief.links.milestoneId,
      milestoneIds,
      `brief ${brief.id}.links.milestoneId`,
    );
  }
}

function assertExpectationPromotions(
  briefs: readonly LegacyBrief[],
  items: readonly LegacyItem[],
): void {
  const itemsById = new Map(items.map((item) => [item.id, item]));
  for (const brief of briefs) {
    for (const expectation of brief.expectations) {
      for (const promotion of expectation.promotedTo) {
        const item = itemsById.get(promotion.itemId);
        if (item === undefined) {
          fail(
            `Brief ${brief.id} expectation ${expectation.id} promotes to an Item that is not in this snapshot.`,
            "briefs",
          );
        }
        if (
          !item.acceptance.some(
            (criterion) => criterion.id === promotion.acceptanceId,
          )
        ) {
          fail(
            `Brief ${brief.id} expectation ${expectation.id} promotes to an acceptance criterion that the Item does not contain.`,
            "briefs",
          );
        }
      }
    }
  }
}

function assertEventReferences(
  events: readonly LegacySnapshotEvent[],
  projectId: string,
  idsByType: Readonly<Record<"brief" | "item" | "milestone" | "release" | "decision", ReadonlySet<string>>>,
): void {
  for (const event of events) {
    if (event.entityType === "project") {
      if (event.entityId !== projectId) {
        fail(
          `Event ${event.id} must reference the snapshot project.`,
          "events",
        );
      }
      continue;
    }
    assertReference(
      event.entityId,
      idsByType[event.entityType],
      `event ${event.id}.entityId`,
    );
  }
}

/**
 * Validates and normalises a parsed legacy snapshot. The caller is responsible
 * for limiting the raw bytes of a string input; this function enforces the same
 * bound for object inputs through canonicalisation.
 */
export function normalizeLegacySnapshot(
  value: unknown,
): NormalizedLegacySnapshot {
  assertLegacyJsonSafety(value, "snapshot");
  let canonicalPreview: string;
  try {
    canonicalPreview = canonicalJson(value, "snapshot");
  } catch {
    fail("snapshot must be valid bounded JSON.", "snapshot");
  }
  if (Buffer.byteLength(canonicalPreview, "utf8") > MAX_LEGACY_SNAPSHOT_BYTES) {
    fail(
      `snapshot exceeds the maximum allowed size of ${String(MAX_LEGACY_SNAPSHOT_BYTES)} bytes.`,
      "snapshot",
    );
  }

  const root = asObject(value, "snapshot");
  const schemaVersionValue = requireValue(root, "schemaVersion", "snapshot.schemaVersion");
  if (schemaVersionValue !== 1 && schemaVersionValue !== LEGACY_SCHEMA_VERSION) {
    fail(
      `snapshot.schemaVersion must be 1 or ${String(LEGACY_SCHEMA_VERSION)}.`,
      "snapshot.schemaVersion",
    );
  }
  const schemaVersion: 1 | 2 = schemaVersionValue;

  const warnings: string[] = [];
  const policy = readPolicy(
    requireValue(root, "policy", "snapshot.policy"),
    schemaVersion,
  );
  const timestamps = readTimestamps(
    requireValue(root, "timestamps", "snapshot.timestamps"),
    "snapshot.timestamps",
  );
  assertTimestampsOrdered(timestamps, "snapshot.timestamps");

  const items = asArray(
    requireValue(root, "items", "snapshot.items"),
    "snapshot.items",
    MAX_LEGACY_ENTITIES,
  ).map((entry, index) =>
    readItem(entry, `snapshot.items[${String(index)}]`, schemaVersion),
  );
  const milestones = asArray(
    requireValue(root, "milestones", "snapshot.milestones"),
    "snapshot.milestones",
    MAX_LEGACY_ENTITIES,
  ).map((entry, index) =>
    readMilestone(
      entry,
      `snapshot.milestones[${String(index)}]`,
      schemaVersion,
    ),
  );
  const releases = asArray(
    requireValue(root, "releases", "snapshot.releases"),
    "snapshot.releases",
    MAX_LEGACY_ENTITIES,
  ).map((entry, index) =>
    readRelease(entry, `snapshot.releases[${String(index)}]`, schemaVersion),
  );
  let defaultedDecisionTimestamps = 0;
  const decisions = asArray(
    requireValue(root, "decisions", "snapshot.decisions"),
    "snapshot.decisions",
    MAX_LEGACY_ENTITIES,
  ).map((entry, index) => {
    const parsed = readDecision(
      entry,
      `snapshot.decisions[${String(index)}]`,
    );
    if (parsed.defaultedTimestamps) {
      defaultedDecisionTimestamps += 1;
    }
    return parsed.decision;
  });

  let briefs: readonly LegacyBrief[];
  if (schemaVersion === 1) {
    if (root["briefs"] !== undefined) {
      fail(
        "snapshot.briefs is not part of a provable schemaVersion 1 snapshot.",
        "snapshot.briefs",
      );
    }
    briefs = [];
    warnings.push(
      "schemaVersion 1 was normalized to schemaVersion 2 by filling the empty Brief collection and policy defaults.",
    );
  } else {
    briefs = asArray(
      requireValue(root, "briefs", "snapshot.briefs"),
      "snapshot.briefs",
      MAX_LEGACY_ENTITIES,
    ).map((entry, index) =>
      readBrief(entry, `snapshot.briefs[${String(index)}]`, schemaVersion),
    );
  }

  const events = asArray(
    requireValue(root, "events", "snapshot.events"),
    "snapshot.events",
    MAX_LEGACY_EVENTS,
  ).map((entry, index) =>
    readEvent(entry, `snapshot.events[${String(index)}]`),
  );

  // The persisted ImportReport can hold at most MAX_LEGACY_ACTOR_MAPPINGS actor
  // records. Reject an oversized distinct-actor set before any transaction so a
  // batch cannot be partially imported and then fail while serialising its
  // report.
  const uniqueEventActors = new Set(events.map((event) => event.actor));
  if (uniqueEventActors.size > MAX_LEGACY_ACTOR_MAPPINGS) {
    fail(
      `snapshot.events exceed the maximum of ${String(MAX_LEGACY_ACTOR_MAPPINGS)} distinct actors.`,
      "snapshot.events",
    );
  }

  if (
    items.length +
      milestones.length +
      releases.length +
      decisions.length +
      briefs.length >
    MAX_LEGACY_ENTITIES
  ) {
    fail(
      `snapshot entities exceed the maximum of ${String(MAX_LEGACY_ENTITIES)}.`,
      "snapshot",
    );
  }
  if (defaultedDecisionTimestamps > 0) {
    warnings.push(
      `${String(defaultedDecisionTimestamps)} decision(s) had no timestamps; createdAt/updatedAt were normalized to decidedAt.`,
    );
  }

  assertUniqueIds(items.map((item) => item.id), "snapshot.items");
  assertUniqueIds(milestones.map((milestone) => milestone.id), "snapshot.milestones");
  assertUniqueIds(releases.map((release) => release.id), "snapshot.releases");
  assertUniqueIds(decisions.map((decision) => decision.id), "snapshot.decisions");
  assertUniqueIds(briefs.map((brief) => brief.id), "snapshot.briefs");

  const eventIds = new Set<string>();
  for (const [index, event] of events.entries()) {
    if (event.seq !== index + 1) {
      fail(
        "snapshot.events must have continuous sequence numbers starting at 1.",
        `snapshot.events[${String(index)}].seq`,
      );
    }
    if (eventIds.has(event.id)) {
      fail(
        "snapshot.events must not contain duplicate event ids.",
        "snapshot.events",
      );
    }
    eventIds.add(event.id);
  }

  const itemIds = new Set(items.map((item) => item.id));
  const milestoneIds = new Set(milestones.map((milestone) => milestone.id));
  const releaseIds = new Set(releases.map((release) => release.id));
  const decisionIds = new Set(decisions.map((decision) => decision.id));
  const idsByType = {
    brief: new Set(briefs.map((brief) => brief.id)),
    item: itemIds,
    milestone: milestoneIds,
    release: releaseIds,
    decision: decisionIds,
  };

  for (const item of items) {
    assertReference(item.milestoneId, milestoneIds, `item ${item.id}.milestoneId`);
  }
  assertItemGraph(items);
  assertReleasePartitions(items, milestones, releases);
  assertBriefLinks(briefs, itemIds, decisionIds, milestoneIds);
  assertExpectationPromotions(briefs, items);
  const projectId = asId(
    requireValue(root, "id", "snapshot.id"),
    "snapshot.id",
  );
  assertEventReferences(events, projectId, idsByType);

  return {
    schemaVersion,
    id: projectId,
    name: asText(
      requireValue(root, "name", "snapshot.name"),
      "snapshot.name",
      200,
    ),
    objective: asText(
      requireValue(root, "objective", "snapshot.objective"),
      "snapshot.objective",
      20_000,
    ),
    repositoryRoot: asText(
      requireValue(root, "repositoryRoot", "snapshot.repositoryRoot"),
      "snapshot.repositoryRoot",
      500,
    ),
    revision: asInteger(
      requireValue(root, "revision", "snapshot.revision"),
      "snapshot.revision",
      0,
    ),
    policy,
    timestamps,
    items,
    milestones,
    releases,
    decisions,
    briefs,
    events,
    warnings,
  };
}

function readActorMappings(
  value: unknown,
): readonly NormalizedLegacyActorMapping[] {
  if (value === undefined) {
    return [];
  }
  const array = asArray(value, "actorMappings", MAX_LEGACY_ACTOR_MAPPINGS);
  const seen = new Set<string>();
  const mappings = array.map((entry, index) => {
    const field = `actorMappings[${String(index)}]`;
    const object = asObject(entry, field);
    assertOnlyKeys(object, ["legacyActor", "principalId"], field);
    const legacyActor = asText(
      requireValue(object, "legacyActor", `${field}.legacyActor`),
      `${field}.legacyActor`,
      200,
    );
    if (seen.has(legacyActor)) {
      fail(
        "actorMappings must not contain duplicate legacy actors.",
        "actorMappings",
      );
    }
    seen.add(legacyActor);
    return {
      legacyActor,
      principalId: assertId(
        requireValue(object, "principalId", `${field}.principalId`),
        `${field}.principalId`,
      ),
    };
  });
  return mappings.sort((left, right) =>
    left.legacyActor < right.legacyActor
      ? -1
      : left.legacyActor > right.legacyActor
        ? 1
        : 0,
  );
}

function parseSnapshotInput(snapshot: unknown): {
  readonly rawSnapshot: string;
  readonly parsed: unknown;
} {
  if (typeof snapshot === "string") {
    if (Buffer.byteLength(snapshot, "utf8") > MAX_LEGACY_SNAPSHOT_BYTES) {
      fail(
        `snapshot exceeds the maximum allowed size of ${String(MAX_LEGACY_SNAPSHOT_BYTES)} bytes.`,
        "snapshot",
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(snapshot);
    } catch {
      fail("snapshot must be valid JSON.", "snapshot");
    }
    return { rawSnapshot: snapshot, parsed };
  }
  if (!isJsonObject(snapshot)) {
    fail("snapshot must be a JSON string or object.", "snapshot");
  }
  // TOCTOU defence: canonicalise and reparse the object into a detached deep
  // copy before scanning/validating. Caller-side mutation of any nested value
  // after this call can no longer change what is validated, fingerprinted or
  // persisted, and cannot introduce a sensitive key after the scan.
  let rawSnapshot: string;
  let parsed: unknown;
  try {
    rawSnapshot = canonicalJson(snapshot, "snapshot");
    parsed = JSON.parse(rawSnapshot) as unknown;
  } catch {
    fail("snapshot must be valid bounded JSON.", "snapshot");
  }
  if (
    Buffer.byteLength(rawSnapshot, "utf8") > MAX_LEGACY_SNAPSHOT_BYTES
  ) {
    fail(
      `snapshot exceeds the maximum allowed size of ${String(MAX_LEGACY_SNAPSHOT_BYTES)} bytes.`,
      "snapshot",
    );
  }
  assertLegacyJsonSafety(parsed, "snapshot");
  return { rawSnapshot, parsed };
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function deterministicLegacyActorId(
  projectId: string,
  legacyActor: string,
): string {
  return `legacy:${sha256Hex(`${projectId}\u0000${legacyActor}`).slice(0, 32)}`;
}

export function normalizeLegacyImportRequest(
  input: unknown,
): NormalizedLegacyImportRequest {
  const object = asObject(input, "input");
  assertOnlyKeys(
    object,
    [
      "projectId",
      "expectedRevision",
      "idempotencyKey",
      "audit",
      "eventId",
      "occurredAt",
      "snapshot",
      "actorMappings",
    ],
    "input",
  );
  const projectId = assertId(object["projectId"], "projectId");
  const expectedRevision = assertExpectedRevision(object["expectedRevision"]);
  const idempotencyKey = assertId(object["idempotencyKey"], "idempotencyKey");
  const audit = assertAuditContext(object["audit"]);
  const eventId = assertId(object["eventId"], "eventId");
  const occurredAt = assertUtcTimestamp(object["occurredAt"], "occurredAt");
  const parsed = parseSnapshotInput(object["snapshot"]);
  const snapshot = normalizeLegacySnapshot(parsed.parsed);
  const sourceFingerprint = sha256Hex(parsed.rawSnapshot);
  const actorMappings = readActorMappings(object["actorMappings"]);
  return {
    projectId,
    expectedRevision,
    idempotencyKey,
    audit,
    eventId,
    occurredAt,
    snapshot,
    rawSnapshot: parsed.rawSnapshot,
    sourceFingerprint,
    actorMappings,
  };
}

function stableActorFields(
  audit: NormalizedLegacyImportRequest["audit"],
): Readonly<Record<string, unknown>> {
  return {
    actorId: audit.actorId,
    actorKind: audit.actorKind,
    tenantId: audit.tenantId,
    authSubject: audit.authSubject,
    onBehalfOf: audit.onBehalfOf,
  };
}

export function computeLegacyImportRequestHash(
  request: NormalizedLegacyImportRequest,
): string {
  return computeRequestHash({
    kind: LEGACY_IMPORT_COMMAND_TYPE,
    projectId: request.projectId,
    expectedRevision: request.expectedRevision,
    sourceFingerprint: request.sourceFingerprint,
    actorMappings: request.actorMappings,
    actor: stableActorFields(request.audit),
    eventId: request.eventId,
    occurredAt: request.occurredAt,
  });
}

function readImportEntityCounts(value: unknown): LegacyImportEntityCounts {
  const object = asObject(value, "entityCounts");
  return {
    brief: asInteger(
      requireValue(object, "brief", "entityCounts.brief"),
      "entityCounts.brief",
      0,
      MAX_LEGACY_ENTITIES,
    ),
    item: asInteger(
      requireValue(object, "item", "entityCounts.item"),
      "entityCounts.item",
      0,
      MAX_LEGACY_ENTITIES,
    ),
    milestone: asInteger(
      requireValue(object, "milestone", "entityCounts.milestone"),
      "entityCounts.milestone",
      0,
      MAX_LEGACY_ENTITIES,
    ),
    release: asInteger(
      requireValue(object, "release", "entityCounts.release"),
      "entityCounts.release",
      0,
      MAX_LEGACY_ENTITIES,
    ),
    decision: asInteger(
      requireValue(object, "decision", "entityCounts.decision"),
      "entityCounts.decision",
      0,
      MAX_LEGACY_ENTITIES,
    ),
  };
}

function readImportActors(value: unknown): readonly LegacyImportActorRecord[] {
  const array = asArray(value, "actors", MAX_LEGACY_ACTOR_MAPPINGS);
  return array.map((entry, index) => {
    const field = `actors[${String(index)}]`;
    const object = asObject(entry, field);
    const actorKind = oneOf(
      requireValue(object, "actorKind", `${field}.actorKind`),
      ["mapped", "legacy"] as const,
      `${field}.actorKind`,
    );
    const mappedPrincipalId = asNullableCentralId(
      requireValue(object, "mappedPrincipalId", `${field}.mappedPrincipalId`),
      `${field}.mappedPrincipalId`,
    );
    if ((actorKind === "mapped") !== (mappedPrincipalId !== null)) {
      fail(
        `${field}.mappedPrincipalId does not match actorKind.`,
        field,
      );
    }
    return {
      legacyActor: asText(
        requireValue(object, "legacyActor", `${field}.legacyActor`),
        `${field}.legacyActor`,
        200,
      ),
      actorKind,
      legacyActorId: asText(
        requireValue(object, "legacyActorId", `${field}.legacyActorId`),
        `${field}.legacyActorId`,
        200,
      ),
      mappedPrincipalId,
    };
  });
}

function readWarnings(value: unknown): readonly string[] {
  const array = asArray(value, "warnings", MAX_LEGACY_WARNINGS);
  return array.map((entry, index) =>
    asText(entry, `warnings[${String(index)}]`, 500),
  );
}

/**
 * Parses a persisted idempotency/report payload. Any malformed stored value is
 * surfaced as STORAGE_FAILURE without echoing its content.
 */
export function parseStoredLegacyImportReport(
  value: unknown,
  expectedProjectId: string,
): LegacyImportReport {
  try {
    const object = asObject(value, "stored report");
    const kind = requireValue(object, "kind", "stored report.kind");
    if (kind !== LEGACY_IMPORT_COMMAND_TYPE) {
      throw storageFailure("A stored legacy import report is invalid.");
    }
    const sourceFingerprint = requireValue(
      object,
      "sourceFingerprint",
      "stored report.sourceFingerprint",
    );
    if (
      typeof sourceFingerprint !== "string" ||
      !FINGERPRINT_PATTERN.test(sourceFingerprint)
    ) {
      throw storageFailure("A stored legacy import report is invalid.");
    }
    const targetProjectId = assertId(
      requireValue(object, "targetProjectId", "stored report.targetProjectId"),
      "stored report.targetProjectId",
    );
    if (targetProjectId !== expectedProjectId) {
      throw storageFailure("A stored legacy import report is invalid.");
    }
    return {
      kind: LEGACY_IMPORT_COMMAND_TYPE,
      importId: assertId(
        requireValue(object, "importId", "stored report.importId"),
        "stored report.importId",
      ),
      sourceFingerprint,
      sourceProjectId: asId(
        requireValue(
          object,
          "sourceProjectId",
          "stored report.sourceProjectId",
        ),
        "stored report.sourceProjectId",
      ),
      sourceRevision: asInteger(
        requireValue(object, "sourceRevision", "stored report.sourceRevision"),
        "stored report.sourceRevision",
        0,
      ),
      targetProjectId,
      centralRevision: asInteger(
        requireValue(
          object,
          "centralRevision",
          "stored report.centralRevision",
        ),
        "stored report.centralRevision",
        1,
      ),
      entityCounts: readImportEntityCounts(
        requireValue(object, "entityCounts", "stored report.entityCounts"),
      ),
      legacyEventCount: asInteger(
        requireValue(
          object,
          "legacyEventCount",
          "stored report.legacyEventCount",
        ),
        "stored report.legacyEventCount",
        0,
        MAX_LEGACY_EVENTS,
      ),
      mappedActorCount: asInteger(
        requireValue(
          object,
          "mappedActorCount",
          "stored report.mappedActorCount",
        ),
        "stored report.mappedActorCount",
        0,
        MAX_LEGACY_ACTOR_MAPPINGS,
      ),
      unmappedActorCount: asInteger(
        requireValue(
          object,
          "unmappedActorCount",
          "stored report.unmappedActorCount",
        ),
        "stored report.unmappedActorCount",
        0,
        MAX_LEGACY_ACTOR_MAPPINGS,
      ),
      actors: readImportActors(
        requireValue(object, "actors", "stored report.actors"),
      ),
      warnings: readWarnings(
        requireValue(object, "warnings", "stored report.warnings"),
      ),
      importedAt: asUtc(
        requireValue(object, "importedAt", "stored report.importedAt"),
        "stored report.importedAt",
      ),
      importedByActorId: assertId(
        requireValue(
          object,
          "importedByActorId",
          "stored report.importedByActorId",
        ),
        "stored report.importedByActorId",
      ),
      replay: asBoolean(
        requireValue(object, "replay", "stored report.replay"),
        "stored report.replay",
      ),
    };
  } catch (error) {
    if (error instanceof StorageError && error.code === "STORAGE_FAILURE") {
      throw error;
    }
    throw storageFailure("A stored legacy import report is invalid.");
  }
}

export function normalizeExportInput(
  input: unknown,
): ExportLegacySnapshotInput {
  const object = asObject(input, "input");
  assertOnlyKeys(
    object,
    ["projectId", "audit", "repositoryRoot", "exportedAt"],
    "input",
  );
  return {
    projectId: assertId(object["projectId"], "projectId"),
    audit: assertAuditContext(object["audit"]),
    repositoryRoot: asText(
      object["repositoryRoot"],
      "repositoryRoot",
      500,
    ),
    exportedAt: asUtc(object["exportedAt"], "exportedAt"),
  };
}

export function normalizeGetLegacyImportInput(
  input: unknown,
): GetLegacyImportInput {
  const object = asObject(input, "input");
  assertOnlyKeys(object, ["projectId", "importId", "audit"], "input");
  return {
    projectId: assertId(object["projectId"], "projectId"),
    importId: assertId(object["importId"], "importId"),
    audit: assertAuditContext(object["audit"]),
  };
}

export function normalizeListLegacyImportsInput(
  input: unknown,
): Readonly<{
  projectId: string;
  audit: NormalizedLegacyImportRequest["audit"];
  limit: number;
  cursor?: string;
}> {
  const object = asObject(input, "input");
  assertOnlyKeys(object, ["projectId", "audit", "limit", "cursor"], "input");
  const cursor = assertOptionalCursor(object["cursor"]);
  return {
    projectId: assertId(object["projectId"], "projectId"),
    audit: assertAuditContext(object["audit"]),
    limit: assertListLimit(object["limit"]),
    ...(cursor === undefined ? {} : { cursor }),
  };
}

export function normalizeListLegacyEventsInput(
  input: unknown,
): Readonly<{
  projectId: string;
  audit: NormalizedLegacyImportRequest["audit"];
  importId?: string;
  limit: number;
  cursor?: string;
}> {
  const object = asObject(input, "input");
  assertOnlyKeys(
    object,
    ["projectId", "audit", "importId", "limit", "cursor"],
    "input",
  );
  const importIdValue = object["importId"];
  const importId =
    importIdValue === undefined
      ? undefined
      : assertId(importIdValue, "importId");
  const cursor = assertOptionalCursor(object["cursor"]);
  return {
    projectId: assertId(object["projectId"], "projectId"),
    audit: assertAuditContext(object["audit"]),
    ...(importId === undefined ? {} : { importId }),
    limit: assertListLimit(object["limit"]),
    ...(cursor === undefined ? {} : { cursor }),
  };
}

export interface LegacyImportCursor {
  readonly importedAt: IsoUtcTimestamp;
  readonly id: string;
}

function decodeLegacyCursor(
  cursor: string,
  kind: string,
): UnknownRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8"),
    );
  } catch {
    throw invalidRead("cursor must be a valid cursor.", "cursor");
  }
  if (!isJsonObject(parsed) || parsed["v"] !== 1 || parsed["kind"] !== kind) {
    throw invalidRead("cursor must be a valid cursor.", "cursor");
  }
  return { ...parsed };
}

export function encodeLegacyImportCursor(
  cursor: LegacyImportCursor,
): string {
  return encodeCursor({
    v: 1,
    kind: "legacy-import",
    importedAt: cursor.importedAt,
    id: cursor.id,
  });
}

export function decodeLegacyImportCursor(
  cursor: string,
): LegacyImportCursor {
  const decoded = decodeLegacyCursor(cursor, "legacy-import");
  try {
    return {
      importedAt: asUtc(decoded["importedAt"], "cursor.importedAt"),
      id: assertId(decoded["id"], "cursor.id"),
    };
  } catch {
    throw invalidRead("cursor must be a valid cursor.", "cursor");
  }
}

export function encodeLegacyEventCursor(legacySeq: number): string {
  return encodeCursor({ v: 1, kind: "legacy-event", legacySeq });
}

export function decodeLegacyEventCursor(cursor: string): number {
  const decoded = decodeLegacyCursor(cursor, "legacy-event");
  try {
    return asInteger(decoded["legacySeq"], "cursor.legacySeq", 1);
  } catch {
    throw invalidRead("cursor must be a valid cursor.", "cursor");
  }
}

export type { JsonObject };