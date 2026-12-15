/**
 * I008 legacy `.ai-project` import and one-way export Storage.
 *
 * The class deliberately has no raw SQL escape hatch. Import is an explicit,
 * re-authorized transactional command: it loads the current project/principal/
 * membership from the database, deduplicates by raw-source fingerprint, checks
 * the target revision, rejects entity or legacy-event identity collisions and
 * writes entities, raw legacy events, the import batch, the fixed
 * `project.update` audit event and the idempotency response atomically.
 *
 * Export is read-only. It builds a deterministic schemaVersion 2 snapshot in
 * memory from the current Project, entities, central audit events and persisted
 * legacy events; it never writes files, revision, audit, idempotency or Outbox.
 */
import { randomUUID } from "node:crypto";
import { DomainError } from "@pm-platform/core";
import type { AuditContext, IsoUtcTimestamp, Project } from "@pm-platform/core";
import {
  StorageError,
  invalidRead,
  invalidWrite,
  revisionConflict,
  storageFailure,
} from "./errors.js";
import {
  computeRequestHash,
  isJsonObject,
  parseJsonObjectColumn,
} from "./json.js";
import type { JsonObject, JsonValue } from "./json.js";
import {
  LEGACY_IMPORT_COMMAND_TYPE,
  MAX_LEGACY_EXPORT_ENTITIES,
  MAX_LEGACY_EXPORT_EVENTS,
  MAX_LEGACY_WARNINGS,
} from "./legacy-types.js";
import type {
  ExportLegacySnapshotInput,
  GetLegacyImportInput,
  LegacyEntityInsert,
  LegacyEventList,
  LegacyEventRecord,
  LegacyExportResult,
  LegacyExportSnapshot,
  LegacyImportActorRecord,
  LegacyImportList,
  LegacyImportRecord,
  LegacyImportReport,
  LegacyImportSnapshotInput,
  LegacyImportSummary,
  ListLegacyEventsInput,
  ListLegacyImportsInput,
  NormalizedLegacySnapshot,
} from "./legacy-types.js";
import {
  computeLegacyImportRequestHash,
  decodeLegacyEventCursor,
  decodeLegacyImportCursor,
  deterministicLegacyActorId,
  encodeLegacyEventCursor,
  encodeLegacyImportCursor,
  normalizeExportInput,
  normalizeGetLegacyImportInput,
  normalizeLegacyImportRequest,
  normalizeLegacySnapshot,
  normalizeListLegacyEventsInput,
  normalizeListLegacyImportsInput,
  parseStoredLegacyImportReport,
  sha256Hex,
} from "./legacy-validation.js";
import {
  applyEntityChange,
  findIdempotencyRecord,
  findPrincipal,
  findProject,
  insertAuditEvent,
  insertIdempotencyRecord,
  loadAuthorization,
  translateStorageError,
} from "./postgres-storage.js";
import { parseAuditEventRow, parseEntityRow } from "./rows.js";
import { runMigrations } from "./schema.js";
import type { MigrationResult } from "./schema.js";
import type { SqlRow, SqlRunner, SqlTransaction } from "./sql.js";
import type {
  AuditEventRecord,
  EntityRecord,
  EntityType,
} from "./types.js";
import {
  assertAuditContext,
  assertEntityType,
  assertUtcTimestamp,
  toSafeInteger,
} from "./validation.js";

const LEGACY_READ_ACTOR = "project.read";

const ENTITY_ORDER: readonly EntityType[] = [
  "brief",
  "item",
  "milestone",
  "release",
  "decision",
];

function idempotencyConflict(): StorageError {
  return new StorageError(
    "IDEMPOTENCY_CONFLICT",
    "The idempotency key was already used with a different request payload.",
  );
}

function firstRow(row: SqlRow | undefined): SqlRow {
  if (row === undefined) {
    throw storageFailure("The database did not return the expected row.");
  }
  return row;
}

function rowString(row: SqlRow, column: string): string {
  const value = row[column];
  if (typeof value !== "string" || value.length === 0) {
    throw storageFailure(`Stored column ${column} is invalid.`);
  }
  return value;
}

function rowOptionalString(row: SqlRow, column: string): string | null {
  const value = row[column];
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== "string") {
    throw storageFailure(`Stored column ${column} is invalid.`);
  }
  return value;
}

function rowInteger(row: SqlRow, column: string): number {
  return toSafeInteger(row[column], `stored column ${column}`);
}

function rowUtc(row: SqlRow, column: string): IsoUtcTimestamp {
  const value = rowString(row, column);
  try {
    return assertUtcTimestamp(value, `stored column ${column}`);
  } catch {
    throw storageFailure(`Stored column ${column} is not a UTC timestamp.`);
  }
}

function isLegacyId(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 96 &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(value)
  );
}

function assertLegacyId(value: string, field: string): string {
  if (!isLegacyId(value)) {
    throw invalidRead(
      `${field} cannot be represented in a legacy schemaVersion 2 snapshot.`,
      field,
    );
  }
  return value;
}

function assertLegacyActor(value: string, field: string): string {
  if (value.length === 0 || value.length > 200) {
    throw invalidRead(
      `${field} cannot be represented in a legacy schemaVersion 2 snapshot.`,
      field,
    );
  }
  return value;
}

function assertLegacyAction(value: string, field: string): string {
  if (value.length === 0 || value.length > 120) {
    throw invalidRead(
      `${field} cannot be represented in a legacy schemaVersion 2 snapshot.`,
      field,
    );
  }
  return value;
}

function limitWarnings(warnings: readonly string[]): readonly string[] {
  if (warnings.length <= MAX_LEGACY_WARNINGS) {
    return warnings;
  }
  return [
    ...warnings.slice(0, MAX_LEGACY_WARNINGS - 1),
    "Additional compatibility warnings were omitted from this bounded report.",
  ];
}

class WarningCollector {
  readonly #warnings: string[] = [];
  #truncated = false;

  add(message: string): void {
    if (this.#warnings.includes(message)) {
      return;
    }
    if (this.#warnings.length < MAX_LEGACY_WARNINGS - 1) {
      this.#warnings.push(message);
      return;
    }
    this.#truncated = true;
  }

  finish(): readonly string[] {
    if (!this.#truncated) {
      return [...this.#warnings];
    }
    return [
      ...this.#warnings,
      "Additional compatibility warnings were omitted from this bounded export.",
    ];
  }
}

function metadataOf(data: JsonObject): JsonObject | null {
  const value = data["legacyMetadata"];
  return isJsonObject(value) ? value : null;
}

function jsonArray(value: JsonValue | undefined): readonly unknown[] {
  return Array.isArray(value) ? (value as readonly unknown[]) : [];
}

function jsonObjects(value: JsonValue | undefined): readonly JsonObject[] {
  return jsonArray(value).filter((entry): entry is JsonObject =>
    isJsonObject(entry),
  );
}

function jsonArrayOrEmpty(value: JsonValue | undefined): readonly JsonValue[] {
  return Array.isArray(value) ? (value as readonly JsonValue[]) : [];
}

function coreText(data: JsonObject, key: string): string {
  const value = data[key];
  if (typeof value !== "string" || value.length === 0) {
    throw storageFailure(
      `Stored entity data is missing required field ${key}.`,
    );
  }
  return value;
}

function coreNullableText(data: JsonObject, key: string): string | null {
  const value = data[key];
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== "string") {
    throw storageFailure(
      `Stored entity data field ${key} is invalid.`,
    );
  }
  return value;
}

function coreBoolean(data: JsonObject, key: string): boolean {
  const value = data[key];
  if (typeof value !== "boolean") {
    throw storageFailure(
      `Stored entity data field ${key} is invalid.`,
    );
  }
  return value;
}

