/**
 * Transport DTOs and request bodies for the PM HTTP API.
 *
 * The SDK mirrors the HTTP API HTTP JSON shapes itself instead of importing
 * Server or Storage. Only Core *types* are imported, so the SDK never runs a
 * Core command or depends on a Storage implementation. Client write inputs
 * deliberately omit server-generated data such as `createdAt`, `updatedAt`,
 * `completion.closedAt`, entity status/blocked/completion and audit fields.
 */
import type {
  Brief,
  BriefExpectation,
  BriefStatus,
  CompletionResolution,
  Decision,
  DecisionStatus,
  EntityId,
  IsoUtcTimestamp,
  Item,
  ItemKind,
  ItemPriority,
  ItemStatus,
  Membership,
  MembershipRole,
  Milestone,
  PrincipalKind,
  PrincipalReference,
  Project,
  ProjectAction,
  Release,
  ReleaseBriefExclusion,
} from "@pm-platform/core";

/** Entity kinds addressable through the bounded list/get endpoints. */
export type ApiEntityType =
  | "brief"
  | "item"
  | "milestone"
  | "release"
  | "decision";

/** Creator projection returned with brief reads; never part of the stored entity. */
export interface ApiBriefCreator {
  readonly actorId: EntityId;
  readonly actorKind: PrincipalKind;
  /** Directory display name; null when the principal no longer exists. */
  readonly displayName: string | null;
  /** Owning user of an agent creator; null for user actors. */
  readonly ownerActorId?: EntityId | null;
  /** Owning user's display name; null when it does not resolve. */
  readonly ownerDisplayName?: string | null;
}

/**
 * One stored entity row. `data` is the Core entity snapshot the Server stored;
 * `createdAt`/`updatedAt` are Server-managed row timestamps.
 */
export interface ApiEntityRecord<T> {
  readonly projectId: EntityId;
  readonly entityType: ApiEntityType;
  readonly entityId: EntityId;
  readonly data: T;
  readonly createdAt: IsoUtcTimestamp;
  readonly updatedAt: IsoUtcTimestamp;
  /** entity-version entity version; feeds `expectedVersions` on later writes. */
  readonly version: number;
  /**
   * Brief-only projection: null for legacy-imported briefs that have no central
   * capture audit event. Other entity types omit it.
   */
  readonly createdBy?: ApiBriefCreator | null;
}

/** entity-version read-set entry: the version the client observed. */
export interface ApiEntityVersionRef {
  readonly entityType: ApiEntityType;
  readonly entityId: EntityId;
  readonly version: number;
}

/** One entity whose version moved between the client read and the commit. */
export interface ApiEntityVersionConflict {
  readonly entityType: string;
  readonly entityId: EntityId;
  readonly expectedVersion: number;
  readonly actualVersion: number | null;
}

/** One bounded page. `nextCursor` is opaque: the SDK only forwards it. */
export interface ApiEntityList<T> {
  readonly items: readonly ApiEntityRecord<T>[];
  readonly nextCursor: string | null;
}

/**
 * Top-level `data` keys returned when a list is requested with
 * `view: "summary"`. A key that the stored entity does not carry is omitted; an
 * explicit `null` value is preserved.
 */
export interface ApiEntitySummaryData {
  readonly id?: string;
  readonly status?: string | null;
  readonly title?: string;
  readonly milestoneId?: string | null;
  readonly originBriefId?: string | null;
}

/** `view: "summary"` entity record: same envelope, narrowed `data`. */
export interface ApiEntitySummaryRecord {
  readonly projectId: EntityId;
  readonly entityType: ApiEntityType;
  readonly entityId: EntityId;
  readonly data: ApiEntitySummaryData;
  readonly createdAt: IsoUtcTimestamp;
  readonly updatedAt: IsoUtcTimestamp;
  readonly version: number;
}

/** One bounded `view: "summary"` page. `nextCursor` is opaque. */
export interface ApiEntitySummaryList {
  readonly items: readonly ApiEntitySummaryRecord[];
  readonly nextCursor: string | null;
}

/** Project snapshot plus the authoritative revision for optimistic writes. */
export interface ApiProjectSnapshot {
  readonly project: Project;
  readonly revision: number;
}

/** One entity mutation. `idempotentReplay` marks a replayed command. */
export interface ApiEntityChange {
  readonly entityType: ApiEntityType;
  readonly entityId: EntityId;
  readonly operation: "insert" | "replace" | "delete";
}

