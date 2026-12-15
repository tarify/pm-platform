/**
 * Public Storage contract.
 *
 * The root exposes the explicit Storage types, PgRunner/PostgresStorage, the
 * migration helper and the SQL port needed by test adapters. It deliberately
 * exports no raw query function: callers cannot pass SQL or identifiers, and
 * PostgresStorage has no `rawQuery`/admin read escape hatch.
 */
export {
  STORAGE_ERROR_CODES,
  StorageError,
} from "./errors.js";
export type {
  EntityVersionConflict,
  StorageErrorCode,
  StorageErrorOptions,
} from "./errors.js";

export { PgRunner } from "./pg-runner.js";
export type {
  PgQueryResultLike,
  PgRunnerClient,
  PgRunnerConfig,
  PgRunnerPool,
} from "./pg-runner.js";

export type { JsonObject, JsonValue } from "./json.js";

export { PostgresStorage } from "./postgres-storage.js";

export { MIGRATIONS, SCHEMA_VERSION, runMigrations } from "./schema.js";
export type { Migration, MigrationResult } from "./schema.js";

export type {
  SqlQueryResult,
  SqlQueryable,
  SqlRow,
  SqlRunner,
  SqlTransaction,
} from "./sql.js";

export {
  BRIEF_ENTRY_KINDS,
  ENTITY_LIST_VIEWS,
  ENTITY_SUMMARY_FIELDS,
  ENTITY_TYPES,
  HISTORY_CHANGE_KINDS,
  OUTBOX_STATUSES,
} from "./types.js";
export type {
  AuditEventDetailsList,
  AuditEventDetailsRecord,
  AuditEventList,
  AuditEventRecord,
  BootstrapProjectInput,
  BootstrapResult,
  BriefCreatorRecord,
  BriefEntryInput,
  BriefEntryKind,
  BriefEntryList,
  BriefEntryRecord,
  ChangedEntity,
  ClaimOutboxInput,
  CompleteOutboxInput,
  DeleteEntityChange,
  EntityChange,
  EntityChangeBase,
  EntityHistoryInput,
  EntityHistoryList,
  EntityHistoryRecord,
  EntityList,
  EntityListView,
  EntityRecord,
  EntitySummaryData,
  EntitySummaryField,
  EntitySummaryRecord,
  EntityTouchRef,
  EntityType,
  EntityVersionRef,
  FailOutboxInput,
  GetEntityInput,
  GetProjectInput,
  HistoryChangeKind,
  HistoryFieldChange,
  InsertEntityChange,
  ListAuditEventDetailsInput,
  ListAuditEventsInput,
  ListBriefEntriesInput,
  ListEntitiesInput,
  ListEntityHistoryInput,
  ListOutboxEventsInput,
  OutboxEventInput,
  OutboxEventList,
  OutboxEventRecord,
  OutboxOperationResult,
  OutboxStatus,
  ProjectSnapshot,
  ProjectUpdate,
  ReplaceEntityChange,
  ReplayBootstrapInput,
  ReplayWriteInput,
  ResolveAuthenticatedPrincipalInput,
  StoredBootstrapResponse,
  StoredWriteResponse,
  WriteRequest,
  WriteResult,
} from "./types.js";

export { MembershipStorage } from "./membership-storage.js";
export type {
  ChangeMembershipRoleInput,
  GrantMembershipInput,
  ListMembershipsInput,
  MembershipListItem,
  MembershipListResult,
  MembershipMutationResult,
  MembershipWriteBase,
  ProjectCapabilitiesInput,
  ProjectCapabilitiesResult,
  RevokeMembershipInput,
} from "./membership-types.js";

export { GIT_MIGRATION } from "./git-migration.js";
export { REMOVE_GIT_ASSOCIATION_MIGRATION } from "./remove-git-association-migration.js";
export { GITHUB_SYNC_MIGRATION } from "./github-sync-migration.js";
export { RELEASE_BINDING_MIGRATION } from "./release-binding-migration.js";
export { HARDENING_MIGRATION } from "./hardening-migration.js";

