/**
 * I010 `node:http` transport.
 *
 * The transport only does HTTP concerns: routing, authentication hand-off,
 * strict body/query parsing, server-generated request IDs, success headers and
 * structured error mapping. It does not execute domain rules, does not build
 * actor/role/tenant/audit fields from the request and does not talk to SQL.
 */
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type {
  IncomingMessage,
  Server,
  ServerResponse,
} from "node:http";
import { DomainError } from "@pm-platform/core";
import type { Principal, PrincipalReference } from "@pm-platform/core";
import {
  AGENT_CREDENTIAL_DEFAULT_TTL_SECONDS,
  CONSOLE_PAIRING_TTL_DEFAULT_SECONDS,
  CONSOLE_SESSION_ABSOLUTE_MAX_SECONDS,
  CONSOLE_SESSION_REMEMBER_TTL_SECONDS,
  CONSOLE_SESSION_TTL_SECONDS,
  INVITATION_TTL_SECONDS,
  USER_CREDENTIAL_DEFAULT_TTL_SECONDS,
  formatPairingCode,
} from "@pm-platform/storage";
import type {
  AgentAuthorizationCandidate,
  AgentAuthorizationStorage,
  AgentCredentialStorage,
  AgentGovernanceStorage,
  IdentityStorage,
  UserCredentialStorage,
} from "@pm-platform/storage";
import { StorageError } from "@pm-platform/storage";
import type {
  ConsolePairingExchangeInput,
  ConsolePairingIssueInput,
  ConsolePairingResult,
  ConsoleSessionAuthentication,
  ConsoleSessionExchangeResult,
  ConsoleSessionIssueInput,
  ConsoleSessionIssueResult,
  ConsoleSessionListInput,
  ConsoleSessionListResult,
  ConsoleSessionProject,
  ConsoleSessionRevokeAllInput,
  ConsoleSessionRevokeForTenantInput,
  ConsoleSessionRevokeInput,
  ConsoleSessionRevokeResult,
} from "@pm-platform/storage";
import { PmApplication } from "./application.js";
import type {
  PmRequestContext,
  PmStorage,
  PmWriteContext,
} from "./application.js";
import { AuditApplication } from "./audit.js";
import type { AuditDetailStorage } from "./audit.js";
import { MembershipApplication } from "./membership.js";
import type {
  MembershipMutationResult,
  MembershipStorage,
} from "./membership.js";
import {
  API_VERSION,
  HttpApiError,
  MAX_REQUEST_BODY_BYTES,
  invalidJson,
  invalidRequest,
  invalidAgentAuthorizationRequest,
  mapHttpError,
  methodNotAllowed,
  payloadTooLarge,
  rateLimited,
  routeNotFound,
  unauthenticated,
  unsupportedMediaType,
} from "./errors.js";
import type { MappedHttpError } from "./errors.js";
import {
  allowAgentAuthorizationTokenAttempt,
} from "./agent-authorization.js";
import { isLoopbackRequest } from "./loopback.js";
import {
  DISABLED_REMOTE_CONSOLE,
  consoleUrlScheme,
} from "./remote-console.js";
import type { RemoteConsoleAccess } from "./remote-console.js";
import type { TenantAccess } from "./tenant-access.js";
import type {
  AuditEventDetailsRecord,
  AuditEventRecord,
  BootstrapResult,
  WriteResult,
} from "@pm-platform/storage";
import {
  parseAgentAuthorizationContextBody,
  parseAgentAuthorizationIssueBody,
  parseAgentAuthorizationTokenBody,
  parseAppendBriefEntryBody,
  parseBlockItemBody,
  parseBootstrapProjectBody,
  parseCancelMilestoneBody,
  parseCaptureBriefBody,
  parseChangeMembershipRoleBody,
  parseChangePasswordBody,
  parseConsolePairingExchangeBody,
  parseCreateAgentBody,
  parseCreateConsolePairingBody,
  parseCreateConsoleSessionBody,
  parseCreateItemBody,
  parseCreatePrincipalBody,
  parseEmptyBody,
  parseInvitationExchangeBody,
  parseIssueAgentCredentialBody,
  parseIssueUserCredentialBody,
  parseIssueInvitationBody,
  parseLoginBody,
  parseCreateMilestoneBody,
  parseGrantMembershipBody,
  parseLinkBriefBody,
  parseJsonBodyText,
  parsePrepareReleaseBody,
  parseRecordDecisionBody,
  parseReleaseStateBody,
  parseRevokeMembershipBody,
  parseRotateUserCredentialBody,
  parseSetAgentPolicyBody,
  parseSupersedeDecisionBody,
  parseTransitionBriefBody,
  parseTransitionItemBody,
  parseUpdateBriefBody,
  parseUpdateItemBody,
  parseUpdateMilestoneBody,
  parseUpdateProjectBody,
  readEntityListFilter,
  readEntityListView,
  readEntityType,
  readListCursor,
  readListLimit,
  readQueryParameters,
  requireJsonObject,
} from "./validation.js";

/** Result returned by the injected authenticator. Identity never comes from the body. */
export interface HttpAuthenticationResult {
  readonly actor: Principal;
  readonly clientId: string;
  /** Defaults to "bearer" for injected/test authenticators that predate cookies. */
  readonly credential?: "bearer" | "cookie";
  /** Server-derived delegation for agent credentials; never request input. */
  readonly onBehalfOf?: PrincipalReference | null;
  readonly consoleSession?: {
    readonly id: string;
    readonly expiresAt: string;
  };
}

export interface ConsoleSessionPolicy {
  readonly sessionTtlSeconds: number;
  readonly rememberTtlSeconds: number;
  readonly absoluteMaxSeconds: number;
  readonly cookieSecure: boolean;
}

export const DEFAULT_CONSOLE_SESSION_POLICY: ConsoleSessionPolicy = Object.freeze({
  sessionTtlSeconds: CONSOLE_SESSION_TTL_SECONDS,
  rememberTtlSeconds: CONSOLE_SESSION_REMEMBER_TTL_SECONDS,
  absoluteMaxSeconds: CONSOLE_SESSION_ABSOLUTE_MAX_SECONDS,
  cookieSecure: false,
});

export const CONSOLE_SESSION_COOKIE_NAME = "pm_console_session";
const CONSOLE_SESSION_TOKEN_PATTERN = /^cs_[A-Za-z0-9_-]{43}$/u;

/** Access-layer port for console pairing codes and persistent sessions. */
export interface ConsoleAccessStorage {
  issuePairing(input: ConsolePairingIssueInput): Promise<ConsolePairingResult>;
  exchange(
    input: ConsolePairingExchangeInput,
  ): Promise<ConsoleSessionExchangeResult | null>;
  issueSession(input: ConsoleSessionIssueInput): Promise<ConsoleSessionIssueResult>;
  authenticate(
    rawToken: string,
    now?: Date,
  ): Promise<ConsoleSessionAuthentication | null>;
  revokeSession(
    input: ConsoleSessionRevokeInput,
  ): Promise<ConsoleSessionRevokeResult | null>;
  revokeSessionForTenant(
    input: ConsoleSessionRevokeForTenantInput,
  ): Promise<ConsoleSessionRevokeResult | null>;
  revokeAllForPrincipal(input: ConsoleSessionRevokeAllInput): Promise<number>;
  listSessions(input: ConsoleSessionListInput): Promise<ConsoleSessionListResult>;
  listVisibleProjects(
    principal: Pick<Principal, "id" | "tenantId">,
  ): Promise<readonly ConsoleSessionProject[]>;
}

/**
 * Server-injected authentication port. A production OIDC/PAT implementation is
 * deliberately out of I010 scope; the port only reads request headers/metadata.
 * Returning null (or throwing) maps to a generic 401.
 */
export interface HttpAuthenticator {
  authenticate(
    request: IncomingMessage,
  ):
    | Promise<HttpAuthenticationResult | null>
    | HttpAuthenticationResult
    | null;
}

export interface PmHttpServerOptions {
  readonly storage: PmStorage;
  /** Defaults to the main Storage composition root when it also implements MembershipStorage. */
  readonly membershipStorage?: MembershipStorage;
  readonly auditStorage?: AuditDetailStorage;
  readonly authenticator: HttpAuthenticator;
  readonly consoleSessions?: ConsoleAccessStorage;
  readonly consoleSessionPolicy?: ConsoleSessionPolicy;
  readonly identity?: IdentityStorage;
  readonly identityTenantId?: string;
  readonly tenantAccess?: TenantAccess;
  /** User-owned agent identities and credentials (agent credentials). */
  readonly agentCredentials?: AgentCredentialStorage;
  /** User-level remote credentials (agent credentials). */
  readonly userCredentials?: UserCredentialStorage;
  /** Agent registration policy, applications and freeze (agent credentials). */
  readonly agentGovernance?: AgentGovernanceStorage;
  /** Browser one-click agent authorization codes (local access). */
  readonly agentAuthorizations?: AgentAuthorizationStorage;

  /** Returns false when the peer exceeded the token exchange budget. */
  readonly agentAuthorizationLimiter?: (
    request: IncomingMessage,
    nowMs: number,
  ) => boolean;
  /** Returns false when the peer exceeded the pairing exchange budget. */
  readonly consoleExchangeLimiter?: (
    request: IncomingMessage,
    nowMs: number,
  ) => boolean;
  /**
   * Explicit remote human-console allowlist (local service). Defaults to
   * disabled, which keeps account login and Cookie sessions loopback-only.
   * The boundary is derived from server configuration only; no request header
   * can widen it. Pairing/invitation exchange stay loopback regardless.
   */
  readonly remoteConsole?: RemoteConsoleAccess;
  readonly clock?: () => Date;
  readonly idGenerator?: () => string;
}

interface RouteContext {
  readonly app: PmApplication;
  readonly membership: MembershipApplication;
  readonly audit: AuditApplication;
  readonly now: () => Date;
  readonly idGenerator: () => string;
  readonly request: IncomingMessage;
  readonly url: URL;
  readonly params: Readonly<Record<string, string>>;
  readonly identity: PmRequestContext;
  readonly credential: "bearer" | "cookie";
  readonly consoleSessions: ConsoleAccessStorage | null;
  readonly agentCredentials: AgentCredentialStorage | null;
  readonly userCredentials: UserCredentialStorage | null;
  readonly agentGovernance: AgentGovernanceStorage | null;
  readonly agentAuthorizations: AgentAuthorizationStorage | null;
  readonly consoleSessionPolicy: ConsoleSessionPolicy;
  readonly identityStorage: IdentityStorage | null;
  readonly identityTenantId: string;
  readonly tenantAccess: TenantAccess | null;
  readonly remoteConsole: RemoteConsoleAccess;
  readonly consoleSession: {
    readonly id: string;
    readonly expiresAt: string;
  } | null;
}

interface HttpResult {
  readonly body: unknown;
  readonly revision?: number;
  readonly headers?: Readonly<Record<string, string>>;
}

type RouteHandler = (context: RouteContext) => Promise<HttpResult>;

