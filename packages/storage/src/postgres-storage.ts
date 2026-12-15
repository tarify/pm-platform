/**
 * PostgreSQL-backed Storage.
 *
 * Every write re-loads the project, actor Principal and current Membership from
 * the database inside the same transaction, then delegates the decision to Core
 * `authorizeProjectAction`. Callers cannot pass a role, an `allowed` flag or a
 * request hash. The transaction order is:
 *
 *   1. authorization snapshots -> Core authorization
 *   2. idempotency lookup (same hash replay, different hash conflict)
 *   3. conditional `UPDATE projects... WHERE revision = expected`
 *   4. bounded entity changes
 *   5. append-only audit event
 *   6. optional Outbox events
 *   7. idempotency response record -> COMMIT
 *
 * Any failure rolls back business, audit, idempotency, Outbox and revision
 * together. Reads re-authorize against the current database Membership too.
 */
import {
  DomainError,
  PRINCIPAL_KINDS,
  authorizeProjectAction,
  updateProject,
} from "@pm-platform/core";
import type {
  AuditContext,
  Membership,
  Principal,
  PrincipalKind,
  Project,
  ProjectAction,
} from "@pm-platform/core";
import {
  decodeEntityCursor,
  decodeIdCursor,
  decodeSequenceCursor,
  encodeEntityCursor,
  encodeIdCursor,
  encodeSequenceCursor,
} from "./cursor.js";
import {
  StorageError,
  entityVersionConflict,
  invalidWrite,
  revisionConflict,
  storageFailure,
} from "./errors.js";
import type { EntityVersionConflict } from "./errors.js";
import { computeRequestHash, isJsonObject, parseJsonObjectColumn } from "./json.js";
import type { JsonObject } from "./json.js";
import {
  claimOutboxEvents,
  completeOutboxEvent,
  failOutboxEvent,
  insertOutboxEvents,
} from "./outbox.js";
import { validateItemGraph } from "./item-graph.js";
import type { ItemGraphNode } from "./item-graph.js";
import {
  parseAuditEventRow,
  parseEntityRow,
  parseMembershipRow,
  parseOutboxEventRow,
  parsePrincipalRow,
  parseProjectRow,
} from "./rows.js";
import { runMigrations } from "./schema.js";
import type { MigrationResult } from "./schema.js";
import { appendTenantAudit } from "./tenant-audit.js";
import {
  MembershipStorage,
  autoJoinDefaultAgent,
} from "./membership-storage.js";
import type {
  ChangeMembershipRoleInput,
  GrantMembershipInput,
  ListMembershipsInput,
  MembershipListResult,
  MembershipMutationResult,
  ProjectCapabilitiesInput,
  ProjectCapabilitiesResult,
  RevokeMembershipInput,
} from "./membership-types.js";
import type { SqlRow, SqlRunner, SqlTransaction } from "./sql.js";
import {
  BRIEF_ENTRY_KINDS,
  ENTITY_SUMMARY_FIELDS,
  ENTITY_TYPES,
  HISTORY_CHANGE_KINDS,
} from "./types.js";
import type {
  AuditEventDetailsList,
  AuditEventList,
  AuditEventRecord,
  BriefEntryInput,
  BriefEntryList,
  BriefEntryRecord,
  EntityHistoryInput,
  EntityHistoryList,
  EntityHistoryRecord,
  HistoryFieldChange,
  ListBriefEntriesInput,
  ListEntityHistoryInput,
  BootstrapProjectInput,
  BootstrapResult,
  BriefCreatorRecord,
  ChangedEntity,
  ClaimOutboxInput,
  CompleteOutboxInput,
  EntityChange,
  EntityList,
  EntityRecord,
  EntityType,
  FailOutboxInput,
  GetEntityInput,
  GetProjectInput,
  ListAuditEventDetailsInput,
  ListAuditEventsInput,
  ListEntitiesInput,
  ListOutboxEventsInput,
  OutboxEventList,
  OutboxEventRecord,
  OutboxOperationResult,
  ProjectSnapshot,
  ReplayBootstrapInput,
  ReplayWriteInput,
  ResolveAuthenticatedPrincipalInput,
  StoredBootstrapResponse,
  StoredWriteResponse,
  WriteRequest,
  WriteResult,
} from "./types.js";
import {
  assertAuditContext,
  assertEntityListFilter,
  assertEntityListView,
  assertEntityType,
  assertId,
  assertListLimit,
  assertOptionalCursor,
  assertOutboxStatus,
  assertUtcTimestamp,
  normalizeBootstrapRequest,
  normalizeClaimOutboxInput,
  normalizeCompleteOutboxInput,
  normalizeFailOutboxInput,
  normalizeReplayBootstrapInput,
  normalizeReplayWriteInput,
  normalizeWriteRequest,
  toSafeInteger,
} from "./validation.js";
import type {
  NormalizedBootstrapRequest,
  NormalizedWriteRequest,
} from "./validation.js";

const BOOTSTRAP_COMMAND_TYPE = "project.bootstrap";

const ENTITY_READ_ACTION: Readonly<Record<EntityType, ProjectAction>> = {
  brief: "brief.read",
  item: "item.read",
  milestone: "milestone.read",
  release: "release.read",
  decision: "decision.read",
};

/**
 * `view="summary"` projection evaluated inside SQL so the large fields
 * (`statement`, `acceptance`, `expectations`, `evidenceRefs`,...) never leave
 * the database. `jsonb_each` keeps an explicit JSON `null` value while dropping
 * absent keys, so a summary never invents a field the entity does not store.
 */
const ENTITY_SUMMARY_FIELDS_SQL = ENTITY_SUMMARY_FIELDS.map(
  (field) => `'${field}'`,
).join(", ");

const ENTITY_SUMMARY_DATA_SQL = `COALESCE((
    SELECT jsonb_object_agg(summary_key, summary_value)
    FROM jsonb_each(e.data) AS summary_entry(summary_key, summary_value)
    WHERE summary_key IN (${ENTITY_SUMMARY_FIELDS_SQL})
  ), '{}'::jsonb)`;

const AUTHORIZATION_DENIED_MESSAGE =
  "Project action is not authorized for the supplied actor context.";

const CONSTRAINT_ERROR_CODES: Readonly<Record<string, StorageError["code"]>> = {
  entities_pkey: "ENTITY_EXISTS",
  principals_pkey: "PRINCIPAL_CONFLICT",
  principals_tenant_auth_subject_key: "PRINCIPAL_CONFLICT",
  projects_pkey: "PROJECT_EXISTS",
  projects_id_tenant_key: "PROJECT_EXISTS",
  memberships_pkey: "MEMBERSHIP_CONFLICT",
  memberships_project_principal_key: "MEMBERSHIP_CONFLICT",
  audit_events_event_id_key: "AUDIT_EVENT_EXISTS",
  outbox_events_pkey: "INVALID_WRITE",
  idempotency_records_pkey: "IDEMPOTENCY_CONFLICT",
  repositories_pkey: "ENTITY_EXISTS",
  repositories_provider_key: "ENTITY_EXISTS",
  repository_bindings_pkey: "ENTITY_EXISTS",
  repository_bindings_project_repository_key: "ENTITY_EXISTS",
  changes_pkey: "ENTITY_EXISTS",
  changes_repository_kind_provider_key: "ENTITY_EXISTS",
  change_links_pkey: "ENTITY_EXISTS",
  change_links_item_change_key: "ENTITY_EXISTS",
  legacy_imports_pkey: "ENTITY_EXISTS",
  legacy_imports_project_fingerprint_key: "ENTITY_EXISTS",
  legacy_events_pkey: "ENTITY_EXISTS",
  legacy_events_project_seq_key: "ENTITY_EXISTS",
  github_webhook_receipts_pkey: "IDEMPOTENCY_CONFLICT",
  release_bindings_pkey: "ENTITY_EXISTS",
  release_bindings_release_repository_key: "ENTITY_EXISTS",
};

export function authorizationDenied(): DomainError {
  return new DomainError("AUTHORIZATION_DENIED", AUTHORIZATION_DENIED_MESSAGE);
}

function idempotencyConflict(): StorageError {
  return new StorageError(
    "IDEMPOTENCY_CONFLICT",
    "The idempotency key was already used with a different request payload.",
  );
}

