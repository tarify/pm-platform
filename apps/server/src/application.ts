/**
 * I010 application service: the only place where HTTP commands are turned into
 * Core commands and Storage primitives.
 *
 * Responsibilities:
 * - build a server-side AuditContext from the authenticated Principal and the
 *   per-request IDs (never from the request body);
 * - run the command-level replay lookup before touching entities (HTTP API);
 * - assert the client's `expectedRevision` against the current Project revision
 *   instead of silently using the latest revision;
 * - load the current entity, execute the pure Core command and persist the
 *   resulting entity change with the same `commandInput` used for replay.
 *
 * Core remains the single owner of state machines and authorization remains in
 * Storage/Core. This module never constructs actor/role/allowed fields.
 *
 * SECURITY BOUNDARY (HTTP API.1): `PmApplication` and
 * `PmRequestContext.actor` are for a trusted in-process composition root only.
 * A network adapter must authenticate the caller first and must never forward
 * an unauthenticated or request-supplied Principal into this port.
 */
import {
  assertMilestoneAcceptsAssignment,
  assertMilestoneAllowsWork,
  briefContentChanges,
  briefLinkChanges,
  briefStatementEntry,
  captureBrief,
  createAuditContext,
  createItem,
  createMilestone,
  createProject,
  blockItem,
  discardRelease,
  DomainError,
  grantMembership,
  itemBlockChanges,
  itemTransitionChanges,
  itemUpdateChanges,
  linkBrief,
  normalizeBriefEntry,
  prepareRelease,
  publishRelease,
  recordDecision,
  supersedeDecision,
  transitionBrief,
  transitionItem,
  updateBrief,
  updateItem,
  updateMilestone,
  cancelMilestone,
} from "@pm-platform/core";
import type {
  AcceptanceCriterion,
  AuditContext,
  Brief,
  BriefEntryDraft,
  BriefExpectation,
  BriefStatus,
  EntityFieldChange,
  CreateItemInput,
  CreateMilestoneInput,
  Decision,
  DecisionStatus,
  IsoUtcTimestamp,
  Item,
  ItemCompletion,
  ItemDependencySnapshot,
  ItemKind,
  ItemPriority,
  ItemStatus,
  Milestone,
  Principal,
  PrincipalReference,
  ProjectAction,
  Release,
  ReleaseBriefExclusion,
  ReleaseExclusion,
  UpdateItemPatch,
} from "@pm-platform/core";
import { createHash, randomUUID } from "node:crypto";
import { StorageError } from "@pm-platform/storage";
import type {
  AuditEventList,
  BootstrapProjectInput,
  BootstrapResult,
  BriefEntryInput,
  BriefEntryList,
  EntityChange,
  EntityHistoryInput,
  EntityHistoryList,
  EntityList,
  EntityListView,
  EntityRecord,
  EntityTouchRef,
  EntityType,
  EntityVersionRef,
  GetEntityInput,
  GetProjectInput,
  JsonObject,
  JsonValue,
  ListAuditEventsInput,
  ListBriefEntriesInput,
  ListEntitiesInput,
  ListEntityHistoryInput,
  ProjectSnapshot,
  ProjectUpdate,
  ReplayBootstrapInput,
  ReplayWriteInput,
  ResolveAuthenticatedPrincipalInput,
  WriteRequest,
  WriteResult,
} from "@pm-platform/storage";
import { snapshotTooLarge } from "./errors.js";

/**
 * Narrow Storage port used by the application and by HTTP/unit-test doubles.
 * It mirrors the public `PostgresStorage` methods; it does not expose runners,
 * SQL or authorization bypasses.
 */
export interface PmStorage {
  getProject(input: GetProjectInput): Promise<ProjectSnapshot>;
  getEntity(input: GetEntityInput): Promise<EntityRecord>;
  listEntities(input: ListEntitiesInput): Promise<EntityList>;
  listAuditEvents(input: ListAuditEventsInput): Promise<AuditEventList>;
  listEntityHistory(input: ListEntityHistoryInput): Promise<EntityHistoryList>;
  listBriefEntries(input: ListBriefEntriesInput): Promise<BriefEntryList>;
  write(input: WriteRequest): Promise<WriteResult>;
  bootstrapProject(input: BootstrapProjectInput): Promise<BootstrapResult>;
  replayWrite(input: ReplayWriteInput): Promise<WriteResult | null>;
  replayBootstrap(input: ReplayBootstrapInput): Promise<BootstrapResult | null>;
  /**
   * Reads the current database Principal for the authenticated AuditContext.
   * Used by bootstrap so a stale authenticator snapshot does not override the
   * persisted createdAt/updatedAt; returns null when no record exists yet.
   */
  resolveAuthenticatedPrincipal(
    input: ResolveAuthenticatedPrincipalInput,
  ): Promise<Principal | null>;
}

/** Authenticated request metadata supplied by the HTTP layer. */
export interface PmRequestContext {
  readonly actor: Principal;
  readonly clientId: string;
  readonly requestId: string;
  readonly correlationId: string;
  /**
   * Server-derived delegation for agent credentials. Populated only by the
   * authenticator from the credential's owning user; never from request input.
   */
  readonly onBehalfOf?: PrincipalReference | null;
}

/** A request that carries an Idempotency-Key (all writes). */
export interface PmWriteContext extends PmRequestContext {
  readonly idempotencyKey: string;
}

export interface PmApplicationOptions {
  readonly storage: PmStorage;
  readonly clock?: () => Date;
  readonly idGenerator?: () => string;
}

export interface BootstrapProjectCommand {
  readonly name: string;
  readonly objective?: string | null;
}

/**
 * entity-version opt-in guard. When a command carries expectedVersions, the write uses
 * the read-set mode and expectedRevision becomes advisory; otherwise the legacy
 * project-revision gate is preserved.
 */
export interface VersionGuard {
  readonly expectedVersions?: readonly EntityVersionRef[] | undefined;
}

export interface UpdateProjectCommand {
  readonly expectedRevision: number;
  readonly name?: string;
  readonly objective?: string | null;
}

export interface BriefExpectationInput {
  readonly id: string;
  readonly description: string;
  readonly kind: string;
}

export interface CaptureBriefCommand extends VersionGuard {
  readonly expectedRevision: number;
  readonly id: string;
  readonly title: string;
  readonly statement: string;
  readonly summary?: string | null;
  readonly expectations?: readonly BriefExpectationInput[];
}

export interface UpdateBriefCommand extends VersionGuard {
  readonly expectedRevision: number;
  readonly title?: string;
  readonly summary?: string | null;
  readonly expectations?: readonly BriefExpectationInput[];
}

export interface LinkBriefCommand extends VersionGuard {
  readonly expectedRevision: number;
  /** @deprecated Brief-based release partitions: ignored. */
  readonly itemIds?: readonly string[];
  readonly decisionIds?: readonly string[];
  /** B072: decision links to drop; removal wins over an addition. */
  readonly removeDecisionIds?: readonly string[];
  readonly milestoneId?: string | null;
}

/** One append-only Brief entry: the original statement or a discussion note. */
export interface AppendBriefEntryCommand extends VersionGuard {
  readonly expectedRevision: number;
  readonly entryKind: string;
  readonly body: string;
}

export interface EntityHistoryQuery {
  readonly limit?: number;
  readonly cursor?: string;
}

export interface BriefEntryListQuery {
  readonly limit?: number;
  readonly cursor?: string;
}

export interface TransitionBriefCommand extends VersionGuard {
  readonly expectedRevision: number;
  readonly to: string;
}

export interface CreateItemCommand extends VersionGuard {
  readonly expectedRevision: number;
  readonly id: string;
  readonly title: string;
  readonly kind?: string;
  readonly priority?: string;
  readonly objective?: string | null;
  readonly parentId?: string | null;
  readonly dependencies?: readonly string[];
  /** @deprecated Brief-based release partitions: ignored. */
  readonly milestoneId?: string | null;
  readonly originBriefId?: string | null;
  readonly branch?: string | null;
  readonly acceptance?: readonly AcceptanceCriterion[];
}