/** Context for the one unauthenticated write path: pairing exchange. */
interface AnonymousRouteContext {
  readonly request: IncomingMessage;
  readonly url: URL;
  readonly params: Readonly<Record<string, string>>;
  readonly now: () => Date;
  readonly consoleSessions: ConsoleAccessStorage;
  readonly consoleSessionPolicy: ConsoleSessionPolicy;
  readonly identityStorage: IdentityStorage | null;
  readonly identityTenantId: string;
  readonly remoteConsole: RemoteConsoleAccess;
  readonly allowExchange: (request: IncomingMessage, nowMs: number) => boolean;
  readonly agentAuthorizations: AgentAuthorizationStorage | null;
  readonly allowAgentAuthorization: (
    request: IncomingMessage,
    nowMs: number,
  ) => boolean;
}

type AnonymousRouteHandler = (
  context: AnonymousRouteContext,
) => Promise<HttpResult>;

interface RouteSpecification {
  readonly pattern: readonly string[];
  readonly handlers: Readonly<Record<string, RouteHandler>>;
  readonly anonymous?: Readonly<Record<string, AnonymousRouteHandler>>;
}

type RouteResolution =
  | {
      readonly kind: "match";
      readonly handler: RouteHandler;
      readonly params: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: "anonymous";
      readonly handler: AnonymousRouteHandler;
      readonly params: Readonly<Record<string, string>>;
    }
  | { readonly kind: "method"; readonly allowed: readonly string[] }
  | { readonly kind: "not_found" };

const ROUTES: readonly RouteSpecification[] = [
  {
    pattern: ["projects"],
    handlers: { POST: handleBootstrapProject },
  },
  {
    pattern: ["projects", ":projectId"],
    handlers: { GET: handleGetProject, PATCH: handleUpdateProject },
  },
  {
    pattern: ["projects", ":projectId", "entities"],
    handlers: { GET: handleListEntities },
  },
  {
    pattern: [
      "projects",
      ":projectId",
      "entities",
      ":entityType",
      ":entityId",
    ],
    handlers: { GET: handleGetEntity },
  },
  {
    pattern: [
      "projects",
      ":projectId",
      "entities",
      ":entityType",
      ":entityId",
      "history",
    ],
    handlers: { GET: handleListEntityHistory },
  },
  {
    pattern: ["projects", ":projectId", "audit-events"],
    handlers: { GET: handleListAuditEvents },
  },
  {
    pattern: ["projects", ":projectId", "audit-events", "details"],
    handlers: { GET: handleListAuditEventDetails },
  },
  {
    pattern: ["agents"],
    handlers: { GET: handleListAgents, POST: handleCreateAgent },
  },
  {
    pattern: ["agents", ":agentId", "credentials"],
    handlers: {
      GET: handleListAgentCredentials,
      POST: handleIssueAgentCredential,
    },
  },
  {
    pattern: ["agents", ":agentId", "credentials", ":credentialId", "revoke"],
    handlers: { POST: handleRevokeAgentCredential },
  },
  {
    pattern: ["agents", ":agentId", "freeze"],
    handlers: { POST: handleFreezeAgent },
  },
  {
    pattern: ["agents", ":agentId", "unfreeze"],
    handlers: { POST: handleUnfreezeAgent },
  },
  {
    pattern: ["user-credentials"],
    handlers: {
      GET: handleListUserCredentials,
      POST: handleIssueUserCredential,
    },
  },
  {
    pattern: ["user-credentials", ":credentialId", "rotate"],
    handlers: { POST: handleRotateUserCredential },
  },
  {
    pattern: ["user-credentials", ":credentialId", "revoke"],
    handlers: { POST: handleRevokeUserCredential },
  },
  {
    pattern: ["tenant", "agent-policy"],
    handlers: {
      GET: handleGetAgentPolicy,
      PUT: handleUpdateAgentPolicy,
    },
  },
  {
    pattern: ["agent-applications"],
    handlers: { GET: handleListAgentApplications },
  },
  {
    pattern: ["agent-applications", ":applicationId", "approve"],
    handlers: { POST: handleApproveAgentApplication },
  },
  {
    pattern: ["agent-applications", ":applicationId", "reject"],
    handlers: { POST: handleRejectAgentApplication },
  },
  {
    pattern: ["projects", ":projectId", "memberships"],
    handlers: { GET: handleListMemberships, POST: handleGrantMembership },
  },
  {
    pattern: ["projects", ":projectId", "memberships", ":membershipId"],
    handlers: { PATCH: handleChangeMembershipRole },
  },
  {
    pattern: [
      "projects",
      ":projectId",
      "memberships",
      ":membershipId",
      "revoke",
    ],
    handlers: { POST: handleRevokeMembership },
  },
  {
    pattern: ["projects", ":projectId", "briefs"],
    handlers: { POST: handleCaptureBrief },
  },
  {
    pattern: ["projects", ":projectId", "briefs", ":briefId"],
    handlers: { PATCH: handleUpdateBrief },
  },
  {
    pattern: ["projects", ":projectId", "briefs", ":briefId", "links"],
    handlers: { POST: handleLinkBrief },
  },
  {
    pattern: ["projects", ":projectId", "briefs", ":briefId", "transitions"],
    handlers: { POST: handleTransitionBrief },
  },
  {
    pattern: ["projects", ":projectId", "briefs", ":briefId", "entries"],
    handlers: {
      GET: handleListBriefEntries,
      POST: handleAppendBriefEntry,
    },
  },
  {
    pattern: ["projects", ":projectId", "items"],
    handlers: { POST: handleCreateItem },
  },
  {
    pattern: ["projects", ":projectId", "items", ":itemId"],
    handlers: { PATCH: handleUpdateItem },
  },
  {
    pattern: ["projects", ":projectId", "items", ":itemId", "transitions"],
    handlers: { POST: handleTransitionItem },
  },
  {
    pattern: ["projects", ":projectId", "items", ":itemId", "block"],
    handlers: { POST: handleBlockItem },
  },
  {
    pattern: ["projects", ":projectId", "milestones"],
    handlers: { POST: handleCreateMilestone },
  },
  {
    pattern: ["projects", ":projectId", "milestones", ":milestoneId"],
    handlers: { PATCH: handleUpdateMilestone },
  },
  {
    pattern: [
      "projects",
      ":projectId",
      "milestones",
      ":milestoneId",
      "cancel",
    ],
    handlers: { POST: handleCancelMilestone },
  },
  {
    pattern: ["projects", ":projectId", "releases"],
    handlers: { POST: handlePrepareRelease },
  },
  {
    pattern: ["projects", ":projectId", "releases", ":releaseId", "publish"],
    handlers: { POST: handlePublishRelease },
  },
  {
    pattern: ["projects", ":projectId", "releases", ":releaseId", "discard"],
    handlers: { POST: handleDiscardRelease },
  },
  {
    pattern: ["projects", ":projectId", "capabilities"],
    handlers: { GET: handleGetCapabilities },
  },
  {
    pattern: ["projects", ":projectId", "decisions"],
    handlers: { POST: handleRecordDecision },
  },
  {
    pattern: ["projects", ":projectId", "decisions", ":decisionId", "supersede"],
    handlers: { POST: handleSupersedeDecision },
  },
  {
    pattern: ["console-pairings"],
    handlers: { POST: handleCreateConsolePairing },
  },
  {
    pattern: ["console-pairings", "exchange"],
    handlers: {},
    anonymous: { POST: handleExchangeConsolePairing },
  },
  {
    pattern: ["console-session"],
    handlers: { GET: handleGetConsoleSession },
  },
  {
    pattern: ["console-session", "logout"],
    handlers: { POST: handleLogoutConsoleSession },
  },
  {
    pattern: ["console-sessions"],
    handlers: {
      POST: handleCreateConsoleSession,
      GET: handleListConsoleSessions,
    },
  },
  {
    pattern: ["console-sessions", ":sessionId", "revoke"],
    handlers: { POST: handleRevokeConsoleSession },
  },
  {
    pattern: ["auth", "login"],
    handlers: {},
    anonymous: { POST: handleLogin },
  },
  {
    pattern: ["auth", "invitations", "exchange"],
    handlers: {},
    anonymous: { POST: handleExchangeInvitation },
  },
  {
    pattern: ["auth", "invitations"],
    handlers: { POST: handleIssueInvitation },
  },
  {
    pattern: ["auth", "password"],
    handlers: { POST: handleChangePassword },
  },
  {
    pattern: ["principals"],
    handlers: {
      POST: handleCreatePrincipal,
      GET: handleListPrincipals,
    },
  },
  {
    pattern: ["principals", ":principalId", "disable"],
    handlers: { POST: handleDisablePrincipal },
  },
  {
    pattern: ["principals", ":principalId", "enable"],
    handlers: { POST: handleEnablePrincipal },
  },
  {
    pattern: ["tenant-audit-events"],
    handlers: { GET: handleListTenantAuditEvents },
  },
  {
    // browser authorization: a Console session reads the browser-confirmation context.
    pattern: ["agent-authorizations", "context"],
    handlers: { POST: handleAgentAuthorizationContext },
  },
  {
    // browser authorization: a Console session confirms and receives a single-use code.
    pattern: ["agent-authorizations"],
    handlers: { POST: handleIssueAgentAuthorization },
  },
  {
    // browser authorization: the only anonymous write path; loopback peers only.
    pattern: ["agent-authorizations", "token"],
    handlers: {},
    anonymous: { POST: handleExchangeAgentAuthorization },
  },
];

function pathSegments(pathname: string): readonly string[] {
  const stripped = pathname.replace(/^\/+/u, "").replace(/\/+$/u, "");
  if (stripped.length === 0) {
    return [];
  }
  return stripped.split("/").map((segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      throw invalidRequest("The request path is not valid percent-encoding.");
    }
  });
}

function resolveRoute(method: string, pathname: string): RouteResolution {
  const segments = pathSegments(pathname);
  if (segments[0] !== "v1") {
    return { kind: "not_found" };
  }
  const rest = segments.slice(1);
  for (const route of ROUTES) {
    if (route.pattern.length !== rest.length) {
      continue;
    }
    const params: Record<string, string> = {};
    let matched = true;
    for (let index = 0; index < route.pattern.length; index += 1) {
      const pattern = route.pattern[index];
      const value = rest[index];
      if (pattern === undefined || value === undefined) {
        matched = false;
        break;
      }
      if (pattern.startsWith(":")) {
        params[pattern.slice(1)] = value;
      } else if (pattern !== value) {
        matched = false;
        break;
      }
    }
    if (!matched) {
      continue;
    }
    const handler = route.handlers[method];
    if (handler !== undefined) {
      return { kind: "match", handler, params };
    }
    const anonymousHandler = route.anonymous?.[method];
    if (anonymousHandler !== undefined) {
      return { kind: "anonymous", handler: anonymousHandler, params };
    }
    if (Object.keys(route.handlers).length > 0 || route.anonymous !== undefined) {
      return {
        kind: "method",
        allowed: Object.keys({ ...route.handlers, ...route.anonymous }),
      };
    }
  }
  return { kind: "not_found" };
}

function pathParameter(
  params: Readonly<Record<string, string>>,
  name: string,
): string {
  const value = params[name];
  if (value === undefined) {
    throw routeNotFound();
  }
  return value;
}