/** A joined principal name is optional: a deleted or unnamed principal yields null. */
function optionalDisplayName(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function optionalId(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Creator projection for briefs: earliest capture audit event per entity, with
 * the actor's directory display name. Legacy-imported briefs have no central
 * capture event and are intentionally absent from the map.
 */
async function loadBriefCreators(
  tx: SqlTransaction,
  projectId: string,
  tenantId: string,
  entityIds: readonly string[],
): Promise<Map<string, BriefCreatorRecord>> {
  const creators = new Map<string, BriefCreatorRecord>();
  if (entityIds.length === 0) {
    return creators;
  }
  const result = await tx.query(
    `SELECT DISTINCT ON (e.entity_id)
            e.entity_id,
            e.actor->>'actorId' AS actor_id,
            e.actor->>'actorKind' AS actor_kind,
            p.data->>'displayName' AS display_name,
            p.owner_principal_id AS owner_actor_id,
            o.data->>'displayName' AS owner_display_name
     FROM audit_events e
     LEFT JOIN principals p
       ON p.id = e.actor->>'actorId' AND p.tenant_id = $2
     LEFT JOIN principals o
       ON o.id = p.owner_principal_id AND o.tenant_id = $2
     WHERE e.project_id = $1
       AND e.entity_type = 'brief'
       AND e.entity_id = ANY($3::text[])
     ORDER BY e.entity_id ASC, e.sequence ASC`,
    [projectId, tenantId, [...entityIds]],
  );
  for (const row of result.rows) {
    const entityId = row["entity_id"];
    const actorId = row["actor_id"];
    const actorKind = row["actor_kind"];
    if (
      typeof entityId !== "string" ||
      typeof actorId !== "string" ||
      actorId.length === 0 ||
      typeof actorKind !== "string" ||
      !(PRINCIPAL_KINDS as readonly string[]).includes(actorKind)
    ) {
      continue;
    }
    const agent = actorKind === "agent";
    const ownerActorId = agent ? optionalId(row["owner_actor_id"]) : null;
    creators.set(entityId, {
      actorId,
      actorKind: actorKind as PrincipalKind,
      displayName: optionalDisplayName(row["display_name"]),
      ownerActorId,
      ownerDisplayName:
        ownerActorId === null ? null : optionalDisplayName(row["owner_display_name"]),
    });
  }
  return creators;
}

/**
 * Rebuilds `Brief.itemIds` from the authoritative `Item.originBriefId` rows.
 * Storage performs the derivation itself, so a caller can name the briefs whose
 * projection moved but can never inject a projection (B072).
 */
async function resyncBriefItemProjections(
  tx: SqlTransaction,
  projectId: string,
  briefIds: readonly string[],
): Promise<readonly string[]> {
  const changed: string[] = [];
  for (const briefId of briefIds) {
    const brief = await tx.query(
      `SELECT data FROM entities
       WHERE project_id = $1 AND entity_type = 'brief' AND entity_id = $2
       FOR UPDATE`,
      [projectId, briefId],
    );
    const row = brief.rows[0];
    if (row === undefined) {
      throw new StorageError(
        "ENTITY_NOT_FOUND",
        `Entity brief/${briefId} does not exist.`,
      );
    }
    const data = parseJsonObjectColumn(row["data"], "stored entity data");
    const items = await tx.query(
      `SELECT entity_id FROM entities
       WHERE project_id = $1 AND entity_type = 'item'
         AND data->>'originBriefId' = $2
       ORDER BY entity_id ASC`,
      [projectId, briefId],
    );
    const itemIds: string[] = [];
    for (const itemRow of items.rows) {
      const itemId = itemRow["entity_id"];
      if (typeof itemId !== "string" || itemId.length === 0) {
        throw storageFailure("Stored item entity_id is invalid.");
      }
      itemIds.push(itemId);
    }
    const stored = data["itemIds"];
    const storedIds = Array.isArray(stored)
      ? stored.filter((value): value is string => typeof value === "string")
      : [];
    const unchanged =
      storedIds.length === itemIds.length &&
      storedIds.every((value, index) => value === itemIds[index]);
    if (unchanged) {
      continue;
    }
    await tx.query(
      `UPDATE entities
       SET data = jsonb_set(data, '{itemIds}', $3::jsonb), version = version + 1
       WHERE project_id = $1 AND entity_type = 'brief' AND entity_id = $2`,
      [projectId, briefId, JSON.stringify(itemIds)],
    );
    changed.push(briefId);
  }
  return changed;
}

/** Appends entity history rows; actor and time come from the command context. */
async function insertEntityHistoryRows(
  tx: SqlTransaction,
  projectId: string,
  rows: readonly EntityHistoryInput[],
  audit: AuditContext,
  occurredAt: string,
): Promise<void> {
  for (const row of rows) {
    await tx.query(
      `INSERT INTO entity_history (
         history_id, project_id, entity_type, entity_id, change_kind, command_type,
         from_value, to_value, fields, actor, occurred_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11)`,
      [
        row.historyId,
        projectId,
        row.entityType,
        row.entityId,
        row.changeKind,
        row.commandType,
        row.from ?? null,
        row.to ?? null,
        row.fields === undefined || row.fields === null
          ? null
          : JSON.stringify(row.fields),
        JSON.stringify(audit),
        occurredAt,
      ],
    );
  }
}

/** Appends Brief entries; the target brief must exist in this transaction. */
async function insertBriefEntryRows(
  tx: SqlTransaction,
  projectId: string,
  entries: readonly BriefEntryInput[],
  audit: AuditContext,
  occurredAt: string,
): Promise<void> {
  for (const entry of entries) {
    const brief = await tx.query(
      `SELECT 1 FROM entities
       WHERE project_id = $1 AND entity_type = 'brief' AND entity_id = $2`,
      [projectId, entry.briefId],
    );
    if (brief.rowCount === 0) {
      throw new StorageError(
        "ENTITY_NOT_FOUND",
        `Entity brief/${entry.briefId} does not exist.`,
      );
    }
    await tx.query(
      `INSERT INTO brief_entries (
         entry_id, project_id, brief_id, entry_kind, body, actor, occurred_at
       ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
      [
        entry.entryId,
        projectId,
        entry.briefId,
        entry.entryKind,
        entry.body,
        JSON.stringify(audit),
        occurredAt,
      ],
    );
  }
}

/** Two-dimensional actor projection shared by history and entry reads. */
function parseHistoryActor(row: SqlRow): BriefCreatorRecord {
  const actorId = row["actor_id"];
  const actorKind = row["actor_kind"];
  if (typeof actorId !== "string" || actorId.length === 0) {
    throw storageFailure("Stored actor is invalid.");
  }
  if (
    typeof actorKind !== "string" ||
    !(PRINCIPAL_KINDS as readonly string[]).includes(actorKind)
  ) {
    throw storageFailure("Stored actor kind is invalid.");
  }
  const agent = actorKind === "agent";
  const ownerActorId = agent ? optionalId(row["owner_actor_id"]) : null;
  return {
    actorId,
    actorKind: actorKind as PrincipalKind,
    displayName: optionalDisplayName(row["display_name"]),
    ownerActorId,
    ownerDisplayName:
      ownerActorId === null
        ? null
        : optionalDisplayName(row["owner_display_name"]),
  };
}

function parseHistoryFieldsColumn(
  value: unknown,
): readonly HistoryFieldChange[] {
  if (value === undefined || value === null) {
    return [];
  }
  let parsed: unknown = value;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      throw storageFailure("Stored history fields are invalid.");
    }
  }
  if (!Array.isArray(parsed)) {
    throw storageFailure("Stored history fields are invalid.");
  }
  return parsed.map((entry) => {
    if (!isJsonObject(entry)) {
      throw storageFailure("Stored history fields are invalid.");
    }
    const field = entry["field"];
    const from = entry["from"];
    const to = entry["to"];
    if (typeof field !== "string" || field.length === 0) {
      throw storageFailure("Stored history fields are invalid.");
    }
    if (
      (from !== null && typeof from !== "string") ||
      (to !== null && typeof to !== "string")
    ) {
      throw storageFailure("Stored history fields are invalid.");
    }
    return { field, from, to };
  });
}

function parseEntityHistoryRow(row: SqlRow): EntityHistoryRecord {
  const entityType = row["entity_type"];
  if (
    typeof entityType !== "string" ||
    !(ENTITY_TYPES as readonly string[]).includes(entityType)
  ) {
    throw storageFailure("Stored entity_history.entity_type is invalid.");
  }
  const changeKind = row["change_kind"];
  if (
    typeof changeKind !== "string" ||
    !(HISTORY_CHANGE_KINDS as readonly string[]).includes(changeKind)
  ) {
    throw storageFailure("Stored entity_history.change_kind is invalid.");
  }
  const historyId = row["history_id"];
  const entityId = row["entity_id"];
  const commandType = row["command_type"];
  const from = row["from_value"];
  const to = row["to_value"];
  if (
    typeof historyId !== "string" ||
    typeof entityId !== "string" ||
    typeof commandType !== "string" ||
    (from !== null && typeof from !== "string") ||
    (to !== null && typeof to !== "string")
  ) {
    throw storageFailure("Stored entity_history row is invalid.");
  }
  return {
    historyId,
    sequence: toSafeInteger(row["sequence"], "entity_history.sequence"),
    entityType: entityType as EntityType,
    entityId,
    changeKind: changeKind as EntityHistoryRecord["changeKind"],
    commandType,
    from,
    to,
    fields: parseHistoryFieldsColumn(row["fields"]),
    actor: parseHistoryActor(row),
    occurredAt: storedUtcTimestamp(
      row["occurred_at"],
      "entity_history.occurred_at",
    ),
  };
}

function parseBriefEntryRow(row: SqlRow): BriefEntryRecord {
  const entryId = row["entry_id"];
  const briefId = row["brief_id"];
  const entryKind = row["entry_kind"];
  const body = row["body"];
  if (
    typeof entryId !== "string" ||
    typeof briefId !== "string" ||
    typeof body !== "string" ||
    typeof entryKind !== "string" ||
    !(BRIEF_ENTRY_KINDS as readonly string[]).includes(entryKind)
  ) {
    throw storageFailure("Stored brief_entries row is invalid.");
  }
  return {
    entryId,
    sequence: toSafeInteger(row["sequence"], "brief_entries.sequence"),
    briefId,
    entryKind: entryKind as BriefEntryRecord["entryKind"],
    body,
    actor: parseHistoryActor(row),
    occurredAt: storedUtcTimestamp(
      row["occurred_at"],
      "brief_entries.occurred_at",
    ),
  };
}

/**
 * Legacy imports keep their marker in the entity data. Their first central
 * audit write may be an update, so they must never be attributed a creator.
 */
function isLegacyImported(data: JsonObject): boolean {
  const metadata = data["legacyMetadata"];
  return typeof metadata === "object" && metadata !== null;
}

function firstRow(row: SqlRow | undefined): SqlRow {
  if (row === undefined) {
    throw storageFailure("The database did not return the expected row.");
  }
  return row;
}

function requireResponseString(
  response: JsonObject,
  key: string,
): string {
  const value = response[key];
  if (typeof value !== "string" || value.length === 0) {
    throw storageFailure("A stored idempotency response is invalid.");
  }
  return value;
}

function requireResponseInteger(
  response: JsonObject,
  key: string,
): number {
  return toSafeInteger(response[key], `stored response ${key}`);
}

function requireStringArray(
  response: JsonObject,
  key: string,
): readonly string[] {
  const value = response[key];
  if (!Array.isArray(value)) {
    throw storageFailure("A stored idempotency response is invalid.");
  }
  return value.map((item) => {
    if (typeof item !== "string" || item.length === 0) {
      throw storageFailure("A stored idempotency response is invalid.");
    }
    return item;
  });
}

function parseChangedEntities(response: JsonObject): readonly ChangedEntity[] {
  const value = response["changes"];
  if (!Array.isArray(value)) {
    throw storageFailure("A stored idempotency response is invalid.");
  }
  return value.map((item) => {
    if (!isJsonObject(item)) {
      throw storageFailure("A stored idempotency response is invalid.");
    }
    const entityType = item["entityType"];
    const entityId = item["entityId"];
    const operation = item["operation"];
    if (
      typeof entityType !== "string" ||
      !(ENTITY_TYPES as readonly string[]).includes(entityType) ||
      typeof entityId !== "string" ||
      entityId.length === 0 ||
      (operation !== "insert" &&
        operation !== "replace" &&
        operation !== "delete")
    ) {
      throw storageFailure("A stored idempotency response is invalid.");
    }
    return {
      entityType: entityType as EntityType,
      entityId,
      operation,
    };
  });
}

function parseStoredWriteResponse(
  value: unknown,
  expectedProjectId: string,
): StoredWriteResponse {
  const response = parseJsonObjectColumn(value, "stored idempotency response");
  if (response["kind"] !== "write") {
    throw storageFailure("A stored idempotency response is invalid.");
  }
  const projectId = requireResponseString(response, "projectId");
  if (projectId !== expectedProjectId) {
    throw storageFailure("A stored idempotency response is invalid.");
  }
  return {
    kind: "write",
    projectId,
    previousRevision: requireResponseInteger(response, "previousRevision"),
    newRevision: requireResponseInteger(response, "newRevision"),
    auditEventId: requireResponseString(response, "auditEventId"),
    auditSequence: requireResponseInteger(response, "auditSequence"),
    outboxIds: requireStringArray(response, "outboxIds"),
    changes: parseChangedEntities(response),
  };
}

function parseStoredBootstrapResponse(
  value: unknown,
  expectedProjectId: string,
): StoredBootstrapResponse {
  const response = parseJsonObjectColumn(value, "stored idempotency response");
  if (response["kind"] !== "bootstrap") {
    throw storageFailure("A stored idempotency response is invalid.");
  }
  const projectId = requireResponseString(response, "projectId");
  if (projectId !== expectedProjectId) {
    throw storageFailure("A stored idempotency response is invalid.");
  }
  return {
    kind: "bootstrap",
    projectId,
    principalId: requireResponseString(response, "principalId"),
    membershipId: requireResponseString(response, "membershipId"),
    revision: requireResponseInteger(response, "revision"),
    auditEventId: requireResponseString(response, "auditEventId"),
    auditSequence: requireResponseInteger(response, "auditSequence"),
    outboxIds: requireStringArray(response, "outboxIds"),
  };
}

function stableActorFields(audit: AuditContext): Record<string, unknown> {
  return {
    actorId: audit.actorId,
    actorKind: audit.actorKind,
    tenantId: audit.tenantId,
    authSubject: audit.authSubject,
    onBehalfOf: audit.onBehalfOf,
  };
}

/**
 * Command-level write hash from HTTP API.2: project id, expected revision,
 * command type, action, stable actor fields and the raw business command.
 * Derived changes, projectUpdate, Outbox, eventId/occurredAt, audit entity
 * fields, audit details and request/correlation IDs are deliberately excluded so
 * a retry that re-derives entities/timestamps still replays the first response.
 */
function computeCommandWriteHash(request: {
  readonly projectId: string;
  readonly expectedRevision: number | undefined;
  readonly commandType: string;
  readonly action: ProjectAction;
  readonly audit: AuditContext;
  readonly commandInput: JsonObject;
}): string {
  return computeRequestHash({
    kind: "write",
    projectId: request.projectId,
    expectedRevision: request.expectedRevision ?? null,
    commandType: request.commandType,
    action: request.action,
    actor: stableActorFields(request.audit),
    commandInput: request.commandInput,
  });
}

function computeWriteHash(request: NormalizedWriteRequest): string {
  if (request.commandInput !== null) {
    return computeCommandWriteHash({
      projectId: request.projectId,
      expectedRevision: request.expectedRevision,
      commandType: request.commandType,
      action: request.action,
      audit: request.audit,
      commandInput: request.commandInput,
    });
  }

  if (request.readSet !== null) {
    return computeRequestHash({
      kind: "write",
      projectId: request.projectId,
      expectedRevision: null,
      readSet: request.readSet,
      touch: request.touch,
      commandType: request.commandType,
      action: request.action,
      actor: stableActorFields(request.audit),
      eventId: request.eventId,
      occurredAt: request.occurredAt,
      auditEntityType: request.auditEntityType,
      auditEntityId: request.auditEntityId,
      auditDetails: request.auditDetails,
      changes: request.changes,
      projectUpdate: request.projectUpdate,
      outbox: request.outbox,
    });
  }

  return computeRequestHash({
    kind: "write",
    projectId: request.projectId,
    expectedRevision: request.expectedRevision,
    commandType: request.commandType,
    action: request.action,
    actor: stableActorFields(request.audit),
    eventId: request.eventId,
    occurredAt: request.occurredAt,
    auditEntityType: request.auditEntityType,
    auditEntityId: request.auditEntityId,
    auditDetails: request.auditDetails,
    changes: request.changes,
    projectUpdate: request.projectUpdate,
    outbox: request.outbox,
  });
}

/**
 * Command-level bootstrap hash from HTTP API.2: project id, stable actor
 * fields and the raw business command. Server-generated Project/Principal/
 * Membership timestamps and membership/event IDs are excluded so recovering a
 * retry with fresh server times replays instead of conflicting.
 */
function computeCommandBootstrapHash(request: {
  readonly projectId: string;
  readonly audit: AuditContext;
  readonly commandInput: JsonObject;
}): string {
  return computeRequestHash({
    kind: "bootstrap",
    projectId: request.projectId,
    actor: stableActorFields(request.audit),
    commandInput: request.commandInput,
  });
}

function computeBootstrapHash(request: NormalizedBootstrapRequest): string {
  if (request.commandInput !== null) {
    return computeCommandBootstrapHash({
      projectId: request.project.id,
      audit: request.audit,
      commandInput: request.commandInput,
    });
  }
  return computeRequestHash({
    kind: "bootstrap",
    project: request.project,
    principal: request.principal,
    membership: request.membership,
    actor: stableActorFields(request.audit),
    eventId: request.eventId,
    occurredAt: request.occurredAt,
    auditDetails: request.auditDetails,
    outbox: request.outbox,
  });
}

function hashRecordMatches(
  record: IdempotencyRecord,
  requestHash: string,
  commandType: string,
): boolean {
  return (
    record.requestHash === requestHash &&
    record.commandType === commandType
  );
}

function assertBootstrapAuthorized(
  project: Project,
  principal: Principal,
  membership: Membership,
  audit: AuditContext,
): void {
  // `project.policy.update` is the owner-only action in the frozen authorization
  // matrix, so it enforces both "human user" and "owner" without inventing a
  // Storage-specific role check. The Core decision is never swallowed.
  const decision = authorizeProjectAction({
    actor: principal,
    audit,
    project,
    actorMembership: membership,
    representedPrincipal: null,
    representedMembership: null,
    action: "project.policy.update",
  });
  if (!decision.allowed) {
    throw authorizationDenied();
  }
}

/**
 * Re-authorizes an existing-project bootstrap retry/replay against the current
 * database Principal and Membership. A caller-provided snapshot never replaces
 * the database decision, so a revoked or demoted owner cannot replay.
 */
async function assertExistingBootstrapOwner(
  tx: SqlTransaction,
  projectId: string,
  project: Project,
  audit: AuditContext,
): Promise<void> {
  const actor = await findPrincipal(tx, audit.actorId);
  if (actor === null) {
    throw authorizationDenied();
  }
  const actorMembership = await findMembership(tx, projectId, actor.id);
  const decision = authorizeProjectAction({
    actor,
    audit,
    project,
    actorMembership,
    representedPrincipal: null,
    representedMembership: null,
    action: "project.policy.update",
  });
  if (!decision.allowed) {
    throw authorizationDenied();
  }
}

export function translateStorageError(error: unknown): StorageError {
  if (error instanceof StorageError) {
    return error;
  }
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code === "string") {
      if (code === "23505") {
        const constraint =
          "constraint" in error
            ? (error as { readonly constraint?: unknown }).constraint
            : undefined;
        const mapped =
          typeof constraint === "string"
            ? CONSTRAINT_ERROR_CODES[constraint]
            : undefined;
        return new StorageError(
          mapped ?? "INVALID_WRITE",
          "A database uniqueness constraint rejected the write.",
        );
      }
      if (code === "23503" || code === "23514") {
        return new StorageError(
          "INVALID_WRITE",
          "A database constraint rejected the write.",
        );
      }
      if (code === "22P02") {
        return new StorageError(
          "INVALID_WRITE",
          "A database value could not be parsed.",
        );
      }
      if (code === "40001" || code === "40P01") {
        return new StorageError(
          "STORAGE_FAILURE",
          "The transaction was aborted by a database serialization conflict.",
        );
      }
    }
  }
  // No raw database message is included: PostgreSQL detail payloads can contain
  // parameter values.
  return new StorageError(
    "STORAGE_FAILURE",
    "The storage operation failed.",
  );
}

interface IdempotencyRecord {
  readonly commandType: string;
  readonly requestHash: string;
  readonly response: JsonObject;
}

export async function findProject(
  tx: SqlTransaction,
  projectId: string,
): Promise<ProjectSnapshot | null> {
  const result = await tx.query(
    `SELECT id, tenant_id, data, revision, created_at, updated_at
     FROM projects WHERE id = $1`,
    [projectId],
  );
  const row = result.rows[0];
  return row === undefined ? null : parseProjectRow(row);
}

async function requireProject(
  tx: SqlTransaction,
  projectId: string,
): Promise<ProjectSnapshot> {
  const project = await findProject(tx, projectId);
  if (project === null) {
    throw new StorageError(
      "PROJECT_NOT_FOUND",
      `Project ${projectId} does not exist.`,
    );
  }
  return project;
}

export async function findPrincipal(
  tx: SqlTransaction,
  principalId: string,
): Promise<Principal | null> {
  const result = await tx.query(
    `SELECT id, tenant_id, data, created_at, updated_at
     FROM principals WHERE id = $1`,
    [principalId],
  );
  const row = result.rows[0];
  return row === undefined ? null : parsePrincipalRow(row);
}

async function findMembership(
  tx: SqlTransaction,
  projectId: string,
  principalId: string,
): Promise<Membership | null> {
  const result = await tx.query(
    `SELECT id, tenant_id, project_id, principal_id, role, status, data,
            created_at, updated_at, revoked_at
     FROM memberships WHERE project_id = $1 AND principal_id = $2`,
    [projectId, principalId],
  );
  const row = result.rows[0];
  return row === undefined ? null : parseMembershipRow(row);
}

export async function findIdempotencyRecord(
  tx: SqlTransaction,
  projectId: string,
  key: string,
): Promise<IdempotencyRecord | null> {
  const result = await tx.query(
    `SELECT command_type, request_hash, response
     FROM idempotency_records WHERE project_id = $1 AND key = $2`,
    [projectId, key],
  );
  const row = result.rows[0];
  if (row === undefined) {
    return null;
  }
  const commandType = row["command_type"];
  const requestHash = row["request_hash"];
  if (typeof commandType !== "string" || typeof requestHash !== "string") {
    throw storageFailure("Stored idempotency row is invalid.");
  }
  return {
    commandType,
    requestHash,
    response: parseJsonObjectColumn(
      row["response"],
      "stored idempotency response",
    ),
  };
}

interface AuthorizedProject {
  readonly snapshot: ProjectSnapshot;
  readonly actor: Principal;
}

export async function loadAuthorization(
  tx: SqlTransaction,
  projectId: string,
  audit: AuditContext,
  action: ProjectAction,
): Promise<AuthorizedProject> {
  const project = await findProject(tx, projectId);
  // A missing project and an existing project in another tenant intentionally
  // share one denial so callers cannot use read/write errors as a project-id
  // oracle. The revision-conflict path may still read a missing project to
  // report PROJECT_NOT_FOUND.
  if (project === null) {
    throw authorizationDenied();
  }
  const actor = await findPrincipal(tx, audit.actorId);
  if (actor === null) {
    throw authorizationDenied();
  }

  let representedPrincipal: Principal | null = null;
  let representedMembership: Membership | null = null;
  if (audit.onBehalfOf !== null) {
    representedPrincipal = await findPrincipal(tx, audit.onBehalfOf.id);
    if (representedPrincipal === null) {
      throw authorizationDenied();
    }
    representedMembership = await findMembership(
      tx,
      projectId,
      representedPrincipal.id,
    );
  }

  const actorMembership = await findMembership(tx, projectId, actor.id);
  const decision = authorizeProjectAction({
    actor,
    audit,
    project: project.project,
    actorMembership,
    representedPrincipal,
    representedMembership,
    action,
  });
  if (!decision.allowed) {
    throw authorizationDenied();
  }
  return { snapshot: project, actor };
}

/**
 * Outbox methods are internal trusted-service-worker capabilities. They require
 * an active `project.update` membership and additionally a service Principal
 * with no delegation. A human owner/maintainer or an agent cannot act as a
 * worker even if their role matrix would allow project.update.
 */
async function loadWorkerAuthorization(
  tx: SqlTransaction,
  projectId: string,
  audit: AuditContext,
): Promise<ProjectSnapshot> {
  const authorization = await loadAuthorization(
    tx,
    projectId,
    audit,
    "project.update",
  );
  if (
    authorization.actor.kind !== "service" ||
    audit.onBehalfOf !== null
  ) {
    throw authorizationDenied();
  }
  return authorization.snapshot;
}

export async function insertAuditEvent(
  tx: SqlTransaction,
  params: {
    readonly eventId: string;
    readonly projectId: string;
    readonly revision: number;
    readonly action: string;
    readonly actor: AuditContext;
    readonly entityType: EntityType | null;
    readonly entityId: string | null;
    readonly details: JsonObject | null;
    readonly occurredAt: string;
  },
): Promise<{ readonly eventId: string; readonly sequence: number }> {
  const result = await tx.query(
    `INSERT INTO audit_events (
       event_id, project_id, revision, action, actor, entity_type, entity_id,
       details, occurred_at
     ) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8::jsonb, $9)
     RETURNING sequence`,
    [
      params.eventId,
      params.projectId,
      params.revision,
      params.action,
      JSON.stringify(params.actor),
      params.entityType,
      params.entityId,
      params.details === null ? null : JSON.stringify(params.details),
      params.occurredAt,
    ],
  );
  const sequence = toSafeInteger(
    firstRow(result.rows[0])["sequence"],
    "audit_events.sequence",
  );
  return { eventId: params.eventId, sequence };
}

export async function insertIdempotencyRecord(
  tx: SqlTransaction,
  params: {
    readonly projectId: string;
    readonly key: string;
    readonly commandType: string;
    readonly requestHash: string;
    readonly response: unknown;
    readonly revision: number;
    readonly createdAt: string;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO idempotency_records (
       project_id, key, command_type, request_hash, response, revision, created_at
     ) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
    [
      params.projectId,
      params.key,
      params.commandType,
      params.requestHash,
      JSON.stringify(params.response),
      params.revision,
      params.createdAt,
    ],
  );
}

function storedUtcTimestamp(value: unknown, field: string): string {
  try {
    return assertUtcTimestamp(value, field);
  } catch {
    throw storageFailure(`Stored ${field} is invalid.`);
  }
}

function assertDataTimestamp(
  data: JsonObject,
  key: "createdAt" | "updatedAt",
  expected: string,
): void {
  const value = data[key];
  if (value === undefined) {
    return;
  }
  const actual = assertUtcTimestamp(
    value,
    `entity.data.${key}`,
  );
  if (actual !== expected) {
    throw invalidWrite(
      `entity.data.${key} must match the persisted column timestamp.`,
      `entity.data.${key}`,
    );
  }
}

function parseItemGraphNode(row: SqlRow): ItemGraphNode {
  const entityId = row["entity_id"];
  if (typeof entityId !== "string" || entityId.length === 0) {
    throw storageFailure("Stored item entity_id is invalid.");
  }
  const data = parseJsonObjectColumn(row["data"], "stored entity data");
  if (data["id"] !== entityId) {
    throw storageFailure("Stored item data id does not match entity_id.");
  }

  const parentValue = data["parentId"];
  let parentId: string | null = null;
  if (parentValue !== undefined && parentValue !== null) {
    if (
      typeof parentValue !== "string" ||
      parentValue.length === 0 ||
      parentValue !== parentValue.trim()
    ) {
      throw invalidWrite(
        "Item parentId must be null or a non-empty id.",
        "item.parentId",
      );
    }
    parentId = parentValue;
  }

  const dependenciesValue = data["dependencies"];
  let dependencies: string[] = [];
  if (dependenciesValue !== undefined) {
    if (!Array.isArray(dependenciesValue)) {
      throw invalidWrite(
        "Item dependencies must be an array of ids.",
        "item.dependencies",
      );
    }
    dependencies = dependenciesValue.map((dependencyId) => {
      if (
        typeof dependencyId !== "string" ||
        dependencyId.length === 0 ||
        dependencyId !== dependencyId.trim()
      ) {
        throw invalidWrite(
          "Item dependencies must contain non-empty ids.",
          "item.dependencies",
        );
      }
      return dependencyId;
    });
  }

  return { id: entityId, parentId, dependencies };
}

async function loadItemGraph(
  tx: SqlTransaction,
  projectId: string,
): Promise<readonly ItemGraphNode[]> {
  const result = await tx.query(
    `SELECT entity_id, data FROM entities
     WHERE project_id = $1 AND entity_type = 'item'`,
    [projectId],
  );
  return result.rows.map((row) => parseItemGraphNode(row));
}

export async function applyEntityChange(
  tx: SqlTransaction,
  projectId: string,
  change: EntityChange,
): Promise<void> {
  if (change.op === "insert") {
    assertDataTimestamp(change.data, "createdAt", change.createdAt);
    assertDataTimestamp(change.data, "updatedAt", change.updatedAt);
    const existing = await tx.query(
      `SELECT 1 AS present FROM entities
       WHERE project_id = $1 AND entity_type = $2 AND entity_id = $3`,
      [projectId, change.entityType, change.entityId],
    );
    if (existing.rowCount > 0) {
      throw new StorageError(
        "ENTITY_EXISTS",
        `Entity ${change.entityType}/${change.entityId} already exists.`,
      );
    }
    await tx.query(
      `INSERT INTO entities (
         project_id, entity_type, entity_id, data, version, created_at, updated_at
       ) VALUES ($1, $2, $3, $4::jsonb, 1, $5, $6)`,
      [
        projectId,
        change.entityType,
        change.entityId,
        JSON.stringify(change.data),
        change.createdAt,
        change.updatedAt,
      ],
    );
    return;
  }

  if (change.op === "replace") {
    const existing = await tx.query(
      `SELECT created_at FROM entities
       WHERE project_id = $1 AND entity_type = $2 AND entity_id = $3`,
      [projectId, change.entityType, change.entityId],
    );
    const existingRow = existing.rows[0];
    if (existingRow === undefined) {
      throw new StorageError(
        "ENTITY_NOT_FOUND",
        `Entity ${change.entityType}/${change.entityId} does not exist.`,
      );
    }
    const createdAt = storedUtcTimestamp(
      existingRow["created_at"],
      "entities.created_at",
    );
    assertDataTimestamp(change.data, "createdAt", createdAt);
    assertDataTimestamp(change.data, "updatedAt", change.updatedAt);
    await tx.query(
      `UPDATE entities
       SET data = $4::jsonb, updated_at = $5, version = version + 1
       WHERE project_id = $1 AND entity_type = $2 AND entity_id = $3`,
      [
        projectId,
        change.entityType,
        change.entityId,
        JSON.stringify(change.data),
        change.updatedAt,
      ],
    );
    return;
  }

  const deleted = await tx.query(
    `DELETE FROM entities
     WHERE project_id = $1 AND entity_type = $2 AND entity_id = $3
     RETURNING entity_id`,
    [projectId, change.entityType, change.entityId],
  );
  if (deleted.rowCount === 0) {
    throw new StorageError(
      "ENTITY_NOT_FOUND",
      `Entity ${change.entityType}/${change.entityId} does not exist.`,
    );
  }
}

export class PostgresStorage {
  readonly #runner: SqlRunner;
  readonly #memberships: MembershipStorage;

  constructor(runner: SqlRunner) {
    this.#runner = runner;
    this.#memberships = new MembershipStorage(runner);
  }

  migrate(): Promise<MigrationResult> {
    return runMigrations(this.#runner);
  }

  grantMembership(
    input: GrantMembershipInput,
  ): Promise<MembershipMutationResult> {
    return this.#memberships.grantMembership(input);
  }

  changeMembershipRole(
    input: ChangeMembershipRoleInput,
  ): Promise<MembershipMutationResult> {
    return this.#memberships.changeMembershipRole(input);
  }

  revokeMembership(
    input: RevokeMembershipInput,
  ): Promise<MembershipMutationResult> {
    return this.#memberships.revokeMembership(input);
  }

  listMemberships(
    input: ListMembershipsInput,
  ): Promise<MembershipListResult> {
    return this.#memberships.listMemberships(input);
  }

  getProjectCapabilities(
    input: ProjectCapabilitiesInput,
  ): Promise<ProjectCapabilitiesResult> {
    return this.#memberships.getProjectCapabilities(input);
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

  /**
   * Resolves the authenticated Principal snapshot from the database using the
   * server-built AuditContext (HTTP API.1).
   *
   * The only selector is `audit.actorId`; there is no caller-supplied
   * principalId, project scope or raw query. A missing row returns null so the
   * Server can fall back to the authenticator snapshot for a first bootstrap.
   * A persisted row that no longer matches the authenticated tenant/kind/
   * authSubject, or a delegated context, is a default denial.
   */
  async resolveAuthenticatedPrincipal(
    input: ResolveAuthenticatedPrincipalInput,
  ): Promise<Principal | null> {
    return this.#runAtomic(async (tx) => {
      const audit = assertAuditContext(input.audit);
      if (audit.onBehalfOf !== null) {
        throw authorizationDenied();
      }
      const principal = await findPrincipal(tx, audit.actorId);
      if (principal === null) {
        return null;
      }
      if (
        principal.id !== audit.actorId ||
        principal.kind !== audit.actorKind ||
        principal.tenantId !== audit.tenantId ||
        principal.authSubject !== audit.authSubject
      ) {
        throw authorizationDenied();
      }
      return principal;
    });
  }

  async bootstrapProject(
    input: BootstrapProjectInput,
  ): Promise<BootstrapResult> {
    const request = normalizeBootstrapRequest(input);
    const requestHash = computeBootstrapHash(request);

    return this.#runAtomic(async (tx) => {
      // Serialize bootstrap attempts for the same project id across connections.
      await tx.query(
        "SELECT pg_advisory_xact_lock(76007002, hashtext($1)) AS project_lock",
        [request.project.id],
      );

      const existingProject = await findProject(tx, request.project.id);
      if (existingProject !== null) {
        // A retry is still fully re-authorized against the current database
        // principal/membership. A revoked owner cannot replay a successful
        // bootstrap just because the idempotency key matches.
        await assertExistingBootstrapOwner(
          tx,
          request.project.id,
          existingProject.project,
          request.audit,
        );

        const record = await findIdempotencyRecord(
          tx,
          request.project.id,
          request.idempotencyKey,
        );
        if (record === null) {
          throw new StorageError(
            "PROJECT_EXISTS",
            `Project ${request.project.id} already exists.`,
          );
        }
        if (record.requestHash !== requestHash) {
          throw idempotencyConflict();
        }
        if (record.commandType !== BOOTSTRAP_COMMAND_TYPE) {
          throw idempotencyConflict();
        }
        return {
          ...parseStoredBootstrapResponse(
            record.response,
            request.project.id,
          ),
          idempotentReplay: true,
        };
      }

      const recordWithoutProject = await findIdempotencyRecord(
        tx,
        request.project.id,
        request.idempotencyKey,
      );
      if (recordWithoutProject !== null) {
        if (recordWithoutProject.requestHash !== requestHash) {
          throw idempotencyConflict();
        }
        throw storageFailure(
          "An idempotency record exists without its project.",
        );
      }

      assertBootstrapAuthorized(
        request.project,
        request.principal,
        request.membership,
        request.audit,
      );

      const existingPrincipal = await findPrincipal(
        tx,
        request.principal.id,
      );
      if (existingPrincipal !== null) {
        if (
          existingPrincipal.kind !== request.principal.kind ||
          existingPrincipal.tenantId !== request.principal.tenantId ||
          existingPrincipal.authSubject !== request.principal.authSubject ||
          existingPrincipal.createdAt !== request.principal.createdAt
        ) {
          throw new StorageError(
            "PRINCIPAL_CONFLICT",
            "An existing principal does not match the bootstrapped identity.",
          );
        }
      } else {
        await tx.query(
          `INSERT INTO principals (
             id, tenant_id, data, created_at, updated_at
           ) VALUES ($1, $2, $3::jsonb, $4, $5)
           ON CONFLICT (id) DO NOTHING`,
          [
            request.principal.id,
            request.principal.tenantId,
            JSON.stringify(request.principal),
            request.principal.createdAt,
            request.principal.updatedAt,
          ],
        );
        // A concurrent bootstrap in the same tenant may have inserted the same
        // principal between the check and the insert. Re-read and validate the
        // stable fields instead of failing a benign race.
        const racedPrincipal = await findPrincipal(
          tx,
          request.principal.id,
        );
        if (racedPrincipal === null) {
          throw storageFailure(
            "The bootstrapped principal could not be persisted.",
          );
        }
        if (
          racedPrincipal.kind !== request.principal.kind ||
          racedPrincipal.tenantId !== request.principal.tenantId ||
          racedPrincipal.authSubject !== request.principal.authSubject ||
          racedPrincipal.createdAt !== request.principal.createdAt
        ) {
          throw new StorageError(
            "PRINCIPAL_CONFLICT",
            "An existing principal does not match the bootstrapped identity.",
          );
        }
      }

      await tx.query(
        `INSERT INTO projects (
           id, tenant_id, data, revision, created_at, updated_at
         ) VALUES ($1, $2, $3::jsonb, 1, $4, $5)`,
        [
          request.project.id,
          request.project.tenantId,
          JSON.stringify(request.project),
          request.project.createdAt,
          request.project.updatedAt,
        ],
      );
      await tx.query(
        `INSERT INTO memberships (
           id, tenant_id, project_id, principal_id, role, status, data,
           created_at, updated_at, revoked_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10)`,
        [
          request.membership.id,
          request.membership.tenantId,
          request.membership.projectId,
          request.membership.principalId,
          request.membership.role,
          request.membership.status,
          JSON.stringify(request.membership),
          request.membership.createdAt,
          request.membership.updatedAt,
          request.membership.revokedAt,
        ],
      );

      // B071: the creating owner's default agent joins with the owner.
      const autoAgentMembershipId =
        request.membership.role === "owner"
          ? await autoJoinDefaultAgent(tx, {
              projectId: request.project.id,
              tenantId: request.project.tenantId,
              ownerPrincipalId: request.membership.principalId,
              occurredAt: request.occurredAt,
            })
          : null;

      const auditEvent = await insertAuditEvent(tx, {
        eventId: request.eventId,
        projectId: request.project.id,
        revision: 1,
        action: BOOTSTRAP_COMMAND_TYPE,
        actor: request.audit,
        entityType: null,
        entityId: null,
        details:
          autoAgentMembershipId === null
            ? request.auditDetails
            : {
                ...(request.auditDetails ?? {}),
                autoAgentMembershipId,
              },
        occurredAt: request.occurredAt,
      });
      const outboxIds = await insertOutboxEvents(
        tx,
        request.project.id,
        request.outbox,
        request.occurredAt,
      );
      const response: StoredBootstrapResponse = {
        kind: "bootstrap",
        projectId: request.project.id,
        principalId: request.principal.id,
        membershipId: request.membership.id,
        revision: 1,
        auditEventId: auditEvent.eventId,
        auditSequence: auditEvent.sequence,
        outboxIds,
      };
      await insertIdempotencyRecord(tx, {
        projectId: request.project.id,
        key: request.idempotencyKey,
        commandType: BOOTSTRAP_COMMAND_TYPE,
        requestHash,
        response,
        revision: 1,
        createdAt: request.occurredAt,
      });
      return { ...response, idempotentReplay: false };
    });
  }

  /**
   * Ensures the single local owner exists without creating a project.
   *
   * This is the owner-only half of a Solo bootstrap. It is idempotent and
   * validated against the persisted principal, so a restart reuses the owner
   * rather than rewriting identity. The insert and its tenant audit event are
   * one transaction; no project, membership, repository pointer or credential
   * is written here.
   */
  async ensureBootstrapOwner(input: {
    readonly principal: Principal;
    readonly occurredAt: string;
  }): Promise<{ readonly principalId: string; readonly created: boolean }> {
    const principal = input.principal;
    if (principal.kind !== "user") {
      throw invalidWrite("The bootstrap owner must be a user principal.");
    }
    return this.#runAtomic(async (tx) => {
      await tx.query(
        "SELECT pg_advisory_xact_lock(76007003, hashtext($1)) AS owner_lock",
        [principal.id],
      );
      const existing = await findPrincipal(tx, principal.id);
      if (existing !== null) {
        if (
          existing.tenantId !== principal.tenantId ||
          existing.kind !== principal.kind ||
          existing.authSubject !== principal.authSubject ||
          existing.createdAt !== principal.createdAt
        ) {
          throw new StorageError(
            "PRINCIPAL_CONFLICT",
            "An existing principal does not match the bootstrapped owner.",
          );
        }
        return { principalId: existing.id, created: false };
      }
      await tx.query(
        `INSERT INTO principals (id, tenant_id, data, created_at, updated_at)
         VALUES ($1, $2, $3::jsonb, $4, $5)`,
        [
          principal.id,
          principal.tenantId,
          JSON.stringify(principal),
          principal.createdAt,
          principal.updatedAt,
        ],
      );
      await appendTenantAudit(tx, {
        tenantId: principal.tenantId,
        action: "principal.created",
        actor: principal,
        targetPrincipalId: principal.id,
        details: { source: "solo-bootstrap" },
        occurredAt: input.occurredAt,
      });
      return { principalId: principal.id, created: true };
    });
  }

  /**
   * Command-level bootstrap replay (HTTP API).
   *
   * A missing project is a null miss: bootstrap is how the project would come
   * into existence, so there is nothing to authorize yet. An existing project
   * is re-authorized owner-only from the database before the idempotency record
   * is read; a revoked or non-owner actor is denied and never masked as a null
   * miss. A present record with a different command/hash is a conflict.
   */
  async replayBootstrap(
    input: ReplayBootstrapInput,
  ): Promise<BootstrapResult | null> {
    const request = normalizeReplayBootstrapInput(input);
    const requestHash = computeCommandBootstrapHash(request);

    return this.#runAtomic(async (tx) => {
      const project = await findProject(tx, request.projectId);
      if (project === null) {
        return null;
      }
      await assertExistingBootstrapOwner(
        tx,
        request.projectId,
        project.project,
        request.audit,
      );

      const record = await findIdempotencyRecord(
        tx,
        request.projectId,
        request.idempotencyKey,
      );
      if (record === null) {
        return null;
      }
      if (
        !hashRecordMatches(record, requestHash, BOOTSTRAP_COMMAND_TYPE)
      ) {
        throw idempotencyConflict();
      }
      return {
        ...parseStoredBootstrapResponse(record.response, request.projectId),
        idempotentReplay: true,
      };
    });
  }

  async write(input: WriteRequest): Promise<WriteResult> {
    const request = normalizeWriteRequest(input);
    const requestHash = computeWriteHash(request);

    return this.#runAtomic(async (tx) => {
      const authorization = await loadAuthorization(
        tx,
        request.projectId,
        request.audit,
        request.action,
      );
      const current = authorization.snapshot;

      const replay = await findIdempotencyRecord(
        tx,
        request.projectId,
        request.idempotencyKey,
      );
      if (replay !== null) {
        if (replay.requestHash !== requestHash) {
          throw idempotencyConflict();
        }
        if (replay.commandType !== request.commandType) {
          throw idempotencyConflict();
        }
        return {
          ...parseStoredWriteResponse(
            replay.response,
            request.projectId,
          ),
          idempotentReplay: true,
        };
      }

      let nextProject: Project = current.project;
      if (request.projectUpdate !== null) {
        if (
          request.projectUpdate.id !== current.project.id ||
          request.projectUpdate.tenantId !== current.project.tenantId
        ) {
          throw invalidWrite(
            "projectUpdate id/tenantId must match the target project.",
            "projectUpdate",
          );
        }
        nextProject = updateProject({
          project: current.project,
          updatedAt: request.projectUpdate.updatedAt,
          ...(request.projectUpdate.name === undefined
            ? {}
            : { name: request.projectUpdate.name }),
          ...(request.projectUpdate.objective === undefined
            ? {}
            : { objective: request.projectUpdate.objective }),
        });
      }

      let newRevision: number;
      let previousRevision: number;
      if (request.readSet !== null) {
        const locked = await tx.query(
          `SELECT revision FROM projects WHERE id = $1 FOR UPDATE`,
          [request.projectId],
        );
        const lockedRow = locked.rows[0];
        if (lockedRow === undefined) {
          throw new StorageError(
            "PROJECT_NOT_FOUND",
            "The project does not exist.",
          );
        }
        previousRevision = toSafeInteger(
          lockedRow["revision"],
          "projects.revision",
        );

        // A concurrent same-key commit may appear while this transaction waits
        // for the project row lock. Replay it instead of applying the command
        // twice; the transaction stays read-only.
        const raced = await findIdempotencyRecord(
          tx,
          request.projectId,
          request.idempotencyKey,
        );
        if (raced !== null) {
          if (raced.requestHash !== requestHash) {
            throw idempotencyConflict();
          }
          if (raced.commandType !== request.commandType) {
            throw idempotencyConflict();
          }
          return {
            ...parseStoredWriteResponse(raced.response, request.projectId),
            idempotentReplay: true,
          };
        }

        const conflicts: EntityVersionConflict[] = [];
        for (const ref of request.readSet) {
          const row = await tx.query(
            `SELECT version FROM entities
             WHERE project_id = $1 AND entity_type = $2 AND entity_id = $3`,
            [request.projectId, ref.entityType, ref.entityId],
          );
          const stored = row.rows[0];
          const actualVersion =
            stored === undefined
              ? null
              : toSafeInteger(stored["version"], "entities.version");
          if (actualVersion !== ref.version) {
            conflicts.push({
              entityType: ref.entityType,
              entityId: ref.entityId,
              expectedVersion: ref.version,
              actualVersion,
            });
          }
        }
        if (conflicts.length > 0) {
          throw entityVersionConflict(conflicts);
        }

        const bumped = await tx.query(
          `UPDATE projects
           SET revision = revision + 1, data = $2::jsonb, updated_at = $3
           WHERE id = $1
           RETURNING revision`,
          [
            request.projectId,
            JSON.stringify(nextProject),
            nextProject.updatedAt,
          ],
        );
        newRevision = toSafeInteger(
          firstRow(bumped.rows[0])["revision"],
          "projects.revision",
        );
      } else {
        const updated = await tx.query(
          `UPDATE projects
           SET revision = revision + 1, data = $2::jsonb, updated_at = $3
           WHERE id = $1 AND revision = $4
           RETURNING revision`,
          [
            request.projectId,
            JSON.stringify(nextProject),
            nextProject.updatedAt,
            request.expectedRevision,
          ],
        );

        if (updated.rowCount === 0) {
          // A concurrent request with the same key/hash may have committed after
          // our initial lookup. Re-check in the conflict path before reporting a
          // revision conflict, so concurrent retries replay instead of failing.
          const raced = await findIdempotencyRecord(
            tx,
            request.projectId,
            request.idempotencyKey,
          );
          if (raced !== null) {
            if (raced.requestHash !== requestHash) {
              throw idempotencyConflict();
            }
            if (raced.commandType !== request.commandType) {
              throw idempotencyConflict();
            }
            return {
              ...parseStoredWriteResponse(
                raced.response,
                request.projectId,
              ),
              idempotentReplay: true,
            };
          }
          const actual = await requireProject(tx, request.projectId);
          throw revisionConflict(
            request.expectedRevision ?? 0,
            actual.revision,
          );
        }

        newRevision = toSafeInteger(
          firstRow(updated.rows[0])["revision"],
          "projects.revision",
        );
        previousRevision = current.revision;
      }

      const changed: ChangedEntity[] = [];
      for (const change of request.changes) {
        await applyEntityChange(tx, request.projectId, change);
        changed.push({
          entityType: change.entityType,
          entityId: change.entityId,
          operation: change.op,
        });
      }

      if (request.changes.some((change) => change.entityType === "item")) {
        // Validate the complete post-change Item snapshot: same-project targets,
        // no self/duplicate edges, no parent/dependency cycles and no deletion of
        // an Item that remains referenced.
        validateItemGraph(await loadItemGraph(tx, request.projectId));
      }

      for (const ref of request.touch) {
        const touched = await tx.query(
          `UPDATE entities
           SET version = version + 1
           WHERE project_id = $1 AND entity_type = $2 AND entity_id = $3
           RETURNING version`,
          [request.projectId, ref.entityType, ref.entityId],
        );
        if (touched.rowCount === 0) {
          throw new StorageError(
            "ENTITY_NOT_FOUND",
            `Entity ${ref.entityType}/${ref.entityId} does not exist.`,
          );
        }
      }

      // Derived projections and append-only records share the entity
      // transaction: a failed history or entry write must never leave the
      // entity changed without its audit trail (B069/B070/B072).
      const resyncedBriefIds = await resyncBriefItemProjections(
        tx,
        request.projectId,
        request.resyncBriefProjections,
      );
      for (const briefId of resyncedBriefIds) {
        changed.push({
          entityType: "brief",
          entityId: briefId,
          operation: "replace",
        });
      }
      await insertEntityHistoryRows(
        tx,
        request.projectId,
        request.history,
        request.audit,
        request.occurredAt,
      );
      await insertBriefEntryRows(
        tx,
        request.projectId,
        request.briefEntries,
        request.audit,
        request.occurredAt,
      );

      const auditEvent = await insertAuditEvent(tx, {
        eventId: request.eventId,
        projectId: request.projectId,
        revision: newRevision,
        action: request.action,
        actor: request.audit,
        entityType: request.auditEntityType,
        entityId: request.auditEntityId,
        details: request.auditDetails,
        occurredAt: request.occurredAt,
      });
      const outboxIds = await insertOutboxEvents(
        tx,
        request.projectId,
        request.outbox,
        request.occurredAt,
      );

      const response: StoredWriteResponse = {
        kind: "write",
        projectId: request.projectId,
        previousRevision,
        newRevision,
        auditEventId: auditEvent.eventId,
        auditSequence: auditEvent.sequence,
        outboxIds,
        changes: changed,
      };
      await insertIdempotencyRecord(tx, {
        projectId: request.projectId,
        key: request.idempotencyKey,
        commandType: request.commandType,
        requestHash,
        response,
        revision: newRevision,
        createdAt: request.occurredAt,
      });
      return { ...response, idempotentReplay: false };
    });
  }

  /**
   * Command-level write replay (HTTP API).
   *
   * Re-authorizes against the current database Principal/Membership inside the
   * transaction before reading the idempotency record, so a revoked permission
   * cannot replay a previously committed command. A missing record returns
   * null. A record for the same key with a different command/hash (including a
   * bootstrap record) is a conflict. A hit returns the originally stored
   * response, not a freshly derived entity snapshot, with
   * `idempotentReplay: true`.
   */
  async replayWrite(input: ReplayWriteInput): Promise<WriteResult | null> {
    const request = normalizeReplayWriteInput(input);
    const requestHash = computeCommandWriteHash(request);

    return this.#runAtomic(async (tx) => {
      await loadAuthorization(
        tx,
        request.projectId,
        request.audit,
        request.action,
      );

      const record = await findIdempotencyRecord(
        tx,
        request.projectId,
        request.idempotencyKey,
      );
      if (record === null) {
        return null;
      }
      if (!hashRecordMatches(record, requestHash, request.commandType)) {
        throw idempotencyConflict();
      }
      return {
        ...parseStoredWriteResponse(record.response, request.projectId),
        idempotentReplay: true,
      };
    });
  }

  async getProject(input: GetProjectInput): Promise<ProjectSnapshot> {
    const projectId = assertId(input.projectId, "projectId");
    const audit = assertAuditContext(input.audit);
    return this.#runAtomic(async (tx) => {
      const authorization = await loadAuthorization(
        tx,
        projectId,
        audit,
        "project.read",
      );
      return authorization.snapshot;
    });
  }

  async getEntity(input: GetEntityInput): Promise<EntityRecord> {
    const projectId = assertId(input.projectId, "projectId");
    const entityType = assertEntityType(input.entityType, "entityType");
    const entityId = assertId(input.entityId, "entityId");
    const audit = assertAuditContext(input.audit);
    return this.#runAtomic(async (tx) => {
      const authorization = await loadAuthorization(
        tx,
        projectId,
        audit,
        ENTITY_READ_ACTION[entityType],
      );
      const result = await tx.query(
        `SELECT project_id, entity_type, entity_id, data, version,
                created_at, updated_at
         FROM entities
         WHERE project_id = $1 AND entity_type = $2 AND entity_id = $3`,
        [projectId, entityType, entityId],
      );
      const row = result.rows[0];
      if (row === undefined) {
        throw new StorageError(
          "ENTITY_NOT_FOUND",
          `Entity ${entityType}/${entityId} does not exist.`,
        );
      }
      const record = parseEntityRow(row);
      if (entityType !== "brief") {
        return record;
      }
      const creators = await loadBriefCreators(
        tx,
        projectId,
        authorization.snapshot.project.tenantId,
        [entityId],
      );
      return {
        ...record,
        createdBy: isLegacyImported(record.data)
          ? null
          : (creators.get(entityId) ?? null),
      };
    });
  }

  async listEntities(input: ListEntitiesInput): Promise<EntityList> {
    const projectId = assertId(input.projectId, "projectId");
    const audit = assertAuditContext(input.audit);
    const entityType =
      input.entityType === undefined
        ? undefined
        : assertEntityType(input.entityType, "entityType");
    const limit = assertListLimit(input.limit);
    const cursor = assertOptionalCursor(input.cursor);
    const status =
      input.status === undefined
        ? undefined
        : assertEntityListFilter(input.status, "status");
    const milestoneId =
      input.milestoneId === undefined
        ? undefined
        : assertEntityListFilter(input.milestoneId, "milestoneId");
    const originBriefId =
      input.originBriefId === undefined
        ? undefined
        : assertEntityListFilter(input.originBriefId, "originBriefId");
    const view =
      input.view === undefined ? "full" : assertEntityListView(input.view);
    const action =
      entityType === undefined ? "project.read" : ENTITY_READ_ACTION[entityType];

    return this.#runAtomic(async (tx) => {
      const authorization = await loadAuthorization(tx, projectId, audit, action);
      const values: unknown[] = [projectId];
      let where = "e.project_id = $1";
      if (entityType !== undefined) {
        values.push(entityType);
        where += ` AND e.entity_type = $${String(values.length)}`;
      }
      // Filters are exact matches on top-level JSONB data fields, independent
      // of `entityType`: omitting the type must not disable them. A stored
      // `null` milestoneId/originBriefId never equals a concrete filter value.
      if (status !== undefined) {
        values.push(status);
        where += ` AND e.data->>'status' = $${String(values.length)}`;
      }
      if (milestoneId !== undefined) {
        values.push(milestoneId);
        where += ` AND e.data->>'milestoneId' = $${String(values.length)}`;
      }
      if (originBriefId !== undefined) {
        values.push(originBriefId);
        where += ` AND e.data->>'originBriefId' = $${String(values.length)}`;
      }
      if (cursor !== undefined) {
        const decoded = decodeEntityCursor(cursor);
        values.push(decoded.entityType, decoded.entityId);
        where += ` AND (e.entity_type, e.entity_id) > ($${String(values.length - 1)}, $${String(values.length)})`;
      }
      values.push(limit + 1);
      const dataColumn = view === "summary" ? ENTITY_SUMMARY_DATA_SQL : "e.data";
      const result = await tx.query(
        `SELECT e.project_id, e.entity_type, e.entity_id, ${dataColumn} AS data,
                e.version, e.created_at, e.updated_at
         FROM entities e
         WHERE ${where}
         ORDER BY e.entity_type ASC, e.entity_id ASC
         LIMIT $${String(values.length)}`,
        values,
      );
      const items = result.rows.map((row) => parseEntityRow(row));
      const page = items.slice(0, limit);
      const last = page[page.length - 1];
      const nextCursor =
        items.length > limit && last !== undefined
          ? encodeEntityCursor({
              entityType: last.entityType,
              entityId: last.entityId,
            })
          : null;
      // A summary projection never exposes the Brief-only creator projection.
      if (entityType !== "brief" || page.length === 0 || view === "summary") {
        return { items: page, nextCursor };
      }
      const creators = await loadBriefCreators(
        tx,
        projectId,
        authorization.snapshot.project.tenantId,
        page.map((record) => record.entityId),
      );
      return {
        items: page.map((record) => ({
          ...record,
          createdBy: isLegacyImported(record.data)
            ? null
            : (creators.get(record.entityId) ?? null),
        })),
        nextCursor,
      };
    });
  }

  async listAuditEvents(
    input: ListAuditEventsInput,
  ): Promise<AuditEventList> {
    const projectId = assertId(input.projectId, "projectId");
    const audit = assertAuditContext(input.audit);
    const limit = assertListLimit(input.limit);
    const cursor = assertOptionalCursor(input.cursor);

    return this.#runAtomic(async (tx) => {
      await loadAuthorization(tx, projectId, audit, "project.read");
      const values: unknown[] = [projectId];
      let where = "project_id = $1";
      if (cursor !== undefined) {
        const decoded = decodeSequenceCursor(cursor);
        values.push(decoded.sequence);
        where += ` AND sequence < $${String(values.length)}`;
      }
      values.push(limit + 1);
      const result = await tx.query(
        `SELECT sequence, event_id, project_id, revision, action, actor,
                entity_type, entity_id, details, occurred_at
         FROM audit_events
         WHERE ${where}
         ORDER BY sequence DESC
         LIMIT $${String(values.length)}`,
        values,
      );
      const items: AuditEventRecord[] = result.rows.map((row) =>
        parseAuditEventRow(row),
      );
      const page = items.slice(0, limit);
      const last = page[page.length - 1];
      const nextCursor =
        items.length > limit && last !== undefined
          ? encodeSequenceCursor({ sequence: last.sequence })
          : null;
      return { items: page, nextCursor };
    });
  }

  async listEntityHistory(
    input: ListEntityHistoryInput,
  ): Promise<EntityHistoryList> {
    const projectId = assertId(input.projectId, "projectId");
    const entityType = assertEntityType(input.entityType, "entityType");
    const entityId = assertId(input.entityId, "entityId");
    const audit = assertAuditContext(input.audit);
    const limit = assertListLimit(input.limit);
    const cursor = assertOptionalCursor(input.cursor);

    return this.#runAtomic(async (tx) => {
      const authorization = await loadAuthorization(
        tx,
        projectId,
        audit,
        ENTITY_READ_ACTION[entityType],
      );
      const tenantId = authorization.snapshot.project.tenantId;
      const values: unknown[] = [projectId, tenantId, entityType, entityId];
      let where =
        "h.project_id = $1 AND h.entity_type = $3 AND h.entity_id = $4";
      if (cursor !== undefined) {
        const decoded = decodeSequenceCursor(cursor);
        values.push(decoded.sequence);
        where += ` AND h.sequence > $${String(values.length)}`;
      }
      values.push(limit + 1);
      const result = await tx.query(
        `SELECT h.history_id, h.sequence, h.entity_type, h.entity_id,
                h.change_kind, h.command_type, h.from_value, h.to_value,
                h.fields, h.occurred_at,
                h.actor->>'actorId' AS actor_id,
                h.actor->>'actorKind' AS actor_kind,
                p.data->>'displayName' AS display_name,
                p.owner_principal_id AS owner_actor_id,
                o.data->>'displayName' AS owner_display_name
         FROM entity_history h
         LEFT JOIN principals p
           ON p.id = h.actor->>'actorId' AND p.tenant_id = $2
         LEFT JOIN principals o
           ON o.id = p.owner_principal_id AND o.tenant_id = $2
         WHERE ${where}
         ORDER BY h.sequence ASC
         LIMIT $${String(values.length)}`,
        values,
      );
      const items = result.rows.map((row) => parseEntityHistoryRow(row));
      const page = items.slice(0, limit);
      const last = page[page.length - 1];
      return {
        items: page,
        nextCursor:
          items.length > limit && last !== undefined
            ? encodeSequenceCursor({ sequence: last.sequence })
            : null,
      };
    });
  }

  async listBriefEntries(
    input: ListBriefEntriesInput,
  ): Promise<BriefEntryList> {
    const projectId = assertId(input.projectId, "projectId");
    const briefId = assertId(input.briefId, "briefId");
    const audit = assertAuditContext(input.audit);
    const limit = assertListLimit(input.limit);
    const cursor = assertOptionalCursor(input.cursor);

    return this.#runAtomic(async (tx) => {
      const authorization = await loadAuthorization(
        tx,
        projectId,
        audit,
        "brief.read",
      );
      const tenantId = authorization.snapshot.project.tenantId;
      const values: unknown[] = [projectId, tenantId, briefId];
      let where = "b.project_id = $1 AND b.brief_id = $3";
      if (cursor !== undefined) {
        const decoded = decodeSequenceCursor(cursor);
        values.push(decoded.sequence);
        where += ` AND b.sequence > $${String(values.length)}`;
      }
      values.push(limit + 1);
      const result = await tx.query(
        `SELECT b.entry_id, b.sequence, b.brief_id, b.entry_kind, b.body,
                b.occurred_at,
                b.actor->>'actorId' AS actor_id,
                b.actor->>'actorKind' AS actor_kind,
                p.data->>'displayName' AS display_name,
                p.owner_principal_id AS owner_actor_id,
                o.data->>'displayName' AS owner_display_name
         FROM brief_entries b
         LEFT JOIN principals p
           ON p.id = b.actor->>'actorId' AND p.tenant_id = $2
         LEFT JOIN principals o
           ON o.id = p.owner_principal_id AND o.tenant_id = $2
         WHERE ${where}
         ORDER BY b.sequence ASC
         LIMIT $${String(values.length)}`,
        values,
      );
      const items = result.rows.map((row) => parseBriefEntryRow(row));
      const page = items.slice(0, limit);
      const last = page[page.length - 1];
      return {
        items: page,
        nextCursor:
          items.length > limit && last !== undefined
            ? encodeSequenceCursor({ sequence: last.sequence })
            : null,
      };
    });
  }

  async listAuditEventDetails(
    input: ListAuditEventDetailsInput,
  ): Promise<AuditEventDetailsList> {
    const projectId = assertId(input.projectId, "projectId");
    const audit = assertAuditContext(input.audit);
    const limit = assertListLimit(input.limit);
    const cursor = assertOptionalCursor(input.cursor);
    const readFilter = (
      value: string | undefined,
      field: string,
      id: boolean,
    ): string | undefined => {
      if (value === undefined) {
        return undefined;
      }
      if (id) {
        return assertId(value, field);
      }
      if (
        value.length === 0 ||
        value.length > 200 ||
        value !== value.trim() ||
        /[\u0000-\u001f\u007f]/u.test(value)
      ) {
        throw new StorageError(
          "INVALID_READ",
          `${field} must be a non-empty bounded identifier.`,
          { field },
        );
      }
      return value;
    };
    const actorId = readFilter(input.actorId, "actorId", true);
    const onBehalfOf = readFilter(input.onBehalfOf, "onBehalfOf", true);
    const clientId = readFilter(input.clientId, "clientId", false);
    const requestId = readFilter(input.requestId, "requestId", false);

    return this.#runAtomic(async (tx) => {
      const authorization = await loadAuthorization(
        tx,
        projectId,
        audit,
        "project.update",
      );
      if (authorization.actor.kind !== "user" || audit.onBehalfOf !== null) {
        throw authorizationDenied();
      }
      const values: unknown[] = [projectId];
      let where = "a.project_id = $1";
      const filters = [
        ["a.actor->>'actorId'", actorId],
        ["a.actor->'onBehalfOf'->>'id'", onBehalfOf],
        ["a.actor->>'clientId'", clientId],
        ["a.actor->>'requestId'", requestId],
      ] as const;
      for (const [column, value] of filters) {
        if (value === undefined) {
          continue;
        }
        values.push(value);
        where += ` AND ${column} = $${String(values.length)}`;
      }
      if (cursor !== undefined) {
        const decoded = decodeSequenceCursor(cursor);
        values.push(decoded.sequence);
        where += ` AND a.sequence < $${String(values.length)}`;
      }
      values.push(limit + 1);
      const result = await tx.query(
        `SELECT a.sequence, a.event_id, a.project_id, a.revision, a.action, a.actor,
                a.entity_type, a.entity_id, a.details, a.occurred_at,
                pa.data->>'displayName' AS actor_display_name,
                po.data->>'displayName' AS on_behalf_of_display_name
         FROM audit_events a
         LEFT JOIN principals pa
           ON pa.id = a.actor->>'actorId' AND pa.tenant_id = a.actor->>'tenantId'
         LEFT JOIN principals po
           ON po.id = a.actor->'onBehalfOf'->>'id' AND po.tenant_id = a.actor->>'tenantId'
         WHERE ${where}
         ORDER BY a.sequence DESC
         LIMIT $${String(values.length)}`,
        values,
      );
      const items = result.rows.map((row) => ({
        ...parseAuditEventRow(row),
        actorDisplayName: optionalDisplayName(row["actor_display_name"]),
        onBehalfOfDisplayName: optionalDisplayName(
          row["on_behalf_of_display_name"],
        ),
      }));
      const page = items.slice(0, limit);
      const last = page[page.length - 1];
      const nextCursor =
        items.length > limit && last !== undefined
          ? encodeSequenceCursor({ sequence: last.sequence })
          : null;
      return { items: page, nextCursor };
    });
  }

  async listOutboxEvents(
    input: ListOutboxEventsInput,
  ): Promise<OutboxEventList> {
    const projectId = assertId(input.projectId, "projectId");
    const audit = assertAuditContext(input.audit);
    const status =
      input.status === undefined
        ? undefined
        : assertOutboxStatus(input.status, "status");
    const limit = assertListLimit(input.limit);
    const cursor = assertOptionalCursor(input.cursor);

    return this.#runAtomic(async (tx) => {
      await loadAuthorization(tx, projectId, audit, "project.read");
      const values: unknown[] = [projectId];
      let where = "project_id = $1";
      if (status !== undefined) {
        values.push(status);
        where += ` AND status = $${String(values.length)}`;
      }
      if (cursor !== undefined) {
        const decoded = decodeIdCursor(cursor);
        values.push(decoded.id);
        where += ` AND id > $${String(values.length)}`;
      }
      values.push(limit + 1);
      const result = await tx.query(
        `SELECT id, project_id, event_type, payload, status, attempts,
                max_attempts, available_at, lease_expires_at, worker_id,
                last_error, created_at, updated_at
         FROM outbox_events
         WHERE ${where}
         ORDER BY id ASC
         LIMIT $${String(values.length)}`,
        values,
      );
      const items = result.rows.map((row) => parseOutboxEventRow(row));
      const page = items.slice(0, limit);
      const last = page[page.length - 1];
      const nextCursor =
        items.length > limit && last !== undefined
          ? encodeIdCursor({ id: last.id })
          : null;
      return { items: page, nextCursor };
    });
  }

  async claimOutbox(
    input: ClaimOutboxInput,
  ): Promise<readonly OutboxEventRecord[]> {
    const request = normalizeClaimOutboxInput(input);
    return this.#runAtomic(async (tx) => {
      const project = await loadWorkerAuthorization(
        tx,
        request.projectId,
        request.audit,
      );
      const events = await claimOutboxEvents(tx, request);
      if (
        events.events.length > 0 ||
        events.recoveredFailedIds.length > 0
      ) {
        const details: JsonObject = {
          workerId: request.workerId,
          outboxIds: events.events.map((event) => event.id),
          recoveredFailedIds: [...events.recoveredFailedIds],
        };
        await insertAuditEvent(tx, {
          eventId: request.eventId,
          projectId: request.projectId,
          revision: project.revision,
          action: "outbox.claim",
          actor: request.audit,
          entityType: null,
          entityId: null,
          details,
          occurredAt: request.now,
        });
      }
      return events.events;
    });
  }

  async completeOutbox(
    input: CompleteOutboxInput,
  ): Promise<OutboxOperationResult> {
    const request = normalizeCompleteOutboxInput(input);
    return this.#runAtomic(async (tx) => {
      const project = await loadWorkerAuthorization(
        tx,
        request.projectId,
        request.audit,
      );
      const result = await completeOutboxEvent(tx, request);
      if (!result.idempotentReplay) {
        const details: JsonObject = {
          outboxId: result.event.id,
          status: result.event.status,
          attempts: result.event.attempts,
        };
        await insertAuditEvent(tx, {
          eventId: request.eventId,
          projectId: request.projectId,
          revision: project.revision,
          action: "outbox.complete",
          actor: request.audit,
          entityType: null,
          entityId: null,
          details,
          occurredAt: request.completedAt,
        });
      }
      return result;
    });
  }

  async failOutbox(
    input: FailOutboxInput,
  ): Promise<OutboxOperationResult> {
    const request = normalizeFailOutboxInput(input);
    return this.#runAtomic(async (tx) => {
      const project = await loadWorkerAuthorization(
        tx,
        request.projectId,
        request.audit,
      );
      const result = await failOutboxEvent(tx, request);
      if (!result.idempotentReplay) {
        const details: JsonObject = {
          outboxId: result.event.id,
          status: result.event.status,
          attempts: result.event.attempts,
          maxAttempts: result.event.maxAttempts,
        };
        await insertAuditEvent(tx, {
          eventId: request.eventId,
          projectId: request.projectId,
          revision: project.revision,
          action: "outbox.fail",
          actor: request.audit,
          entityType: null,
          entityId: null,
          details,
          occurredAt: request.failedAt,
        });
      }
      return result;
    });
  }
}
