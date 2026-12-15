/**
 * Public Storage request/response types.
 *
 * These types are transport-neutral and contain no driver types. The request
 * types deliberately omit role/allowed/hash fields: authorization inputs are
 * loaded from the database, and request hashes are computed inside Storage.
 */
import type {
  AuditContext,
  EntityId,
  IsoUtcTimestamp,
  Membership,
  Principal,
  PrincipalKind,
  Project,
  ProjectAction,
} from "@pm-platform/core";
import type { JsonObject, JsonValue } from "./json.js";

export const ENTITY_TYPES = [
  "brief",
  "item",
  "milestone",
  "release",
  "decision",
] as const;
export type EntityType = (typeof ENTITY_TYPES)[number];

export const ENTITY_LIST_VIEWS = ["full", "summary"] as const;
/**
 * `full` (the default) returns the complete stored `data` object; `summary`
 * narrows it to the top-level fields below so list reads stay context-cheap.
 */
export type EntityListView = (typeof ENTITY_LIST_VIEWS)[number];

/**
 * Top-level `data` keys retained by a `view="summary"` list projection. A key
 * is kept exactly as stored (including an explicit `null`); a key that is
 * absent from the stored data is omitted from the summary.
 */
export const ENTITY_SUMMARY_FIELDS = [
  "id",
  "status",
  "title",
  "milestoneId",
  "originBriefId",
] as const;
export type EntitySummaryField = (typeof ENTITY_SUMMARY_FIELDS)[number];
export type EntitySummaryData = Readonly<
  Partial<Record<EntitySummaryField, JsonValue>>
>;

export const OUTBOX_STATUSES = [
  "pending",
  "in_progress",
  "completed",
  "failed",
] as const;
export type OutboxStatus = (typeof OUTBOX_STATUSES)[number];

export interface EntityChangeBase {
  readonly entityType: EntityType;
  readonly entityId: EntityId;
}

export interface InsertEntityChange extends EntityChangeBase {
  readonly op: "insert";
  readonly data: JsonObject;
  readonly createdAt: IsoUtcTimestamp;
  readonly updatedAt: IsoUtcTimestamp;
}

export interface ReplaceEntityChange extends EntityChangeBase {
  readonly op: "replace";
  readonly data: JsonObject;
  readonly updatedAt: IsoUtcTimestamp;
}

export interface DeleteEntityChange extends EntityChangeBase {
  readonly op: "delete";
}

export type EntityChange =
  | InsertEntityChange
  | ReplaceEntityChange
  | DeleteEntityChange;

/**
 * Read-set entry for entity-version writes: the entity version the command depended
 * on. A mismatch at commit is a conflict with entity-level detail.
 */
export interface EntityVersionRef extends EntityChangeBase {
  readonly version: number;
}

/**
 * Version-only bump used as the requirement creation anchor. The entity is
 * required to be present in the same write's readSet.
 */
export type EntityTouchRef = EntityChangeBase;

export interface ProjectUpdate {
  readonly id: EntityId;
  readonly tenantId: EntityId;
  readonly name?: string;
  readonly objective?: string | null;
  readonly updatedAt: IsoUtcTimestamp;
}

export interface OutboxEventInput {
  readonly id: string;
  readonly payload: JsonObject;
  readonly maxAttempts?: number;
  readonly availableAt?: IsoUtcTimestamp;
}

export interface WriteRequest {
  readonly projectId: EntityId;
  /**
   * Legacy project-level conflict gate. Required when `readSet` is absent;
   * mutually exclusive with it. Project metadata updates always use this mode.
   */
  readonly expectedRevision?: number;
  /**
   * entity-version read-set gate. When present, the write validates every listed
   * entity version inside the serialized commit instead of comparing the
   * project revision. Server-derived reads belong here; client-supplied expected
   * versions must also appear in `commandInput` so retries keep the same hash.
   */
  readonly readSet?: readonly EntityVersionRef[];
  /** Version-only bumps applied after readSet validation (creation anchors). */
  readonly touch?: readonly EntityTouchRef[];
  readonly idempotencyKey: string;
  readonly commandType: string;
  readonly action: ProjectAction;
  readonly audit: AuditContext;
  readonly eventId: string;
  readonly occurredAt: IsoUtcTimestamp;
  readonly auditEntityType?: EntityType | null;
  readonly auditEntityId?: EntityId | null;
  readonly auditDetails?: JsonObject | null;
  readonly changes?: readonly EntityChange[];
  readonly projectUpdate?: ProjectUpdate;
  readonly outbox?: readonly OutboxEventInput[];
  /**
   * Raw, transport-validated business command for command-level replay
   * (HTTP API). When present, Storage hashes the command instead of derived
   * entity changes/event IDs/timestamps. Storage canonicalizes it itself and
   * never accepts a caller-provided hash. It must not contain credentials,
   * AuditContext, eventId, occurredAt or derived entity snapshots.
   */
  readonly commandInput?: JsonObject;
  /**
   * Append-only entity history rows written in the same transaction as the
   * entity changes (B070). The actor comes from `audit` and the timestamp from
   * `occurredAt`; callers never supply either.
   */
  readonly history?: readonly EntityHistoryInput[];
  /**
   * Append-only Brief entries (B069). Writing them requires the "brief.write"
   * action and the same transaction as the command that produced them.
   */
  readonly briefEntries?: readonly BriefEntryInput[];
  /**
   * Derived `Brief.itemIds` projections to rebuild from the authoritative
   * `Item.originBriefId` inside this transaction (B072). Storage reads the
   * item rows itself, so a caller cannot inject a projection.
   */
  readonly resyncBriefProjections?: readonly EntityId[];
}