function coreStringArray(data: JsonObject, key: string): readonly string[] {
  const value = data[key];
  if (!Array.isArray(value)) {
    throw storageFailure(
      `Stored entity data field ${key} is invalid.`,
    );
  }
  return (value as readonly unknown[]).map((entry) => {
    if (typeof entry !== "string" || entry.length === 0) {
      throw storageFailure(
        `Stored entity data field ${key} is invalid.`,
      );
    }
    return entry;
  });
}

function coreTimestamps(entity: EntityRecord): JsonObject {
  return {
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt,
  };
}

function mapEntityMetadata(data: JsonObject): JsonObject | null {
  return metadataOf(data);
}

function buildBriefExport(
  entity: EntityRecord,
  warnings: WarningCollector,
): JsonObject {
  const data = entity.data;
  const metadata = mapEntityMetadata(data);
  const coreExpectations = data["expectations"];
  if (!Array.isArray(coreExpectations)) {
    throw storageFailure("Stored Brief expectations are invalid.");
  }
  const metadataExpectations = jsonObjects(metadata?.["expectations"]);
  const metadataById = new Map<string, JsonObject>();
  for (const entry of metadataExpectations) {
    if (typeof entry["id"] === "string") {
      metadataById.set(entry["id"], entry);
    }
  }
  let usedDefaultConfirmation = false;
  const expectations = (coreExpectations as readonly unknown[]).map((entry) => {
    if (!isJsonObject(entry)) {
      throw storageFailure("Stored Brief expectations are invalid.");
    }
    const id = coreText(entry, "id");
    const description = coreText(entry, "description");
    const kind = coreText(entry, "kind");
    if (kind !== "outcome" && kind !== "constraint" && kind !== "non_goal") {
      throw storageFailure("Stored Brief expectation kind is invalid.");
    }
    const metadataEntry = metadataById.get(id);
    if (metadataEntry === undefined) {
      usedDefaultConfirmation = true;
    }
    return {
      id,
      kind,
      description,
      confirmedBy:
        typeof metadataEntry?.["confirmedBy"] === "string"
          ? metadataEntry["confirmedBy"]
          : null,
      confirmedAt:
        typeof metadataEntry?.["confirmedAt"] === "string"
          ? metadataEntry["confirmedAt"]
          : null,
      promotedTo: jsonArrayOrEmpty(metadataEntry?.["promotedTo"]),
    };
  });
  if (usedDefaultConfirmation) {
    warnings.add(
      "Brief expectation confirmation metadata is not part of the central Core model; schema defaults were emitted for affected expectations.",
    );
  }

  let notes: readonly JsonObject[] = [];
  const metadataNotes = metadata?.["notes"];
  if (Array.isArray(metadataNotes)) {
    notes = jsonObjects(metadataNotes);
  }
  let source: JsonValue = metadata?.["source"] ?? {
    sessionId: null,
    capturedBy: "central",
  };
  if (!isJsonObject(source)) {
    source = { sessionId: null, capturedBy: "central" };
    warnings.add(
      'Brief source is not part of the central Core model; capturedBy defaulted to "central".',
    );
  }

  return {
    id: entity.entityId,
    title: coreText(data, "title"),
    statement: coreText(data, "statement"),
    summary: coreNullableText(data, "summary"),
    status: coreText(data, "status"),
    expectations,
    notes,
    links: {
      itemIds: coreStringArray(data, "itemIds"),
      decisionIds: coreStringArray(data, "decisionIds"),
      milestoneId: coreNullableText(data, "milestoneId"),
    },
    source,
    timestamps: coreTimestamps(entity),
  };
}

function buildItemExport(
  entity: EntityRecord,
  warnings: WarningCollector,
): JsonObject {
  const data = entity.data;
  const metadata = mapEntityMetadata(data);
  const completionValue = data["completion"];
  let completion: JsonObject | null = null;
  if (completionValue !== null && completionValue !== undefined) {
    if (!isJsonObject(completionValue)) {
      throw storageFailure("Stored Item completion is invalid.");
    }
    let closedBy = metadata?.["completionClosedBy"];
    if (typeof closedBy !== "string" || closedBy.length === 0) {
      closedBy = "unknown";
      warnings.add(
        'Item completion.closedBy is not part of the central Core model; "unknown" was emitted where legacy metadata was unavailable.',
      );
    }
    completion = {
      resolution: coreText(completionValue, "resolution"),
      evidenceRefs: coreStringArray(completionValue, "evidenceRefs"),
      closedAt: coreText(completionValue, "closedAt"),
      closedBy,
      duplicateOf: coreNullableText(completionValue, "duplicateOf"),
    };
  }
  return {
    id: entity.entityId,
    kind: coreText(data, "kind"),
    status: coreText(data, "status"),
    priority: coreText(data, "priority"),
    title: coreText(data, "title"),
    objective: coreNullableText(data, "objective"),
    parentId: coreNullableText(data, "parentId"),
    dependencies: coreStringArray(data, "dependencies"),
    milestoneId: coreNullableText(data, "milestoneId"),
    branch: coreNullableText(data, "branch"),
    acceptance: Array.isArray(data["acceptance"]) ? data["acceptance"] : [],
    blocked: coreBoolean(data, "blocked"),
    blockReason: coreNullableText(data, "blockReason"),
    completion,
    timestamps: coreTimestamps(entity),
  };
}

function buildMilestoneExport(
  entity: EntityRecord,
  releases: readonly EntityRecord[],
  warnings: WarningCollector,
): JsonObject {
  const data = entity.data;
  const metadata = mapEntityMetadata(data);
  let releaseId = metadata?.["releaseId"];
  if (typeof releaseId !== "string") {
    releaseId = null;
  }
  if (releaseId === null && coreText(data, "status") === "released") {
    const published = releases
      .filter((release) => release.data["status"] === "published")
      .filter((release) => release.data["milestoneId"] === entity.entityId)
      .sort((left, right) =>
        left.entityId < right.entityId
          ? -1
          : left.entityId > right.entityId
            ? 1
            : 0,
      );
    const fallback = published[0];
    if (fallback !== undefined) {
      releaseId = fallback.entityId;
      warnings.add(
        "Released Milestone releaseId was derived from the matching published Release because legacy metadata was unavailable.",
      );
    }
  }
  return {
    id: entity.entityId,
    name: coreText(data, "name"),
    objective: coreNullableText(data, "objective"),
    status: coreText(data, "status"),
    targetDate: coreNullableText(data, "targetDate"),
    releaseId,
    timestamps: coreTimestamps(entity),
  };
}

function buildReleaseExport(
  entity: EntityRecord,
  warnings: WarningCollector,
): JsonObject {
  const data = entity.data;
  const metadata = mapEntityMetadata(data);
  const status = coreText(data, "status");
  const metadataPublishedAt = metadata?.["publishedAt"];
  const publishedAt =
    typeof metadataPublishedAt === "string" ? metadataPublishedAt : null;
  if (status === "published" && publishedAt === null) {
    warnings.add(
      "Release publishedAt is not part of the central Core model; null was emitted when legacy metadata was unavailable.",
    );
  }
  const excludedValue = data["excludedItems"];
  if (!Array.isArray(excludedValue)) {
    throw storageFailure("Stored Release exclusions are invalid.");
  }
  const excludedItems = excludedValue.map((entry) => {
    if (!isJsonObject(entry)) {
      throw storageFailure("Stored Release exclusions are invalid.");
    }
    return {
      itemId: coreText(entry, "itemId"),
      reason: coreText(entry, "reason"),
    };
  });
  return {
    id: entity.entityId,
    milestoneId: coreText(data, "milestoneId"),
    version: coreText(data, "version"),
    tag: coreText(data, "tag"),
    status,
    includedItemIds: coreStringArray(data, "includedItemIds"),
    excludedItems,
    notes: coreNullableText(data, "notes"),
    publishedAt,
    rolledBackAt:
      typeof metadata?.["rolledBackAt"] === "string"
        ? metadata["rolledBackAt"]
        : null,
    rollbackReason:
      typeof metadata?.["rollbackReason"] === "string"
        ? metadata["rollbackReason"]
        : null,
    rolledBackToReleaseId:
      typeof metadata?.["rolledBackToReleaseId"] === "string"
        ? metadata["rolledBackToReleaseId"]
        : null,
    timestamps: coreTimestamps(entity),
  };
}