function withIdempotencyKey(
  request: IncomingMessage,
  identity: PmRequestContext,
): PmWriteContext {
  const header = request.headers["idempotency-key"];
  if (Array.isArray(header)) {
    throw invalidRequest(
      "Idempotency-Key must be supplied as a single header.",
      "Idempotency-Key",
    );
  }
  if (typeof header !== "string") {
    throw invalidRequest(
      "The Idempotency-Key header is required for writes.",
      "Idempotency-Key",
    );
  }
  if (
    header.length < 1 ||
    header.length > 200 ||
    header !== header.trim()
  ) {
    throw invalidRequest(
      "Idempotency-Key must be 1-200 characters without surrounding whitespace.",
      "Idempotency-Key",
    );
  }
  return { ...identity, idempotencyKey: header };
}


function assertJsonContentType(request: IncomingMessage): void {
  const raw = request.headers["content-type"];
  if (typeof raw !== "string") {
    throw unsupportedMediaType();
  }
  const [mediaType = "", ...parameters] = raw.split(";");
  if (mediaType.trim().toLowerCase() !== "application/json") {
    throw unsupportedMediaType();
  }
  for (const parameter of parameters) {
    const normalized = parameter.trim();
    if (normalized.length === 0) {
      continue;
    }
    if (!/^charset\s*=\s*"?utf-?8"?$/iu.test(normalized)) {
      throw unsupportedMediaType();
    }
  }
}

function readRequestBody(request: IncomingMessage): Promise<Buffer> {
  const contentLength = request.headers["content-length"];
  if (Array.isArray(contentLength)) {
    throw invalidRequest(
      "Content-Length must be supplied as a single header.",
      "Content-Length",
    );
  }
  if (contentLength !== undefined) {
    if (!/^\d+$/u.test(contentLength)) {
      throw invalidRequest(
        "Content-Length must be a non-negative integer.",
        "Content-Length",
      );
    }
    const length = Number(contentLength);
    if (!Number.isSafeInteger(length)) {
      throw invalidRequest(
        "Content-Length must be a non-negative integer.",
        "Content-Length",
      );
    }
    if (length > MAX_REQUEST_BODY_BYTES) {
      throw payloadTooLarge();
    }
  }

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      reject(error);
    };
    request.on("data", (chunk: Buffer | string) => {
      if (settled) {
        return;
      }
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > MAX_REQUEST_BODY_BYTES) {
        fail(payloadTooLarge());
        return;
      }
      chunks.push(buffer);
    });
    request.on("end", () => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    request.on("error", () => {
      fail(invalidRequest("The request body could not be read."));
    });
    request.on("aborted", () => {
      fail(invalidRequest("The request was aborted."));
    });
  });
}

async function readJsonObjectBody(
  request: IncomingMessage,
): Promise<Record<string, unknown>> {
  assertJsonContentType(request);
  const buffer = await readRequestBody(request);
  let text: string;
  try {
    // HTTP API.3: fatal UTF-8 only. Silent replacement characters must never
    // be parsed and persisted as if they were valid client input.
    text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    throw invalidJson("The request body must be valid UTF-8.");
  }
  const value = parseJsonBodyText(text);
  return requireJsonObject(value, "body");
}

function writeResponse(result: WriteResult): HttpResult {
  // A replayed WriteResult carries the ORIGINAL command revision, not the
  // current project revision. Never attach an ETag to a replay (HTTP API.3).
  return {
    body: result,
    ...(result.idempotentReplay ? {} : { revision: result.newRevision }),
  };
}

function bootstrapResponse(result: BootstrapResult): HttpResult {
  return {
    body: result,
    ...(result.idempotentReplay ? {} : { revision: result.revision }),
  };
}

function membershipResponse(result: MembershipMutationResult): HttpResult {
  return {
    body: result,
    ...(result.idempotentReplay ? {} : { revision: result.newRevision }),
  };
}

function auditEventProjection(
  record: AuditEventRecord,
): Record<string, unknown> {
  // HTTP safe projection: the actor keeps only identity/correlation-free fields
  // and raw audit details are not exposed by I010.
  return {
    sequence: record.sequence,
    eventId: record.eventId,
    projectId: record.projectId,
    revision: record.revision,
    action: record.action,
    actor: {
      actorId: record.actor.actorId,
      actorKind: record.actor.actorKind,
      onBehalfOf:
        record.actor.onBehalfOf === null
          ? null
          : {
              id: record.actor.onBehalfOf.id,
              kind: record.actor.onBehalfOf.kind,
              tenantId: record.actor.onBehalfOf.tenantId,
            },
    },
    entityType: record.entityType,
    entityId: record.entityId,
    occurredAt: record.occurredAt,
  };
}

function auditEventDetailsProjection(
  record: AuditEventDetailsRecord,
): Record<string, unknown> {
  return {
    sequence: record.sequence,
    eventId: record.eventId,
    projectId: record.projectId,
    revision: record.revision,
    action: record.action,
    actor: {
      actorId: record.actor.actorId,
      actorKind: record.actor.actorKind,
      tenantId: record.actor.tenantId,
      authSubject: record.actor.authSubject,
      actorDisplayName: record.actorDisplayName,
      onBehalfOf: record.actor.onBehalfOf,
      onBehalfOfDisplayName: record.onBehalfOfDisplayName,
      clientId: record.actor.clientId,
      requestId: record.actor.requestId,
      correlationId: record.actor.correlationId,
    },
    entityType: record.entityType,
    entityId: record.entityId,
    occurredAt: record.occurredAt,
  };
}

async function handleBootstrapProject(
  context: RouteContext,
): Promise<HttpResult> {
  const body = await readJsonObjectBody(context.request);
  const command = parseBootstrapProjectBody(body);
  const result = await context.app.bootstrapProject(
    withIdempotencyKey(context.request, context.identity),
    command,
  );
  return bootstrapResponse(result);
}

async function handleGetProject(context: RouteContext): Promise<HttpResult> {
  readQueryParameters(context.url, []);
  const projectId = pathParameter(context.params, "projectId");
  const snapshot = await context.app.getProject(context.identity, projectId);
  return { body: snapshot, revision: snapshot.revision };
}

async function handleUpdateProject(
  context: RouteContext,
): Promise<HttpResult> {
  readQueryParameters(context.url, []);
  const projectId = pathParameter(context.params, "projectId");
  const body = await readJsonObjectBody(context.request);
  const command = parseUpdateProjectBody(body);
  const result = await context.app.updateProject(
    withIdempotencyKey(context.request, context.identity),
    projectId,
    command,
  );
  return writeResponse(result);
}

async function handleListEntities(context: RouteContext): Promise<HttpResult> {
  const query = readQueryParameters(context.url, [
    "type",
    "limit",
    "cursor",
    "status",
    "milestoneId",
    "originBriefId",
    "view",
  ]);
  const projectId = pathParameter(context.params, "projectId");
  const entityType = readEntityType(query["type"]);
  const limit = readListLimit(query["limit"]);
  const cursor = readListCursor(query["cursor"]);
  const status = readEntityListFilter(query["status"], "status");
  const milestoneId = readEntityListFilter(query["milestoneId"], "milestoneId");
  const originBriefId = readEntityListFilter(
    query["originBriefId"],
    "originBriefId",
  );
  const view = readEntityListView(query["view"]);
  const result = await context.app.listEntities(context.identity, projectId, {
    entityType,
    limit,
    ...(cursor === undefined ? {} : { cursor }),
    ...(status === undefined ? {} : { status }),
    ...(milestoneId === undefined ? {} : { milestoneId }),
    ...(originBriefId === undefined ? {} : { originBriefId }),
    ...(view === undefined ? {} : { view }),
  });
  return { body: result };
}

async function handleGetEntity(context: RouteContext): Promise<HttpResult> {
  readQueryParameters(context.url, []);
  const projectId = pathParameter(context.params, "projectId");
  const entityType = readEntityType(context.params["entityType"]);
  const entityId = pathParameter(context.params, "entityId");
  const record = await context.app.getEntity(
    context.identity,
    projectId,
    entityType,
    entityId,
  );
  return { body: record };
}

async function handleListEntityHistory(
  context: RouteContext,
): Promise<HttpResult> {
  const query = readQueryParameters(context.url, ["limit", "cursor"]);
  const projectId = pathParameter(context.params, "projectId");
  const entityType = readEntityType(context.params["entityType"]);
  const entityId = pathParameter(context.params, "entityId");
  const limit = readListLimit(query["limit"]);
  const cursor = readListCursor(query["cursor"]);
  const result = await context.app.listEntityHistory(
    context.identity,
    projectId,
    entityType,
    entityId,
    { limit, ...(cursor === undefined ? {} : { cursor }) },
  );
  return { body: result };
}

async function handleListBriefEntries(
  context: RouteContext,
): Promise<HttpResult> {
  const query = readQueryParameters(context.url, ["limit", "cursor"]);
  const projectId = pathParameter(context.params, "projectId");
  const briefId = pathParameter(context.params, "briefId");
  const limit = readListLimit(query["limit"]);
  const cursor = readListCursor(query["cursor"]);
  const result = await context.app.listBriefEntries(
    context.identity,
    projectId,
    briefId,
    { limit, ...(cursor === undefined ? {} : { cursor }) },
  );
  return { body: result };
}

async function handleAppendBriefEntry(
  context: RouteContext,
): Promise<HttpResult> {
  readQueryParameters(context.url, []);
  const projectId = pathParameter(context.params, "projectId");
  const briefId = pathParameter(context.params, "briefId");
  const body = await readJsonObjectBody(context.request);
  const command = parseAppendBriefEntryBody(body);
  const result = await context.app.appendBriefEntry(
    withIdempotencyKey(context.request, context.identity),
    projectId,
    briefId,
    command,
  );
  return writeResponse(result);
}

async function handleListAuditEvents(
  context: RouteContext,
): Promise<HttpResult> {
  const query = readQueryParameters(context.url, ["limit", "cursor"]);
  const projectId = pathParameter(context.params, "projectId");
  const limit = readListLimit(query["limit"]);
  const cursor = readListCursor(query["cursor"]);
  const result = await context.app.listAuditEvents(
    context.identity,
    projectId,
    { limit, ...(cursor === undefined ? {} : { cursor }) },
  );
  return {
    body: {
      items: result.items.map((record) => auditEventProjection(record)),
      nextCursor: result.nextCursor,
    },
  };
}

async function handleListAuditEventDetails(
  context: RouteContext,
): Promise<HttpResult> {
  const query = readQueryParameters(context.url, [
    "actorId",
    "onBehalfOf",
    "clientId",
    "requestId",
    "limit",
    "cursor",
  ]);
  const filter = (value: string | undefined, field: string): string | undefined => {
    if (value !== undefined && (value.length === 0 || value !== value.trim())) {
      throw invalidRequest(`${field} must be non-empty without surrounding whitespace.`, field);
    }
    return value;
  };
  const actorId = filter(query["actorId"], "actorId");
  const onBehalfOf = filter(query["onBehalfOf"], "onBehalfOf");
  const clientId = filter(query["clientId"], "clientId");
  const requestId = filter(query["requestId"], "requestId");
  const cursor = readListCursor(query["cursor"]);
  const result = await context.audit.listDetails(
    pathParameter(context.params, "projectId"),
    context.identity,
    {
      ...(actorId === undefined ? {} : { actorId }),
      ...(onBehalfOf === undefined ? {} : { onBehalfOf }),
      ...(clientId === undefined ? {} : { clientId }),
      ...(requestId === undefined ? {} : { requestId }),
      limit: readListLimit(query["limit"]),
      ...(cursor === undefined ? {} : { cursor }),
    },
  );
  return {
    body: {
      items: result.items.map((record) => auditEventDetailsProjection(record)),
      nextCursor: result.nextCursor,
    },
  };
}