export interface UpdateItemCommand extends VersionGuard {
  readonly expectedRevision: number;
  readonly title?: string;
  readonly objective?: string | null;
  readonly kind?: string;
  readonly priority?: string;
  readonly parentId?: string | null;
  readonly dependencies?: readonly string[];
  /** @deprecated Brief-based release partitions: ignored. */
  readonly milestoneId?: string | null;
  readonly branch?: string | null;
  readonly acceptance?: readonly AcceptanceCriterion[];
  /** B072: moves the item to another brief, resyncing both projections. */
  readonly originBriefId?: string | null;
}

export interface ItemCompletionInput {
  readonly resolution: string;
  readonly evidenceRefs: readonly string[];
  readonly duplicateOf?: string | null;
}

export interface TransitionItemCommand extends VersionGuard {
  readonly expectedRevision: number;
  readonly to: string;
  readonly completion?: ItemCompletionInput | null;
}

export interface BlockItemCommand extends VersionGuard {
  readonly expectedRevision: number;
  readonly blocked: boolean;
  readonly reason?: string | null;
}

export interface CreateMilestoneCommand extends VersionGuard {
  readonly expectedRevision: number;
  readonly id: string;
  readonly name: string;
  readonly objective?: string | null;
  readonly targetDate?: string | null;
}

export interface UpdateMilestoneCommand extends VersionGuard {
  readonly expectedRevision: number;
  readonly name?: string;
  readonly objective?: string | null;
  readonly targetDate?: string | null;
}

export interface CancelMilestoneCommand extends VersionGuard {
  readonly expectedRevision: number;
}

export interface ReleaseStateCommand extends VersionGuard {
  readonly expectedRevision: number;
}

export interface PrepareReleaseCommand extends VersionGuard {
  readonly expectedRevision: number;
  readonly id: string;
  readonly milestoneId: string;
  readonly version: string;
  readonly tag?: string;
  readonly notes?: string | null;
  readonly includedBriefIds?: readonly string[];
  readonly excludedBriefs?: readonly ReleaseBriefExclusion[];
  /** @deprecated Brief-based release partitions legacy item partition. */
  readonly includedItemIds?: readonly string[];
  readonly excludedItems?: readonly ReleaseExclusion[];
}

export interface RecordDecisionCommand extends VersionGuard {
  readonly expectedRevision: number;
  readonly id: string;
  readonly title: string;
  readonly rationale: string;
  readonly decidedAt: string;
  readonly status?: string;
}

export interface SupersedeDecisionCommand extends VersionGuard {
  readonly expectedRevision: number;
}

export interface EntityListQuery {
  /** Omitted lists across every entity type (bounded by `limit`/`cursor`). */
  readonly entityType?: EntityType;
  readonly limit?: number;
  readonly cursor?: string;
  readonly status?: string;
  readonly milestoneId?: string;
  readonly originBriefId?: string;
  readonly view?: EntityListView;
}

export interface AuditEventListQuery {
  readonly limit?: number;
  readonly cursor?: string;
}

const SNAPSHOT_PAGE_SIZE = 100;
const MAX_SNAPSHOT_PAGES = 100;
const MAX_SNAPSHOT_ITEMS = 10_000;
const MAX_SNAPSHOT_ENTITY_JSON_BYTES = 16 * 1024 * 1024;
const PROJECT_ID_PREFIX = "prj_";
const STORAGE_IDEMPOTENCY_PREFIX = "http_";

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Derives the server-owned bootstrap project id from the tenant, authenticated
 * actor and the RAW client Idempotency-Key (HTTP API.1). The raw key is not
 * used as the Storage idempotency key: that one is actor-scoped below.
 */
export function deriveBootstrapProjectId(
  tenantId: string,
  actorId: string,
  rawIdempotencyKey: string,
): string {
  const digest = sha256Hex(
    `${tenantId}\u0000${actorId}\u0000${rawIdempotencyKey}`,
  );
  return `${PROJECT_ID_PREFIX}${digest.slice(0, 32)}`;
}

/**
 * Actor-scoped Storage idempotency key. Different actors reusing the same raw
 * client key cannot poison each other's records; the same actor retrying the
 * same raw key stays stable (HTTP API.2).
 */
export function deriveStorageIdempotencyKey(
  actorId: string,
  rawIdempotencyKey: string,
): string {
  return `${STORAGE_IDEMPOTENCY_PREFIX}${sha256Hex(
    `${actorId}\u0000${rawIdempotencyKey}`,
  )}`;
}

const ENTITY_TYPE_CODES: Readonly<Record<string, EntityType>> = {
  brief: "brief",
  item: "item",
  milestone: "milestone",
  release: "release",
  decision: "decision",
};

function buildCommandInput(
  fields: Readonly<Record<string, unknown>>,
): JsonObject {
  const output: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) {
      output[key] = value as JsonValue;
    }
  }
  return output;
}

function toJsonObject(value: unknown): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

/**
 * History rows are derived from the pure Core before/after snapshots. Actor and
 * time are attached by Storage from the command AuditContext, so this module
 * only describes what changed (B070).
 */
function createdHistory(
  historyId: string,
  entityType: EntityType,
  entityId: string,
  commandType: string,
  status: string,
): EntityHistoryInput {
  return {
    historyId,
    entityType,
    entityId,
    changeKind: "created",
    commandType,
    from: null,
    to: status,
  };
}

function statusHistory(
  historyId: string,
  entityType: EntityType,
  entityId: string,
  commandType: string,
  from: string,
  to: string,
  fields: readonly EntityFieldChange[] = [],
): EntityHistoryInput {
  return {
    historyId,
    entityType,
    entityId,
    changeKind: "status",
    commandType,
    from,
    to,
    ...(fields.length === 0 ? {} : { fields }),
  };
}

function fieldHistory(
  historyId: string,
  entityType: EntityType,
  entityId: string,
  commandType: string,
  fields: readonly EntityFieldChange[],
  changeKind: "field" | "link" = "field",
): EntityHistoryInput | null {
  if (fields.length === 0) {
    return null;
  }
  return {
    historyId,
    entityType,
    entityId,
    changeKind,
    commandType,
    fields,
  };
}

function compactHistory(
  rows: readonly (EntityHistoryInput | null)[],
): readonly EntityHistoryInput[] {
  return rows.filter((row): row is EntityHistoryInput => row !== null);
}

function insertChange(
  entityType: EntityType,
  entity: {
    readonly id: string;
    readonly createdAt: IsoUtcTimestamp;
    readonly updatedAt: IsoUtcTimestamp;
  },
): EntityChange {
  return {
    op: "insert",
    entityType,
    entityId: entity.id,
    data: toJsonObject(entity),
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt,
  };
}

function replaceChange(
  entityType: EntityType,
  entity: {
    readonly id: string;
    readonly updatedAt: IsoUtcTimestamp;
  },
): EntityChange {
  return {
    op: "replace",
    entityType,
    entityId: entity.id,
    data: toJsonObject(entity),
    updatedAt: entity.updatedAt,
  };
}

function readStoredEntity<T>(
  record: EntityRecord,
  entityType: EntityType,
  entityId: string,
): T {
  if (record.entityType !== entityType || record.entityId !== entityId) {
    throw new StorageError(
      "STORAGE_FAILURE",
      "The stored entity does not match the requested key.",
    );
  }
  if (record.data["id"] !== entityId) {
    throw new StorageError(
      "STORAGE_FAILURE",
      "The stored entity data is inconsistent.",
    );
  }
  return record.data as unknown as T;
}

function revisionConflict(
  expectedRevision: number,
  actualRevision: number,
): StorageError {
  return new StorageError(
    "REVISION_CONFLICT",
    `Expected revision ${String(expectedRevision)} but the project is at revision ${String(actualRevision)}.`,
    {
      field: "expectedRevision",
      expectedRevision,
      actualRevision,
    },
  );
}

function entityVersionMismatch(
  expected: EntityVersionRef,
  actual: EntityVersionRef,
): StorageError {
  return new StorageError(
    "REVISION_CONFLICT",
    `Entity ${actual.entityType}/${actual.entityId} changed since it was read.`,
    {
      conflicts: [
        {
          entityType: actual.entityType,
          entityId: actual.entityId,
          expectedVersion: expected.version,
          actualVersion: actual.version,
        },
      ],
    },
  );
}

function entityRefKey(entry: EntityVersionRef): string {
  return `${entry.entityType}\u0000${entry.entityId}`;
}