/** Successful ordinary write response (Storage `WriteResult` over HTTP). */
export interface ApiWriteResult {
  readonly kind: "write";
  readonly projectId: EntityId;
  readonly previousRevision: number;
  readonly newRevision: number;
  readonly auditEventId: string;
  readonly auditSequence: number;
  readonly outboxIds: readonly string[];
  readonly changes: readonly ApiEntityChange[];
  readonly idempotentReplay: boolean;
}

/** Successful bootstrap response; `revision` is the initial project revision. */
export interface ApiMembershipMutationResult {
  readonly projectId: EntityId;
  readonly previousRevision: number;
  readonly newRevision: number;
  readonly auditEventId: string;
  readonly auditSequence: number;
  readonly outboxIds: readonly string[];
  readonly idempotentReplay: boolean;
  readonly membership: Membership;
}

export interface ApiMembershipListItem extends Membership {
  /** Directory display name and kind; null when the principal no longer exists. */
  readonly principalDisplayName?: string | null;
  readonly principalKind?: PrincipalKind | null;
  /**
   * Provenance of an automatic grant (B071/I219): the user this agent membership
   * was joined for. Null for an ordinary, manually granted membership.
   */
  readonly autoGrantedForUserId?: EntityId | null;
}

export interface ApiMembershipList {
  readonly items: readonly ApiMembershipListItem[];
  readonly nextCursor: string | null;
}

export interface GrantMembershipInput {
  readonly principalId: EntityId;
  readonly role: MembershipRole;
}

export interface ChangeMembershipRoleInput {
  readonly role: MembershipRole;
}

/** Agent credential lifecycle state as reported by GET /v1/agents. */
export type ApiAgentCredentialState =
  | "unused"
  | "active"
  | "revoked"
  | "expired";

/** One agent credential summary; the plaintext token is never returned here. */
export interface ApiAgentCredential {
  readonly credentialId: EntityId;
  readonly state: ApiAgentCredentialState;
  readonly createdAt: IsoUtcTimestamp;
  readonly expiresAt: IsoUtcTimestamp;
  readonly revokedAt: IsoUtcTimestamp | null;
  readonly lastUsedAt: IsoUtcTimestamp | null;
}

/** A user-owned agent identity with its credential summaries (agent credentials). */
export interface ApiAgent {
  readonly agentId: EntityId;
  readonly displayName: string;
  readonly ownerPrincipalId: EntityId;
  readonly ownerDisplayName: string | null;
  readonly createdAt: IsoUtcTimestamp;
  /** agent credentials freeze marker; a frozen agent is rejected on the next call. */
  readonly frozenAt: IsoUtcTimestamp | null;
  readonly credentials: readonly ApiAgentCredential[];
}

export interface ApiAgentList {
  readonly agents: readonly ApiAgent[];
}

/** Returned when the tenant requires review instead of an immediate agent. */
export interface ApiAgentPendingApplication {
  readonly pendingApplication: ApiAgentApplication;
}

export type CreateAgentResult = ApiAgent | ApiAgentPendingApplication;

/** Agent registration application summary (agent credentials). */
export interface ApiAgentApplication {
  readonly applicationId: EntityId;
  readonly tenantId: EntityId;
  readonly applicantPrincipalId: EntityId;
  readonly applicantDisplayName: string | null;
  readonly displayName: string;
  readonly status: "pending" | "approved" | "rejected";
  readonly agentId: EntityId | null;
  readonly createdAt: IsoUtcTimestamp;
  readonly decidedAt: IsoUtcTimestamp | null;
  readonly decidedBy: EntityId | null;
}

export interface ApiAgentApplicationList {
  readonly applications: readonly ApiAgentApplication[];
}

export interface ApiAgentApplicationDecision {
  readonly application: ApiAgentApplication;
  readonly agent: ApiAgent | null;
}

export interface ApiAgentPolicy {
  readonly registrationPolicy: "auto" | "review";
}

export interface ListAgentApplicationsQuery {
  /** `tenant` lists every application in the tenant and needs tenant admin. */
  readonly scope?: "tenant";
}

/** Agent credential lifecycle state as reported by GET /v1/user-credentials. */
export type ApiUserCredentialState =
  | "unused"
  | "active"
  | "revoked"
  | "expired";

/** One user-level credential summary; plaintext is never returned here. */
export interface ApiUserCredential {
  readonly credentialId: EntityId;
  readonly label: string;
  readonly state: ApiUserCredentialState;
  readonly createdAt: IsoUtcTimestamp;
  readonly expiresAt: IsoUtcTimestamp;
  readonly revokedAt: IsoUtcTimestamp | null;
  readonly lastUsedAt: IsoUtcTimestamp | null;
}