async function handleListMemberships(
  context: RouteContext,
): Promise<HttpResult> {
  const query = readQueryParameters(context.url, ["limit", "cursor"]);
  const limit = readListLimit(query["limit"]);
  const cursor = readListCursor(query["cursor"]);
  const result = await context.membership.list(
    pathParameter(context.params, "projectId"),
    context.identity,
    { limit, ...(cursor === undefined ? {} : { cursor }) },
  );
  return { body: result };
}

async function handleGrantMembership(
  context: RouteContext,
): Promise<HttpResult> {
  readQueryParameters(context.url, []);
  const body = await readJsonObjectBody(context.request);
  const result = await context.membership.grant(
    pathParameter(context.params, "projectId"),
    withIdempotencyKey(context.request, context.identity),
    parseGrantMembershipBody(body),
  );
  return membershipResponse(result);
}

async function handleChangeMembershipRole(
  context: RouteContext,
): Promise<HttpResult> {
  readQueryParameters(context.url, []);
  const body = await readJsonObjectBody(context.request);
  const result = await context.membership.changeRole(
    pathParameter(context.params, "projectId"),
    withIdempotencyKey(context.request, context.identity),
    {
      ...parseChangeMembershipRoleBody(body),
      membershipId: pathParameter(context.params, "membershipId"),
    },
  );
  return membershipResponse(result);
}

async function handleRevokeMembership(
  context: RouteContext,
): Promise<HttpResult> {
  readQueryParameters(context.url, []);
  const body = await readJsonObjectBody(context.request);
  const result = await context.membership.revoke(
    pathParameter(context.params, "projectId"),
    withIdempotencyKey(context.request, context.identity),
    {
      ...parseRevokeMembershipBody(body),
      membershipId: pathParameter(context.params, "membershipId"),
    },
  );
  return membershipResponse(result);
}

async function handleCaptureBrief(context: RouteContext): Promise<HttpResult> {
  readQueryParameters(context.url, []);
  const projectId = pathParameter(context.params, "projectId");
  const body = await readJsonObjectBody(context.request);
  const command = parseCaptureBriefBody(body);
  const result = await context.app.captureBrief(
    withIdempotencyKey(context.request, context.identity),
    projectId,
    command,
  );
  return writeResponse(result);
}

async function handleUpdateBrief(context: RouteContext): Promise<HttpResult> {
  readQueryParameters(context.url, []);
  const projectId = pathParameter(context.params, "projectId");
  const briefId = pathParameter(context.params, "briefId");
  const body = await readJsonObjectBody(context.request);
  const command = parseUpdateBriefBody(body);
  const result = await context.app.updateBrief(
    withIdempotencyKey(context.request, context.identity),
    projectId,
    briefId,
    command,
  );
  return writeResponse(result);
}

async function handleLinkBrief(context: RouteContext): Promise<HttpResult> {
  readQueryParameters(context.url, []);
  const projectId = pathParameter(context.params, "projectId");
  const briefId = pathParameter(context.params, "briefId");
  const body = await readJsonObjectBody(context.request);
  const command = parseLinkBriefBody(body);
  const result = await context.app.linkBrief(
    withIdempotencyKey(context.request, context.identity),
    projectId,
    briefId,
    command,
  );
  return writeResponse(result);
}

async function handleTransitionBrief(
  context: RouteContext,
): Promise<HttpResult> {
  readQueryParameters(context.url, []);
  const projectId = pathParameter(context.params, "projectId");
  const briefId = pathParameter(context.params, "briefId");
  const body = await readJsonObjectBody(context.request);
  const command = parseTransitionBriefBody(body);
  const result = await context.app.transitionBrief(
    withIdempotencyKey(context.request, context.identity),
    projectId,
    briefId,
    command,
  );
  return writeResponse(result);
}

async function handleCreateItem(context: RouteContext): Promise<HttpResult> {
  readQueryParameters(context.url, []);
  const projectId = pathParameter(context.params, "projectId");
  const body = await readJsonObjectBody(context.request);
  const command = parseCreateItemBody(body);
  const result = await context.app.createItem(
    withIdempotencyKey(context.request, context.identity),
    projectId,
    command,
  );
  return writeResponse(result);
}

async function handleUpdateItem(context: RouteContext): Promise<HttpResult> {
  readQueryParameters(context.url, []);
  const projectId = pathParameter(context.params, "projectId");
  const itemId = pathParameter(context.params, "itemId");
  const body = await readJsonObjectBody(context.request);
  const command = parseUpdateItemBody(body);
  const result = await context.app.updateItem(
    withIdempotencyKey(context.request, context.identity),
    projectId,
    itemId,
    command,
  );
  return writeResponse(result);
}

async function handleTransitionItem(
  context: RouteContext,
): Promise<HttpResult> {
  readQueryParameters(context.url, []);
  const projectId = pathParameter(context.params, "projectId");
  const itemId = pathParameter(context.params, "itemId");
  const body = await readJsonObjectBody(context.request);
  const command = parseTransitionItemBody(body);
  const result = await context.app.transitionItem(
    withIdempotencyKey(context.request, context.identity),
    projectId,
    itemId,
    command,
  );
  return writeResponse(result);
}

async function handleBlockItem(context: RouteContext): Promise<HttpResult> {
  readQueryParameters(context.url, []);
  const projectId = pathParameter(context.params, "projectId");
  const itemId = pathParameter(context.params, "itemId");
  const body = await readJsonObjectBody(context.request);
  const command = parseBlockItemBody(body);
  const result = await context.app.blockItem(
    withIdempotencyKey(context.request, context.identity),
    projectId,
    itemId,
    command,
  );
  return writeResponse(result);
}

async function handleCreateMilestone(
  context: RouteContext,
): Promise<HttpResult> {
  readQueryParameters(context.url, []);
  const projectId = pathParameter(context.params, "projectId");
  const body = await readJsonObjectBody(context.request);
  const command = parseCreateMilestoneBody(body);
  const result = await context.app.createMilestone(
    withIdempotencyKey(context.request, context.identity),
    projectId,
    command,
  );
  return writeResponse(result);
}

async function handleUpdateMilestone(
  context: RouteContext,
): Promise<HttpResult> {
  readQueryParameters(context.url, []);
  const projectId = pathParameter(context.params, "projectId");
  const milestoneId = pathParameter(context.params, "milestoneId");
  const body = await readJsonObjectBody(context.request);
  const command = parseUpdateMilestoneBody(body);
  const result = await context.app.updateMilestone(
    withIdempotencyKey(context.request, context.identity),
    projectId,
    milestoneId,
    command,
  );
  return writeResponse(result);
}

async function handleCancelMilestone(
  context: RouteContext,
): Promise<HttpResult> {
  readQueryParameters(context.url, []);
  const projectId = pathParameter(context.params, "projectId");
  const milestoneId = pathParameter(context.params, "milestoneId");
  const body = await readJsonObjectBody(context.request);
  const command = parseCancelMilestoneBody(body);
  const result = await context.app.cancelMilestone(
    withIdempotencyKey(context.request, context.identity),
    projectId,
    milestoneId,
    command,
  );
  return writeResponse(result);
}

async function handlePrepareRelease(
  context: RouteContext,
): Promise<HttpResult> {
  readQueryParameters(context.url, []);
  const projectId = pathParameter(context.params, "projectId");
  const body = await readJsonObjectBody(context.request);
  const command = parsePrepareReleaseBody(body);
  const result = await context.app.prepareRelease(
    withIdempotencyKey(context.request, context.identity),
    projectId,
    command,
  );
  return writeResponse(result);
}

async function handlePublishRelease(
  context: RouteContext,
): Promise<HttpResult> {
  readQueryParameters(context.url, []);
  const projectId = pathParameter(context.params, "projectId");
  const releaseId = pathParameter(context.params, "releaseId");
  const body = await readJsonObjectBody(context.request);
  const command = parseReleaseStateBody(body);
  const result = await context.app.publishRelease(
    withIdempotencyKey(context.request, context.identity),
    projectId,
    releaseId,
    command,
  );
  return writeResponse(result);
}

async function handleDiscardRelease(
  context: RouteContext,
): Promise<HttpResult> {
  readQueryParameters(context.url, []);
  const projectId = pathParameter(context.params, "projectId");
  const releaseId = pathParameter(context.params, "releaseId");
  const body = await readJsonObjectBody(context.request);
  const command = parseReleaseStateBody(body);
  const result = await context.app.discardRelease(
    withIdempotencyKey(context.request, context.identity),
    projectId,
    releaseId,
    command,
  );
  return writeResponse(result);
}

async function handleGetCapabilities(
  context: RouteContext,
): Promise<HttpResult> {
  readQueryParameters(context.url, []);
  const result = await context.membership.capabilities(
    pathParameter(context.params, "projectId"),
    context.identity,
  );
  return { body: result };
}

async function handleRecordDecision(
  context: RouteContext,
): Promise<HttpResult> {
  readQueryParameters(context.url, []);
  const projectId = pathParameter(context.params, "projectId");
  const body = await readJsonObjectBody(context.request);
  const command = parseRecordDecisionBody(body);
  const result = await context.app.recordDecision(
    withIdempotencyKey(context.request, context.identity),
    projectId,
    command,
  );
  return writeResponse(result);
}

async function handleSupersedeDecision(
  context: RouteContext,
): Promise<HttpResult> {
  readQueryParameters(context.url, []);
  const projectId = pathParameter(context.params, "projectId");
  const decisionId = pathParameter(context.params, "decisionId");
  const body = await readJsonObjectBody(context.request);
  const command = parseSupersedeDecisionBody(body);
  const result = await context.app.supersedeDecision(
    withIdempotencyKey(context.request, context.identity),
    projectId,
    decisionId,
    command,
  );
  return writeResponse(result);
}

const EXCHANGE_WINDOW_MS = 60_000;
const EXCHANGE_MAX_ATTEMPTS = 5;
const exchangeAttempts = new Map<string, number[]>();

function allowExchangeAttempt(
  request: IncomingMessage,
  nowMs: number,
): boolean {
  if (exchangeAttempts.size > 1_024) {
    const cutoff = nowMs - EXCHANGE_WINDOW_MS;
    for (const [peer, attempts] of exchangeAttempts) {
      if (attempts.every((at) => at <= cutoff)) {
        exchangeAttempts.delete(peer);
      }
    }
  }
  const peer = request.socket.remoteAddress ?? "unknown";
  const cutoff = nowMs - EXCHANGE_WINDOW_MS;
  const recent = (exchangeAttempts.get(peer) ?? []).filter((at) => at > cutoff);
  if (recent.length >= EXCHANGE_MAX_ATTEMPTS) {
    exchangeAttempts.set(peer, recent);
    return false;
  }
  recent.push(nowMs);
  exchangeAttempts.set(peer, recent);
  return true;
}