function buildDecisionExport(
  entity: EntityRecord,
  warnings: WarningCollector,
): JsonObject {
  const data = entity.data;
  const metadata = mapEntityMetadata(data);
  let actor = metadata?.["actor"];
  if (typeof actor !== "string" || actor.length === 0) {
    actor = "central";
    warnings.add(
      'Decision actor is not part of the central Core model; "central" was emitted where legacy metadata was unavailable.',
    );
  }
  return {
    id: entity.entityId,
    title: coreText(data, "title"),
    rationale: coreText(data, "rationale"),
    status: coreText(data, "status"),
    decidedAt: coreText(data, "decidedAt"),
    actor,
    timestamps: coreTimestamps(entity),
  };
}

type EntityIdIndex = Readonly<Record<EntityType, ReadonlySet<string>>>;

function indexEntityIds(entities: readonly EntityRecord[]): EntityIdIndex {
  const index: Record<EntityType, Set<string>> = {
    brief: new Set<string>(),
    item: new Set<string>(),
    milestone: new Set<string>(),
    release: new Set<string>(),
    decision: new Set<string>(),
  };
  for (const entity of entities) {
    index[entity.entityType].add(entity.entityId);
  }
  return index;
}

interface ExportEventTarget {
  readonly entityType: NormalizedLegacySnapshot["events"][number]["entityType"];
  readonly entityId: string;
  readonly deletedEntity: JsonObject | null;
}

function resolveExportEventTarget(
  entityType: NormalizedLegacySnapshot["events"][number]["entityType"],
  entityId: string,
  projectId: string,
  entityIds: EntityIdIndex,
): ExportEventTarget {
  if (entityType === "project") {
    return { entityType: "project", entityId: projectId, deletedEntity: null };
  }
  if (entityIds[entityType].has(entityId)) {
    return { entityType, entityId, deletedEntity: null };
  }
  // A historical event may outlive a deleted entity. The legacy schema requires
  // non-project events to reference an entity in the same snapshot, so the
  // event is rewritten as a project event and the original target is retained
  // in `details.deletedEntity` instead of silently dropping history.
  return {
    entityType: "project",
    entityId: projectId,
    deletedEntity: { entityType, entityId },
  };
}

function copyEventDetails(
  details: JsonObject | null,
  removeForbiddenSource: string,
): Record<string, JsonValue> {
  const copy: Record<string, JsonValue> = { ...(details ?? {}) };
  // Only the exporter may write an authoritative source/deletion marker.
  delete copy[removeForbiddenSource];
  delete copy["deletedEntity"];
  return copy;
}

/**
 * Pure export mapping. Callers supply already-authorized database snapshots;
 * the function only orders and maps them into a deterministic schemaVersion 2
 * shape. No filesystem, clock or database access happens here.
 */
export function buildLegacyExportSnapshot(input: {
  readonly project: Project;
  readonly revision: number;
  readonly entities: readonly EntityRecord[];
  readonly auditEvents: readonly AuditEventRecord[];
  readonly legacyEvents: readonly LegacyEventRecord[];
  readonly repositoryRoot: string;
  readonly exportedAt: IsoUtcTimestamp;
}): Readonly<{
  snapshot: LegacyExportSnapshot;
  warnings: readonly string[];
}> {
  const warnings = new WarningCollector();
  const projectId = input.project.id;
  const entitiesByType = new Map<EntityType, EntityRecord[]>();
  for (const entityType of ENTITY_ORDER) {
    entitiesByType.set(entityType, []);
  }
  for (const entity of input.entities) {
    const list = entitiesByType.get(entity.entityType);
    if (list === undefined) {
      throw storageFailure("Stored entity type is invalid.");
    }
    list.push(entity);
  }
  for (const list of entitiesByType.values()) {
    list.sort((left, right) =>
      left.entityId < right.entityId
        ? -1
        : left.entityId > right.entityId
          ? 1
          : 0,
    );
  }

  // Validate representability before producing a snapshot that would violate
  // the legacy id/entity bounds.
  assertLegacyId(input.project.id, "project.id");
  for (const entity of input.entities) {
    assertLegacyId(entity.entityId, `${entity.entityType}.id`);
  }
  const entityIds = indexEntityIds(input.entities);

  const briefs = (entitiesByType.get("brief") ?? []).map((entity) =>
    buildBriefExport(entity, warnings),
  );
  const items = (entitiesByType.get("item") ?? []).map((entity) =>
    buildItemExport(entity, warnings),
  );
  const releases = entitiesByType.get("release") ?? [];
  const milestones = (entitiesByType.get("milestone") ?? []).map((entity) =>
    buildMilestoneExport(entity, releases, warnings),
  );
  const releaseSketches = releases.map((entity) =>
    buildReleaseExport(entity, warnings),
  );
  const decisions = (entitiesByType.get("decision") ?? []).map((entity) =>
    buildDecisionExport(entity, warnings),
  );

  const merged = new WarningCollector();
  for (const warning of warnings.finish()) {
    merged.add(warning);
  }

  const eventCandidates: {
    readonly at: IsoUtcTimestamp;
    readonly rank: number;
    readonly id: string;
    readonly value: JsonObject;
  }[] = [];
  const usedEventIds = new Set<string>();
  let rewrittenEventCount = 0;
  for (const event of input.legacyEvents) {
    assertLegacyId(event.legacyEventId, "legacyEvents.eventId");
    assertLegacyActor(event.legacyActor, "legacyEvents.actor");
    assertLegacyAction(event.action, "legacyEvents.action");
    const target = resolveExportEventTarget(
      event.entityType,
      event.entityId,
      projectId,
      entityIds,
    );
    if (target.deletedEntity !== null) {
      rewrittenEventCount += 1;
    }
    const details = copyEventDetails(event.details, "centralAuditSource");
    details["legacyImportSource"] = {
      kind: "legacy",
      importId: event.importId,
      legacyEventId: event.legacyEventId,
      legacySeq: event.legacySeq,
      occurredAt: event.occurredAt,
      legacyActor: event.legacyActor,
      actorKind: event.actorKind,
      mappedPrincipalId: event.mappedPrincipalId,
      importedAt: event.importedAt,
      legacyEntityId: event.entityId,
    };
    if (target.deletedEntity !== null) {
      details["deletedEntity"] = target.deletedEntity;
    }
    usedEventIds.add(event.legacyEventId);
    eventCandidates.push({
      at: event.occurredAt,
      rank: 0,
      id: event.legacyEventId,
      value: {
        id: event.legacyEventId,
        at: event.occurredAt,
        actor: event.legacyActor,
        action: event.action,
        entityType: target.entityType,
        entityId: target.entityId,
        details,
      },
    });
  }

  let collisionCount = 0;
  for (const event of input.auditEvents) {
    assertLegacyActor(event.actor.actorId, "auditEvents.actor");
    assertLegacyAction(event.action, "auditEvents.action");
    let eventId = event.eventId;
    if (usedEventIds.has(eventId)) {
      eventId = `central:${event.eventId}`;
      collisionCount += 1;
    }
    if (usedEventIds.has(eventId)) {
      eventId = `central:${String(event.sequence)}:${event.eventId}`;
    }
    assertLegacyId(eventId, "auditEvents.eventId");
    usedEventIds.add(eventId);
    const originalEntityType = event.entityType ?? "project";
    const originalEntityId = event.entityId ?? projectId;
    const target = resolveExportEventTarget(
      originalEntityType,
      originalEntityId,
      projectId,
      entityIds,
    );
    if (target.deletedEntity !== null) {
      rewrittenEventCount += 1;
    }
    const details = copyEventDetails(event.details, "legacyImportSource");
    details["centralAuditSource"] = {
      kind: "central",
      eventId: event.eventId,
      sequence: event.sequence,
      revision: event.revision,
      actorKind: event.actor.actorKind,
    };
    if (target.deletedEntity !== null) {
      details["deletedEntity"] = target.deletedEntity;
    }
    eventCandidates.push({
      at: event.occurredAt,
      rank: 1,
      id: eventId,
      value: {
        id: eventId,
        at: event.occurredAt,
        actor: event.actor.actorId,
        action: event.action,
        entityType: target.entityType,
        entityId: target.entityId,
        details,
      },
    });
  }
  if (collisionCount > 0) {
    merged.add(
      "Central audit event ids that collided with legacy event ids were prefixed for the export snapshot.",
    );
  }

  eventCandidates.sort((left, right) => {
    if (left.at !== right.at) {
      return left.at < right.at ? -1 : 1;
    }
    if (left.rank !== right.rank) {
      return left.rank - right.rank;
    }
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });

  const events = eventCandidates.map((candidate, index) => ({
    ...candidate.value,
    seq: index + 1,
  }));

  if (rewrittenEventCount > 0) {
    merged.add(
      `${String(rewrittenEventCount)} event(s) referenced entities that no longer exist in the central project; they were exported as project events with the original target in details.deletedEntity.`,
    );
  }

  merged.add(
    "Central policy is not modeled as editable state; exported policy uses schema defaults (enforceDependencies=false, requireBriefForItems=false).",
  );

  const projectObjective = input.project.objective ?? input.project.name;
  if (input.project.objective === null) {
    merged.add(
      "Project objective was null in the central database; the project name was emitted for schema compatibility.",
    );
  }

  return {
    snapshot: {
      schemaVersion: 2,
      id: projectId,
      name: input.project.name,
      objective: projectObjective,
      repositoryRoot: input.repositoryRoot,
      revision: input.revision,
      policy: {
        overviewStrategy: "derive-before-write",
        enforceDependencies: false,
        requireBriefForItems: false,
      },
      timestamps: {
        createdAt: input.project.createdAt,
        updatedAt: input.project.updatedAt,
      },
      items,
      milestones,
      releases: releaseSketches,
      decisions,
      briefs,
      events,
    },
    warnings: merged.finish(),
  };
}