function mergeReadSets(
  clientVersions: readonly EntityVersionRef[],
  serverReads: readonly EntityVersionRef[],
): readonly EntityVersionRef[] {
  const merged = new Map<string, EntityVersionRef>();
  for (const entry of clientVersions) {
    merged.set(entityRefKey(entry), entry);
  }
  for (const entry of serverReads) {
    const key = entityRefKey(entry);
    const existing = merged.get(key);
    if (existing === undefined) {
      merged.set(key, entry);
      continue;
    }
    if (existing.version !== entry.version) {
      throw entityVersionMismatch(existing, entry);
    }
  }
  return [...merged.values()];
}

interface PrepareInput {
  readonly now: IsoUtcTimestamp;
  readonly audit: AuditContext;
  readonly snapshot: ProjectSnapshot;
  readonly newMode: boolean;
  readonly reads: EntityVersionRef[];
}

interface WritePlan {
  readonly changes: readonly EntityChange[];
  readonly projectUpdate?: ProjectUpdate;
  readonly touch?: readonly EntityTouchRef[];
  readonly auditEntityType?: EntityType;
  readonly auditEntityId?: string;
  /** Append-only history rows written with the entity changes (B070). */
  readonly history?: readonly EntityHistoryInput[];
  /** Append-only Brief entries written with the command (B069). */
  readonly briefEntries?: readonly BriefEntryInput[];
  /** Briefs whose derived itemIds projection must be rebuilt (B072). */
  readonly resyncBriefProjections?: readonly string[];
}

interface WriteSpecification {
  readonly commandType: string;
  readonly action: ProjectAction;
  readonly commandInput: JsonObject;
  readonly expectedVersions?: readonly EntityVersionRef[] | undefined;
  readonly prepare: (input: PrepareInput) => WritePlan | Promise<WritePlan>;
}

export class PmApplication {
  readonly #storage: PmStorage;
  readonly #clock: () => Date;
  readonly #idGenerator: () => string;

  constructor(options: PmApplicationOptions) {
    this.#storage = options.storage;
    this.#clock = options.clock ?? (() => new Date());
    this.#idGenerator = options.idGenerator ?? (() => randomUUID());
  }