export interface ApiUserCredentialList {
  readonly credentials: readonly ApiUserCredential[];
}

/** One-time user credential issuance result (agent credentials). */
export interface ApiUserCredentialIssue {
  readonly credentialId: EntityId;
  readonly label: string;
  readonly token: string;
  readonly expiresAt: IsoUtcTimestamp;
  readonly rotated: boolean;
}

export interface ApiUserCredentialRevoke {
  readonly credentialId: EntityId;
  readonly revokedAt: IsoUtcTimestamp;
}

export interface ApiAgentFrozenState {
  readonly agentId: EntityId;
  readonly frozenAt: IsoUtcTimestamp | null;
}

export interface IssueUserCredentialInput {
  /** Device/client label, required, at most 64 characters. */
  readonly label: string;
  /** Lifetime in seconds; the server default is 90 days and caps at 366 days. */
  readonly ttlSeconds?: number;
}

export interface RotateUserCredentialInput {
  readonly label?: string;
  readonly ttlSeconds?: number;
}

export interface ApiAgentCredentialList {
  readonly agentId: EntityId;
  readonly credentials: readonly ApiAgentCredential[];
}

export interface CreateAgentInput {
  readonly displayName: string;
}

export interface ListAgentsQuery {
  /** `tenant` lists every agent in the tenant and needs tenant admin. */
  readonly scope?: "tenant";
}

export interface IssueAgentCredentialInput {
  /** Lifetime in seconds; the server default is 90 days and caps at 366 days. */
  readonly ttlSeconds?: number;
}

/** One-time issuance result; `token` is plaintext and never retrievable again. */
export interface ApiAgentCredentialIssue {
  readonly agentId: EntityId;
  readonly credentialId: EntityId;
  readonly token: string;
  readonly expiresAt: IsoUtcTimestamp;
  readonly rotated: boolean;
}

export interface ApiAgentCredentialRevoke {
  readonly credentialId: EntityId;
  readonly revokedAt: IsoUtcTimestamp;
}

export interface ApiBootstrapResult {
  readonly kind: "bootstrap";
  readonly projectId: EntityId;
  readonly principalId: EntityId;
  readonly membershipId: EntityId;
  readonly revision: number;
  readonly auditEventId: string;
  readonly auditSequence: number;
  readonly outboxIds: readonly string[];
  readonly idempotentReplay: boolean;
}

/**
 * Safe audit actor projection (HTTP API/§7.3). It deliberately omits
 * `authSubject`, `clientId`, `requestId` and `correlationId`; Storage keeps the
 * full AuditContext server-side.
 */
export interface ApiAuditActor {
  readonly actorId: EntityId;
  readonly actorKind: PrincipalKind;
  readonly onBehalfOf: PrincipalReference | null;
}

/** Append-only audit event row using the safe actor projection. */
export interface ApiAuditEventRecord {
  readonly sequence: number;
  readonly eventId: string;
  readonly projectId: EntityId;
  readonly revision: number;
  readonly action: string;
  readonly actor: ApiAuditActor;
  readonly entityType: ApiEntityType | null;
  readonly entityId: EntityId | null;
  readonly occurredAt: IsoUtcTimestamp;
}

/** One bounded audit page. */
export interface ApiAuditEventList {
  readonly items: readonly ApiAuditEventRecord[];
  readonly nextCursor: string | null;
}

export interface ApiAuditActorDetails extends ApiAuditActor {
  readonly tenantId: EntityId;
  readonly authSubject: string;
  /** Directory display names; null when the principal no longer exists. */
  readonly actorDisplayName?: string | null;
  readonly onBehalfOfDisplayName?: string | null;
  readonly clientId: string;
  readonly requestId: string;
  readonly correlationId: string;
}

export interface ApiAuditEventDetailsRecord {
  readonly sequence: number;
  readonly eventId: string;
  readonly projectId: EntityId;
  readonly revision: number;
  readonly action: string;
  readonly actor: ApiAuditActorDetails;
  readonly entityType: ApiEntityType | null;
  readonly entityId: EntityId | null;
  readonly occurredAt: IsoUtcTimestamp;
}

export interface ApiAuditEventDetailsList {
  readonly items: readonly ApiAuditEventDetailsRecord[];
  readonly nextCursor: string | null;
}