export interface ChangedEntity {
  readonly entityType: EntityType;
  readonly entityId: EntityId;
  readonly operation: "insert" | "replace" | "delete";
}

export interface StoredWriteResponse {
  readonly kind: "write";
  readonly projectId: EntityId;
  readonly previousRevision: number;
  readonly newRevision: number;
  readonly auditEventId: string;
  readonly auditSequence: number;
  readonly outboxIds: readonly string[];
  readonly changes: readonly ChangedEntity[];
}

export interface WriteResult extends StoredWriteResponse {
  readonly idempotentReplay: boolean;
}

/**
 * Command-level replay lookup for a normal write (HTTP API).
 *
 * The fields mirror the stable parts of the corresponding WriteRequest. The
 * caller must pass the same commandInput it would pass to `write`; Storage
 * recomputes the hash itself, so a caller-supplied hash is never trusted.
 */
export interface ReplayWriteInput {
  readonly projectId: EntityId;
  readonly expectedRevision?: number;
  readonly idempotencyKey: string;
  readonly commandType: string;
  readonly action: ProjectAction;
  readonly audit: AuditContext;
  readonly commandInput: JsonObject;
}

export interface BootstrapProjectInput {
  readonly project: Project;
  readonly principal: Principal;
  readonly membership: Membership;
  readonly audit: AuditContext;
  readonly idempotencyKey: string;
  readonly eventId: string;
  readonly occurredAt: IsoUtcTimestamp;
  readonly auditDetails?: JsonObject | null;
  readonly outbox?: readonly OutboxEventInput[];
  /**
   * Raw, transport-validated bootstrap command for command-level replay
   * (HTTP API). When present, Storage hashes projectId, stable actor fields
   * and this object only; server-generated Project/Principal/Membership
   * timestamps and membership/event IDs are deliberately excluded so a retry
   * with fresh server times still replays.
   */
  readonly commandInput?: JsonObject;
}

export interface StoredBootstrapResponse {
  readonly kind: "bootstrap";
  readonly projectId: EntityId;
  readonly principalId: EntityId;
  readonly membershipId: EntityId;
  readonly revision: number;
  readonly auditEventId: string;
  readonly auditSequence: number;
  readonly outboxIds: readonly string[];
}

export interface BootstrapResult extends StoredBootstrapResponse {
  readonly idempotentReplay: boolean;
}

/**
 * Command-level replay lookup for a bootstrap (HTTP API).
 *
 * `replayBootstrap` returns null when the target project does not exist yet.
 * When it does exist, the current database Membership must still authorize an
 * owner action; a revoked or non-owner actor is denied rather than masked as a
 * null miss.
 */
export interface ReplayBootstrapInput {
  readonly projectId: EntityId;
  readonly idempotencyKey: string;
  readonly audit: AuditContext;
  readonly commandInput: JsonObject;
}

export interface GetProjectInput {
  readonly projectId: EntityId;
  readonly audit: AuditContext;
}

/**
 * Resolves the currently authenticated Principal from the database using the
 * server-built AuditContext (HTTP API.1).
 *
 * This is deliberately not a principal lookup API: there is no principalId
 * parameter and no project scope. Storage reads only `audit.actorId` and then
 * verifies that the persisted Principal still matches the authenticated
 * tenant/kind/authSubject. It never derives identity from a request body.
 */
export interface ResolveAuthenticatedPrincipalInput {
  readonly audit: AuditContext;
}