function sameOriginRequest(request: IncomingMessage): boolean {
  const origin = request.headers.origin;
  if (origin === undefined) {
    return true;
  }
  if (typeof origin !== "string") {
    return false;
  }
  try {
    const parsed = new URL(origin);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.host.toLowerCase() === request.headers.host?.toLowerCase()
    );
  } catch {
    return false;
  }
}

export function readConsoleSessionCookie(request: IncomingMessage): string | null {
  const header = request.headers.cookie;
  const raw = Array.isArray(header) ? header.join("; ") : header;
  if (typeof raw !== "string") {
    return null;
  }
  for (const part of raw.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) {
      continue;
    }
    if (part.slice(0, separator).trim() !== CONSOLE_SESSION_COOKIE_NAME) {
      continue;
    }
    const value = part.slice(separator + 1).trim();
    return CONSOLE_SESSION_TOKEN_PATTERN.test(value) ? value : null;
  }
  return null;
}

export function consoleSessionCookie(
  token: string,
  maxAgeSeconds: number,
  secure: boolean,
): string {
  const parts = [
    `${CONSOLE_SESSION_COOKIE_NAME}=${token}`,
    "HttpOnly",
    "SameSite=Strict",
    "Path=/",
    `Max-Age=${String(Math.max(0, Math.floor(maxAgeSeconds)))}`,
  ];
  if (secure) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

function clearSessionCookie(secure: boolean): string {
  const parts = [
    `${CONSOLE_SESSION_COOKIE_NAME}=`,
    "HttpOnly",
    "SameSite=Strict",
    "Path=/",
    "Max-Age=0",
  ];
  if (secure) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

function isSafeMethod(method: string | undefined): boolean {
  return method === "GET" || method === "HEAD";
}

function enforceCookieCsrf(
  request: IncomingMessage,
  credential: "bearer" | "cookie",
): void {
  if (credential !== "cookie" || isSafeMethod(request.method)) {
    return;
  }
  if (!sameOriginRequest(request)) {
    throw unauthenticated();
  }
  if (request.headers["x-pm-console"] !== "1") {
    throw unauthenticated();
  }
}

function requireConsoleStorage(context: {
  readonly consoleSessions: ConsoleAccessStorage | null;
}): ConsoleAccessStorage {
  const storage = context.consoleSessions;
  if (storage === null) {
    throw routeNotFound();
  }
  return storage;
}

function requireIdentityStorage(context: {
  readonly identityStorage: IdentityStorage | null;
}): IdentityStorage {
  const storage = context.identityStorage;
  if (storage === null) {
    throw routeNotFound();
  }
  return storage;
}

function requireTenantAdmin(context: {
  readonly tenantAccess: TenantAccess | null;
  readonly identity: PmRequestContext;
}): void {
  const tenantAccess = context.tenantAccess;
  if (tenantAccess === null) {
    throw routeNotFound();
  }
  tenantAccess.requireAdmin(context.identity.actor);
}

function identitySessionResult(
  session: {
    readonly sessionId: string;
    readonly sessionToken: string;
    readonly expiresAt: string;
    readonly principal: {
      readonly kind: Principal["kind"];
      readonly displayName: string;
    };
    readonly projects: readonly ConsoleSessionProject[];
  },
  rememberDevice: boolean,
  policy: ConsoleSessionPolicy,
): HttpResult {
  const ttlSeconds = rememberDevice
    ? policy.rememberTtlSeconds
    : policy.sessionTtlSeconds;
  return {
    body: {
      sessionId: session.sessionId,
      sessionToken: session.sessionToken,
      expiresAt: session.expiresAt,
      principal: session.principal,
      projects: session.projects,
    },
    headers: {
      "set-cookie": consoleSessionCookie(
        session.sessionToken,
        ttlSeconds,
        policy.cookieSecure,
      ),
    },
  };
}

async function handleCreateConsolePairing(
  context: RouteContext,
): Promise<HttpResult> {
  const consoleSessions = requireConsoleStorage(context);
  readQueryParameters(context.url, []);
  const body = await readJsonObjectBody(context.request);
  const command = parseCreateConsolePairingBody(body);
  const result = await consoleSessions.issuePairing({
    principal: context.identity.actor,
    clientId: context.identity.clientId,
    label: command.label,
    ttlSeconds: command.ttlSeconds ?? CONSOLE_PAIRING_TTL_DEFAULT_SECONDS,
    now: context.now(),
  });
  const host = context.request.headers.host ?? "";
  if (host.length === 0) {
    throw invalidRequest("The Host header is required.");
  }
  const displayCode = formatPairingCode(result.code);
  // Scheme comes from server-side facts (TLS socket or a request matching the
  // remote human-console allowlist), never from client headers.
  const scheme = consoleUrlScheme(context.request, context.remoteConsole);
  return {
    body: {
      pairingId: result.pairingId,
      code: displayCode,
      expiresAt: result.expiresAt,
      consoleUrl: `${scheme}://${host}/#/welcome?pair=${displayCode}`,
    },
  };
}

async function handleExchangeConsolePairing(
  context: AnonymousRouteContext,
): Promise<HttpResult> {
  if (!isLoopbackRequest(context.request)) {
    throw unauthenticated();
  }
  assertJsonContentType(context.request);
  if (!sameOriginRequest(context.request)) {
    throw unauthenticated();
  }
  if (!context.allowExchange(context.request, context.now().getTime())) {
    throw rateLimited();
  }
  const body = await readJsonObjectBody(context.request);
  const command = parseConsolePairingExchangeBody(body);
  const policy = context.consoleSessionPolicy;
  const result = await context.consoleSessions.exchange({
    code: command.code,
    now: context.now(),
    rememberDevice: command.rememberDevice,
    sessionTtlSeconds: policy.sessionTtlSeconds,
    sessionRememberTtlSeconds: policy.rememberTtlSeconds,
    absoluteMaxSeconds: policy.absoluteMaxSeconds,
  });
  if (result === null) {
    throw unauthenticated();
  }
  const ttlSeconds = command.rememberDevice
    ? policy.rememberTtlSeconds
    : policy.sessionTtlSeconds;
  return {
    body: result,
    headers: {
      "set-cookie": consoleSessionCookie(
        result.sessionToken,
        ttlSeconds,
        policy.cookieSecure,
      ),
    },
  };
}

async function handleCreateConsoleSession(
  context: RouteContext,
): Promise<HttpResult> {
  const consoleSessions = requireConsoleStorage(context);
  readQueryParameters(context.url, []);
  if (context.credential !== "bearer") {
    throw unauthenticated();
  }
  const body = await readJsonObjectBody(context.request);
  const command = parseCreateConsoleSessionBody(body);
  const policy = context.consoleSessionPolicy;
  const principal = context.identity.actor;
  const issued = await consoleSessions.issueSession({
    principal,
    clientId: context.identity.clientId,
    rememberDevice: command.rememberDevice,
    now: context.now(),
    sessionTtlSeconds: policy.sessionTtlSeconds,
    sessionRememberTtlSeconds: policy.rememberTtlSeconds,
    absoluteMaxSeconds: policy.absoluteMaxSeconds,
  });
  const projects = await consoleSessions.listVisibleProjects({
    id: principal.id,
    tenantId: principal.tenantId,
  });
  const ttlSeconds = command.rememberDevice
    ? policy.rememberTtlSeconds
    : policy.sessionTtlSeconds;
  return {
    body: {
      sessionId: issued.sessionId,
      sessionToken: issued.sessionToken,
      expiresAt: issued.expiresAt,
      principal: { kind: principal.kind, displayName: principal.displayName },
      projects,
    },
    headers: {
      "set-cookie": consoleSessionCookie(
        issued.sessionToken,
        ttlSeconds,
        policy.cookieSecure,
      ),
    },
  };
}

async function handleLogoutConsoleSession(
  context: RouteContext,
): Promise<HttpResult> {
  const consoleSessions = requireConsoleStorage(context);
  readQueryParameters(context.url, []);
  const session = context.consoleSession;
  const now = context.now();
  let revokedAt: string | null = null;
  if (session !== null) {
    const result = await consoleSessions.revokeSession({
      sessionId: session.id,
      principalId: context.identity.actor.id,
      now,
    });
    revokedAt = result?.revokedAt ?? null;
    if (context.identityStorage !== null) {
      await context.identityStorage.appendAudit({
        tenantId: context.identityTenantId,
        action: "session.revoked",
        actor: {
          id: context.identity.actor.id,
          kind: context.identity.actor.kind,
          displayName: context.identity.actor.displayName,
        },
        targetPrincipalId: context.identity.actor.id,
        details: { sessionId: session.id },
        now,
      });
    }
  }
  return {
    body: {
      sessionId: session === null ? null : session.id,
      revokedAt,
    },
    headers: {
      "set-cookie": clearSessionCookie(
        context.consoleSessionPolicy.cookieSecure,
      ),
    },
  };
}

async function handleLogin(
  context: AnonymousRouteContext,
): Promise<HttpResult> {
  // Account login is loopback-only unless the request matches an explicit
  // remote human-console origin (local service). The same lockout, rate-limit and
  // tenant-audit path runs in both cases; pairing and invitation exchange stay
  // loopback-only below.
  if (
    !isLoopbackRequest(context.request) &&
    !context.remoteConsole.allowsRequest(context.request)
  ) {
    throw unauthenticated();
  }
  assertJsonContentType(context.request);
  if (!sameOriginRequest(context.request)) {
    throw unauthenticated();
  }
  const now = context.now();
  if (!context.allowExchange(context.request, now.getTime())) {
    throw rateLimited();
  }
  const identityStorage = context.identityStorage;
  if (identityStorage === null) {
    throw routeNotFound();
  }
  const body = await readJsonObjectBody(context.request);
  const command = parseLoginBody(body);
  const policy = context.consoleSessionPolicy;
  const result = await identityStorage.login({
    tenantId: context.identityTenantId,
    loginName: command.loginName,
    password: command.password,
    clientId: "console-login",
    rememberDevice: command.rememberDevice,
    now,
    session: {
      sessionTtlSeconds: policy.sessionTtlSeconds,
      rememberTtlSeconds: policy.rememberTtlSeconds,
      absoluteMaxSeconds: policy.absoluteMaxSeconds,
    },
  });
  if (result.status !== "ok" || result.session === undefined) {
    throw unauthenticated();
  }
  return identitySessionResult(result.session, command.rememberDevice, policy);
}

async function handleExchangeInvitation(
  context: AnonymousRouteContext,
): Promise<HttpResult> {
  if (!isLoopbackRequest(context.request)) {
    throw unauthenticated();
  }
  assertJsonContentType(context.request);
  if (!sameOriginRequest(context.request)) {
    throw unauthenticated();
  }
  const now = context.now();
  if (!context.allowExchange(context.request, now.getTime())) {
    throw rateLimited();
  }
  const identityStorage = context.identityStorage;
  if (identityStorage === null) {
    throw routeNotFound();
  }
  const body = await readJsonObjectBody(context.request);
  const command = parseInvitationExchangeBody(body);
  const policy = context.consoleSessionPolicy;
  const result = await identityStorage.exchangeInvitation({
    tenantId: context.identityTenantId,
    code: command.code,
    password: command.password,
    clientId: "invitation-exchange",
    rememberDevice: command.rememberDevice,
    now,
    session: {
      sessionTtlSeconds: policy.sessionTtlSeconds,
      rememberTtlSeconds: policy.rememberTtlSeconds,
      absoluteMaxSeconds: policy.absoluteMaxSeconds,
    },
  });
  if (result === null) {
    throw unauthenticated();
  }
  return identitySessionResult(result, command.rememberDevice, policy);
}

async function handleCreatePrincipal(context: RouteContext): Promise<HttpResult> {
  requireTenantAdmin(context);
  const identityStorage = requireIdentityStorage(context);
  readQueryParameters(context.url, []);
  const body = await readJsonObjectBody(context.request);
  const command = parseCreatePrincipalBody(body);
  const record = await identityStorage.createPrincipal({
    tenantId: context.identityTenantId,
    displayName: command.displayName,
    loginName: command.loginName,
    actor: context.identity.actor,
    now: context.now(),
  });
  return { body: record };
}

async function handleListPrincipals(context: RouteContext): Promise<HttpResult> {
  requireTenantAdmin(context);
  const identityStorage = requireIdentityStorage(context);
  const query = readQueryParameters(context.url, ["limit", "cursor"]);
  const limit = readListLimit(query["limit"]);
  const cursor = readListCursor(query["cursor"]) ?? null;
  return {
    body: await identityStorage.listPrincipals({
      tenantId: context.identityTenantId,
      limit,
      cursor,
    }),
  };
}

function requireAgentCredentials(
  context: RouteContext,
): AgentCredentialStorage {
  if (context.agentCredentials === null) {
    throw routeNotFound();
  }
  return context.agentCredentials;
}

async function handleCreateAgent(context: RouteContext): Promise<HttpResult> {
  const agentCredentials = requireAgentCredentials(context);
  readQueryParameters(context.url, []);
  const body = await readJsonObjectBody(context.request);
  const command = parseCreateAgentBody(body);
  if (context.agentGovernance !== null) {
    const result = await context.agentGovernance.requestAgentCreation({
      tenantId: context.identity.actor.tenantId,
      actor: context.identity.actor,
      displayName: command.displayName,
      now: context.now(),
    });
    return {
      body:
        result.kind === "agent"
          ? result.agent
          : { pendingApplication: result.application },
    };
  }
  const record = await agentCredentials.createAgent({
    tenantId: context.identity.actor.tenantId,
    actor: context.identity.actor,
    displayName: command.displayName,
    now: context.now(),
  });
  return { body: record };
}

async function handleListAgents(context: RouteContext): Promise<HttpResult> {
  const agentCredentials = requireAgentCredentials(context);
  const query = readQueryParameters(context.url, ["scope"]);
  const scope = query["scope"];
  if (scope !== undefined && scope !== "tenant") {
    throw invalidRequest("scope must be tenant.", "scope");
  }
  if (scope === "tenant") {
    if (context.tenantAccess === null) {
      throw routeNotFound();
    }
    context.tenantAccess.requireAdmin(context.identity.actor);
    const agents = await agentCredentials.listTenantAgents({
      tenantId: context.identity.actor.tenantId,
      actor: context.identity.actor,
      now: context.now(),
    });
    return { body: { agents } };
  }
  const agents = await agentCredentials.listAgents({
    tenantId: context.identity.actor.tenantId,
    actor: context.identity.actor,
    now: context.now(),
  });
  return { body: { agents } };
}

async function handleListAgentCredentials(
  context: RouteContext,
): Promise<HttpResult> {
  const agentCredentials = requireAgentCredentials(context);
  readQueryParameters(context.url, []);
  const agentId = pathParameter(context.params, "agentId");
  const agents = await agentCredentials.listAgents({
    tenantId: context.identity.actor.tenantId,
    actor: context.identity.actor,
    now: context.now(),
  });
  const agent = agents.find((entry) => entry.agentId === agentId);
  if (agent === undefined) {
    throw routeNotFound();
  }
  return { body: { agentId: agent.agentId, credentials: agent.credentials } };
}

async function handleIssueAgentCredential(
  context: RouteContext,
): Promise<HttpResult> {
  const agentCredentials = requireAgentCredentials(context);
  readQueryParameters(context.url, []);
  const body = await readJsonObjectBody(context.request);
  const command = parseIssueAgentCredentialBody(body);
  const result = await agentCredentials.issue({
    tenantId: context.identity.actor.tenantId,
    actor: context.identity.actor,
    agentId: pathParameter(context.params, "agentId"),
    now: context.now(),
    ttlSeconds: command.ttlSeconds ?? AGENT_CREDENTIAL_DEFAULT_TTL_SECONDS,
  });
  return {
    body: {
      agentId: result.agentId,
      credentialId: result.credentialId,
      token: result.token,
      expiresAt: result.expiresAt,
      rotated: result.rotated,
    },
  };
}

async function handleRevokeAgentCredential(
  context: RouteContext,
): Promise<HttpResult> {
  const agentCredentials = requireAgentCredentials(context);
  readQueryParameters(context.url, []);
  const body = await readJsonObjectBody(context.request);
  parseEmptyBody(body);
  const result = await agentCredentials.revoke({
    tenantId: context.identity.actor.tenantId,
    actor: context.identity.actor,
    agentId: pathParameter(context.params, "agentId"),
    credentialId: pathParameter(context.params, "credentialId"),
    now: context.now(),
    allowAnyOwner: context.tenantAccess?.isAdmin(context.identity.actor) === true,
  });
  return { body: result };
}

function requireUserCredentials(
  context: RouteContext,
): UserCredentialStorage {
  if (context.userCredentials === null) {
    throw routeNotFound();
  }
  return context.userCredentials;
}

function requireAgentGovernance(
  context: RouteContext,
): AgentGovernanceStorage {
  if (context.agentGovernance === null) {
    throw routeNotFound();
  }
  return context.agentGovernance;
}

async function handleListUserCredentials(
  context: RouteContext,
): Promise<HttpResult> {
  const userCredentials = requireUserCredentials(context);
  readQueryParameters(context.url, []);
  const credentials = await userCredentials.list({
    tenantId: context.identity.actor.tenantId,
    actor: context.identity.actor,
    now: context.now(),
  });
  return { body: { credentials } };
}

async function handleIssueUserCredential(
  context: RouteContext,
): Promise<HttpResult> {
  const userCredentials = requireUserCredentials(context);
  readQueryParameters(context.url, []);
  const body = await readJsonObjectBody(context.request);
  const command = parseIssueUserCredentialBody(body);
  const result = await userCredentials.issue({
    tenantId: context.identity.actor.tenantId,
    actor: context.identity.actor,
    label: command.label,
    ttlSeconds: command.ttlSeconds ?? USER_CREDENTIAL_DEFAULT_TTL_SECONDS,
    now: context.now(),
  });
  return { body: result };
}

async function handleRotateUserCredential(
  context: RouteContext,
): Promise<HttpResult> {
  const userCredentials = requireUserCredentials(context);
  readQueryParameters(context.url, []);
  const body = await readJsonObjectBody(context.request);
  const command = parseRotateUserCredentialBody(body);
  const result = await userCredentials.rotate({
    tenantId: context.identity.actor.tenantId,
    actor: context.identity.actor,
    credentialId: pathParameter(context.params, "credentialId"),
    ...(command.label === null ? {} : { label: command.label }),
    ttlSeconds: command.ttlSeconds ?? USER_CREDENTIAL_DEFAULT_TTL_SECONDS,
    now: context.now(),
  });
  return { body: result };
}

async function handleRevokeUserCredential(
  context: RouteContext,
): Promise<HttpResult> {
  const userCredentials = requireUserCredentials(context);
  readQueryParameters(context.url, []);
  const body = await readJsonObjectBody(context.request);
  parseEmptyBody(body);
  const result = await userCredentials.revoke({
    tenantId: context.identity.actor.tenantId,
    actor: context.identity.actor,
    credentialId: pathParameter(context.params, "credentialId"),
    now: context.now(),
    allowAnyOwner: context.tenantAccess?.isAdmin(context.identity.actor) === true,
  });
  return { body: result };
}

async function handleFreezeAgent(context: RouteContext): Promise<HttpResult> {
  return setAgentFrozen(context, true);
}

async function handleUnfreezeAgent(context: RouteContext): Promise<HttpResult> {
  return setAgentFrozen(context, false);
}

async function setAgentFrozen(
  context: RouteContext,
  frozen: boolean,
): Promise<HttpResult> {
  const governance = requireAgentGovernance(context);
  readQueryParameters(context.url, []);
  const body = await readJsonObjectBody(context.request);
  parseEmptyBody(body);
  const result = await governance.setAgentFrozen({
    tenantId: context.identity.actor.tenantId,
    actor: context.identity.actor,
    agentId: pathParameter(context.params, "agentId"),
    frozen,
    now: context.now(),
    allowAnyOwner: context.tenantAccess?.isAdmin(context.identity.actor) === true,
  });
  return { body: result };
}

async function handleGetAgentPolicy(
  context: RouteContext,
): Promise<HttpResult> {
  requireTenantAdmin(context);
  const governance = requireAgentGovernance(context);
  readQueryParameters(context.url, []);
  const registrationPolicy = await governance.getRegistrationPolicy({
    tenantId: context.identity.actor.tenantId,
  });
  return { body: { registrationPolicy } };
}

async function handleUpdateAgentPolicy(
  context: RouteContext,
): Promise<HttpResult> {
  requireTenantAdmin(context);
  const governance = requireAgentGovernance(context);
  readQueryParameters(context.url, []);
  const body = await readJsonObjectBody(context.request);
  const command = parseSetAgentPolicyBody(body);
  const registrationPolicy = await governance.setRegistrationPolicy({
    tenantId: context.identity.actor.tenantId,
    actor: context.identity.actor,
    policy: command.policy,
    now: context.now(),
  });
  return { body: { registrationPolicy } };
}

async function handleListAgentApplications(
  context: RouteContext,
): Promise<HttpResult> {
  const governance = requireAgentGovernance(context);
  const query = readQueryParameters(context.url, ["scope"]);
  const scopeValue = query["scope"];
  if (scopeValue !== undefined && scopeValue !== "self" && scopeValue !== "tenant") {
    throw invalidRequest("scope must be self or tenant.", "scope");
  }
  const scope = scopeValue === "tenant" ? "tenant" : "self";
  if (scope === "tenant") {
    requireTenantAdmin(context);
  }
  const applications = await governance.listApplications({
    tenantId: context.identity.actor.tenantId,
    actor: context.identity.actor,
    scope,
    now: context.now(),
  });
  return { body: { applications } };
}

async function handleApproveAgentApplication(
  context: RouteContext,
): Promise<HttpResult> {
  return decideAgentApplication(context, "approve");
}

async function handleRejectAgentApplication(
  context: RouteContext,
): Promise<HttpResult> {
  return decideAgentApplication(context, "reject");
}

async function decideAgentApplication(
  context: RouteContext,
  decision: "approve" | "reject",
): Promise<HttpResult> {
  requireTenantAdmin(context);
  const governance = requireAgentGovernance(context);
  readQueryParameters(context.url, []);
  const body = await readJsonObjectBody(context.request);
  parseEmptyBody(body);
  const result = await governance.decideApplication({
    tenantId: context.identity.actor.tenantId,
    actor: context.identity.actor,
    applicationId: pathParameter(context.params, "applicationId"),
    decision,
    now: context.now(),
  });
  return { body: result };
}

async function handleIssueInvitation(context: RouteContext): Promise<HttpResult> {
  requireTenantAdmin(context);
  const identityStorage = requireIdentityStorage(context);
  readQueryParameters(context.url, []);
  const body = await readJsonObjectBody(context.request);
  const command = parseIssueInvitationBody(body);
  const result = await identityStorage.issueInvitation({
    tenantId: context.identityTenantId,
    principalId: command.principalId,
    purpose: command.purpose,
    actor: context.identity.actor,
    now: context.now(),
    ttlSeconds: INVITATION_TTL_SECONDS,
  });
  if (result === null) {
    throw routeNotFound();
  }
  return {
    body: {
      invitationId: result.invitationId,
      code: formatPairingCode(result.code),
      expiresAt: result.expiresAt,
    },
  };
}

async function handleDisablePrincipal(context: RouteContext): Promise<HttpResult> {
  requireTenantAdmin(context);
  const identityStorage = requireIdentityStorage(context);
  readQueryParameters(context.url, []);
  const body = await readJsonObjectBody(context.request);
  parseEmptyBody(body);
  const result = await identityStorage.setDisabled({
    tenantId: context.identityTenantId,
    principalId: pathParameter(context.params, "principalId"),
    disabled: true,
    actor: context.identity.actor,
    now: context.now(),
  });
  if (result === null) {
    throw routeNotFound();
  }
  return {
    body: {
      principalId: result.principalId,
      disabledAt: result.disabledAt,
      revokedSessions: result.revokedSessions,
    },
  };
}

async function handleEnablePrincipal(context: RouteContext): Promise<HttpResult> {
  requireTenantAdmin(context);
  const identityStorage = requireIdentityStorage(context);
  readQueryParameters(context.url, []);
  const body = await readJsonObjectBody(context.request);
  parseEmptyBody(body);
  const now = context.now();
  const result = await identityStorage.setDisabled({
    tenantId: context.identityTenantId,
    principalId: pathParameter(context.params, "principalId"),
    disabled: false,
    actor: context.identity.actor,
    now,
  });
  if (result === null) {
    throw routeNotFound();
  }
  return {
    body: {
      principalId: result.principalId,
      enabledAt: now.toISOString(),
    },
  };
}

async function handleChangePassword(context: RouteContext): Promise<HttpResult> {
  const identityStorage = requireIdentityStorage(context);
  readQueryParameters(context.url, []);
  const body = await readJsonObjectBody(context.request);
  const command = parseChangePasswordBody(body);
  const result = await identityStorage.changePassword({
    tenantId: context.identityTenantId,
    principalId: context.identity.actor.id,
    currentPassword: command.currentPassword,
    newPassword: command.newPassword,
    currentSessionId: context.consoleSession?.id ?? null,
    actor: context.identity.actor,
    now: context.now(),
  });
  if (!result.changed) {
    throw unauthenticated();
  }
  return { body: result };
}

async function handleListConsoleSessions(
  context: RouteContext,
): Promise<HttpResult> {
  requireTenantAdmin(context);
  const consoleSessions = requireConsoleStorage(context);
  const query = readQueryParameters(context.url, [
    "principalId",
    "limit",
    "cursor",
  ]);
  const limit = readListLimit(query["limit"]);
  const cursor = readListCursor(query["cursor"]) ?? null;
  const principalId = query["principalId"] ?? null;
  return {
    body: await consoleSessions.listSessions({
      tenantId: context.identityTenantId,
      principalId: principalId === null || principalId.length === 0 ? null : principalId,
      limit,
      cursor,
    }),
  };
}

/* ------------------------------------------------------------------------- *
 * local access browser one-click agent authorization
 * ------------------------------------------------------------------------- */

/** Default device label when the CLI sends none: `pm-cli@<hostname>`. */
const AGENT_AUTHORIZATION_DEFAULT_LABEL_HOST = "host";

function requireAgentAuthorizations(
  context: RouteContext | AnonymousRouteContext,
): AgentAuthorizationStorage {
  const storage = context.agentAuthorizations;
  if (storage === null) {
    throw routeNotFound();
  }
  return storage;
}

/**
 * The human confirmation endpoints only accept a Console session cookie.
 * Owner tokens, `uat-` and `agt-` bearer credentials must not stand in for a
 * human click (browser authorization item 2).
 */
function requireConsoleHumanSession(context: RouteContext): void {
  if (context.credential !== "cookie") {
    throw unauthenticated();
  }
  if (context.identity.actor.kind !== "user") {
    throw unauthenticated();
  }
}

/**
 * Solo: a failed membership/ownership/freeze re-check and an invalid
 * request shape submitted to the confirming endpoints share one code, so the
 * endpoint never discloses another user's agents.
 */
const INVALID_AGENT_AUTHORIZATION_STORAGE_CODES: ReadonlySet<string> =
  new Set<string>(["INVALID_WRITE", "INVALID_READ"]);

async function runAgentAuthorizationStep<T>(
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof DomainError) {
      throw invalidAgentAuthorizationRequest();
    }
    if (
      error instanceof StorageError &&
      INVALID_AGENT_AUTHORIZATION_STORAGE_CODES.has(error.code)
    ) {
      throw invalidAgentAuthorizationRequest();
    }
    throw error;
  }
}

