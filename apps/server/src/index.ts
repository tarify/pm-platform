/**
 * `@pm-platform/server` public root.
 *
 * I010 exposes the composable `PmApplication` and the `node:http` entry point.
 * It does not include a production authenticator, membership/policy endpoints,
 * release publish/discard, Brief expectation confirmation or an Outbox worker
 * HTTP surface.
 */
export {
  PmApplication,
  createPmApplication,
  isEntityType,
} from "./application.js";
export type {
  AuditEventListQuery,
  BlockItemCommand,
  BootstrapProjectCommand,
  BriefExpectationInput,
  CancelMilestoneCommand,
  CaptureBriefCommand,
  CreateItemCommand,
  CreateMilestoneCommand,
  EntityListQuery,
  ItemCompletionInput,
  LinkBriefCommand,
  PmApplicationOptions,
  PmRequestContext,
  PmStorage,
  PmWriteContext,
  PrepareReleaseCommand,
  RecordDecisionCommand,
  ReleaseStateCommand,
  SupersedeDecisionCommand,
  TransitionBriefCommand,
  TransitionItemCommand,
  UpdateBriefCommand,
  UpdateItemCommand,
  UpdateMilestoneCommand,
  UpdateProjectCommand,
} from "./application.js";

export { API_VERSION, HttpApiError, MAX_REQUEST_BODY_BYTES } from "./errors.js";
export type { HttpApiErrorResponse, MappedHttpError } from "./errors.js";

export { createPmHttpServer } from "./http.js";
export type {
  ConsoleSessionPolicy,
  HttpAuthenticationResult,
  HttpAuthenticator,
  PmHttpServerOptions,
} from "./http.js";

export {
  AGENT_AUTHORIZATION_TOKEN_MAX_ATTEMPTS,
  AGENT_AUTHORIZATION_TOKEN_WINDOW_MS,
  allowAgentAuthorizationTokenAttempt,
  codeChallengeMatches,
  resetAgentAuthorizationTokenAttempts,
} from "./agent-authorization.js";

export { createLocalTenantAccess } from "./tenant-access.js";
export type { TenantAccess } from "./tenant-access.js";

export {
  LOCAL_OWNER_ID,
  LOCAL_TENANT_ID,
  LocalTokenAuthenticator,
  createLocalOwnerPrincipal,
  isLoopbackRequest,
  readLocalProductionConfig,
} from "./local-config.js";
export type { LocalProductionConfig } from "./local-config.js";

export {
  DISABLED_REMOTE_CONSOLE,
  MAX_REMOTE_CONSOLE_ORIGINS,
  MAX_REMOTE_CONSOLE_ORIGIN_LENGTH,
  RemoteConsoleConfigurationError,
  consoleUrlScheme,
  createRemoteConsoleAccess,
  parseRemoteConsoleOrigins,
} from "./remote-console.js";
export type {
  RemoteConsoleAccess,
  RemoteConsoleOrigin,
} from "./remote-console.js";

export { AuditApplication } from "./audit.js";
export type { AuditDetailQuery, AuditDetailStorage } from "./audit.js";

export {
  MembershipApplication,
  createMembershipApplication,
  deriveMembershipId,
} from "./membership.js";
export type {
  ChangeMembershipRoleCommand,
  ChangeMembershipRoleStorageInput,
  GrantMembershipCommand,
  GrantMembershipStorageInput,
  ListMembershipsQuery,
  ListMembershipsStorageInput,
  MembershipApplicationOptions,
  MembershipListResult,
  MembershipMutationResult,
  MembershipStorage,
  ProjectCapabilitiesResult,
  ProjectCapabilitiesStorageInput,
  RevokeMembershipCommand,
  RevokeMembershipStorageInput,
} from "./membership.js";

export {
  createPmMcpHttpServer,
  createPmMcpStdioServer,
  mapPmMcpError,
} from "./mcp.js";
export type {
  PmMcpHttpServerOptions,
  PmMcpStdioServerOptions,
} from "./mcp.js";