export interface AuditDetailQuery extends ListQuery {
  readonly actorId?: EntityId;
  readonly onBehalfOf?: EntityId;
  readonly clientId?: string;
  readonly requestId?: string;
}

/**
 * Fields every ordinary write needs. The SDK moves `idempotencyKey` to the
 * `Idempotency-Key` header and keeps `expectedRevision` in the JSON body.
 * Bootstrap is the only write without `expectedRevision`.
 */
export interface MutationOptions {
  readonly expectedRevision: number;
  readonly idempotencyKey: string;
  /**
   * entity-version opt-in read set. When present the Server validates these entity
   * versions instead of the project revision; `expectedRevision` stays in the
   * body for HTTP v1 compatibility.
   */
  readonly expectedVersions?: readonly ApiEntityVersionRef[] | undefined;
}

/** Bounded list query. `limit` is capped server-side; `cursor` is opaque. */
export interface ListQuery {
  readonly limit?: number;
  readonly cursor?: string;
}

/**
 * Entity list query. The filters are optional exact matches on top-level entity
 * data fields; `view` defaults to `"full"`. Callers that pass `view: "summary"`
 * receive {@link ApiEntitySummaryList} records (only `ApiEntitySummaryData`
 * keys) while the page envelope and cursor stay unchanged.
 */
export interface EntityListQuery extends ListQuery {
  readonly status?: string;
  readonly milestoneId?: string;
  readonly originBriefId?: string;
  readonly view?: "full" | "summary";
}

/**
 * POST /v1/projects body. The Server derives the project id from
 * `tenantId + actorId + raw Idempotency-Key` (HTTP API/§7.1); callers must
 * read it from `ApiBootstrapResult.projectId`. Bootstrap has no
 * `expectedRevision`.
 */
export interface BootstrapProjectInput {
  readonly name: string;
  readonly objective?: string | null;
}

export interface BootstrapProjectRequest extends BootstrapProjectInput {
  readonly idempotencyKey: string;
}

export interface UpdateProjectInput {
  readonly name?: string;
  readonly objective?: string | null;
}

/** Two-dimensional author projection attached to timeline records (B070). */
export interface ApiTimelineActor {
  readonly actorId: EntityId;
  readonly actorKind: "user" | "agent" | "service";
  readonly displayName: string | null;
  readonly ownerActorId: EntityId | null;
  readonly ownerDisplayName: string | null;
}

/** One append-only Brief entry: the immutable statement or a discussion note. */
export interface ApiBriefEntry {
  readonly entryId: string;
  readonly briefId: EntityId;
  readonly entryKind: "statement" | "discussion";
  readonly body: string;
  readonly actor: ApiTimelineActor;
  readonly occurredAt: IsoUtcTimestamp;
}

export interface ApiBriefEntryList {
  readonly items: readonly ApiBriefEntry[];
  readonly nextCursor: string | null;
}

export interface AppendBriefEntryInput {
  readonly entryKind: "statement" | "discussion";
  readonly body: string;
}

/** One field-level before/after pair recorded in entity history. */
export interface ApiHistoryFieldChange {
  readonly field: string;
  readonly from: string | null;
  readonly to: string | null;
}

/** One member-visible entity history row (B070). */
export interface ApiEntityHistoryEntry {
  readonly historyId: string;
  readonly entityType: ApiEntityType;
  readonly entityId: EntityId;
  readonly changeKind: "created" | "status" | "field" | "link" | "entry";
  readonly commandType: string;
  readonly from: string | null;
  readonly to: string | null;
  readonly fields: readonly ApiHistoryFieldChange[];
  readonly actor: ApiTimelineActor;
  readonly occurredAt: IsoUtcTimestamp;
}

export interface ApiEntityHistoryList {
  readonly items: readonly ApiEntityHistoryEntry[];
  readonly nextCursor: string | null;
}

export interface CaptureBriefInput {
  readonly id: EntityId;
  readonly title: string;
  readonly statement: string;
  readonly summary?: string | null;
  readonly expectations?: readonly BriefExpectation[];
}

export interface UpdateBriefInput {
  readonly title?: string;
  readonly summary?: string | null;
  readonly expectations?: readonly BriefExpectation[];
}

export interface LinkBriefInput {
  /** @deprecated Brief-based release partitions: ignored; item ownership comes from originBriefId. */
  readonly itemIds?: readonly EntityId[];
  readonly decisionIds?: readonly EntityId[];
  /** B072: decision links to drop; removal wins over an addition. */
  readonly removeDecisionIds?: readonly EntityId[];
  readonly milestoneId?: EntityId | null;
}