function agentAuthorizationCandidateProjection(
  candidate: AgentAuthorizationCandidate,
): Record<string, unknown> {
  return {
    id: candidate.id,
    displayName: candidate.displayName,
    projectRole: candidate.projectRole,
    effectiveRole: candidate.effectiveRole,
  };
}

function consoleProjectsForUser(
  context: RouteContext,
): Promise<readonly ConsoleSessionProject[]> {
  const consoleSessions = context.consoleSessions;
  if (consoleSessions === null) {
    throw routeNotFound();
  }
  return consoleSessions.listVisibleProjects({
    id: context.identity.actor.id,
    tenantId: context.identity.actor.tenantId,
  });
}

function agentAuthorizationCanManageMemberships(
  userRole: string | undefined,
): boolean {
  return userRole === "owner" || userRole === "maintainer";
}

async function handleAgentAuthorizationContext(
  context: RouteContext,
): Promise<HttpResult> {
  const storage = requireAgentAuthorizations(context);
  requireConsoleHumanSession(context);
  readQueryParameters(context.url, []);
  const body = await readJsonObjectBody(context.request);
  const command = parseAgentAuthorizationContextBody(body);
  const user = context.identity.actor;
  const serverUrl = `http://${context.request.headers.host ?? "127.0.0.1"}`;
  const sessionProjects = await consoleProjectsForUser(context);
  const described = await runAgentAuthorizationStep(() =>
    storage.describeContext({
      tenantId: user.tenantId,
      user,
      redirectUri: command.redirectUri,
      codeChallenge: command.codeChallenge,
      codeChallengeMethod: "S256",
      projectId: command.projectId,
      agentId: command.agentId,
      label: command.label,
      now: context.now(),
    }),
  );
  const selectedRole = sessionProjects.find(
    (project) => project.id === described.selectedProjectId,
  )?.role;
  return {
    body: {
      user: described.user,
      serverUrl,
      projects: described.projects.map((project) => ({
        id: project.id,
        name: project.name,
        role: project.role,
      })),
      selectedProjectId: described.selectedProjectId,
      candidates: described.candidates.map(agentAuthorizationCandidateProjection),
      selectedAgentId: described.selectedAgentId,
      canManageMemberships: agentAuthorizationCanManageMemberships(selectedRole),
      label: described.label,
    },
  };
}