function buildImportMetadata(input: {
  readonly importId: string;
  readonly snapshot: NormalizedLegacySnapshot;
  readonly sourceProjectId: string;
  readonly sourceRevision: number;
}): JsonObject {
  return {
    importId: input.importId,
    sourceProjectId: input.sourceProjectId,
    sourceRevision: input.sourceRevision,
    sourceSchemaVersion: input.snapshot.schemaVersion,
  };
}

/**
 * Pure mapping from a validated legacy snapshot to Core-shaped entity data.
 * Fields the frozen Core cannot represent stay in `legacyMetadata`; they are
 * never promoted to a public Core field.
 */
export function mapLegacySnapshotToEntities(input: {
  readonly importId: string;
  readonly sourceProjectId: string;
  readonly sourceRevision: number;
  readonly snapshot: NormalizedLegacySnapshot;
}): readonly LegacyEntityInsert[] {
  const base = buildImportMetadata(input);
  const inserts: LegacyEntityInsert[] = [];

  for (const brief of input.snapshot.briefs) {
    const metadata: JsonObject = {
      ...base,
      notes: brief.notes.map((note) => ({
        id: note.id,
        at: note.at,
        actor: note.actor,
        text: note.text,
      })),
      source: {
        sessionId: brief.source.sessionId,
        capturedBy: brief.source.capturedBy,
      },
      expectations: brief.expectations.map((expectation) => ({
        id: expectation.id,
        kind: expectation.kind,
        description: expectation.description,
        confirmedBy: expectation.confirmedBy,
        confirmedAt: expectation.confirmedAt,
        promotedTo: expectation.promotedTo.map((promotion) => ({
          itemId: promotion.itemId,
          acceptanceId: promotion.acceptanceId,
        })),
      })),
    };
    inserts.push({
      entityType: "brief",
      entityId: brief.id,
      createdAt: brief.timestamps.createdAt,
      updatedAt: brief.timestamps.updatedAt,
      data: {
        id: brief.id,
        title: brief.title,
        statement: brief.statement,
        summary: brief.summary,
        status: brief.status,
        expectations: brief.expectations.map((expectation) => ({
          id: expectation.id,
          description: expectation.description,
          kind: expectation.kind,
        })),
        itemIds: [...brief.links.itemIds],
        decisionIds: [...brief.links.decisionIds],
        milestoneId: brief.links.milestoneId,
        createdAt: brief.timestamps.createdAt,
        updatedAt: brief.timestamps.updatedAt,
        legacyMetadata: metadata,
      },
    });
  }

  for (const item of input.snapshot.items) {
    const metadata: JsonObject = {
      ...base,
      completionClosedBy: item.completion?.closedBy ?? null,
    };
    inserts.push({
      entityType: "item",
      entityId: item.id,
      createdAt: item.timestamps.createdAt,
      updatedAt: item.timestamps.updatedAt,
      data: {
        id: item.id,
        kind: item.kind,
        status: item.status,
        priority: item.priority,
        title: item.title,
        objective: item.objective,
        parentId: item.parentId,
        dependencies: [...item.dependencies],
        milestoneId: item.milestoneId,
        branch: item.branch,
        acceptance: item.acceptance.map((criterion) => ({
          id: criterion.id,
          description: criterion.description,
        })),
        blocked: item.blocked,
        blockReason: item.blockReason,
        completion:
          item.completion === null
            ? null
            : {
                resolution: item.completion.resolution,
                evidenceRefs: [...item.completion.evidenceRefs],
                duplicateOf: item.completion.duplicateOf,
                closedAt: item.completion.closedAt,
              },
        createdAt: item.timestamps.createdAt,
        updatedAt: item.timestamps.updatedAt,
        legacyMetadata: metadata,
      },
    });
  }

  for (const milestone of input.snapshot.milestones) {
    const metadata: JsonObject = {
      ...base,
      releaseId: milestone.releaseId,
    };
    inserts.push({
      entityType: "milestone",
      entityId: milestone.id,
      createdAt: milestone.timestamps.createdAt,
      updatedAt: milestone.timestamps.updatedAt,
      data: {
        id: milestone.id,
        name: milestone.name,
        objective: milestone.objective,
        targetDate: milestone.targetDate,
        status: milestone.status,
        createdAt: milestone.timestamps.createdAt,
        updatedAt: milestone.timestamps.updatedAt,
        legacyMetadata: metadata,
      },
    });
  }

  for (const release of input.snapshot.releases) {
    const metadata: JsonObject = {
      ...base,
      publishedAt: release.publishedAt,
      rolledBackAt: release.rolledBackAt,
      rollbackReason: release.rollbackReason,
      rolledBackToReleaseId: release.rolledBackToReleaseId,
    };
    inserts.push({
      entityType: "release",
      entityId: release.id,
      createdAt: release.timestamps.createdAt,
      updatedAt: release.timestamps.updatedAt,
      data: {
        id: release.id,
        milestoneId: release.milestoneId,
        version: release.version,
        tag: release.tag,
        notes: release.notes,
        status: release.status,
        includedItemIds: [...release.includedItemIds],
        excludedItems: release.excludedItems.map((exclusion) => ({
          itemId: exclusion.itemId,
          reason: exclusion.reason,
        })),
        createdAt: release.timestamps.createdAt,
        updatedAt: release.timestamps.updatedAt,
        legacyMetadata: metadata,
      },
    });
  }

  for (const decision of input.snapshot.decisions) {
    const metadata: JsonObject = {
      ...base,
      actor: decision.actor,
    };
    inserts.push({
      entityType: "decision",
      entityId: decision.id,
      createdAt: decision.timestamps.createdAt,
      updatedAt: decision.timestamps.updatedAt,
      data: {
        id: decision.id,
        title: decision.title,
        rationale: decision.rationale,
        status: decision.status,
        decidedAt: decision.decidedAt,
        createdAt: decision.timestamps.createdAt,
        updatedAt: decision.timestamps.updatedAt,
        legacyMetadata: metadata,
      },
    });
  }

  return inserts;
}

