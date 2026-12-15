/**
 * I008 legacy `.ai-project` import/export contracts.
 *
 * These types describe the frozen legacy schemaVersion 2 snapshot (plus the
 * provable schemaVersion 1 normalisation), the persisted import report, the
 * bounded read surfaces and the one-way in-memory export result.
 *
 * Hardened limits: one target Project accepts one source event sequence
 * (`UNIQUE(project_id, legacy_seq)`), the ImportReport holds at most
 * MAX_LEGACY_ACTOR_MAPPINGS actor records, and a snapshot may carry at most
 * MAX_LEGACY_EVENTS events. `mappedPrincipalId` follows the central Storage ID
 * rule (not the narrower legacy schema ID pattern). The Storage public root and
 * the merged M1 migration registry are wired by the lead's integration; this
 * module only owns the legacy contracts and immutable migration statements.
 */
import type { AuditContext, IsoUtcTimestamp } from "@pm-platform/core";
import type { JsonObject } from "./json.js";
import type { EntityType } from "./types.js";

export const LEGACY_SCHEMA_VERSION = 2 as const;
export const LEGACY_IMPORT_COMMAND_TYPE = "legacy.import";
export const LEGACY_MIGRATION_VERSION = 3;

export const MAX_LEGACY_SNAPSHOT_BYTES = 1_048_576;
export const MAX_LEGACY_ENTITIES = 1_000;
export const MAX_LEGACY_EVENTS = 2_000;
export const MAX_LEGACY_ACTOR_MAPPINGS = 200;
export const MAX_LEGACY_JSON_DEPTH = 32;
export const MAX_LEGACY_EXPORT_ENTITIES = 5_000;
export const MAX_LEGACY_EXPORT_EVENTS = 10_000;
export const MAX_LEGACY_WARNINGS = 20;

export const LEGACY_READ_DEFAULT_LIMIT = 50;
export const LEGACY_READ_MAX_LIMIT = 100;

export type LegacyPolicy = Readonly<{
  overviewStrategy: "derive-before-write";
  enforceDependencies: boolean;
  requireBriefForItems: boolean;
}>;

export type LegacyTimestamps = Readonly<{
  createdAt: IsoUtcTimestamp;
  updatedAt: IsoUtcTimestamp;
}>;

export type LegacyExpectationPromotion = Readonly<{
  itemId: string;
  acceptanceId: string;
}>;

export type LegacyExpectation = Readonly<{
  id: string;
  kind: "outcome" | "constraint" | "non_goal";
  description: string;
  confirmedBy: string | null;
  confirmedAt: IsoUtcTimestamp | null;
  promotedTo: readonly LegacyExpectationPromotion[];
}>;

export type LegacyBriefNote = Readonly<{
  id: string;
  at: IsoUtcTimestamp;
  actor: string;
  text: string;
}>;

export type LegacyBriefSource = Readonly<{
  sessionId: string | null;
  capturedBy: string;
}>;

export type LegacyBrief = Readonly<{
  id: string;
  title: string;
  statement: string;
  summary: string | null;
  status: "captured" | "discussing" | "shaped" | "adopted" | "parked" | "rejected";
  expectations: readonly LegacyExpectation[];
  notes: readonly LegacyBriefNote[];
  links: Readonly<{
    itemIds: readonly string[];
    decisionIds: readonly string[];
    milestoneId: string | null;
  }>;
  source: LegacyBriefSource;
  timestamps: LegacyTimestamps;
}>;

export type LegacyItemCompletion = Readonly<{
  resolution: "completed" | "not_required" | "duplicate";
  evidenceRefs: readonly string[];
  closedAt: IsoUtcTimestamp;
  closedBy: string;
  duplicateOf: string | null;
}>;

export type LegacyItem = Readonly<{
  id: string;
  kind: "feature" | "task" | "bug" | "chore" | "epic";
  status: "todo" | "in_progress" | "done" | "cancelled";
  priority: "low" | "medium" | "high" | "urgent";
  title: string;
  objective: string | null;
  parentId: string | null;
  dependencies: readonly string[];
  milestoneId: string | null;
  branch: string | null;
  acceptance: readonly Readonly<{ id: string; description: string }>[];
  blocked: boolean;
  blockReason: string | null;
  completion: LegacyItemCompletion | null;
  timestamps: LegacyTimestamps;
}>;

export type LegacyMilestone = Readonly<{
  id: string;
  name: string;
  objective: string | null;
  status: "open" | "released" | "cancelled";
  targetDate: IsoUtcTimestamp | null;
  releaseId: string | null;
  timestamps: LegacyTimestamps;
}>;

export type LegacyRelease = Readonly<{
  id: string;
  milestoneId: string;
  version: string;
  tag: string;
  status: "prepared" | "published" | "discarded";
  includedItemIds: readonly string[];
  excludedItems: readonly Readonly<{ itemId: string; reason: string }>[];
  notes: string | null;
  publishedAt: IsoUtcTimestamp | null;
  rolledBackAt: IsoUtcTimestamp | null;
  rollbackReason: string | null;
  rolledBackToReleaseId: string | null;
  timestamps: LegacyTimestamps;
}>;

export type LegacyDecision = Readonly<{
  id: string;
  title: string;
  rationale: string;
  status: "proposed" | "accepted" | "superseded";
  decidedAt: IsoUtcTimestamp;
  actor: string;
  timestamps: LegacyTimestamps;
}>;

export type LegacySnapshotEventEntityType =
  | "project"
  | EntityType;