async function handleIssueAgentAuthorization(
  context: RouteContext,
): Promise<HttpResult> {
  const storage = requireAgentAuthorizations(context);
  requireConsoleHumanSession(context);
  readQueryParameters(context.url, []);
  const body = await readJsonObjectBody(context.request);
  const command = parseAgentAuthorizationIssueBody(body);
  const issued = await runAgentAuthorizationStep(() =>
    storage.issueCode({
      tenantId: context.identity.actor.tenantId,
      user: context.identity.actor,
      redirectUri: command.redirectUri,
      codeChallenge: command.codeChallenge,
      codeChallengeMethod: "S256",
      projectId: command.projectId,
      agentId: command.agentId,
      label: command.label,
      now: context.now(),
    }),
  );
  return {
    body: {
      code: issued.code,
      redirectUri: issued.redirectUri,
      expiresIn: issued.expiresIn,
    },
  };
}

async function handleExchangeAgentAuthorization(
  context: AnonymousRouteContext,
): Promise<HttpResult> {
  const storage = requireAgentAuthorizations(context);
  // The only anonymous write path: loopback peer, JSON body, same-origin when
  // an Origin is present, and a per-peer budget. Remote deployments still only
  // allow the exchange from the server host itself (browser authorization item 4).
  if (!isLoopbackRequest(context.request)) {
    throw unauthenticated();
  }
  assertJsonContentType(context.request);
  if (!sameOriginRequest(context.request)) {
    throw unauthenticated();
  }
  if (!context.allowAgentAuthorization(context.request, context.now().getTime())) {
    throw rateLimited();
  }
  const body = await readJsonObjectBody(context.request);
  const command = parseAgentAuthorizationTokenBody(body);
  // The token endpoint is anonymous: the tenant is read from the stored code
  // row (Solo), never from a request field or a deployment default.
  const exchanged = await storage.exchange({
    code: command.code,
    codeVerifier: command.codeVerifier,
    redirectUri: command.redirectUri,
    label: `pm-cli@${AGENT_AUTHORIZATION_DEFAULT_LABEL_HOST}`,
    now: context.now(),
  });
  if (exchanged === null) {
    throw unauthenticated();
  }
  const serverUrl = `http://${context.request.headers.host ?? "127.0.0.1"}`;
  return {
    body: {
      tokenType: "Bearer",
      credential: exchanged.credential,
      expiresAt: exchanged.expiresAt,
      agentId: exchanged.agentId,
      projectId: exchanged.projectId,
      serverUrl,
      label: exchanged.label,
    },
  };
}

async function handleListTenantAuditEvents(
  context: RouteContext,
): Promise<HttpResult> {
  requireTenantAdmin(context);
  const identityStorage = requireIdentityStorage(context);
  const query = readQueryParameters(context.url, ["action", "limit", "cursor"]);
  const limit = readListLimit(query["limit"]);
  const cursor = readListCursor(query["cursor"]) ?? null;
  const action = query["action"];
  return {
    body: await identityStorage.listAuditEvents({
      tenantId: context.identityTenantId,
      action:
        action === undefined || action.length === 0
          ? null
          : (action as Parameters<IdentityStorage["listAuditEvents"]>[0]["action"]),
      limit,
      cursor,
    }),
  };
}