export { WORKSPACE_MIGRATION } from "./workspace-migration.js";

export {
  ConsoleSessionStorage,
  CONSOLE_PAIRING_TTL_DEFAULT_SECONDS,
  CONSOLE_PAIRING_TTL_MAX_SECONDS,
  CONSOLE_SESSION_ABSOLUTE_MAX_SECONDS,
  CONSOLE_SESSION_LIST_LIMIT_DEFAULT,
  CONSOLE_SESSION_LIST_LIMIT_MAX,
  CONSOLE_SESSION_REMEMBER_TTL_SECONDS,
  CONSOLE_SESSION_TTL_SECONDS,
  formatPairingCode,
  normalizePairingCode,
} from "./console-session-storage.js";
export { CONSOLE_SESSION_MIGRATION } from "./console-session-migration.js";
export { IDENTITY_MIGRATION } from "./identity-migration.js";
export {
  IdentityStorage,
  INVITATION_TTL_SECONDS,
  INVITATION_TTL_MAX_SECONDS,
  IDENTITY_LIST_LIMIT_DEFAULT,
  IDENTITY_LIST_LIMIT_MAX,
  LOGIN_FAILURE_LIMIT,
  LOGIN_LOCK_SECONDS,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  TENANT_AUDIT_ACTIONS,
  assertPasswordPolicy,
  normalizeLoginName,
} from "./identity-storage.js";
export type {
  IdentityAppendAuditInput,
  IdentityAuditListInput,
  IdentityAuditListResult,
  IdentityChangePasswordInput,
  IdentityChangePasswordResult,
  IdentityCreatePrincipalInput,
  IdentityExchangeInvitationInput,
  IdentityExchangeInvitationResult,
  IdentityInvitationResult,
  IdentityIssueInvitationInput,
  IdentityLoginInput,
  IdentityLoginResult,
  IdentityLoginStatus,
  IdentityPrincipalRecord,
  IdentitySessionPolicy,
  IdentitySessionResult,
  IdentitySetDisabledInput,
  IdentitySetDisabledResult,
  TenantAuditAction,
  TenantAuditActor,
  TenantAuditActorKind,
  TenantAuditRecord,
} from "./identity-storage.js";
export type {
  ConsolePairingExchangeInput,
  ConsolePairingIssueInput,
  ConsolePairingResult,
  ConsoleSessionAuthentication,
  ConsoleSessionExchangeResult,
  ConsoleSessionIssueInput,
  ConsoleSessionIssueResult,
  ConsoleSessionListInput,
  ConsoleSessionListResult,
  ConsoleSessionPrincipal,
  ConsoleSessionProject,
  ConsoleSessionRecord,
  ConsoleSessionRevokeAllInput,
  ConsoleSessionRevokeForTenantInput,
  ConsoleSessionRevokeInput,
  ConsoleSessionRevokeResult,
} from "./console-session-types.js";

export { LegacyImportExportStorage } from "./legacy-import-export.js";
export { LEGACY_MIGRATION } from "./legacy-migration.js";
export type {
  ExportLegacySnapshotInput,
  GetLegacyImportInput,
  LegacyActorMappingInput,
  LegacyEntityInsert,
  LegacyEventList,
  LegacyEventRecord,
  LegacyExportResult,
  LegacyExportSnapshot,
  LegacyImportActorRecord,
  LegacyImportEntityCounts,
  LegacyImportList,
  LegacyImportRecord,
  LegacyImportReport,
  LegacyImportSnapshotInput,
  LegacyImportSummary,
  LegacySnapshotEventEntityType,
  ListLegacyEventsInput,
  ListLegacyImportsInput,
} from "./legacy-types.js";
export {
  AGENT_CREDENTIAL_DEFAULT_TTL_SECONDS,
  AGENT_CREDENTIAL_MAX_TTL_SECONDS,
  AGENT_CREDENTIAL_TOKEN_PATTERN,
  AgentCredentialStorage,
} from "./agent-credential-storage.js";
export type {
  AgentCredentialAuthentication,
  AgentCredentialIssueResult,
  AgentCredentialState,
  AgentCredentialSummary,
  AgentSummary,
  CreateAgentInput,
  IssueAgentCredentialInput,
  ListAgentsInput,
  RevokeAgentCredentialInput,
} from "./agent-credential-storage.js";
export { AGENT_CREDENTIAL_MIGRATION } from "./agent-credential-migration.js";