interface ResolvedActor {
  readonly legacyActor: string;
  readonly actorKind: "mapped" | "legacy";
  readonly legacyActorId: string;
  readonly mappedPrincipalId: string | null;
}

async function resolveActors(
  tx: SqlTransaction,
  project: Project,
  legacyActors: readonly string[],
  mappings: readonly Readonly<{
    legacyActor: string;
    principalId: string;
  }>[],
): Promise<readonly ResolvedActor[]> {
  const principalByActor = new Map<string, string>();
  for (const mapping of mappings) {
    const principal = await findPrincipal(tx, mapping.principalId);
    if (principal === null || principal.tenantId !== project.tenantId) {
      throw invalidWrite(
        "actorMappings must reference existing Principals in the target tenant.",
        "actorMappings",
      );
    }
    principalByActor.set(mapping.legacyActor, principal.id);
  }

  const uniqueActors = [...new Set(legacyActors)].sort();
  return uniqueActors.map((legacyActor) => {
    const mappedPrincipalId = principalByActor.get(legacyActor) ?? null;
    return {
      legacyActor,
      actorKind: mappedPrincipalId === null ? "legacy" : "mapped",
      legacyActorId:
        mappedPrincipalId === null
          ? deterministicLegacyActorId(project.id, legacyActor)
          : mappedPrincipalId,
      mappedPrincipalId,
    };
  });
}

function buildImportReport(input: {
  readonly request: ReturnType<typeof normalizeLegacyImportRequest>;
  readonly importId: string;
  readonly centralRevision: number;
  readonly actors: readonly ResolvedActor[];
}): LegacyImportReport {
  const snapshot = input.request.snapshot;
  return {
    kind: LEGACY_IMPORT_COMMAND_TYPE,
    importId: input.importId,
    sourceFingerprint: input.request.sourceFingerprint,
    sourceProjectId: snapshot.id,
    sourceRevision: snapshot.revision,
    targetProjectId: input.request.projectId,
    centralRevision: input.centralRevision,
    entityCounts: {
      brief: snapshot.briefs.length,
      item: snapshot.items.length,
      milestone: snapshot.milestones.length,
      release: snapshot.releases.length,
      decision: snapshot.decisions.length,
    },
    legacyEventCount: snapshot.events.length,
    mappedActorCount: input.actors.filter(
      (actor) => actor.actorKind === "mapped",
    ).length,
    unmappedActorCount: input.actors.filter(
      (actor) => actor.actorKind === "legacy",
    ).length,
    actors: input.actors.map(
      (actor): LegacyImportActorRecord => ({
        legacyActor: actor.legacyActor,
        actorKind: actor.actorKind,
        legacyActorId: actor.legacyActorId,
        mappedPrincipalId: actor.mappedPrincipalId,
      }),
    ),
    warnings: limitWarnings([
      ...snapshot.warnings,
      "Source project metadata (name, objective, policy, repositoryRoot) is preserved only in the raw snapshot; it is not applied to the target project.",
    ]),
    importedAt: input.request.occurredAt,
    importedByActorId: input.request.audit.actorId,
    replay: false,
  };
}

async function findLegacyImportByFingerprint(
  tx: SqlTransaction,
  projectId: string,
  sourceFingerprint: string,
): Promise<LegacyImportReport | null> {
  const result = await tx.query(
    `SELECT import_report FROM legacy_imports
     WHERE project_id = $1 AND source_fingerprint = $2`,
    [projectId, sourceFingerprint],
  );
  const row = result.rows[0];
  if (row === undefined) {
    return null;
  }
  return parseStoredLegacyImportReport(
    row["import_report"],
    projectId,
  );
}

/**
 * Bounded conflict pre-check. Only the candidate entity keys and candidate
 * legacy event ids/seqs from this snapshot are queried (chunked parameter
 * lists); the target project's full entity/event history is never materialised
 * in memory. Snapshot validation already bounds the candidates (<= 1,000
 * entities / 2,000 events), so each query stays well below parameter limits.
 */
const CONFLICT_QUERY_CHUNK = 200;

interface CandidateEntityKey {
  readonly entityType: EntityType;
  readonly entityId: string;
}

function candidateEntityKeys(
  snapshot: NormalizedLegacySnapshot,
): readonly CandidateEntityKey[] {
  return [
    ...snapshot.briefs.map((entity) => ({
      entityType: "brief" as const,
      entityId: entity.id,
    })),
    ...snapshot.items.map((entity) => ({
      entityType: "item" as const,
      entityId: entity.id,
    })),
    ...snapshot.milestones.map((entity) => ({
      entityType: "milestone" as const,
      entityId: entity.id,
    })),
    ...snapshot.releases.map((entity) => ({
      entityType: "release" as const,
      entityId: entity.id,
    })),
    ...snapshot.decisions.map((entity) => ({
      entityType: "decision" as const,
      entityId: entity.id,
    })),
  ];
}

async function findEntityConflict(
  tx: SqlTransaction,
  projectId: string,
  candidates: readonly CandidateEntityKey[],
): Promise<CandidateEntityKey | null> {
  for (
    let start = 0;
    start < candidates.length;
    start += CONFLICT_QUERY_CHUNK
  ) {
    const chunk = candidates.slice(start, start + CONFLICT_QUERY_CHUNK);
    const values: unknown[] = [projectId];
    const pairs = chunk.map((candidate, index) => {
      const typeParam = String(2 + index * 2);
      const idParam = String(3 + index * 2);
      values.push(candidate.entityType, candidate.entityId);
      return `($${typeParam}, $${idParam})`;
    });
    const result = await tx.query(
      `SELECT entity_type, entity_id FROM entities
       WHERE project_id = $1 AND (entity_type, entity_id) IN (${pairs.join(", ")})`,
      values,
    );
    const row = result.rows[0];
    if (row !== undefined) {
      return {
        entityType: assertEntityType(
          rowString(row, "entity_type"),
          "stored entity_type",
        ),
        entityId: rowString(row, "entity_id"),
      };
    }
  }
  return null;
}