  #now(): IsoUtcTimestamp {
    const value = this.#clock();
    if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
      throw new Error("The server clock returned an invalid date.");
    }
    return value.toISOString();
  }

  #buildAudit(context: PmRequestContext): AuditContext {
    return createAuditContext({
      actor: context.actor,
      clientId: context.clientId,
      requestId: context.requestId,
      correlationId: context.correlationId,
      onBehalfOf: context.onBehalfOf ?? null,
    });
  }

  async #write(
    context: PmWriteContext,
    projectId: string,
    expectedRevision: number,
    specification: WriteSpecification,
  ): Promise<WriteResult> {
    const audit = this.#buildAudit(context);
    const idempotencyKey = deriveStorageIdempotencyKey(
      context.actor.id,
      context.idempotencyKey,
    );
    const clientVersions = specification.expectedVersions;
    const newMode = clientVersions !== undefined;
    const commandInput: JsonObject = newMode
      ? {
          ...specification.commandInput,
          expectedVersions: clientVersions.map((entry) => ({
            entityType: entry.entityType,
            entityId: entry.entityId,
            version: entry.version,
          })),
        }
      : specification.commandInput;
    const replayInput: ReplayWriteInput = newMode
      ? {
          projectId,
          idempotencyKey,
          commandType: specification.commandType,
          action: specification.action,
          audit,
          commandInput,
        }
      : {
          projectId,
          expectedRevision,
          idempotencyKey,
          commandType: specification.commandType,
          action: specification.action,
          audit,
          commandInput,
        };

    // 1. Command-level replay before any entity read/Core execution. A hit
    //    returns the original stored response; the entity may already have moved
    //    on, which is why the API never rebuilds a fresh entity here.
    const replay = await this.#storage.replayWrite(replayInput);
    if (replay !== null) {
      return replay;
    }

    try {
      // 2. Legacy mode still requires the client's expected project revision.
      //    entity-version mode instead validates the merged entity read set inside the
      //    storage commit, so unrelated writes no longer conflict.
      const snapshot = await this.#storage.getProject({ projectId, audit });
      if (!newMode && snapshot.revision !== expectedRevision) {
        throw revisionConflict(expectedRevision, snapshot.revision);
      }

      // 3. Load the current entity, run the pure Core command and persist it.
      //    The server generates timestamps and event IDs. Every entity whose
      //    state influenced the command must be pushed into `reads`.
      const now = this.#now();
      const reads: EntityVersionRef[] = [];
      const plan = await specification.prepare({
        now,
        audit,
        snapshot,
        newMode,
        reads,
      });
      const writeBase = {
        projectId,
        idempotencyKey,
        commandType: specification.commandType,
        action: specification.action,
        audit,
        eventId: this.#idGenerator(),
        occurredAt: now,
        auditDetails: null,
        changes: plan.changes,
        ...(plan.projectUpdate === undefined
          ? {}
          : { projectUpdate: plan.projectUpdate }),
        ...(plan.auditEntityType === undefined
          ? {}
          : { auditEntityType: plan.auditEntityType }),
        ...(plan.auditEntityId === undefined
          ? {}
          : { auditEntityId: plan.auditEntityId }),
        ...(plan.touch === undefined ? {} : { touch: plan.touch }),
        ...(plan.history === undefined ? {} : { history: plan.history }),
        ...(plan.briefEntries === undefined
          ? {}
          : { briefEntries: plan.briefEntries }),
        ...(plan.resyncBriefProjections === undefined
          ? {}
          : { resyncBriefProjections: plan.resyncBriefProjections }),
        commandInput,
      };

      if (newMode) {
        return await this.#storage.write({
          ...writeBase,
          readSet: mergeReadSets(clientVersions, reads),
        });
      }
      return await this.#storage.write({
        ...writeBase,
        expectedRevision,
      });
    } catch (error) {
      // HTTP API.2: a concurrent same-key request may have committed between
      // our replay miss and the project read, Core prepare or write. Re-check
      // the same command once; an authorization/idempotency error from that
      // re-check takes precedence, otherwise the original error is rethrown.
      let compensated: WriteResult | null;
      try {
        compensated = await this.#storage.replayWrite(replayInput);
      } catch (recheckError) {
        throw recheckError;
      }
      if (compensated !== null) {
        return compensated;
      }
      throw error;
    }
  }

  async bootstrapProject(
    context: PmWriteContext,
    command: BootstrapProjectCommand,
  ): Promise<BootstrapResult> {
    // Project creation is a human action (agent credentials); agent and service
    // principals cannot create projects even on transports that do not filter
    // tools themselves.
    if (context.actor.kind !== "user") {
      throw new DomainError(
        "AUTHORIZATION_DENIED",
        "Only human users can bootstrap projects.",
      );
    }
    const audit = this.#buildAudit(context);
    const projectId = deriveBootstrapProjectId(
      context.actor.tenantId,
      context.actor.id,
      context.idempotencyKey,
    );
    const idempotencyKey = deriveStorageIdempotencyKey(
      context.actor.id,
      context.idempotencyKey,
    );
    const commandInput = buildCommandInput({
      name: command.name,
      objective: command.objective,
    });

    const replay = await this.#storage.replayBootstrap({
      projectId,
      idempotencyKey,
      audit,
      commandInput,
    });
    if (replay !== null) {
      return replay;
    }

    // HTTP API.1: prefer the persisted Principal snapshot (real createdAt/
    // updatedAt) over a possibly stale authenticator snapshot. Only a brand-new
    // Principal uses the authenticated actor.
    const resolved =
      await this.#storage.resolveAuthenticatedPrincipal({ audit });
    const principal = resolved ?? context.actor;

    const now = this.#now();
    const project = createProject({
      id: projectId,
      tenantId: context.actor.tenantId,
      name: command.name,
      createdAt: now,
      ...(command.objective === undefined
        ? {}
        : { objective: command.objective }),
    });
    const membership = grantMembership({
      id: this.#idGenerator(),
      tenantId: context.actor.tenantId,
      projectId: project.id,
      principalId: principal.id,
      role: "owner",
      createdAt: now,
    });

    return this.#storage.bootstrapProject({
      project,
      principal,
      membership,
      audit,
      idempotencyKey,
      eventId: this.#idGenerator(),
      occurredAt: now,
      auditDetails: null,
      commandInput,
    });
  }

  async updateProject(
    context: PmWriteContext,
    projectId: string,
    command: UpdateProjectCommand,
  ): Promise<WriteResult> {
    return this.#write(context, projectId, command.expectedRevision, {
      commandType: "project.update",
      action: "project.update",
      commandInput: buildCommandInput({
        projectId,
        name: command.name,
        objective: command.objective,
      }),
      prepare: ({ now, snapshot }) => ({
        changes: [],
        projectUpdate: {
          id: snapshot.project.id,
          tenantId: snapshot.project.tenantId,
          updatedAt: now,
          ...(command.name === undefined ? {} : { name: command.name }),
          ...(command.objective === undefined
            ? {}
            : { objective: command.objective }),
        },
      }),
    });
  }

  async getProject(
    context: PmRequestContext,
    projectId: string,
  ): Promise<ProjectSnapshot> {
    const audit = this.#buildAudit(context);
    return this.#storage.getProject({ projectId, audit });
  }

  async getEntity(
    context: PmRequestContext,
    projectId: string,
    entityType: EntityType,
    entityId: string,
  ): Promise<EntityRecord> {
    const audit = this.#buildAudit(context);
    return this.#storage.getEntity({
      projectId,
      entityType,
      entityId,
      audit,
    });
  }

  async listEntities(
    context: PmRequestContext,
    projectId: string,
    query: EntityListQuery,
  ): Promise<EntityList> {
    const audit = this.#buildAudit(context);
    return this.#storage.listEntities({
      projectId,
      ...(query.entityType === undefined
        ? {}
        : { entityType: query.entityType }),
      audit,
      ...(query.limit === undefined ? {} : { limit: query.limit }),
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
      ...(query.status === undefined ? {} : { status: query.status }),
      ...(query.milestoneId === undefined
        ? {}
        : { milestoneId: query.milestoneId }),
      ...(query.originBriefId === undefined
        ? {}
        : { originBriefId: query.originBriefId }),
      ...(query.view === undefined ? {} : { view: query.view }),
    });
  }

  async listAuditEvents(
    context: PmRequestContext,
    projectId: string,
    query: AuditEventListQuery,
  ): Promise<AuditEventList> {
    const audit = this.#buildAudit(context);
    return this.#storage.listAuditEvents({
      projectId,
      audit,
      ...(query.limit === undefined ? {} : { limit: query.limit }),
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
    });
  }

  async listEntityHistory(
    context: PmRequestContext,
    projectId: string,
    entityType: EntityType,
    entityId: string,
    query: EntityHistoryQuery,
  ): Promise<EntityHistoryList> {
    const audit = this.#buildAudit(context);
    return this.#storage.listEntityHistory({
      projectId,
      entityType,
      entityId,
      audit,
      ...(query.limit === undefined ? {} : { limit: query.limit }),
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
    });
  }

  async listBriefEntries(
    context: PmRequestContext,
    projectId: string,
    briefId: string,
    query: BriefEntryListQuery,
  ): Promise<BriefEntryList> {
    const audit = this.#buildAudit(context);
    return this.#storage.listBriefEntries({
      projectId,
      briefId,
      audit,
      ...(query.limit === undefined ? {} : { limit: query.limit }),
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
    });
  }

  /**
   * Appends one Brief entry (B069). The brief entity itself is unchanged, so the
   * command writes no entity change: the entry and its history row are the
   * records, and the project revision still serializes the append.
   */
  async appendBriefEntry(
    context: PmWriteContext,
    projectId: string,
    briefId: string,
    command: AppendBriefEntryCommand,
  ): Promise<WriteResult> {
    return this.#write(context, projectId, command.expectedRevision, {
      commandType: "brief.entry",
      action: "brief.write",
      expectedVersions: command.expectedVersions,
      commandInput: buildCommandInput({
        briefId,
        entryKind: command.entryKind,
        body: command.body,
      }),
      prepare: async ({ audit, reads }) => {
        const record = await this.#storage.getEntity({
          projectId,
          entityType: "brief",
          entityId: briefId,
          audit,
        });
        reads.push({
          entityType: record.entityType,
          entityId: record.entityId,
          version: record.version,
        });
        const brief = readStoredEntity<Brief>(record, "brief", briefId);
        await this.#assertBriefMutable(brief, projectId, audit, reads);
        const draft: BriefEntryDraft = normalizeBriefEntry({
          entryKind: command.entryKind,
          body: command.body,
        });
        const entryId = this.#idGenerator();
        return {
          changes: [],
          history: [
            {
              historyId: this.#idGenerator(),
              entityType: "brief",
              entityId: briefId,
              changeKind: "entry",
              commandType: "brief.entry",
              from: null,
              to: entryId,
            },
          ],
          briefEntries: [
            {
              entryId,
              briefId,
              entryKind: draft.entryKind,
              body: draft.body,
            },
          ],
        };
      },
    });
  }

  async captureBrief(
    context: PmWriteContext,
    projectId: string,
    command: CaptureBriefCommand,
  ): Promise<WriteResult> {
    return this.#write(context, projectId, command.expectedRevision, {
      commandType: "brief.capture",
      action: "brief.write",
      expectedVersions: command.expectedVersions,
      commandInput: buildCommandInput({
        id: command.id,
        title: command.title,
        statement: command.statement,
        summary: command.summary,
        expectations: command.expectations,
      }),
      prepare: ({ now }) => {
        const brief = captureBrief({
          id: command.id,
          title: command.title,
          statement: command.statement,
          createdAt: now,
          ...(command.summary === undefined
            ? {}
            : { summary: command.summary }),
          ...(command.expectations === undefined
            ? {}
            : {
                expectations:
                  command.expectations as readonly BriefExpectation[],
              }),
        });
        const statement = briefStatementEntry(brief);
        return {
          changes: [insertChange("brief", brief)],
          history: [
            createdHistory(
              this.#idGenerator(),
              "brief",
              brief.id,
              "brief.capture",
              brief.status,
            ),
          ],
          // The immutable statement is the first timeline entry (B069 E3).
          briefEntries: [
            {
              entryId: this.#idGenerator(),
              briefId: brief.id,
              entryKind: statement.entryKind,
              body: statement.body,
            },
          ],
          auditEntityType: "brief",
          auditEntityId: brief.id,
        };
      },
    });
  }

  async updateBrief(
    context: PmWriteContext,
    projectId: string,
    briefId: string,
    command: UpdateBriefCommand,
  ): Promise<WriteResult> {
    return this.#write(context, projectId, command.expectedRevision, {
      commandType: "brief.update",
      action: "brief.write",
      expectedVersions: command.expectedVersions,
      commandInput: buildCommandInput({
        briefId,
        title: command.title,
        summary: command.summary,
        expectations: command.expectations,
      }),
      prepare: async ({ now, audit, reads }) => {
        const record = await this.#storage.getEntity({
          projectId,
          entityType: "brief",
          entityId: briefId,
          audit,
        });
        reads.push({
          entityType: record.entityType,
          entityId: record.entityId,
          version: record.version,
        });
        const brief = readStoredEntity<Brief>(record, "brief", briefId);
        const updated = updateBrief(brief, {
          updatedAt: now,
          ...(command.title === undefined ? {} : { title: command.title }),
          ...(command.summary === undefined
            ? {}
            : { summary: command.summary }),
          ...(command.expectations === undefined
            ? {}
            : {
                expectations:
                  command.expectations as readonly BriefExpectation[],
              }),
        });
        // B072: content is correctable before release; every edit lands in the
        // entity history with field-level before/after values.
        const fieldChanges = briefContentChanges(brief, updated);
        return {
          changes: [replaceChange("brief", updated)],
          history: compactHistory([
            fieldHistory(
              this.#idGenerator(),
              "brief",
              briefId,
              "brief.update",
              fieldChanges,
            ),
          ]),
          auditEntityType: "brief",
          auditEntityId: briefId,
        };
      },
    });
  }

  async linkBrief(
    context: PmWriteContext,
    projectId: string,
    briefId: string,
    command: LinkBriefCommand,
  ): Promise<WriteResult> {
    return this.#write(context, projectId, command.expectedRevision, {
      commandType: "brief.link",
      action: "brief.write",
      expectedVersions: command.expectedVersions,
      commandInput: buildCommandInput({
        briefId,
        decisionIds: command.decisionIds,
        removeDecisionIds: command.removeDecisionIds,
        milestoneId: command.milestoneId,
      }),
      prepare: async ({ now, audit, reads }) => {
        const record = await this.#storage.getEntity({
          projectId,
          entityType: "brief",
          entityId: briefId,
          audit,
        });
        reads.push({
          entityType: record.entityType,
          entityId: record.entityId,
          version: record.version,
        });
        const brief = readStoredEntity<Brief>(record, "brief", briefId);
        await this.#assertBriefMutable(brief, projectId, audit, reads);
        if (
          command.milestoneId !== undefined &&
          command.milestoneId !== null &&
          command.milestoneId !== brief.milestoneId
        ) {
          const targetRecord = await this.#storage.getEntity({
            projectId,
            entityType: "milestone",
            entityId: command.milestoneId,
            audit,
          });
          reads.push({
            entityType: targetRecord.entityType,
            entityId: targetRecord.entityId,
            version: targetRecord.version,
          });
          const target = readStoredEntity<Milestone>(
            targetRecord,
            "milestone",
            command.milestoneId,
          );
          assertMilestoneAcceptsAssignment(target);
        }
        // Linking writes the Brief, so it is the place where an adopted Brief
        // with a still-empty item projection repairs itself.
        const projected = await this.#withBriefItemProjection(
          brief,
          projectId,
          audit,
          reads,
        );
        const updated = linkBrief(projected, {
          updatedAt: now,
          ...(command.decisionIds === undefined
            ? {}
            : { decisionIds: command.decisionIds }),
          ...(command.removeDecisionIds === undefined
            ? {}
            : { removeDecisionIds: command.removeDecisionIds }),
          ...(command.milestoneId === undefined
            ? {}
            : { milestoneId: command.milestoneId }),
        });
        const linkChanges = briefLinkChanges(brief, updated);
        return {
          changes: [replaceChange("brief", updated)],
          history: compactHistory([
            fieldHistory(
              this.#idGenerator(),
              "brief",
              briefId,
              "brief.link",
              linkChanges,
              "link",
            ),
          ]),
          auditEntityType: "brief",
          auditEntityId: briefId,
        };
      },
    });
  }

  async transitionBrief(
    context: PmWriteContext,
    projectId: string,
    briefId: string,
    command: TransitionBriefCommand,
  ): Promise<WriteResult> {
    return this.#write(context, projectId, command.expectedRevision, {
      commandType: "brief.transition",
      action: "brief.write",
      expectedVersions: command.expectedVersions,
      commandInput: buildCommandInput({ briefId, to: command.to }),
      prepare: async ({ now, audit, reads }) => {
        const record = await this.#storage.getEntity({
          projectId,
          entityType: "brief",
          entityId: briefId,
          audit,
        });
        reads.push({
          entityType: record.entityType,
          entityId: record.entityId,
          version: record.version,
        });
        const brief = readStoredEntity<Brief>(record, "brief", briefId);
        // Adoption requires a link. Items own that link through originBriefId,
        // so derive the projection here instead of writing the Brief from
        // item.create (which only holds item.write). The derivation looks only
        // at the item projection: a Brief that already carries a Decision link
        // must still receive its items on the way to `adopted`.
        const source =
          command.to === "adopted"
            ? await this.#withBriefItemProjection(brief, projectId, audit, reads)
            : brief;
        const updated = transitionBrief(source, command.to as BriefStatus, {
          updatedAt: now,
        });
        return {
          changes: [replaceChange("brief", updated)],
          history: [
            statusHistory(
              this.#idGenerator(),
              "brief",
              briefId,
              "brief.transition",
              source.status,
              updated.status,
            ),
          ],
          auditEntityType: "brief",
          auditEntityId: briefId,
        };
      },
    });
  }

  async createItem(
    context: PmWriteContext,
    projectId: string,
    command: CreateItemCommand,
  ): Promise<WriteResult> {
    return this.#write(context, projectId, command.expectedRevision, {
      commandType: "item.create",
      action: "item.write",
      expectedVersions: command.expectedVersions,
      commandInput: buildCommandInput({
        id: command.id,
        title: command.title,
        kind: command.kind,
        priority: command.priority,
        objective: command.objective,
        parentId: command.parentId,
        dependencies: command.dependencies,
        originBriefId: command.originBriefId,
        branch: command.branch,
        acceptance: command.acceptance,
      }),
      prepare: async ({ now, audit, newMode, reads }) => {
        const originBriefId = command.originBriefId ?? null;
        if (newMode && originBriefId === null) {
          throw new DomainError(
            "ITEM_ORIGIN_BRIEF_REQUIRED",
            "New work items must belong to a reviewed brief.",
            "originBriefId",
          );
        }
        let originBrief: Brief | null = null;
        if (originBriefId !== null) {
          const briefRecord = await this.#storage.getEntity({
            projectId,
            entityType: "brief",
            entityId: originBriefId,
            audit,
          });
          originBrief = readStoredEntity<Brief>(
            briefRecord,
            "brief",
            originBriefId,
          );
          if (
            originBrief.status !== "shaped" &&
            originBrief.status !== "adopted"
          ) {
            throw new DomainError(
              "ITEM_ORIGIN_BRIEF_NOT_REVIEWED",
              "The origin brief must be shaped or adopted before items are created.",
              "originBriefId",
            );
          }
          reads.push({
            entityType: briefRecord.entityType,
            entityId: briefRecord.entityId,
            version: briefRecord.version,
          });
          await this.#assertBriefMutable(originBrief, projectId, audit, reads);
        }
        const input: CreateItemInput = {
          id: command.id,
          title: command.title,
          createdAt: now,
          ...(command.kind === undefined
            ? {}
            : { kind: command.kind as ItemKind }),
          ...(command.priority === undefined
            ? {}
            : { priority: command.priority as ItemPriority }),
          ...(command.objective === undefined
            ? {}
            : { objective: command.objective }),
          ...(command.parentId === undefined
            ? {}
            : { parentId: command.parentId }),
          ...(command.dependencies === undefined
            ? {}
            : { dependencies: command.dependencies }),
          originBriefId,
          ...(command.branch === undefined
            ? {}
            : { branch: command.branch }),
          ...(command.acceptance === undefined
            ? {}
            : { acceptance: command.acceptance }),
        };
        const item = createItem(input);
        // Brief.itemIds is a read projection now; an item.write may not modify
        // the Brief entity (Brief-based release partitions + write-action guard). Adoption derives the
        // projection inside the brief.transition command instead.
        return {
          changes: [insertChange("item", item)],
          history: [
            createdHistory(
              this.#idGenerator(),
              "item",
              item.id,
              "item.create",
              item.status,
            ),
          ],
          auditEntityType: "item",
          auditEntityId: item.id,
        };
      },
    });
  }

  async updateItem(
    context: PmWriteContext,
    projectId: string,
    itemId: string,
    command: UpdateItemCommand,
  ): Promise<WriteResult> {
    return this.#write(context, projectId, command.expectedRevision, {
      commandType: "item.update",
      action: "item.write",
      expectedVersions: command.expectedVersions,
      commandInput: buildCommandInput({
        itemId,
        title: command.title,
        objective: command.objective,
        kind: command.kind,
        priority: command.priority,
        parentId: command.parentId,
        dependencies: command.dependencies,
        branch: command.branch,
        acceptance: command.acceptance,
        originBriefId: command.originBriefId,
      }),
      prepare: async ({ now, audit, reads }) => {
        const record = await this.#storage.getEntity({
          projectId,
          entityType: "item",
          entityId: itemId,
          audit,
        });
        reads.push({
          entityType: record.entityType,
          entityId: record.entityId,
          version: record.version,
        });
        const item = readStoredEntity<Item>(record, "item", itemId);
        await this.#assertItemMutable(item, projectId, audit, reads);
        // B072: a wrong ownership can be corrected with a normal command. The
        // destination brief must still accept work and be reviewed, and both
        // Brief.itemIds projections are rebuilt inside the same transaction.
        const currentOrigin = item.originBriefId ?? null;
        const nextOrigin =
          command.originBriefId === undefined
            ? currentOrigin
            : command.originBriefId;
        if (nextOrigin !== null && nextOrigin !== currentOrigin) {
          const targetRecord = await this.#storage.getEntity({
            projectId,
            entityType: "brief",
            entityId: nextOrigin,
            audit,
          });
          reads.push({
            entityType: targetRecord.entityType,
            entityId: targetRecord.entityId,
            version: targetRecord.version,
          });
          const target = readStoredEntity<Brief>(
            targetRecord,
            "brief",
            nextOrigin,
          );
          if (target.status !== "shaped" && target.status !== "adopted") {
            throw new DomainError(
              "ITEM_ORIGIN_BRIEF_NOT_REVIEWED",
              "The destination brief must be shaped or adopted before it receives items.",
              "originBriefId",
            );
          }
          await this.#assertBriefMutable(target, projectId, audit, reads);
        }
        const patch: UpdateItemPatch = {
          updatedAt: now,
          ...(command.title === undefined ? {} : { title: command.title }),
          ...(command.objective === undefined
            ? {}
            : { objective: command.objective }),
          ...(command.kind === undefined
            ? {}
            : { kind: command.kind as ItemKind }),
          ...(command.priority === undefined
            ? {}
            : { priority: command.priority as ItemPriority }),
          ...(command.parentId === undefined
            ? {}
            : { parentId: command.parentId }),
          ...(command.dependencies === undefined
            ? {}
            : { dependencies: command.dependencies }),
          ...(command.branch === undefined
            ? {}
            : { branch: command.branch }),
          ...(command.acceptance === undefined
            ? {}
            : { acceptance: command.acceptance }),
          ...(command.originBriefId === undefined
            ? {}
            : { originBriefId: command.originBriefId }),
        };
        const updated = updateItem(item, patch);
        const itemChanges = itemUpdateChanges(item, updated);
        const nextOriginValue = updated.originBriefId ?? null;
        const resyncBriefProjections: string[] = [];
        if (nextOriginValue !== currentOrigin) {
          if (currentOrigin !== null) {
            resyncBriefProjections.push(currentOrigin);
          }
          if (nextOriginValue !== null) {
            resyncBriefProjections.push(nextOriginValue);
          }
        }
        return {
          changes: [replaceChange("item", updated)],
          ...(resyncBriefProjections.length === 0
            ? {}
            : { resyncBriefProjections }),
          history: compactHistory([
            fieldHistory(
              this.#idGenerator(),
              "item",
              itemId,
              "item.update",
              itemChanges,
            ),
          ]),
          auditEntityType: "item",
          auditEntityId: itemId,
        };
      },
    });
  }

  async transitionItem(
    context: PmWriteContext,
    projectId: string,
    itemId: string,
    command: TransitionItemCommand,
  ): Promise<WriteResult> {
    return this.#write(context, projectId, command.expectedRevision, {
      commandType: "item.transition",
      action: "item.write",
      expectedVersions: command.expectedVersions,
      // Dependencies are deliberately absent: the server loads the current
      // database Item statuses instead of trusting the request body.
      commandInput: buildCommandInput({
        itemId,
        to: command.to,
        completion: command.completion,
      }),
      prepare: async ({ now, audit, reads }) => {
        const record = await this.#storage.getEntity({
          projectId,
          entityType: "item",
          entityId: itemId,
          audit,
        });
        reads.push({
          entityType: record.entityType,
          entityId: record.entityId,
          version: record.version,
        });
        const item = readStoredEntity<Item>(record, "item", itemId);
        await this.#assertItemMutable(item, projectId, audit, reads);
        const needsDependencies =
          command.to === "in_progress" || command.to === "done";
        const dependencies = needsDependencies
          ? await this.#loadDependencySnapshot(
              projectId,
              item.dependencies,
              audit,
              reads,
            )
          : undefined;
        const completion =
          command.completion === undefined || command.completion === null
            ? undefined
            : {
                resolution:
                  command.completion.resolution as ItemCompletion["resolution"],
                evidenceRefs: [...command.completion.evidenceRefs],
                duplicateOf: command.completion.duplicateOf ?? null,
                closedAt: now,
              };
        const updated = transitionItem(item, command.to as ItemStatus, {
          updatedAt: now,
          ...(completion === undefined ? {} : { completion }),
          ...(dependencies === undefined ? {} : { dependencies }),
        });
        // The status row names from/to; completion details ride along as fields.
        const transitionFields = itemTransitionChanges(item, updated).filter(
          (change) => change.field !== "status",
        );
        return {
          changes: [replaceChange("item", updated)],
          history: [
            statusHistory(
              this.#idGenerator(),
              "item",
              itemId,
              "item.transition",
              item.status,
              updated.status,
              transitionFields,
            ),
          ],
          auditEntityType: "item",
          auditEntityId: itemId,
        };
      },
    });
  }

  async blockItem(
    context: PmWriteContext,
    projectId: string,
    itemId: string,
    command: BlockItemCommand,
  ): Promise<WriteResult> {
    return this.#write(context, projectId, command.expectedRevision, {
      commandType: "item.block",
      action: "item.write",
      expectedVersions: command.expectedVersions,
      commandInput: buildCommandInput({
        itemId,
        blocked: command.blocked,
        reason: command.reason,
      }),
      prepare: async ({ now, audit, reads }) => {
        const record = await this.#storage.getEntity({
          projectId,
          entityType: "item",
          entityId: itemId,
          audit,
        });
        reads.push({
          entityType: record.entityType,
          entityId: record.entityId,
          version: record.version,
        });
        const item = readStoredEntity<Item>(record, "item", itemId);
        await this.#assertItemMutable(item, projectId, audit, reads);
        const updated = blockItem(item, command.blocked, {
          updatedAt: now,
          ...(command.reason === undefined ? {} : { reason: command.reason }),
        });
        return {
          changes: [replaceChange("item", updated)],
          history: compactHistory([
            fieldHistory(
              this.#idGenerator(),
              "item",
              itemId,
              "item.block",
              itemBlockChanges(item, updated),
            ),
          ]),
          auditEntityType: "item",
          auditEntityId: itemId,
        };
      },
    });
  }

  async createMilestone(
    context: PmWriteContext,
    projectId: string,
    command: CreateMilestoneCommand,
  ): Promise<WriteResult> {
    return this.#write(context, projectId, command.expectedRevision, {
      commandType: "milestone.create",
      action: "milestone.write",
      expectedVersions: command.expectedVersions,
      commandInput: buildCommandInput({
        id: command.id,
        name: command.name,
        objective: command.objective,
        targetDate: command.targetDate,
      }),
      prepare: ({ now }) => {
        const input: CreateMilestoneInput = {
          id: command.id,
          name: command.name,
          createdAt: now,
          ...(command.objective === undefined
            ? {}
            : { objective: command.objective }),
          ...(command.targetDate === undefined
            ? {}
            : { targetDate: command.targetDate }),
        };
        const milestone = createMilestone(input);
        return {
          changes: [insertChange("milestone", milestone)],
          auditEntityType: "milestone",
          auditEntityId: milestone.id,
        };
      },
    });
  }

  async updateMilestone(
    context: PmWriteContext,
    projectId: string,
    milestoneId: string,
    command: UpdateMilestoneCommand,
  ): Promise<WriteResult> {
    return this.#write(context, projectId, command.expectedRevision, {
      commandType: "milestone.update",
      action: "milestone.write",
      expectedVersions: command.expectedVersions,
      commandInput: buildCommandInput({
        milestoneId,
        name: command.name,
        objective: command.objective,
        targetDate: command.targetDate,
      }),
      prepare: async ({ now, audit, reads }) => {
        const record = await this.#storage.getEntity({
          projectId,
          entityType: "milestone",
          entityId: milestoneId,
          audit,
        });
        reads.push({
          entityType: record.entityType,
          entityId: record.entityId,
          version: record.version,
        });
        const milestone = readStoredEntity<Milestone>(
          record,
          "milestone",
          milestoneId,
        );
        const updated = updateMilestone(milestone, {
          updatedAt: now,
          ...(command.name === undefined ? {} : { name: command.name }),
          ...(command.objective === undefined
            ? {}
            : { objective: command.objective }),
          ...(command.targetDate === undefined
            ? {}
            : { targetDate: command.targetDate }),
        });
        return {
          changes: [replaceChange("milestone", updated)],
          auditEntityType: "milestone",
          auditEntityId: milestoneId,
        };
      },
    });
  }

  async cancelMilestone(
    context: PmWriteContext,
    projectId: string,
    milestoneId: string,
    command: CancelMilestoneCommand,
  ): Promise<WriteResult> {
    return this.#write(context, projectId, command.expectedRevision, {
      commandType: "milestone.cancel",
      action: "milestone.write",
      expectedVersions: command.expectedVersions,
      commandInput: buildCommandInput({ milestoneId }),
      prepare: async ({ now, audit, reads }) => {
        const record = await this.#storage.getEntity({
          projectId,
          entityType: "milestone",
          entityId: milestoneId,
          audit,
        });
        reads.push({
          entityType: record.entityType,
          entityId: record.entityId,
          version: record.version,
        });
        const milestone = readStoredEntity<Milestone>(
          record,
          "milestone",
          milestoneId,
        );
        const updated = cancelMilestone(milestone, { updatedAt: now });
        return {
          changes: [replaceChange("milestone", updated)],
          auditEntityType: "milestone",
          auditEntityId: milestoneId,
        };
      },
    });
  }

  async prepareRelease(
    context: PmWriteContext,
    projectId: string,
    command: PrepareReleaseCommand,
  ): Promise<WriteResult> {
    return this.#write(context, projectId, command.expectedRevision, {
      commandType: "release.prepare",
      action: "release.prepare",
      expectedVersions: command.expectedVersions,
      commandInput: buildCommandInput({
        id: command.id,
        milestoneId: command.milestoneId,
        version: command.version,
        tag: command.tag,
        notes: command.notes,
        includedBriefIds: command.includedBriefIds ?? [],
        excludedBriefs: command.excludedBriefs ?? [],
      }),
      prepare: async ({ now, audit, reads }) => {
        // HTTP API.2: read the Milestone first, then scan the complete Item
        // snapshot through the bounded 100-row cursor API and filter by
        // milestone before calling Core prepareRelease.
        const milestoneRecord = await this.#storage.getEntity({
          projectId,
          entityType: "milestone",
          entityId: command.milestoneId,
          audit,
        });
        reads.push({
          entityType: milestoneRecord.entityType,
          entityId: milestoneRecord.entityId,
          version: milestoneRecord.version,
        });
        const milestone = readStoredEntity<Milestone>(
          milestoneRecord,
          "milestone",
          command.milestoneId,
        );
        const briefs = await this.#collectMilestoneBriefs(
          projectId,
          command.milestoneId,
          audit,
          reads,
        );
        const briefIds = new Set(briefs.map((brief) => brief.id));
        const items = await this.#collectBriefItems(
          projectId,
          briefIds,
          audit,
          reads,
        );
        const existingReleases = await this.#collectReleases(
          projectId,
          audit,
          reads,
        );
        const release = prepareRelease({
          id: command.id,
          milestone,
          briefs,
          items,
          existingReleases,
          version: command.version,
          ...(command.tag === undefined ? {} : { tag: command.tag }),
          ...(command.notes === undefined ? {} : { notes: command.notes }),
          includedBriefIds: command.includedBriefIds ?? [],
          excludedBriefs: command.excludedBriefs ?? [],
          createdAt: now,
        });
        return {
          changes: [insertChange("release", release)],
          auditEntityType: "release",
          auditEntityId: release.id,
        };
      },
    });
  }

  /**
   * Owner-confirmed publish (release ownership): flips one prepared release and freezes
   * its open milestone in the same write. It reads the current milestone item
   * snapshot so Core can re-check the exact partition, and it never touches
   * items, the Outbox or deployments.
   */
  async publishRelease(
    context: PmWriteContext,
    projectId: string,
    releaseId: string,
    command: ReleaseStateCommand,
  ): Promise<WriteResult> {
    return this.#write(context, projectId, command.expectedRevision, {
      commandType: "release.publish",
      action: "release.publish",
      expectedVersions: command.expectedVersions,
      commandInput: buildCommandInput({ releaseId }),
      prepare: async ({ now, audit, reads }) => {
        const releaseRecord = await this.#storage.getEntity({
          projectId,
          entityType: "release",
          entityId: releaseId,
          audit,
        });
        reads.push({
          entityType: releaseRecord.entityType,
          entityId: releaseRecord.entityId,
          version: releaseRecord.version,
        });
        const release = readStoredEntity<Release>(
          releaseRecord,
          "release",
          releaseId,
        );
        const milestoneRecord = await this.#storage.getEntity({
          projectId,
          entityType: "milestone",
          entityId: release.milestoneId,
          audit,
        });
        reads.push({
          entityType: milestoneRecord.entityType,
          entityId: milestoneRecord.entityId,
          version: milestoneRecord.version,
        });
        const milestone = readStoredEntity<Milestone>(
          milestoneRecord,
          "milestone",
          release.milestoneId,
        );
        const briefs = await this.#collectMilestoneBriefs(
          projectId,
          release.milestoneId,
          audit,
          reads,
        );
        const briefIds = new Set(briefs.map((brief) => brief.id));
        const items = await this.#collectBriefItems(
          projectId,
          briefIds,
          audit,
          reads,
        );
        const published = publishRelease({
          release,
          milestone,
          briefs,
          items,
          now,
        });
        return {
          changes: [
            replaceChange("release", published.release),
            replaceChange("milestone", published.milestone),
          ],
          auditEntityType: "release",
          auditEntityId: releaseId,
        };
      },
    });
  }

  /**
   * Owner-confirmed discard. The release becomes `discarded` and frees its
   * milestone for a new prepare; the milestone itself is unchanged.
   */
  async discardRelease(
    context: PmWriteContext,
    projectId: string,
    releaseId: string,
    command: ReleaseStateCommand,
  ): Promise<WriteResult> {
    return this.#write(context, projectId, command.expectedRevision, {
      commandType: "release.discard",
      action: "release.discard",
      expectedVersions: command.expectedVersions,
      commandInput: buildCommandInput({ releaseId }),
      prepare: async ({ now, audit, reads }) => {
        const releaseRecord = await this.#storage.getEntity({
          projectId,
          entityType: "release",
          entityId: releaseId,
          audit,
        });
        reads.push({
          entityType: releaseRecord.entityType,
          entityId: releaseRecord.entityId,
          version: releaseRecord.version,
        });
        const release = readStoredEntity<Release>(
          releaseRecord,
          "release",
          releaseId,
        );
        const discarded = discardRelease({ release, now });
        return {
          changes: [replaceChange("release", discarded)],
          auditEntityType: "release",
          auditEntityId: releaseId,
        };
      },
    });
  }

  async recordDecision(
    context: PmWriteContext,
    projectId: string,
    command: RecordDecisionCommand,
  ): Promise<WriteResult> {
    return this.#write(context, projectId, command.expectedRevision, {
      commandType: "decision.record",
      action: "decision.record",
      commandInput: buildCommandInput({
        id: command.id,
        title: command.title,
        rationale: command.rationale,
        decidedAt: command.decidedAt,
        status: command.status,
      }),
      prepare: ({ now }) => {
        const decision = recordDecision({
          id: command.id,
          title: command.title,
          rationale: command.rationale,
          decidedAt: command.decidedAt,
          createdAt: now,
          ...(command.status === undefined
            ? {}
            : { status: command.status as DecisionStatus }),
        });
        return {
          changes: [insertChange("decision", decision)],
          history: [
            createdHistory(
              this.#idGenerator(),
              "decision",
              decision.id,
              "decision.record",
              decision.status,
            ),
          ],
          auditEntityType: "decision",
          auditEntityId: decision.id,
        };
      },
    });
  }

  async supersedeDecision(
    context: PmWriteContext,
    projectId: string,
    decisionId: string,
    command: SupersedeDecisionCommand,
  ): Promise<WriteResult> {
    return this.#write(context, projectId, command.expectedRevision, {
      commandType: "decision.supersede",
      action: "decision.record",
      expectedVersions: command.expectedVersions,
      commandInput: buildCommandInput({ decisionId }),
      prepare: async ({ now, audit, reads }) => {
        const record = await this.#storage.getEntity({
          projectId,
          entityType: "decision",
          entityId: decisionId,
          audit,
        });
        reads.push({
          entityType: record.entityType,
          entityId: record.entityId,
          version: record.version,
        });
        const decision = readStoredEntity<Decision>(
          record,
          "decision",
          decisionId,
        );
        const updated = supersedeDecision(decision, { updatedAt: now });
        return {
          changes: [replaceChange("decision", updated)],
          history: [
            statusHistory(
              this.#idGenerator(),
              "decision",
              decisionId,
              "decision.supersede",
              decision.status,
              updated.status,
            ),
          ],
          auditEntityType: "decision",
          auditEntityId: decisionId,
        };
      },
    });
  }

  async #loadDependencySnapshot(
    projectId: string,
    dependencies: readonly string[],
    audit: AuditContext,
    reads: EntityVersionRef[],
  ): Promise<readonly ItemDependencySnapshot[]> {
    const snapshot: ItemDependencySnapshot[] = [];
    for (const dependencyId of dependencies) {
      try {
        const record = await this.#storage.getEntity({
          projectId,
          entityType: "item",
          entityId: dependencyId,
          audit,
        });
        reads.push({
          entityType: record.entityType,
          entityId: record.entityId,
          version: record.version,
        });
        const dependency = readStoredEntity<Item>(
          record,
          "item",
          dependencyId,
        );
        snapshot.push({ id: dependencyId, status: dependency.status });
      } catch (error) {
        // A missing dependency is intentionally omitted so Core reports
        // ITEM_DEPENDENCY_UNSATISFIED rather than the adapter inventing a status.
        if (error instanceof StorageError && error.code === "ENTITY_NOT_FOUND") {
          continue;
        }
        throw error;
      }
    }
    return snapshot;
  }

  async #assertBriefMutable(
    brief: Brief,
    projectId: string,
    audit: AuditContext,
    reads: EntityVersionRef[],
  ): Promise<void> {
    if (brief.milestoneId === null) {
      return;
    }
    const record = await this.#storage.getEntity({
      projectId,
      entityType: "milestone",
      entityId: brief.milestoneId,
      audit,
    });
    reads.push({
      entityType: record.entityType,
      entityId: record.entityId,
      version: record.version,
    });
    const milestone = readStoredEntity<Milestone>(
      record,
      "milestone",
      brief.milestoneId,
    );
    // B072: release is the only freeze left for briefs. The distinct code lets
    // callers tell "published, immutable" apart from any review-state rule.
    if (milestone.status === "released") {
      throw new DomainError(
        "BRIEF_PUBLISHED_FROZEN",
        `Milestone ${milestone.id} is released; its briefs and items are frozen.`,
        "milestone.status",
      );
    }
    assertMilestoneAllowsWork(milestone);
  }

  async #assertItemMutable(
    item: Item,
    projectId: string,
    audit: AuditContext,
    reads: EntityVersionRef[],
  ): Promise<void> {
    // Items imported before Brief-based release partitions have no originBriefId key at all, so the
    // stored data yields undefined instead of null. Both mean "no owning brief"
    // and must not reach Storage as an entity id.
    const originBriefId = item.originBriefId ?? null;
    if (originBriefId === null) {
      return;
    }
    const record = await this.#storage.getEntity({
      projectId,
      entityType: "brief",
      entityId: originBriefId,
      audit,
    });
    reads.push({
      entityType: record.entityType,
      entityId: record.entityId,
      version: record.version,
    });
    await this.#assertBriefMutable(
      readStoredEntity<Brief>(record, "brief", originBriefId),
      projectId,
      audit,
      reads,
    );
  }

  async #collectMilestoneBriefs(
    projectId: string,
    milestoneId: string,
    audit: AuditContext,
    reads?: EntityVersionRef[],
  ): Promise<readonly Brief[]> {
    const briefs: Brief[] = [];
    let cursor: string | undefined;
    let scanned = 0;
    let scannedJsonBytes = 0;

    for (let page = 0; page < MAX_SNAPSHOT_PAGES; page += 1) {
      const result = await this.#storage.listEntities({
        projectId,
        entityType: "brief",
        audit,
        limit: SNAPSHOT_PAGE_SIZE,
        ...(cursor === undefined ? {} : { cursor }),
      });
      scanned += result.items.length;
      if (scanned > MAX_SNAPSHOT_ITEMS) {
        throw snapshotTooLarge();
      }
      for (const record of result.items) {
        scannedJsonBytes += Buffer.byteLength(
          JSON.stringify(record.data),
          "utf8",
        );
        if (scannedJsonBytes > MAX_SNAPSHOT_ENTITY_JSON_BYTES) {
          throw snapshotTooLarge();
        }
        const brief = readStoredEntity<Brief>(
          record,
          "brief",
          record.entityId,
        );
        if (brief.milestoneId === milestoneId) {
          reads?.push({
            entityType: record.entityType,
            entityId: record.entityId,
            version: record.version,
          });
          briefs.push(brief);
        }
      }
      if (result.nextCursor === null) {
        return briefs;
      }
      cursor = result.nextCursor;
    }

    throw snapshotTooLarge();
  }

  /**
   * Refreshes the derived `Brief.itemIds` projection from the authoritative
   * `Item.originBriefId`. The item scan runs only while the projection is
   * empty, so a Brief that already carries its items never pays for it and
   * `item.create` keeps its narrow `item.write` action.
   */
  async #withBriefItemProjection(
    brief: Brief,
    projectId: string,
    audit: AuditContext,
    reads: EntityVersionRef[],
  ): Promise<Brief> {
    if (brief.itemIds.length > 0) {
      return brief;
    }
    const items = await this.#collectBriefItems(
      projectId,
      new Set([brief.id]),
      audit,
      reads,
    );
    if (items.length === 0) {
      return brief;
    }
    return { ...brief, itemIds: items.map((item) => item.id) };
  }

  async #collectBriefItems(
    projectId: string,
    briefIds: ReadonlySet<string>,
    audit: AuditContext,
    reads?: EntityVersionRef[],
  ): Promise<readonly Item[]> {
    const items: Item[] = [];
    let cursor: string | undefined;
    let scanned = 0;
    let scannedJsonBytes = 0;

    for (let page = 0; page < MAX_SNAPSHOT_PAGES; page += 1) {
      const result = await this.#storage.listEntities({
        projectId,
        entityType: "item",
        audit,
        limit: SNAPSHOT_PAGE_SIZE,
        ...(cursor === undefined ? {} : { cursor }),
      });
      scanned += result.items.length;
      if (scanned > MAX_SNAPSHOT_ITEMS) {
        throw snapshotTooLarge();
      }
      for (const record of result.items) {
        scannedJsonBytes += Buffer.byteLength(
          JSON.stringify(record.data),
          "utf8",
        );
        if (scannedJsonBytes > MAX_SNAPSHOT_ENTITY_JSON_BYTES) {
          throw snapshotTooLarge();
        }
        const item = readStoredEntity<Item>(record, "item", record.entityId);
        if (item.originBriefId !== null && briefIds.has(item.originBriefId)) {
          reads?.push({
            entityType: record.entityType,
            entityId: record.entityId,
            version: record.version,
          });
          items.push(item);
        }
      }
      if (result.nextCursor === null) {
        return items;
      }
      cursor = result.nextCursor;
    }

    throw snapshotTooLarge();
  }

  async #collectReleases(
    projectId: string,
    audit: AuditContext,
    reads: EntityVersionRef[],
  ): Promise<readonly Release[]> {
    const releases: Release[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < MAX_SNAPSHOT_PAGES; page += 1) {
      const result = await this.#storage.listEntities({
        projectId,
        entityType: "release",
        audit,
        limit: SNAPSHOT_PAGE_SIZE,
        ...(cursor === undefined ? {} : { cursor }),
      });
      for (const record of result.items) {
        reads.push({
          entityType: record.entityType,
          entityId: record.entityId,
          version: record.version,
        });
        releases.push(
          readStoredEntity<Release>(record, "release", record.entityId),
        );
      }
      if (releases.length > MAX_SNAPSHOT_ITEMS) {
        throw snapshotTooLarge();
      }
      if (result.nextCursor === null) {
        return releases;
      }
      cursor = result.nextCursor;
    }

    throw snapshotTooLarge();
  }
}

export function createPmApplication(
  options: PmApplicationOptions,
): PmApplication {
  return new PmApplication(options);
}

export function isEntityType(value: unknown): value is EntityType {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(ENTITY_TYPE_CODES, value)
  );
}