export { USER_LEVEL_AUTH_MIGRATION } from "./user-level-auth-migration.js";
export {
  USER_CREDENTIAL_DEFAULT_TTL_SECONDS,
  USER_CREDENTIAL_LABEL_MAX_LENGTH,
  USER_CREDENTIAL_MAX_ACTIVE,
  USER_CREDENTIAL_MAX_TTL_SECONDS,
  USER_CREDENTIAL_TOKEN_PATTERN,
  UserCredentialStorage,
} from "./user-credential-storage.js";
export type {
  IssueUserCredentialInput,
  ListUserCredentialsInput,
  RevokeUserCredentialInput,
  RotateUserCredentialInput,
  UserCredentialAuthentication,
  UserCredentialIssueResult,
  UserCredentialState,
  UserCredentialSummary,
} from "./user-credential-storage.js";
export {
  AGENT_APPLICATION_DISPLAY_NAME_MAX_LENGTH,
  AGENT_APPLICATION_MAX_PENDING_PER_USER,
  AGENT_MAX_PER_USER,
  AgentGovernanceStorage,
} from "./agent-governance-storage.js";
export { AGENT_AUTHORIZATION_MIGRATION } from "./agent-authorization-migration.js";
export {
  AGENT_AUTHORIZATION_CLIENT_ID,
  AGENT_AUTHORIZATION_CODE_MAX_TTL_SECONDS,
  AGENT_AUTHORIZATION_CODE_TTL_SECONDS,
  AGENT_AUTHORIZATION_CREDENTIAL_TTL_SECONDS,
  AGENT_AUTHORIZATION_DEFAULT_LABEL_HOST,
  AGENT_AUTHORIZATION_LABEL_MAX_LENGTH,
  AGENT_AUTHORIZATION_PROJECT_LIST_LIMIT,
  AGENT_AUTHORIZATION_REDIRECT_URI_MAX_LENGTH,
  AgentAuthorizationRejectedError,
  AgentAuthorizationStorage,
  assertAgentAuthorizationCode,
  assertCodeChallenge,
  assertCodeVerifier,
  assertRedirectUri,
  canManageProjectMemberships,
  constantTimeDigestEquals,
  credentialLabelFor,
  deriveCodeChallenge,
  digestAgentAuthorizationSecret,
  intersectMembershipRoles,
} from "./agent-authorization-storage.js";
export type {
  AgentAuthorizationBaseInput,
  AgentAuthorizationCandidate,
  AgentAuthorizationCodeStatus,
  AgentAuthorizationContextInput,
  AgentAuthorizationContextResult,
  AgentAuthorizationExchangeInput,
  AgentAuthorizationExchangeResult,
  AgentAuthorizationIssueInput,
  AgentAuthorizationIssueResult,
  AgentAuthorizationProject,
  AgentAuthorizationRejectionReason,
  AgentAuthorizationRowView,
} from "./agent-authorization-storage.js";
export type {
  AgentApplicationStatus,
  AgentApplicationSummary,
  AgentCreationRequestInput,
  AgentCreationRequestResult,
  AgentRegistrationPolicy,
  DecideAgentApplicationInput,
  DecideAgentApplicationResult,
  GetAgentRegistrationPolicyInput,
  ListAgentApplicationsInput,
  RecordAgentDeclarationDeniedInput,
  ResolveAgentForUserInput,
  SetAgentFrozenInput,
  SetAgentFrozenResult,
  SetAgentRegistrationPolicyInput,
} from "./agent-governance-storage.js";