async function assertNoLegacyEventConflict(
  tx: SqlTransaction,
  projectId: string,
  events: NormalizedLegacySnapshot["events"],
): Promise<void> {
  for (let start = 0; start < events.length; start += CONFLICT_QUERY_CHUNK) {
    const chunk = events.slice(start, start + CONFLICT_QUERY_CHUNK);
    const values: unknown[] = [projectId];
    const idParams: string[] = [];
    const seqParams: string[] = [];
    for (const event of chunk) {
      values.push(event.id);
      idParams.push(`$${String(values.length)}`);
      values.push(event.seq);
      seqParams.push(`$${String(values.length)}`);
    }
    const result = await tx.query(
      `SELECT legacy_event_id, legacy_seq FROM legacy_events
       WHERE project_id = $1
         AND (legacy_event_id IN (${idParams.join(", ")})
              OR legacy_seq IN (${seqParams.join(", ")}))
       LIMIT 1`,
      values,
    );
    if (result.rows.length > 0) {
      throw invalidWrite(
        "Legacy event identities already exist in the target project; a new source sequence cannot be merged.",
        "snapshot.events",
      );
    }
  }
}

async function assertNoTargetConflicts(
  tx: SqlTransaction,
  projectId: string,
  snapshot: NormalizedLegacySnapshot,
): Promise<void> {
  const conflict = await findEntityConflict(
    tx,
    projectId,
    candidateEntityKeys(snapshot),
  );
  if (conflict !== null) {
    throw new StorageError(
      "ENTITY_EXISTS",
      `Entity ${conflict.entityType}/${conflict.entityId} already exists in the target project.`,
    );
  }
  await assertNoLegacyEventConflict(tx, projectId, snapshot.events);
}

async function insertLegacyImport(
  tx: SqlTransaction,
  input: {
    readonly importId: string;
    readonly projectId: string;
    readonly request: ReturnType<typeof normalizeLegacyImportRequest>;
    readonly report: LegacyImportReport;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO legacy_imports (
       id, project_id, source_project_id, source_revision, source_fingerprint,
       raw_snapshot, import_report, imported_by, imported_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9)`,
    [
      input.importId,
      input.projectId,
      input.request.snapshot.id,
      input.request.snapshot.revision,
      input.request.sourceFingerprint,
      input.request.rawSnapshot,
      JSON.stringify(input.report),
      JSON.stringify(input.request.audit),
      input.request.occurredAt,
    ],
  );
}

async function insertLegacyEvent(
  tx: SqlTransaction,
  input: {
    readonly projectId: string;
    readonly tenantId: string;
    readonly importId: string;
    readonly actor: ResolvedActor;
    readonly event: NormalizedLegacySnapshot["events"][number];
    readonly importedAt: IsoUtcTimestamp;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO legacy_events (
       project_id, tenant_id, import_id, legacy_event_id, legacy_seq,
       occurred_at, legacy_actor, legacy_actor_id, actor_kind,
       mapped_principal_id, action, entity_type, entity_id, details,
       imported_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
               $14::jsonb, $15)`,
    [
      input.projectId,
      input.tenantId,
      input.importId,
      input.event.id,
      input.event.seq,
      input.event.at,
      input.event.actor,
      input.actor.legacyActorId,
      input.actor.actorKind,
      input.actor.mappedPrincipalId,
      input.event.action,
      input.event.entityType,
      input.event.entityId,
      JSON.stringify(input.event.details),
      input.importedAt,
    ],
  );
}

function parseLegacyImportSummaryRow(row: SqlRow): LegacyImportSummary {
  const projectId = rowString(row, "project_id");
  const report = parseStoredLegacyImportReport(
    row["import_report"],
    projectId,
  );
  const rowFingerprint = rowString(row, "source_fingerprint");
  const rowSourceProjectId = rowString(row, "source_project_id");
  const rowSourceRevision = rowInteger(row, "source_revision");
  const importedAt = rowUtc(row, "imported_at");
  if (
    rowString(row, "id") !== report.importId ||
    report.sourceFingerprint !== rowFingerprint ||
    report.sourceProjectId !== rowSourceProjectId ||
    report.sourceRevision !== rowSourceRevision ||
    report.importedAt !== importedAt
  ) {
    throw storageFailure("Stored legacy import columns do not match the report.");
  }
  let importedBy: AuditContext;
  try {
    importedBy = assertAuditContext(
      parseJsonObjectColumn(row["imported_by"], "stored imported_by"),
    );
  } catch {
    throw storageFailure("Stored legacy import actor is invalid.");
  }
  const rawSize =
    row["raw_size"] === null || row["raw_size"] === undefined
      ? null
      : rowInteger(row, "raw_size");
  return {
    report,
    rawSnapshotSize: rawSize ?? 0,
    importedAt,
    importedBy,
  };
}

function parseLegacyImportRecordRow(row: SqlRow): LegacyImportRecord {
  const summary = parseLegacyImportSummaryRow(row);
  const rawSnapshot = rowString(row, "raw_snapshot");
  if (sha256Hex(rawSnapshot) !== summary.report.sourceFingerprint) {
    throw storageFailure("Stored legacy import raw snapshot fingerprint is invalid.");
  }
  return {
    report: summary.report,
    rawSnapshot,
    importedAt: summary.importedAt,
    importedBy: summary.importedBy,
  };
}

function parseLegacyEventRow(row: SqlRow): LegacyEventRecord {
  const projectId = rowString(row, "project_id");
  const actorKindValue = rowString(row, "actor_kind");
  if (actorKindValue !== "legacy" && actorKindValue !== "mapped") {
    throw storageFailure("Stored legacy event actor kind is invalid.");
  }
  const mappedPrincipalId = rowOptionalString(row, "mapped_principal_id");
  if ((actorKindValue === "mapped") !== (mappedPrincipalId !== null)) {
    throw storageFailure("Stored legacy event principal mapping is invalid.");
  }
  const entityTypeValue = rowString(row, "entity_type");
  let entityType: LegacyEventRecord["entityType"];
  if (entityTypeValue === "project") {
    entityType = "project";
  } else {
    try {
      entityType = assertEntityType(
        entityTypeValue,
        "stored legacy event entity_type",
      );
    } catch {
      throw storageFailure("Stored legacy event entity type is invalid.");
    }
  }
  const detailsValue = row["details"];
  let details: JsonObject | null = null;
  if (detailsValue !== null && detailsValue !== undefined) {
    try {
      details = parseJsonObjectColumn(
        detailsValue,
        "stored legacy event details",
      );
    } catch {
      throw storageFailure("Stored legacy event details are invalid.");
    }
  }
  return {
    projectId,
    importId: rowString(row, "import_id"),
    legacyEventId: rowString(row, "legacy_event_id"),
    legacySeq: rowInteger(row, "legacy_seq"),
    occurredAt: rowUtc(row, "occurred_at"),
    legacyActor: rowString(row, "legacy_actor"),
    legacyActorId: rowString(row, "legacy_actor_id"),
    actorKind: actorKindValue,
    mappedPrincipalId,
    action: rowString(row, "action"),
    entityType,
    entityId: rowString(row, "entity_id"),
    details,
    importedAt: rowUtc(row, "imported_at"),
  };
}

function computeExportFingerprint(snapshot: LegacyExportSnapshot): string {
  try {
    return computeRequestHash({
      kind: "legacy.export",
      snapshot,
    });
  } catch {
    throw invalidRead(
      "The current project is too large to export as one legacy snapshot.",
    );
  }
}

function assertExportBounds(
  entities: readonly EntityRecord[],
  events: number,
): void {
  if (entities.length > MAX_LEGACY_EXPORT_ENTITIES) {
    throw invalidRead(
      `The current project exceeds the maximum of ${String(MAX_LEGACY_EXPORT_ENTITIES)} export entities.`,
    );
  }
  if (events > MAX_LEGACY_EXPORT_EVENTS) {
    throw invalidRead(
      `The current project exceeds the maximum of ${String(MAX_LEGACY_EXPORT_EVENTS)} export events.`,
    );
  }
}

const ENTITY_SELECT = `SELECT project_id, entity_type, entity_id, data,
       version, created_at, updated_at FROM entities`;