export type LegacySnapshotEvent = Readonly<{
  id: string;
  seq: number;
  at: IsoUtcTimestamp;
  actor: string;
  action: string;
  entityType: LegacySnapshotEventEntityType;
  entityId: string;
  details: JsonObject;
}>;

export type NormalizedLegacySnapshot = Readonly<{
  schemaVersion: 1 | 2;
  id: string;
  name: string;
  objective: string;
  repositoryRoot: string;
  revision: number;
  policy: LegacyPolicy;
  timestamps: LegacyTimestamps;
  items: readonly LegacyItem[];
  milestones: readonly LegacyMilestone[];
  releases: readonly LegacyRelease[];
  decisions: readonly LegacyDecision[];
  briefs: readonly LegacyBrief[];
  events: readonly LegacySnapshotEvent[];
  warnings: readonly string[];
}>;

export type LegacyActorMappingInput = Readonly<{
  legacyActor: string;
  principalId: string;
}>;

export type NormalizedLegacyActorMapping = Readonly<{
  legacyActor: string;
  principalId: string;
}>;

export interface LegacyImportSnapshotInput {
  readonly projectId: string;
  readonly expectedRevision: number;
  readonly idempotencyKey: string;
  readonly audit: AuditContext;
  readonly eventId: string;
  readonly occurredAt: IsoUtcTimestamp;
  readonly snapshot: string | JsonObject;
  readonly actorMappings?: readonly LegacyActorMappingInput[];
}

export type NormalizedLegacyImportRequest = Readonly<{
  projectId: string;
  expectedRevision: number;
  idempotencyKey: string;
  audit: AuditContext;
  eventId: string;
  occurredAt: IsoUtcTimestamp;
  snapshot: NormalizedLegacySnapshot;
  rawSnapshot: string;
  sourceFingerprint: string;
  actorMappings: readonly NormalizedLegacyActorMapping[];
}>;

export type LegacyImportActorRecord = Readonly<{
  legacyActor: string;
  actorKind: "mapped" | "legacy";
  legacyActorId: string;
  mappedPrincipalId: string | null;
}>;

export type LegacyImportEntityCounts = Readonly<{
  brief: number;
  item: number;
  milestone: number;
  release: number;
  decision: number;
}>;

export type LegacyImportReport = Readonly<{
  kind: typeof LEGACY_IMPORT_COMMAND_TYPE;
  importId: string;
  sourceFingerprint: string;
  sourceProjectId: string;
  sourceRevision: number;
  targetProjectId: string;
  centralRevision: number;
  entityCounts: LegacyImportEntityCounts;
  legacyEventCount: number;
  mappedActorCount: number;
  unmappedActorCount: number;
  actors: readonly LegacyImportActorRecord[];
  warnings: readonly string[];
  importedAt: IsoUtcTimestamp;
  importedByActorId: string;
  replay: boolean;
}>;

export type LegacyImportSummary = Readonly<{
  report: LegacyImportReport;
  rawSnapshotSize: number;
  importedAt: IsoUtcTimestamp;
  importedBy: AuditContext;
}>;

export type LegacyImportRecord = Readonly<{
  report: LegacyImportReport;
  rawSnapshot: string;
  importedAt: IsoUtcTimestamp;
  importedBy: AuditContext;
}>;

export type LegacyImportList = Readonly<{
  items: readonly LegacyImportSummary[];
  nextCursor: string | null;
}>;

export interface ListLegacyImportsInput {
  readonly projectId: string;
  readonly audit: AuditContext;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface GetLegacyImportInput {
  readonly projectId: string;
  readonly importId: string;
  readonly audit: AuditContext;
}

export type LegacyEventRecord = Readonly<{
  projectId: string;
  importId: string;
  legacyEventId: string;
  legacySeq: number;
  occurredAt: IsoUtcTimestamp;
  legacyActor: string;
  legacyActorId: string;
  actorKind: "legacy" | "mapped";
  mappedPrincipalId: string | null;
  action: string;
  entityType: LegacySnapshotEventEntityType;
  entityId: string;
  details: JsonObject | null;
  importedAt: IsoUtcTimestamp;
}>;

export type LegacyEventList = Readonly<{
  items: readonly LegacyEventRecord[];
  nextCursor: string | null;
}>;

export interface ListLegacyEventsInput {
  readonly projectId: string;
  readonly audit: AuditContext;
  readonly importId?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface ExportLegacySnapshotInput {
  readonly projectId: string;
  readonly audit: AuditContext;
  readonly repositoryRoot: string;
  readonly exportedAt: IsoUtcTimestamp;
}

export type LegacyExportSnapshot = Readonly<{
  schemaVersion: typeof LEGACY_SCHEMA_VERSION;
  id: string;
  name: string;
  objective: string;
  repositoryRoot: string;
  revision: number;
  policy: LegacyPolicy;
  timestamps: LegacyTimestamps;
  items: readonly JsonObject[];
  milestones: readonly JsonObject[];
  releases: readonly JsonObject[];
  decisions: readonly JsonObject[];
  briefs: readonly JsonObject[];
  events: readonly JsonObject[];
}>;

export type LegacyExportResult = Readonly<{
  snapshot: LegacyExportSnapshot;
  sourceCentralRevision: number;
  exportedAt: IsoUtcTimestamp;
  fingerprint: string;
  warnings: readonly string[];
}>;

export type LegacyEntityInsert = Readonly<{
  entityType: EntityType;
  entityId: string;
  data: JsonObject;
  createdAt: IsoUtcTimestamp;
  updatedAt: IsoUtcTimestamp;
}>;