export interface TransitionBriefInput {
  readonly to: BriefStatus;
}

export interface CreateItemInput {
  readonly id: EntityId;
  readonly title: string;
  /** entity-version ownership: Brief ID that owns this item; immutable after create. */
  readonly originBriefId?: EntityId | null;
  readonly kind?: ItemKind;
  readonly priority?: ItemPriority;
  readonly objective?: string | null;
  readonly parentId?: EntityId | null;
  readonly dependencies?: readonly EntityId[];
  /** @deprecated Brief-based release partitions: ignored; use originBriefId. */
  readonly milestoneId?: EntityId | null;
  readonly branch?: string | null;
  readonly acceptance?: readonly {
    readonly id: string;
    readonly description: string;
  }[];
}

export interface UpdateItemInput {
  readonly title?: string;
  readonly objective?: string | null;
  readonly kind?: ItemKind;
  readonly priority?: ItemPriority;
  readonly parentId?: EntityId | null;
  readonly dependencies?: readonly EntityId[];
  /** @deprecated Brief-based release partitions: ignored; use originBriefId. */
  readonly milestoneId?: EntityId | null;
  /** B072: moves the item to another brief; both projections are resynced. */
  readonly originBriefId?: EntityId | null;
  readonly branch?: string | null;
  readonly acceptance?: readonly {
    readonly id: string;
    readonly description: string;
  }[];
}

/** Completion is client-supplied except `closedAt`, which the Server sets. */
export interface ItemCompletionInput {
  readonly resolution: CompletionResolution;
  readonly evidenceRefs: readonly string[];
  readonly duplicateOf?: EntityId | null;
}

export interface TransitionItemInput {
  readonly to: ItemStatus;
  readonly completion?: ItemCompletionInput | null;
}

export interface BlockItemInput {
  readonly blocked: boolean;
  readonly reason?: string | null;
}

export interface CreateMilestoneInput {
  readonly id: EntityId;
  readonly name: string;
  readonly objective?: string | null;
  readonly targetDate?: IsoUtcTimestamp | null;
}

export interface UpdateMilestoneInput {
  readonly name?: string;
  readonly objective?: string | null;
  readonly targetDate?: IsoUtcTimestamp | null;
}

export interface PrepareReleaseInput {
  readonly id: EntityId;
  readonly milestoneId: EntityId;
  readonly version: string;
  readonly tag?: string;
  readonly notes?: string | null;
  readonly includedBriefIds?: readonly EntityId[];
  readonly excludedBriefs?: readonly ReleaseBriefExclusion[];
  /** @deprecated Brief-based release partitions legacy item partition; ignored by new releases. */
  readonly includedItemIds?: readonly EntityId[];
  readonly excludedItems?: readonly {
    readonly itemId: EntityId;
    readonly reason: string;
  }[];
}

/**
 * The caller's own effective capabilities (GET /capabilities). The server only
 * ever reports the acting principal, its role and the actions Core currently
 * allows; it never discloses other members.
 */
export interface ApiProjectCapabilities {
  readonly principalId: EntityId;
  readonly role: MembershipRole;
  readonly actions: readonly ProjectAction[];
}

export interface RecordDecisionInput {
  readonly id: EntityId;
  readonly title: string;
  readonly rationale: string;
  readonly decidedAt: IsoUtcTimestamp;
  readonly status?: DecisionStatus;
}

/** Core entity snapshot returned by typed get/list helpers. */
export type ApiBrief = Brief;
export type ApiItem = Item;
export type ApiMilestone = Milestone;
export type ApiRelease = Release;
export type ApiDecision = Decision;

/* ------------------------------------------------------------------ *
 * Console pairing and sessions (Console session)
 * ------------------------------------------------------------------ */

export interface CreateConsolePairingInput {
  readonly label?: string;
  readonly ttlSeconds?: number;
}

/** Issued once. The display code is XXXX-XXXX and is never stored in plaintext. */
export interface ApiConsolePairing {
  readonly pairingId: string;
  readonly code: string;
  readonly expiresAt: IsoUtcTimestamp;
  readonly consoleUrl: string;
}

export interface ExchangeConsolePairingInput {
  readonly code: string;
  readonly rememberDevice?: boolean;
}

/** POST /console-sessions body: exchanges a Bearer credential for a cookie session. */
export interface CreateConsoleSessionInput {
  readonly rememberDevice?: boolean;
}

export interface ApiConsolePrincipal {
  readonly kind: PrincipalKind;
  readonly displayName: string;
}