async function handleGetConsoleSession(
  context: RouteContext,
): Promise<HttpResult> {
  const consoleSessions = requireConsoleStorage(context);
  readQueryParameters(context.url, []);
  const principal = context.identity.actor;
  const projects = await consoleSessions.listVisibleProjects({
    id: principal.id,
    tenantId: principal.tenantId,
  });
  const session = context.consoleSession;
  return {
    body: {
      principal: {
        kind: principal.kind,
        displayName: principal.displayName,
      },
      session:
        session === null
          ? { kind: "token", expiresAt: null }
          : { kind: "console-session", expiresAt: session.expiresAt },
      projects,
    },
  };
}

async function handleRevokeConsoleSession(
  context: RouteContext,
): Promise<HttpResult> {
  const consoleSessions = requireConsoleStorage(context);
  readQueryParameters(context.url, []);
  const sessionId = pathParameter(context.params, "sessionId");
  const now = context.now();
  const admin = context.tenantAccess?.isAdmin(context.identity.actor) === true;
  const result = admin
    ? await consoleSessions.revokeSessionForTenant({
        sessionId,
        tenantId: context.identityTenantId,
        now,
      })
    : await consoleSessions.revokeSession({
        sessionId,
        principalId: context.identity.actor.id,
        now,
      });
  if (result === null) {
    throw routeNotFound();
  }
  if (context.identityStorage !== null) {
    await context.identityStorage.appendAudit({
      tenantId: context.identityTenantId,
      action: "session.revoked",
      actor: {
        id: context.identity.actor.id,
        kind: context.identity.actor.kind,
        displayName: context.identity.actor.displayName,
      },
      targetPrincipalId: admin ? null : context.identity.actor.id,
      details: { sessionId },
      now,
    });
  }
  return { body: result };
}

async function authenticate(
  authenticator: HttpAuthenticator,
  request: IncomingMessage,
): Promise<HttpAuthenticationResult> {
  let result: HttpAuthenticationResult | null;
  try {
    result = await authenticator.authenticate(request);
  } catch (error) {
    // Only an explicit HttpApiError(401) is a credential rejection. Any other
    // authenticator failure is an internal server error and must be sanitized
    // by the normal 500 mapping rather than disclosed as a 401/stack trace.
    if (error instanceof HttpApiError && error.status === 401) {
      throw unauthenticated();
    }
    throw new Error("Authentication failed.");
  }
  if (result === null || result === undefined) {
    throw unauthenticated();
  }
  return result;
}

function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  options: {
    readonly requestId: string;
    readonly revision?: number;
    readonly allow?: readonly string[];
    readonly headers?: Readonly<Record<string, string>>;
  },
): void {
  const headers: Record<string, string | number> = {
    "content-type": "application/json",
    "x-pm-api-version": API_VERSION,
    "x-request-id": options.requestId,
    "cache-control": "no-store",
  };
  if (options.headers !== undefined) {
    Object.assign(headers, options.headers);
  }
  if (options.revision !== undefined) {
    headers["etag"] = `"rev-${String(options.revision)}"`;
  }
  if (options.allow !== undefined) {
    headers["allow"] = options.allow.join(", ");
  }
  if (status === 413) {
    headers["connection"] = "close";
  }
  const payload = JSON.stringify(body);
  response.writeHead(status, headers);
  response.end(payload);
}

function sendError(
  response: ServerResponse,
  requestId: string,
  mapped: MappedHttpError,
): void {
  if (response.headersSent) {
    response.end();
    return;
  }
  sendJson(response, mapped.status, mapped.body, {
    requestId,
    ...(mapped.allow === undefined ? {} : { allow: mapped.allow }),
  });
}

interface ServerDependencies {
  readonly app: PmApplication;
  readonly membership: MembershipApplication;
  readonly audit: AuditApplication;
  readonly now: () => Date;
  readonly idGenerator: () => string;
  readonly authenticator: HttpAuthenticator;
  readonly consoleSessions: ConsoleAccessStorage | null;
  readonly agentCredentials: AgentCredentialStorage | null;
  readonly userCredentials: UserCredentialStorage | null;
  readonly agentGovernance: AgentGovernanceStorage | null;
  readonly agentAuthorizations: AgentAuthorizationStorage | null;
  readonly allowAgentAuthorization: (
    request: IncomingMessage,
    nowMs: number,
  ) => boolean;
  readonly consoleSessionPolicy: ConsoleSessionPolicy;
  readonly identityStorage: IdentityStorage | null;
  readonly identityTenantId: string;
  readonly tenantAccess: TenantAccess | null;
  readonly remoteConsole: RemoteConsoleAccess;
  readonly allowExchange: (request: IncomingMessage, nowMs: number) => boolean;
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  dependencies: ServerDependencies,
): Promise<void> {
  // Request/correlation IDs are always server-generated. They never come from
  // body fields or from a caller-supplied request hash.
  const requestId = randomUUID();
  const correlationId = randomUUID();
  let authenticatedIdentity: PmRequestContext | null = null;
  let denialProjectId: string | null = null;
  let denialPath: string | null = null;
  try {
    const url = new URL(request.url ?? "/", "http://pm-platform.invalid");
    denialPath = url.pathname;
    const resolution = resolveRoute(request.method ?? "GET", url.pathname);
    if (resolution.kind === "not_found") {
      throw routeNotFound();
    }
    if (resolution.kind === "anonymous") {
      // Pairing/login/invitation exchange need the Console storage; the agent
      // authorization token exchange deliberately does not (it must remain
      // available on a deployment without Console sessions, as long as the
      // codes table is configured).
      const isAgentAuthorizationToken =
        resolution.handler === handleExchangeAgentAuthorization;
      const consoleSessions = dependencies.consoleSessions;
      if (consoleSessions === null && !isAgentAuthorizationToken) {
        throw routeNotFound();
      }
      const result = await resolution.handler({
        request,
        url,
        params: resolution.params,
        now: dependencies.now,
        consoleSessions: consoleSessions as ConsoleAccessStorage,
        consoleSessionPolicy: dependencies.consoleSessionPolicy,
        identityStorage: dependencies.identityStorage,
        identityTenantId: dependencies.identityTenantId,
        remoteConsole: dependencies.remoteConsole,
        allowExchange: dependencies.allowExchange,
        agentAuthorizations: dependencies.agentAuthorizations,
        allowAgentAuthorization: dependencies.allowAgentAuthorization,
      });
      sendJson(response, 200, result.body, {
        requestId,
        ...(result.headers === undefined ? {} : { headers: result.headers }),
      });
      return;
    }
    if (resolution.kind === "method") {
      throw methodNotAllowed(resolution.allowed);
    }
    const authentication = await authenticate(dependencies.authenticator, request);
    const credential = authentication.credential ?? "bearer";
    enforceCookieCsrf(request, credential);
    const identity: PmRequestContext = {
      actor: authentication.actor,
      clientId: authentication.clientId,
      requestId,
      correlationId,
      ...(authentication.onBehalfOf === undefined
        ? {}
        : { onBehalfOf: authentication.onBehalfOf }),
    };
    authenticatedIdentity = identity;
    denialProjectId =
      typeof resolution.params["projectId"] === "string"
        ? resolution.params["projectId"]
        : null;
    const result = await resolution.handler({
      app: dependencies.app,
      membership: dependencies.membership,
      audit: dependencies.audit,
      now: dependencies.now,
      idGenerator: dependencies.idGenerator,
      request,
      url,
      params: resolution.params,
      identity,
      credential,
      consoleSessions: dependencies.consoleSessions,
      agentCredentials: dependencies.agentCredentials,
      userCredentials: dependencies.userCredentials,
      agentGovernance: dependencies.agentGovernance,
      agentAuthorizations: dependencies.agentAuthorizations,
      consoleSessionPolicy: dependencies.consoleSessionPolicy,
      identityStorage: dependencies.identityStorage,
      identityTenantId: dependencies.identityTenantId,
      tenantAccess: dependencies.tenantAccess,
      remoteConsole: dependencies.remoteConsole,
      consoleSession: authentication.consoleSession ?? null,
    });
    sendJson(response, 200, result.body, {
      requestId,
      ...(result.revision === undefined ? {} : { revision: result.revision }),
      ...(result.headers === undefined ? {} : { headers: result.headers }),
    });
  } catch (error) {
    if (
      authenticatedIdentity !== null &&
      authenticatedIdentity.actor.kind === "agent" &&
      dependencies.agentCredentials !== null &&
      error instanceof DomainError &&
      error.code === "AUTHORIZATION_DENIED"
    ) {
      // Cross-project or project-less denials cannot live in audit_events;
      // record them at the tenant level without masking the original error.
      try {
        await dependencies.agentCredentials.recordAuthorizationDenied({
          tenantId: authenticatedIdentity.actor.tenantId,
          actor: authenticatedIdentity.actor,
          onBehalfOf: authenticatedIdentity.onBehalfOf ?? null,
          projectId: denialProjectId,
          requestedAction:
            denialPath === null
              ? null
              : `${request.method ?? "GET"} ${denialPath}`,
          now: dependencies.now(),
        });
      } catch {
        // Best effort: the caller still receives the authorization denial.
      }
    }
    sendError(response, requestId, mapHttpError(error, requestId));
  }
}

/**
 * Creates (but does not listen on) the PM HTTP server. Tests and hosts decide
 * the bind address and lifecycle.
 */
export function createPmHttpServer(options: PmHttpServerOptions): Server {
  const now = options.clock ?? (() => new Date());
  const idGenerator = options.idGenerator ?? (() => randomUUID());
  const app = new PmApplication({
    storage: options.storage,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.idGenerator === undefined
      ? {}
      : { idGenerator: options.idGenerator }),
  });
  const membership = new MembershipApplication({
    storage:
      options.membershipStorage ??
      (options.storage as unknown as MembershipStorage),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.idGenerator === undefined
      ? {}
      : { idGenerator: options.idGenerator }),
  });
  const audit = new AuditApplication(
    options.auditStorage ?? (options.storage as unknown as AuditDetailStorage),
  );
  const dependencies: ServerDependencies = {
    app,
    membership,
    audit,
    now,
    idGenerator,
    authenticator: options.authenticator,
    consoleSessions: options.consoleSessions ?? null,
    agentCredentials: options.agentCredentials ?? null,
    userCredentials: options.userCredentials ?? null,
    agentGovernance: options.agentGovernance ?? null,
    agentAuthorizations: options.agentAuthorizations ?? null,
    allowAgentAuthorization:
      options.agentAuthorizationLimiter ?? allowAgentAuthorizationTokenAttempt,
    consoleSessionPolicy:
      options.consoleSessionPolicy ?? DEFAULT_CONSOLE_SESSION_POLICY,
    identityStorage: options.identity ?? null,
    identityTenantId: options.identityTenantId ?? "local",
    tenantAccess: options.tenantAccess ?? null,
    remoteConsole: options.remoteConsole ?? DISABLED_REMOTE_CONSOLE,
    allowExchange: options.consoleExchangeLimiter ?? allowExchangeAttempt,
  };
  return createServer((request, response) => {
    void handleRequest(request, response, dependencies);
  });
}