export interface ProjectSnapshot {
  readonly project: Project;
  readonly revision: number;
}

export interface GetEntityInput {
  readonly projectId: EntityId;
  readonly entityType: EntityType;
  readonly entityId: EntityId;
  readonly audit: AuditContext;
}

/**
 * One append-only history row for a Brief, Item or Decision (B070). Field
 * changes carry `fields` with before/after strings; a status change carries
 * `from`/`to`; creation carries only `to`.
 */
export interface EntityHistoryInput {
  readonly historyId: string;
  readonly entityType: EntityType;
  readonly entityId: EntityId;
  readonly changeKind: HistoryChangeKind;
  readonly commandType: string;
  readonly from?: string | null;
  readonly to?: string | null;
  readonly fields?: readonly HistoryFieldChange[] | null;
}

/** One field-level before/after pair, serialized as text for stability. */
export interface HistoryFieldChange {
  readonly field: string;
  readonly from: string | null;
  readonly to: string | null;
}

export type HistoryChangeKind =
  | "created"
  | "status"
  | "field"
  | "link"
  | "entry";

export const HISTORY_CHANGE_KINDS = [
  "created",
  "status",
  "field",
  "link",
  "entry",
] as const;

/** One append-only Brief entry: the original statement or a discussion note. */
export interface BriefEntryInput {
  readonly entryId: string;
  readonly briefId: EntityId;
  readonly entryKind: BriefEntryKind;
  readonly body: string;
}

export const BRIEF_ENTRY_KINDS = ["statement", "discussion"] as const;
export type BriefEntryKind = (typeof BRIEF_ENTRY_KINDS)[number];

/**
 * Read-only creator projection for Briefs, derived from the earliest capture
 * audit event. It is never persisted on the entity row.
 */
export interface BriefCreatorRecord {
  readonly actorId: EntityId;
  readonly actorKind: PrincipalKind;
  /** Directory display name; null when the principal no longer exists. */
  readonly displayName: string | null;
  /**
   * Owning user of an agent principal. Null for user actors and for agents
   * whose owner link no longer resolves.
   */
  readonly ownerActorId: EntityId | null;
  /** Directory display name of the owning user, when it resolves. */
  readonly ownerDisplayName: string | null;
}

export interface EntityRecord {
  readonly projectId: EntityId;
  readonly entityType: EntityType;
  readonly entityId: EntityId;
  readonly data: JsonObject;
  readonly version: number;
  readonly createdAt: IsoUtcTimestamp;
  readonly updatedAt: IsoUtcTimestamp;
  /**
   * Brief-only projection: null when the brief has no central capture event
   * (legacy imports). Other entity types never populate it.
   */
  readonly createdBy?: BriefCreatorRecord | null;
}

/**
 * `view="summary"` counterpart of {@link EntityRecord}: the envelope fields are
 * unchanged, `data` only carries {@link ENTITY_SUMMARY_FIELDS}, and the
 * Brief-only `createdBy` projection is not populated.
 */
export interface EntitySummaryRecord {
  readonly projectId: EntityId;
  readonly entityType: EntityType;
  readonly entityId: EntityId;
  readonly data: EntitySummaryData;
  readonly version: number;
  readonly createdAt: IsoUtcTimestamp;
  readonly updatedAt: IsoUtcTimestamp;
}

export interface ListEntitiesInput {
  readonly projectId: EntityId;
  readonly audit: AuditContext;
  readonly entityType?: EntityType;
  readonly limit?: number;
  readonly cursor?: string;
  /** Exact match on `data->>'status'`; omitted keeps every status. */
  readonly status?: string;
  /** Exact match on `data->>'milestoneId'`; null-valued entities do not match. */
  readonly milestoneId?: string;
  /** Exact match on `data->>'originBriefId'`; null-valued entities do not match. */
  readonly originBriefId?: string;
  /** Projection of the returned `data`; omitted behaves like `"full"`. */
  readonly view?: EntityListView;
}

export interface EntityList {
  readonly items: readonly EntityRecord[];
  readonly nextCursor: string | null;
}