export interface ApiConsoleSessionProject {
  readonly id: EntityId;
  readonly name: string;
  readonly role: MembershipRole;
  readonly revision: number;
  readonly updatedAt: IsoUtcTimestamp;
}

export interface ApiConsoleSessionSummary {
  readonly kind: "console-session" | "token";
  readonly expiresAt: IsoUtcTimestamp | null;
}

export interface ApiConsoleSession {
  readonly principal: ApiConsolePrincipal;
  readonly session: ApiConsoleSessionSummary;
  readonly projects: readonly ApiConsoleSessionProject[];
}

/**
 * Exchange/creation response; `sessionToken` is the only time this secret is
 * returned. The same token is also set as an HttpOnly cookie.
 */
export interface ApiConsoleSessionExchange {
  readonly sessionId: string;
  readonly sessionToken: string;
  readonly expiresAt: IsoUtcTimestamp;
  readonly principal: ApiConsolePrincipal;
  readonly projects: readonly ApiConsoleSessionProject[];
}

export interface ApiConsoleSessionRevoke {
  readonly sessionId: string;
  readonly revokedAt: IsoUtcTimestamp;
}

export interface ApiConsoleSessionLogout {
  readonly sessionId: EntityId | null;
  readonly revokedAt: IsoUtcTimestamp | null;
}

/* ------------------------------------------------------------------ *
 * Tenant identity and administration (account authentication)
 * ------------------------------------------------------------------ */

export interface LoginInput {
  readonly loginName: string;
  readonly password: string;
  readonly rememberDevice?: boolean;
}

export interface ExchangeInvitationInput {
  readonly code: string;
  readonly password: string;
  readonly rememberDevice?: boolean;
}

export interface ChangePasswordInput {
  readonly currentPassword: string;
  readonly newPassword: string;
}

export interface CreatePrincipalInput {
  readonly displayName: string;
  readonly loginName: string;
}

export interface IssueInvitationInput {
  readonly principalId: EntityId;
  readonly purpose: "invite" | "reset";
}

export interface ApiPrincipal {
  readonly principalId: EntityId;
  readonly kind: PrincipalKind;
  readonly displayName: string;
  readonly loginName: string | null;
  readonly hasCredential: boolean;
  readonly disabled: boolean;
  readonly createdAt: IsoUtcTimestamp;
}

export interface ApiPrincipalList {
  readonly principals: readonly ApiPrincipal[];
  readonly nextCursor: string | null;
}

export interface ApiInvitation {
  readonly invitationId: string;
  readonly code: string;
  readonly expiresAt: IsoUtcTimestamp;
}

export interface ApiPrincipalDisable {
  readonly principalId: EntityId;
  readonly disabledAt: IsoUtcTimestamp;
  readonly revokedSessions: number;
}

export interface ApiPrincipalEnable {
  readonly principalId: EntityId;
  readonly enabledAt: IsoUtcTimestamp;
}

export interface ApiChangePassword {
  readonly changed: boolean;
  readonly revokedSessions: number;
}

export interface ListConsoleSessionsQuery extends ListQuery {
  readonly principalId?: EntityId;
}

export interface ApiConsoleSessionRecord {
  readonly sessionId: string;
  readonly principalId: EntityId;
  readonly displayName: string;
  readonly clientId: string;
  readonly rememberDevice: boolean;
  readonly createdAt: IsoUtcTimestamp;
  readonly expiresAt: IsoUtcTimestamp;
  readonly absoluteExpiresAt: IsoUtcTimestamp | null;
  readonly lastSeenAt: IsoUtcTimestamp | null;
  readonly revokedAt: IsoUtcTimestamp | null;
}

export interface ApiConsoleSessionList {
  readonly sessions: readonly ApiConsoleSessionRecord[];
  readonly nextCursor: string | null;
}

export interface TenantAuditActor {
  readonly id: EntityId | null;
  readonly kind: PrincipalKind | "anonymous";
  readonly displayName: string;
}

export interface ApiTenantAuditEvent {
  readonly eventId: string;
  readonly action: string;
  readonly actor: TenantAuditActor;
  readonly targetPrincipalId: EntityId | null;
  readonly details: Readonly<Record<string, unknown>> | null;
  readonly occurredAt: IsoUtcTimestamp;
}

export interface ListTenantAuditEventsQuery extends ListQuery {
  readonly action?: string;
}

export interface ApiTenantAuditEventList {
  readonly events: readonly ApiTenantAuditEvent[];
  readonly nextCursor: string | null;
}