const AUDIT_SELECT = `SELECT sequence, event_id, project_id, revision, action,
       actor, entity_type, entity_id, details, occurred_at FROM audit_events`;

const LEGACY_EVENT_SELECT = `SELECT project_id, import_id, legacy_event_id,
       legacy_seq, occurred_at, legacy_actor, legacy_actor_id, actor_kind,
       mapped_principal_id, action, entity_type, entity_id, details,
       imported_at FROM legacy_events`;

const EXPORT_ISOLATION_SQL =
  "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY";

/**
 * A snapshot that publishes a Release or releases a Milestone is an owner-level
 * historical state. Importing it must satisfy the same `release.publish` gate
 * as a live publish command; a prepared/open snapshot stays on the ordinary
 * `project.update` gate.
 */
function snapshotRequiresReleasePublishGate(
  snapshot: NormalizedLegacySnapshot,
): boolean {
  return (
    snapshot.releases.some((release) => release.status === "published") ||
    snapshot.milestones.some((milestone) => milestone.status === "released")
  );
}

/**
 * Natural replay binding: a fingerprint match under a *new* idempotency key
 * still writes an idempotency record for the current key/hash. The stored
 * response is the existing report with `replay=false`, so a later retry of this
 * key returns a stable replay instead of a `IDEMPOTENCY_CONFLICT` from a
 * different command. No revision/entity/event is added.
 */
async function bindNaturalReplayKey(
  tx: SqlTransaction,
  request: ReturnType<typeof normalizeLegacyImportRequest>,
  requestHash: string,
  report: LegacyImportReport,
): Promise<void> {
  await insertIdempotencyRecord(tx, {
    projectId: request.projectId,
    key: request.idempotencyKey,
    commandType: LEGACY_IMPORT_COMMAND_TYPE,
    requestHash,
    response: { ...report, replay: false },
    revision: report.centralRevision,
    createdAt: request.occurredAt,
  });
}

export class LegacyImportExportStorage {
  readonly #runner: SqlRunner;

  constructor(runner: SqlRunner) {
    this.#runner = runner;
  }