export interface ListAuditEventsInput {
  readonly projectId: EntityId;
  readonly audit: AuditContext;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface ListAuditEventDetailsInput {
  readonly projectId: EntityId;
  readonly audit: AuditContext;
  readonly actorId?: EntityId;
  readonly onBehalfOf?: EntityId;
  readonly clientId?: string;
  readonly requestId?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface AuditEventRecord {
  readonly sequence: number;
  readonly eventId: string;
  readonly projectId: EntityId;
  readonly revision: number;
  readonly action: string;
  readonly actor: AuditContext;
  readonly entityType: EntityType | null;
  readonly entityId: EntityId | null;
  readonly details: JsonObject | null;
  readonly occurredAt: IsoUtcTimestamp;
}

export interface AuditEventList {
  readonly items: readonly AuditEventRecord[];
  readonly nextCursor: string | null;
}

export interface ListEntityHistoryInput {
  readonly projectId: EntityId;
  readonly entityType: EntityType;
  readonly entityId: EntityId;
  readonly audit: AuditContext;
  readonly limit?: number;
  readonly cursor?: string;
}

/**
 * Member-visible history row. `actor` reuses the Brief creator projection so
 * both the acting agent and its owning user are legible without admin audit
 * access.
 */
export interface EntityHistoryRecord {
  readonly historyId: string;
  readonly sequence: number;
  readonly entityType: EntityType;
  readonly entityId: EntityId;
  readonly changeKind: HistoryChangeKind;
  readonly commandType: string;
  readonly from: string | null;
  readonly to: string | null;
  readonly fields: readonly HistoryFieldChange[];
  readonly actor: BriefCreatorRecord;
  readonly occurredAt: IsoUtcTimestamp;
}

export interface EntityHistoryList {
  readonly items: readonly EntityHistoryRecord[];
  readonly nextCursor: string | null;
}

export interface ListBriefEntriesInput {
  readonly projectId: EntityId;
  readonly briefId: EntityId;
  readonly audit: AuditContext;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface BriefEntryRecord {
  readonly entryId: string;
  readonly sequence: number;
  readonly briefId: EntityId;
  readonly entryKind: BriefEntryKind;
  readonly body: string;
  readonly actor: BriefCreatorRecord;
  readonly occurredAt: IsoUtcTimestamp;
}

export interface BriefEntryList {
  readonly items: readonly BriefEntryRecord[];
  readonly nextCursor: string | null;
}

/**
 * Administrator audit record with the directory display names of the actor and
 * the represented principal. Names are read-only display data joined from
 * `principals`; a missing principal yields `null` instead of an invented name.
 */
export interface AuditEventDetailsRecord extends AuditEventRecord {
  readonly actorDisplayName: string | null;
  readonly onBehalfOfDisplayName: string | null;
}

export interface AuditEventDetailsList {
  readonly items: readonly AuditEventDetailsRecord[];
  readonly nextCursor: string | null;
}

export interface ListOutboxEventsInput {
  readonly projectId: EntityId;
  readonly audit: AuditContext;
  readonly status?: OutboxStatus;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface OutboxEventRecord {
  readonly id: string;
  readonly projectId: EntityId;
  readonly eventType: string;
  readonly payload: JsonObject;
  readonly status: OutboxStatus;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly availableAt: IsoUtcTimestamp;
  readonly leaseExpiresAt: IsoUtcTimestamp | null;
  readonly workerId: string | null;
  readonly lastError: string | null;
  readonly createdAt: IsoUtcTimestamp;
  readonly updatedAt: IsoUtcTimestamp;
}

export interface OutboxEventList {
  readonly items: readonly OutboxEventRecord[];
  readonly nextCursor: string | null;
}

/**
 * Outbox worker inputs are internal service-worker capabilities, not HTTP/MCP
 * surfaces. Each call carries the project, a server-built AuditContext and a
 * unique eventId used for the outbox.* audit event. Storage re-authorizes
 * project.update and additionally requires a service Principal with no
 * delegation.
 */
export interface ClaimOutboxInput {
  readonly projectId: EntityId;
  readonly audit: AuditContext;
  readonly eventId: string;
  readonly workerId: string;
  readonly now: IsoUtcTimestamp;
  readonly limit?: number;
  readonly leaseSeconds?: number;
}

export interface CompleteOutboxInput {
  readonly projectId: EntityId;
  readonly audit: AuditContext;
  readonly eventId: string;
  readonly id: string;
  readonly workerId: string;
  readonly completedAt: IsoUtcTimestamp;
}

export interface FailOutboxInput {
  readonly projectId: EntityId;
  readonly audit: AuditContext;
  readonly eventId: string;
  readonly id: string;
  readonly workerId: string;
  readonly failedAt: IsoUtcTimestamp;
  readonly errorSummary: string;
  readonly retryAt?: IsoUtcTimestamp;
}

export interface OutboxOperationResult {
  readonly event: OutboxEventRecord;
  readonly idempotentReplay: boolean;
}