  migrate(): Promise<MigrationResult> {
    return runMigrations(this.#runner);
  }

  async #runAtomic<T>(
    work: (tx: SqlTransaction) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.#runner.transaction(work);
    } catch (error) {
      if (error instanceof StorageError || error instanceof DomainError) {
        throw error;
      }
      throw translateStorageError(error);
    }
  }

  async #replayAfterRevisionRace(
    tx: SqlTransaction,
    request: ReturnType<typeof normalizeLegacyImportRequest>,
    requestHash: string,
  ): Promise<LegacyImportReport | null> {
    const replay = await findIdempotencyRecord(
      tx,
      request.projectId,
      request.idempotencyKey,
    );
    if (replay !== null) {
      if (
        replay.commandType !== LEGACY_IMPORT_COMMAND_TYPE ||
        replay.requestHash !== requestHash
      ) {
        throw idempotencyConflict();
      }
      return {
        ...parseStoredLegacyImportReport(replay.response, request.projectId),
        replay: true,
      };
    }
    const existing = await findLegacyImportByFingerprint(
      tx,
      request.projectId,
      request.sourceFingerprint,
    );
    if (existing !== null) {
      await bindNaturalReplayKey(tx, request, requestHash, existing);
      return { ...existing, replay: true };
    }
    return null;
  }

  async importLegacySnapshot(
    input: LegacyImportSnapshotInput,
  ): Promise<LegacyImportReport> {
    const request = normalizeLegacyImportRequest(input);
    const requestHash = computeLegacyImportRequestHash(request);

    return this.#runAtomic(async (tx) => {
      const authorization = await loadAuthorization(
        tx,
        request.projectId,
        request.audit,
        "project.update",
      );
      const current = authorization.snapshot;

      // A snapshot that contains published Releases or released Milestones is
      // replayed/imported only by an owner with `release.publish`; the gate runs
      // before any replay bookkeeping or write in the same transaction.
      if (snapshotRequiresReleasePublishGate(request.snapshot)) {
        await loadAuthorization(
          tx,
          request.projectId,
          request.audit,
          "release.publish",
        );
      }

      const idempotency = await findIdempotencyRecord(
        tx,
        request.projectId,
        request.idempotencyKey,
      );
      if (idempotency !== null) {
        if (
          idempotency.commandType !== LEGACY_IMPORT_COMMAND_TYPE ||
          idempotency.requestHash !== requestHash
        ) {
          throw idempotencyConflict();
        }
        return {
          ...parseStoredLegacyImportReport(
            idempotency.response,
            request.projectId,
          ),
          replay: true,
        };
      }

      const existing = await findLegacyImportByFingerprint(
        tx,
        request.projectId,
        request.sourceFingerprint,
      );
      if (existing !== null) {
        await bindNaturalReplayKey(tx, request, requestHash, existing);
        return { ...existing, replay: true };
      }

      if (current.revision !== request.expectedRevision) {
        throw revisionConflict(request.expectedRevision, current.revision);
      }
      if (request.occurredAt < current.project.createdAt) {
        throw invalidWrite(
          "occurredAt must not precede the target project creation time.",
          "occurredAt",
        );
      }

      const actors = await resolveActors(
        tx,
        current.project,
        request.snapshot.events.map((event) => event.actor),
        request.actorMappings,
      );
      await assertNoTargetConflicts(tx, request.projectId, request.snapshot);

      const importId = `legacy-import-${randomUUID()}`;
      const newRevision = current.revision + 1;
      const report = buildImportReport({
        request,
        importId,
        centralRevision: newRevision,
        actors,
      });
      const nextProjectUpdatedAt =
        request.occurredAt < current.project.updatedAt
          ? current.project.updatedAt
          : request.occurredAt;
      const nextProject: Project = {
        ...current.project,
        updatedAt: nextProjectUpdatedAt,
      };

      const updated = await tx.query(
        `UPDATE projects
         SET revision = revision + 1, data = $2::jsonb, updated_at = $3
         WHERE id = $1 AND revision = $4
         RETURNING revision`,
        [
          request.projectId,
          JSON.stringify(nextProject),
          nextProjectUpdatedAt,
          request.expectedRevision,
        ],
      );
      if (updated.rowCount === 0) {
        const replayed = await this.#replayAfterRevisionRace(
          tx,
          request,
          requestHash,
        );
        if (replayed !== null) {
          return replayed;
        }
        const actual = await findProject(tx, request.projectId);
        if (actual === null) {
          throw storageFailure("The target project disappeared during import.");
        }
        throw revisionConflict(request.expectedRevision, actual.revision);
      }
      const storedRevision = toSafeInteger(
        firstRow(updated.rows[0])["revision"],
        "projects.revision",
      );
      if (storedRevision !== newRevision) {
        throw storageFailure("The target project revision changed unexpectedly.");
      }

      await insertLegacyImport(tx, {
        importId,
        projectId: request.projectId,
        request,
        report,
      });

      for (const entity of mapLegacySnapshotToEntities({
        importId,
        sourceProjectId: request.snapshot.id,
        sourceRevision: request.snapshot.revision,
        snapshot: request.snapshot,
      })) {
        await applyEntityChange(tx, request.projectId, {
          op: "insert",
          entityType: entity.entityType,
          entityId: entity.entityId,
          data: entity.data,
          createdAt: entity.createdAt,
          updatedAt: entity.updatedAt,
        });
      }

      const actorByLegacyActor = new Map(
        actors.map((actor) => [actor.legacyActor, actor]),
      );
      for (const event of request.snapshot.events) {
        const actor = actorByLegacyActor.get(event.actor);
        if (actor === undefined) {
          throw storageFailure("A legacy event actor could not be resolved.");
        }
        await insertLegacyEvent(tx, {
          projectId: request.projectId,
          tenantId: current.project.tenantId,
          importId,
          actor,
          event,
          importedAt: request.occurredAt,
        });
      }

      await insertAuditEvent(tx, {
        eventId: request.eventId,
        projectId: request.projectId,
        revision: newRevision,
        action: "project.update",
        actor: request.audit,
        entityType: null,
        entityId: null,
        details: {
          commandType: LEGACY_IMPORT_COMMAND_TYPE,
          importId,
          sourceFingerprint: request.sourceFingerprint,
          sourceProjectId: request.snapshot.id,
          sourceRevision: request.snapshot.revision,
          entityCounts: {
            brief: request.snapshot.briefs.length,
            item: request.snapshot.items.length,
            milestone: request.snapshot.milestones.length,
            release: request.snapshot.releases.length,
            decision: request.snapshot.decisions.length,
          },
          legacyEventCount: request.snapshot.events.length,
          mappedActorCount: report.mappedActorCount,
          unmappedActorCount: report.unmappedActorCount,
        },
        occurredAt: request.occurredAt,
      });

      await insertIdempotencyRecord(tx, {
        projectId: request.projectId,
        key: request.idempotencyKey,
        commandType: LEGACY_IMPORT_COMMAND_TYPE,
        requestHash,
        response: report,
        revision: newRevision,
        createdAt: request.occurredAt,
      });

      return report;
    });
  }

  async exportLegacySnapshot(
    input: ExportLegacySnapshotInput,
  ): Promise<LegacyExportResult> {
    const request = normalizeExportInput(input);
    return this.#runAtomic(async (tx) => {
      // Consistent read-only snapshot: the transaction is established before
      // authorization or any SELECT, so the revision/entities/events cannot
      // change halfway through the export.
      await tx.query(EXPORT_ISOLATION_SQL);
      const authorization = await loadAuthorization(
        tx,
        request.projectId,
        request.audit,
        LEGACY_READ_ACTOR,
      );
      const entityResult = await tx.query(
        `${ENTITY_SELECT} WHERE project_id = $1
         ORDER BY entity_type ASC, entity_id ASC
         LIMIT $2`,
        [request.projectId, MAX_LEGACY_EXPORT_ENTITIES + 1],
      );
      const entities = entityResult.rows.map((row) => parseEntityRow(row));
      const auditResult = await tx.query(
        `${AUDIT_SELECT} WHERE project_id = $1 ORDER BY sequence ASC LIMIT $2`,
        [request.projectId, MAX_LEGACY_EXPORT_EVENTS + 1],
      );
      const auditEvents = auditResult.rows.map((row) =>
        parseAuditEventRow(row),
      );
      const legacyResult = await tx.query(
        `${LEGACY_EVENT_SELECT} WHERE project_id = $1
         ORDER BY legacy_seq ASC LIMIT $2`,
        [request.projectId, MAX_LEGACY_EXPORT_EVENTS + 1],
      );
      const legacyEvents = legacyResult.rows.map((row) =>
        parseLegacyEventRow(row),
      );
      assertExportBounds(
        entities,
        auditEvents.length + legacyEvents.length,
      );

      const built = buildLegacyExportSnapshot({
        project: authorization.snapshot.project,
        revision: authorization.snapshot.revision,
        entities,
        auditEvents,
        legacyEvents,
        repositoryRoot: request.repositoryRoot,
        exportedAt: request.exportedAt,
      });
      // Self-check the generated snapshot with the same strict validator the
      // importer uses. A snapshot this importer would reject must never be
      // returned as a successful legacy export.
      try {
        normalizeLegacySnapshot(built.snapshot);
      } catch {
        throw invalidRead(
          "The current project cannot be represented as a legacy schemaVersion 2 snapshot.",
        );
      }
      return {
        snapshot: built.snapshot,
        sourceCentralRevision: authorization.snapshot.revision,
        exportedAt: request.exportedAt,
        fingerprint: computeExportFingerprint(built.snapshot),
        warnings: built.warnings,
      };
    });
  }

  async listLegacyImports(
    input: ListLegacyImportsInput,
  ): Promise<LegacyImportList> {
    const request = normalizeListLegacyImportsInput(input);
    return this.#runAtomic(async (tx) => {
      await loadAuthorization(
        tx,
        request.projectId,
        request.audit,
        LEGACY_READ_ACTOR,
      );
      const values: unknown[] = [request.projectId];
      let where = "project_id = $1";
      if (request.cursor !== undefined) {
        const decoded = decodeLegacyImportCursor(request.cursor);
        values.push(decoded.importedAt, decoded.id);
        where += ` AND (imported_at, id) < ($${String(values.length - 1)}, $${String(values.length)})`;
      }
      values.push(request.limit + 1);
      const result = await tx.query(
        `SELECT id, project_id, source_project_id, source_revision,
                source_fingerprint, import_report, imported_by, imported_at,
                length(raw_snapshot) AS raw_size
         FROM legacy_imports
         WHERE ${where}
         ORDER BY imported_at DESC, id DESC
         LIMIT $${String(values.length)}`,
        values,
      );
      const items = result.rows.map((row) =>
        parseLegacyImportSummaryRow(row),
      );
      const page = items.slice(0, request.limit);
      const last = page[page.length - 1];
      return {
        items: page,
        nextCursor:
          items.length > request.limit && last !== undefined
            ? encodeLegacyImportCursor({
                importedAt: last.importedAt,
                id: last.report.importId,
              })
            : null,
      };
    });
  }

  async getLegacyImport(
    input: GetLegacyImportInput,
  ): Promise<LegacyImportRecord> {
    const request = normalizeGetLegacyImportInput(input);
    return this.#runAtomic(async (tx) => {
      await loadAuthorization(
        tx,
        request.projectId,
        request.audit,
        LEGACY_READ_ACTOR,
      );
      const result = await tx.query(
        `SELECT id, project_id, source_project_id, source_revision,
                source_fingerprint, raw_snapshot, import_report, imported_by,
                imported_at, length(raw_snapshot) AS raw_size
         FROM legacy_imports
         WHERE project_id = $1 AND id = $2`,
        [request.projectId, request.importId],
      );
      const row = result.rows[0];
      if (row === undefined) {
        throw new StorageError(
          "ENTITY_NOT_FOUND",
          `Legacy import ${request.importId} does not exist.`,
        );
      }
      return parseLegacyImportRecordRow(row);
    });
  }

  async listLegacyEvents(
    input: ListLegacyEventsInput,
  ): Promise<LegacyEventList> {
    const request = normalizeListLegacyEventsInput(input);
    return this.#runAtomic(async (tx) => {
      await loadAuthorization(
        tx,
        request.projectId,
        request.audit,
        LEGACY_READ_ACTOR,
      );
      const values: unknown[] = [request.projectId];
      let where = "project_id = $1";
      if (request.importId !== undefined) {
        values.push(request.importId);
        where += ` AND import_id = $${String(values.length)}`;
      }
      if (request.cursor !== undefined) {
        values.push(decodeLegacyEventCursor(request.cursor));
        where += ` AND legacy_seq > $${String(values.length)}`;
      }
      values.push(request.limit + 1);
      const result = await tx.query(
        `${LEGACY_EVENT_SELECT}
         WHERE ${where}
         ORDER BY legacy_seq ASC
         LIMIT $${String(values.length)}`,
        values,
      );
      const items = result.rows.map((row) => parseLegacyEventRow(row));
      const page = items.slice(0, request.limit);
      const last = page[page.length - 1];
      return {
        items: page,
        nextCursor:
          items.length > request.limit && last !== undefined
            ? encodeLegacyEventCursor(last.legacySeq)
            : null,
      };
    });
  }
}