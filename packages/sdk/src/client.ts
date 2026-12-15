/**
 * `@pm-platform/sdk` HTTP client.
 *
 * Browser-safe: no `node:*`, DOM, Server or Storage imports; the transport is an
 * injected fetch-shaped function and all Core imports are type-only. The client
 * performs no retries, caching, revision bookkeeping or domain validation: it
 * serializes the caller's command and returns the parsed server JSON.
 */
import type { EntityId } from "@pm-platform/core";
import { invalidJsonResponse, parseErrorResponse } from "./errors.js";
import type {
  ApiAgentApplicationDecision,
  ApiAgentApplicationList,
  ApiAgentCredentialIssue,
  ApiAgentCredentialList,
  ApiAgentCredentialRevoke,
  ApiAgentFrozenState,
  ApiAgentList,
  ApiAgentPolicy,
  ApiAuditEventDetailsList,
  ApiAuditEventList,
  ApiBootstrapResult,
  ApiBrief,
  ApiBriefEntryList,
  ApiChangePassword,
  ApiConsolePairing,
  ApiConsoleSession,
  ApiConsoleSessionExchange,
  ApiConsoleSessionList,
  ApiConsoleSessionLogout,
  ApiConsoleSessionRevoke,
  ApiDecision,
  ApiInvitation,
  ApiPrincipal,
  ApiPrincipalDisable,
  ApiPrincipalEnable,
  ApiPrincipalList,
  ApiTenantAuditEventList,
  ApiUserCredentialIssue,
  ApiUserCredentialList,
  ApiUserCredentialRevoke,
  ApiEntityHistoryList,
  ApiEntityList,
  ApiEntityRecord,
  ApiEntityType,
  ApiItem,
  ApiMembershipList,
  ApiMembershipMutationResult,
  ApiMilestone,
  ApiProjectCapabilities,
  ApiProjectSnapshot,
  ApiRelease,
  ApiWriteResult,
  AppendBriefEntryInput,
  AuditDetailQuery,
  BlockItemInput,
  BootstrapProjectRequest,
  CaptureBriefInput,
  ChangeMembershipRoleInput,
  ChangePasswordInput,
  CreateAgentInput,
  CreateAgentResult,
  CreateConsolePairingInput,
  CreateConsoleSessionInput,
  CreateItemInput,
  CreateMilestoneInput,
  CreatePrincipalInput,
  EntityListQuery,
  ExchangeConsolePairingInput,
  ExchangeInvitationInput,
  GrantMembershipInput,
  IssueAgentCredentialInput,
  IssueInvitationInput,
  IssueUserCredentialInput,
  LinkBriefInput,
  ListAgentApplicationsQuery,
  ListAgentsQuery,
  ListConsoleSessionsQuery,
  ListQuery,
  ListTenantAuditEventsQuery,
  LoginInput,
  MutationOptions,
  PrepareReleaseInput,
  RecordDecisionInput,
  RotateUserCredentialInput,
  TransitionBriefInput,
  TransitionItemInput,
  UpdateBriefInput,
  UpdateItemInput,
  UpdateMilestoneInput,
  UpdateProjectInput,
} from "./types.js";

/** Minimal structural response headers; matches the browser/Node `Headers` API. */
export interface HeadersLike {
  get(name: string): string | null;
}

export type SdkCredentials = "omit" | "same-origin" | "include";

/**
 * Minimal request shape handed to an injected transport.
 *
 * `redirect` is always the literal `"error"`: transports MUST NOT follow
 * redirects automatically, because doing so could forward `Authorization`,
 * write bodies or `Idempotency-Key` to another origin. An injected fetch must
 * honor this field (or fail closed). If a custom transport ever follows a
 * redirect itself, it must not forward the token, body or idempotency key
 * across origins.
 */
export interface SdkRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly credentials?: SdkCredentials;
  readonly redirect: "error";
}

/** Minimal response shape an injected transport must return. */
export interface SdkResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: HeadersLike;
  text(): Promise<string>;
}

export type SdkFetch = (request: SdkRequest) => Promise<SdkResponse>;

/** Bearer token source. Called on every request; may be async. */
export type TokenProvider = () =>
  | string
  | null
  | undefined
  | Promise<string | null | undefined>;

export interface PmClientOptions {
  readonly baseUrl: string;
  readonly tokenProvider?: TokenProvider;
  readonly fetchImpl?: SdkFetch;
  readonly credentials?: SdkCredentials;
}

/**
 * Flat, resource-shaped client. Every method is a single HTTP call; callers pass
 * `expectedRevision` explicitly on ordinary writes and never receive an
 * auto-advanced revision.
 */
export interface PmClient {
  bootstrapProject(input: BootstrapProjectRequest): Promise<ApiBootstrapResult>;
  getProject(projectId: EntityId): Promise<ApiProjectSnapshot>;
  updateProject(
    projectId: EntityId,
    input: UpdateProjectInput & MutationOptions,
  ): Promise<ApiWriteResult>;
  /** The caller's own role and allowed actions; never other members. */
  getCapabilities(projectId: EntityId): Promise<ApiProjectCapabilities>;

  listMemberships(
    projectId: EntityId,
    query?: ListQuery,
  ): Promise<ApiMembershipList>;
  grantMembership(
    projectId: EntityId,
    input: GrantMembershipInput & MutationOptions,
  ): Promise<ApiMembershipMutationResult>;
  changeMembershipRole(
    projectId: EntityId,
    membershipId: EntityId,
    input: ChangeMembershipRoleInput & MutationOptions,
  ): Promise<ApiMembershipMutationResult>;
  revokeMembership(
    projectId: EntityId,
    membershipId: EntityId,
    input: MutationOptions,
  ): Promise<ApiMembershipMutationResult>;

  captureBrief(
    projectId: EntityId,
    input: CaptureBriefInput & MutationOptions,
  ): Promise<ApiWriteResult>;
  getBrief(
    projectId: EntityId,
    briefId: EntityId,
  ): Promise<ApiEntityRecord<ApiBrief>>;
  listBriefs(
    projectId: EntityId,
    query?: EntityListQuery,
  ): Promise<ApiEntityList<ApiBrief>>;
  updateBrief(
    projectId: EntityId,
    briefId: EntityId,
    input: UpdateBriefInput & MutationOptions,
  ): Promise<ApiWriteResult>;
  linkBrief(
    projectId: EntityId,
    briefId: EntityId,
    input: LinkBriefInput & MutationOptions,
  ): Promise<ApiWriteResult>;
  transitionBrief(
    projectId: EntityId,
    briefId: EntityId,
    input: TransitionBriefInput & MutationOptions,
  ): Promise<ApiWriteResult>;
  /** Appends one immutable timeline entry (statement or discussion). */
  appendBriefEntry(
    projectId: EntityId,
    briefId: EntityId,
    input: AppendBriefEntryInput & MutationOptions,
  ): Promise<ApiWriteResult>;
  /** Reads the append-only timeline; the statement is the first entry. */
  listBriefEntries(
    projectId: EntityId,
    briefId: EntityId,
    query?: ListQuery,
  ): Promise<ApiBriefEntryList>;
  /** Member-visible status/field history of one entity. */
  listEntityHistory(
    projectId: EntityId,
    entityType: ApiEntityType,
    entityId: EntityId,
    query?: ListQuery,
  ): Promise<ApiEntityHistoryList>;

  createItem(
    projectId: EntityId,
    input: CreateItemInput & MutationOptions,
  ): Promise<ApiWriteResult>;
  getItem(
    projectId: EntityId,
    itemId: EntityId,
  ): Promise<ApiEntityRecord<ApiItem>>;
  listItems(
    projectId: EntityId,
    query?: EntityListQuery,
  ): Promise<ApiEntityList<ApiItem>>;
  updateItem(
    projectId: EntityId,
    itemId: EntityId,
    input: UpdateItemInput & MutationOptions,
  ): Promise<ApiWriteResult>;
  transitionItem(
    projectId: EntityId,
    itemId: EntityId,
    input: TransitionItemInput & MutationOptions,
  ): Promise<ApiWriteResult>;
  blockItem(
    projectId: EntityId,
    itemId: EntityId,
    input: BlockItemInput & MutationOptions,
  ): Promise<ApiWriteResult>;

  createMilestone(
    projectId: EntityId,
    input: CreateMilestoneInput & MutationOptions,
  ): Promise<ApiWriteResult>;
  getMilestone(
    projectId: EntityId,
    milestoneId: EntityId,
  ): Promise<ApiEntityRecord<ApiMilestone>>;
  listMilestones(
    projectId: EntityId,
    query?: EntityListQuery,
  ): Promise<ApiEntityList<ApiMilestone>>;
  updateMilestone(
    projectId: EntityId,
    milestoneId: EntityId,
    input: UpdateMilestoneInput & MutationOptions,
  ): Promise<ApiWriteResult>;
  cancelMilestone(
    projectId: EntityId,
    milestoneId: EntityId,
    input: MutationOptions,
  ): Promise<ApiWriteResult>;

  prepareRelease(
    projectId: EntityId,
    input: PrepareReleaseInput & MutationOptions,
  ): Promise<ApiWriteResult>;
  /** Owner-only: publish a prepared slice and freeze its milestone (release ownership). */
  publishRelease(
    projectId: EntityId,
    releaseId: EntityId,
    input: MutationOptions,
  ): Promise<ApiWriteResult>;
  /** Owner-only: discard a prepared slice so its milestone can be re-prepared. */
  discardRelease(
    projectId: EntityId,
    releaseId: EntityId,
    input: MutationOptions,
  ): Promise<ApiWriteResult>;
  getRelease(
    projectId: EntityId,
    releaseId: EntityId,
  ): Promise<ApiEntityRecord<ApiRelease>>;
  listReleases(
    projectId: EntityId,
    query?: EntityListQuery,
  ): Promise<ApiEntityList<ApiRelease>>;

  recordDecision(
    projectId: EntityId,
    input: RecordDecisionInput & MutationOptions,
  ): Promise<ApiWriteResult>;
  getDecision(
    projectId: EntityId,
    decisionId: EntityId,
  ): Promise<ApiEntityRecord<ApiDecision>>;
  listDecisions(
    projectId: EntityId,
    query?: EntityListQuery,
  ): Promise<ApiEntityList<ApiDecision>>;
  supersedeDecision(
    projectId: EntityId,
    decisionId: EntityId,
    input: MutationOptions,
  ): Promise<ApiWriteResult>;

  listAuditEvents(
    projectId: EntityId,
    query?: ListQuery,
  ): Promise<ApiAuditEventList>;
  listAuditEventDetails(
    projectId: EntityId,
    query?: AuditDetailQuery,
  ): Promise<ApiAuditEventDetailsList>;

  /**
   * Console pairing (Console session). Issuance needs an authenticated caller; exchange
   * is the only anonymous write and is accepted from loopback peers only.
   * `sessionToken` is an in-memory credential and is never persisted.
   */
  createPairing(input?: CreateConsolePairingInput): Promise<ApiConsolePairing>;
  exchangePairing(input: ExchangeConsolePairingInput): Promise<ApiConsoleSessionExchange>;
  createConsoleSession(
    input?: CreateConsoleSessionInput,
  ): Promise<ApiConsoleSessionExchange>;
  logoutConsoleSession(): Promise<ApiConsoleSessionLogout>;
  getConsoleSession(): Promise<ApiConsoleSession>;
  revokeConsoleSession(sessionId: string): Promise<ApiConsoleSessionRevoke>;

  /**
   * Account login and invitation exchange are anonymous writes accepted from
   * loopback peers only. They set the HttpOnly console session cookie.
   */
  login(input: LoginInput): Promise<ApiConsoleSessionExchange>;
  exchangeInvitation(
    input: ExchangeInvitationInput,
  ): Promise<ApiConsoleSessionExchange>;
  changePassword(input: ChangePasswordInput): Promise<ApiChangePassword>;

  /** Tenant administration; the server enforces the tenant-admin role. */
  createPrincipal(input: CreatePrincipalInput): Promise<ApiPrincipal>;
  listPrincipals(query?: ListQuery): Promise<ApiPrincipalList>;
  createInvitation(input: IssueInvitationInput): Promise<ApiInvitation>;
  disablePrincipal(principalId: EntityId): Promise<ApiPrincipalDisable>;
  enablePrincipal(principalId: EntityId): Promise<ApiPrincipalEnable>;
  listConsoleSessions(
    query?: ListConsoleSessionsQuery,
  ): Promise<ApiConsoleSessionList>;
  listTenantAuditEvents(
    query?: ListTenantAuditEventsQuery,
  ): Promise<ApiTenantAuditEventList>;

  /**
   * User-owned agent identities and credentials (agent credentials, agent credentials). Every call
   * acts as the authenticated human user; agents and credentials belong to that
   * user. The issuance response carries the only plaintext copy of a token.
   * When the tenant requires review, `createAgent` returns a pending
   * application instead of an agent.
   */
  createAgent(input: CreateAgentInput): Promise<CreateAgentResult>;
  listAgents(query?: ListAgentsQuery): Promise<ApiAgentList>;
  listAgentCredentials(agentId: EntityId): Promise<ApiAgentCredentialList>;
  issueAgentCredential(
    agentId: EntityId,
    input?: IssueAgentCredentialInput,
  ): Promise<ApiAgentCredentialIssue>;
  revokeAgentCredential(
    agentId: EntityId,
    credentialId: EntityId,
  ): Promise<ApiAgentCredentialRevoke>;
  freezeAgent(agentId: EntityId): Promise<ApiAgentFrozenState>;
  unfreezeAgent(agentId: EntityId): Promise<ApiAgentFrozenState>;

  /** Tenant-level agent registration policy (tenant admin only). */
  getAgentRegistrationPolicy(): Promise<ApiAgentPolicy>;
  updateAgentRegistrationPolicy(
    registrationPolicy: "auto" | "review",
  ): Promise<ApiAgentPolicy>;
  listAgentApplications(
    query?: ListAgentApplicationsQuery,
  ): Promise<ApiAgentApplicationList>;
  approveAgentApplication(
    applicationId: EntityId,
  ): Promise<ApiAgentApplicationDecision>;
  rejectAgentApplication(
    applicationId: EntityId,
  ): Promise<ApiAgentApplicationDecision>;

  /**
   * User-level remote credentials (agent credentials). Each credential maps one device or
   * client and is revocable independently; plaintext appears once.
   */
  listUserCredentials(): Promise<ApiUserCredentialList>;
  issueUserCredential(
    input: IssueUserCredentialInput,
  ): Promise<ApiUserCredentialIssue>;
  rotateUserCredential(
    credentialId: EntityId,
    input?: RotateUserCredentialInput,
  ): Promise<ApiUserCredentialIssue>;
  revokeUserCredential(
    credentialId: EntityId,
  ): Promise<ApiUserCredentialRevoke>;
}

type WriteMethod = "POST" | "PATCH" | "PUT";

interface GlobalFetchInit {
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body?: string;
  readonly credentials?: SdkCredentials;
  readonly redirect: "error";
}

type GlobalFetch = (
  input: string,
  init: GlobalFetchInit,
) => Promise<unknown>;

function readGlobalFetch(): GlobalFetch | undefined {
  const candidate = (globalThis as unknown as { readonly fetch?: unknown })
    .fetch;
  return typeof candidate === "function"
    ? (candidate as GlobalFetch)
    : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isHeadersLike(value: unknown): value is HeadersLike {
  return isRecord(value) && typeof value["get"] === "function";
}

/**
 * Validates the structural contract of the platform fetch result. TypeScript
 * cannot see `lib.dom` here (`types: []`), so the global fetch is narrowed once
 * at runtime instead of being trusted through an unchecked cast.
 */
function toSdkResponse(value: unknown): SdkResponse {
  if (!isRecord(value)) {
    throw new Error("fetch returned an invalid response object.");
  }
  const status = value["status"];
  const readText = value["text"];
  if (typeof status !== "number" || typeof readText !== "function") {
    throw new Error("fetch returned an invalid response object.");
  }
  const headers = value["headers"];
  const ok = value["ok"];
  return {
    status,
    ok: typeof ok === "boolean" ? ok : status >= 200 && status < 300,
    headers: isHeadersLike(headers) ? headers : { get: () => null },
    text: () => (readText as () => Promise<string>).call(value),
  };
}

/** Default transport backed by `globalThis.fetch`; fails clearly when absent. */
function createGlobalFetch(): SdkFetch {
  const globalFetch = readGlobalFetch();
  if (globalFetch === undefined) {
    throw new Error(
      "No fetch implementation is available. Pass createPmClient({ fetchImpl }) or provide globalThis.fetch.",
    );
  }
  return async (request) => {
    const init: {
      method: string;
      headers: Record<string, string>;
      body?: string;
      credentials?: SdkCredentials;
      redirect: "error";
    } = {
      method: request.method,
      headers: { ...request.headers },
      redirect: "error",
    };
    if (request.body !== undefined) {
      init.body = request.body;
    }
    if (request.credentials !== undefined) {
      init.credentials = request.credentials;
    }
    const response: unknown = await globalFetch(request.url, init);
    return toSdkResponse(response);
  };
}

interface ParsedUrl {
  readonly protocol: string;
  readonly username: string;
  readonly password: string;
  readonly host: string;
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
  readonly origin: string;
}

interface UrlConstructor {
  new (input: string): ParsedUrl;
}

/**
 * `types: []` means `URL` is not declared. Narrow `globalThis.URL` once instead
 * of casting an unchecked value into a constructor.
 */
function readGlobalUrl(): UrlConstructor | undefined {
  const candidate = (globalThis as unknown as { readonly URL?: unknown }).URL;
  return typeof candidate === "function"
    ? (candidate as unknown as UrlConstructor)
    : undefined;
}

const BASE_URL_ERROR = "baseUrl must be an absolute http(s) URL.";

/**
 * Validates the base URL before any request is made: credential-bearing,
 * query/fragment-bearing, relative and non-http(s) values are rejected with a
 * fixed message that never echoes userinfo. A base path is preserved and
 * trailing slashes are removed.
 */
function normalizeBaseUrl(baseUrl: string): string {
  if (typeof baseUrl !== "string" || baseUrl.trim().length === 0) {
    throw new TypeError(BASE_URL_ERROR);
  }
  const Url = readGlobalUrl();
  if (Url === undefined) {
    throw new TypeError(
      "baseUrl cannot be validated because the global URL constructor is unavailable.",
    );
  }

  let parsed: ParsedUrl;
  try {
    parsed = new Url(baseUrl);
  } catch {
    throw new TypeError(BASE_URL_ERROR);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new TypeError("baseUrl must use the http: or https: scheme.");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new TypeError("baseUrl must not contain userinfo credentials.");
  }
  if (parsed.search !== "" || baseUrl.includes("?")) {
    throw new TypeError("baseUrl must not contain a query string.");
  }
  if (parsed.hash !== "" || baseUrl.includes("#")) {
    throw new TypeError("baseUrl must not contain a fragment.");
  }
  if (parsed.host === "") {
    throw new TypeError("baseUrl must include a host.");
  }

  let normalized = `${parsed.origin}${parsed.pathname}`;
  while (normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function projectPath(projectId: EntityId): string {
  return `/v1/projects/${encodeURIComponent(projectId)}`;
}

function entityPath(
  projectId: EntityId,
  entityType: ApiEntityType,
  entityId?: EntityId,
): string {
  const base = `${projectPath(projectId)}/entities/${entityType}`;
  return entityId === undefined ? base : `${base}/${encodeURIComponent(entityId)}`;
}

function queryString(
  parts: readonly (readonly [string, string | number | undefined])[],
): string {
  const segments: string[] = [];
  for (const [key, value] of parts) {
    if (value === undefined) {
      continue;
    }
    const encoded =
      typeof value === "number" ? String(value) : encodeURIComponent(value);
    segments.push(`${key}=${encoded}`);
  }
  return segments.length === 0 ? "" : `?${segments.join("&")}`;
}

/**
 * Removes the idempotency key from a write body. Nothing else is rewritten:
 * `expectedRevision` and all command fields travel in the JSON body.
 */
function mutationBody<T extends { readonly idempotencyKey: string }>(
  input: T,
): Record<string, unknown> {
  const entries = Object.entries(
    input as unknown as Record<string, unknown>,
  );
  return Object.fromEntries(
    entries.filter(([key]) => key !== "idempotencyKey"),
  );
}

export function createPmClient(options: PmClientOptions): PmClient {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const fetchImpl = options.fetchImpl ?? createGlobalFetch();
  const tokenProvider = options.tokenProvider;
  const credentials = options.credentials;

  async function requestJson<T>(
    method: "GET" | WriteMethod,
    path: string,
    call: {
      readonly body?: unknown;
      readonly idempotencyKey?: string;
      /** Exchange is the only request that must not carry any credential. */
      readonly anonymous?: boolean;
    } = {},
  ): Promise<T> {
    const headers: Record<string, string> = { Accept: "application/json" };
    let serializedBody: string | undefined;
    if (call.body !== undefined) {
      headers["Content-Type"] = "application/json";
      serializedBody = JSON.stringify(call.body);
    }
    if (call.idempotencyKey !== undefined) {
      headers["Idempotency-Key"] = call.idempotencyKey;
    }
    if (call.anonymous !== true) {
      // Server-side CSRF gate for cookie-authenticated writes: a custom header
      // cannot be set by a cross-site form and is required together with origin
      // equality. Harmless for Bearer-only callers (MCP/CLI).
      headers["X-PM-Console"] = "1";
    }
    if (call.anonymous !== true && tokenProvider !== undefined) {
      const token = await tokenProvider();
      if (token !== null && token !== undefined && token !== "") {
        if (typeof token !== "string") {
          throw new TypeError(
            "tokenProvider must return a string, null or undefined.",
          );
        }
        headers["Authorization"] = `Bearer ${token}`;
      }
    }

    const request: SdkRequest = {
      method,
      url: `${baseUrl}${path}`,
      headers,
      redirect: "error",
      ...(serializedBody !== undefined ? { body: serializedBody } : {}),
      ...(credentials !== undefined ? { credentials } : {}),
    };
    const response = await fetchImpl(request);
    const text = await response.text();
    if (response.status < 200 || response.status >= 300) {
      throw parseErrorResponse(response.status, text);
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw invalidJsonResponse(response.status);
    }
  }

  function sendMutation<T = ApiWriteResult>(
    method: WriteMethod,
    path: string,
    input: MutationOptions,
  ): Promise<T> {
    return requestJson<T>(method, path, {
      body: mutationBody(input),
      idempotencyKey: input.idempotencyKey,
    });
  }

  function listEntities<T>(
    projectId: EntityId,
    entityType: ApiEntityType,
    query?: EntityListQuery,
  ): Promise<ApiEntityList<T>> {
    const search = queryString([
      ["type", entityType],
      ["limit", query?.limit],
      ["cursor", query?.cursor],
      ["status", query?.status],
      ["milestoneId", query?.milestoneId],
      ["originBriefId", query?.originBriefId],
      ["view", query?.view],
    ]);
    return requestJson<ApiEntityList<T>>(
      "GET",
      `${projectPath(projectId)}/entities${search}`,
    );
  }

  function getEntity<T>(
    projectId: EntityId,
    entityType: ApiEntityType,
    entityId: EntityId,
  ): Promise<ApiEntityRecord<T>> {
    return requestJson<ApiEntityRecord<T>>(
      "GET",
      entityPath(projectId, entityType, entityId),
    );
  }

  return {
    async bootstrapProject(input) {
      // Whitelist the body: the project id is derived server-side (HTTP API
      // D020), so even an untyped caller cannot smuggle a client id through.
      const body: { name: string; objective?: string | null } = {
        name: input.name,
      };
      if (input.objective !== undefined) {
        body.objective = input.objective;
      }
      return requestJson<ApiBootstrapResult>("POST", "/v1/projects", {
        body,
        idempotencyKey: input.idempotencyKey,
      });
    },

    async getProject(projectId) {
      return requestJson<ApiProjectSnapshot>("GET", projectPath(projectId));
    },

    async updateProject(projectId, input) {
      return sendMutation(
        "PATCH",
        projectPath(projectId),
        input,
      );
    },

    async getCapabilities(projectId) {
      return requestJson<ApiProjectCapabilities>(
        "GET",
        `${projectPath(projectId)}/capabilities`,
      );
    },

    async listMemberships(projectId, query) {
      const search = queryString([
        ["limit", query?.limit],
        ["cursor", query?.cursor],
      ]);
      return requestJson<ApiMembershipList>(
        "GET",
        `${projectPath(projectId)}/memberships${search}`,
      );
    },

    async grantMembership(projectId, input) {
      return requestJson<ApiMembershipMutationResult>(
        "POST",
        `${projectPath(projectId)}/memberships`,
        { body: mutationBody(input), idempotencyKey: input.idempotencyKey },
      );
    },

    async changeMembershipRole(projectId, membershipId, input) {
      return requestJson<ApiMembershipMutationResult>(
        "PATCH",
        `${projectPath(projectId)}/memberships/${encodeURIComponent(membershipId)}`,
        { body: mutationBody(input), idempotencyKey: input.idempotencyKey },
      );
    },

    async revokeMembership(projectId, membershipId, input) {
      return requestJson<ApiMembershipMutationResult>(
        "POST",
        `${projectPath(projectId)}/memberships/${encodeURIComponent(membershipId)}/revoke`,
        { body: mutationBody(input), idempotencyKey: input.idempotencyKey },
      );
    },

    async captureBrief(projectId, input) {
      return sendMutation(
        "POST",
        `${projectPath(projectId)}/briefs`,
        input,
      );
    },

    async getBrief(projectId, briefId) {
      return getEntity<ApiBrief>(projectId, "brief", briefId);
    },

    async listBriefs(projectId, query) {
      return listEntities<ApiBrief>(projectId, "brief", query);
    },

    async updateBrief(projectId, briefId, input) {
      return sendMutation(
        "PATCH",
        `${projectPath(projectId)}/briefs/${encodeURIComponent(briefId)}`,
        input,
      );
    },

    async linkBrief(projectId, briefId, input) {
      return sendMutation(
        "POST",
        `${projectPath(projectId)}/briefs/${encodeURIComponent(briefId)}/links`,
        input,
      );
    },

    async transitionBrief(projectId, briefId, input) {
      return sendMutation(
        "POST",
        `${projectPath(projectId)}/briefs/${encodeURIComponent(briefId)}/transitions`,
        input,
      );
    },

    async appendBriefEntry(projectId, briefId, input) {
      return sendMutation(
        "POST",
        `${projectPath(projectId)}/briefs/${encodeURIComponent(briefId)}/entries`,
        input,
      );
    },

    async listBriefEntries(projectId, briefId, query) {
      const search = queryString([
        ["limit", query?.limit],
        ["cursor", query?.cursor],
      ]);
      return requestJson<ApiBriefEntryList>(
        "GET",
        `${projectPath(projectId)}/briefs/${encodeURIComponent(briefId)}/entries${search}`,
      );
    },

    async listEntityHistory(projectId, entityType, entityId, query) {
      const search = queryString([
        ["limit", query?.limit],
        ["cursor", query?.cursor],
      ]);
      return requestJson<ApiEntityHistoryList>(
        "GET",
        `${entityPath(projectId, entityType, entityId)}/history${search}`,
      );
    },

    async createItem(projectId, input) {
      return sendMutation(
        "POST",
        `${projectPath(projectId)}/items`,
        input,
      );
    },

    async getItem(projectId, itemId) {
      return getEntity<ApiItem>(projectId, "item", itemId);
    },

    async listItems(projectId, query) {
      return listEntities<ApiItem>(projectId, "item", query);
    },

    async updateItem(projectId, itemId, input) {
      return sendMutation(
        "PATCH",
        `${projectPath(projectId)}/items/${encodeURIComponent(itemId)}`,
        input,
      );
    },

    async transitionItem(projectId, itemId, input) {
      return sendMutation(
        "POST",
        `${projectPath(projectId)}/items/${encodeURIComponent(itemId)}/transitions`,
        input,
      );
    },

    async blockItem(projectId, itemId, input) {
      return sendMutation(
        "POST",
        `${projectPath(projectId)}/items/${encodeURIComponent(itemId)}/block`,
        input,
      );
    },

    async createMilestone(projectId, input) {
      return sendMutation(
        "POST",
        `${projectPath(projectId)}/milestones`,
        input,
      );
    },

    async getMilestone(projectId, milestoneId) {
      return getEntity<ApiMilestone>(projectId, "milestone", milestoneId);
    },

    async listMilestones(projectId, query) {
      return listEntities<ApiMilestone>(projectId, "milestone", query);
    },

    async updateMilestone(projectId, milestoneId, input) {
      return sendMutation(
        "PATCH",
        `${projectPath(projectId)}/milestones/${encodeURIComponent(milestoneId)}`,
        input,
      );
    },

    async cancelMilestone(projectId, milestoneId, input) {
      return sendMutation(
        "POST",
        `${projectPath(projectId)}/milestones/${encodeURIComponent(milestoneId)}/cancel`,
        input,
      );
    },

    async prepareRelease(projectId, input) {
      return sendMutation(
        "POST",
        `${projectPath(projectId)}/releases`,
        input,
      );
    },

    async publishRelease(projectId, releaseId, input) {
      return sendMutation(
        "POST",
        `${projectPath(projectId)}/releases/${encodeURIComponent(releaseId)}/publish`,
        input,
      );
    },

    async discardRelease(projectId, releaseId, input) {
      return sendMutation(
        "POST",
        `${projectPath(projectId)}/releases/${encodeURIComponent(releaseId)}/discard`,
        input,
      );
    },

    async getRelease(projectId, releaseId) {
      return getEntity<ApiRelease>(projectId, "release", releaseId);
    },

    async listReleases(projectId, query) {
      return listEntities<ApiRelease>(projectId, "release", query);
    },

    async recordDecision(projectId, input) {
      return sendMutation(
        "POST",
        `${projectPath(projectId)}/decisions`,
        input,
      );
    },

    async getDecision(projectId, decisionId) {
      return getEntity<ApiDecision>(projectId, "decision", decisionId);
    },

    async listDecisions(projectId, query) {
      return listEntities<ApiDecision>(projectId, "decision", query);
    },

    async supersedeDecision(projectId, decisionId, input) {
      return sendMutation(
        "POST",
        `${projectPath(projectId)}/decisions/${encodeURIComponent(decisionId)}/supersede`,
        input,
      );
    },

    async listAuditEvents(projectId, query) {
      const search = queryString([
        ["limit", query?.limit],
        ["cursor", query?.cursor],
      ]);
      return requestJson<ApiAuditEventList>(
        "GET",
        `${projectPath(projectId)}/audit-events${search}`,
      );
    },

    async listAuditEventDetails(projectId, query) {
      const search = queryString([
        ["actorId", query?.actorId],
        ["onBehalfOf", query?.onBehalfOf],
        ["clientId", query?.clientId],
        ["requestId", query?.requestId],
        ["limit", query?.limit],
        ["cursor", query?.cursor],
      ]);
      return requestJson<ApiAuditEventDetailsList>(
        "GET",
        `${projectPath(projectId)}/audit-events/details${search}`,
      );
    },

    async createPairing(input = {}) {
      const body: { label?: string; ttlSeconds?: number } = {};
      if (input.label !== undefined) {
        body.label = input.label;
      }
      if (input.ttlSeconds !== undefined) {
        body.ttlSeconds = input.ttlSeconds;
      }
      return requestJson<ApiConsolePairing>("POST", "/v1/console-pairings", {
        body,
      });
    },

    async exchangePairing(input) {
      return requestJson<ApiConsoleSessionExchange>(
        "POST",
        "/v1/console-pairings/exchange",
        {
          body: {
            code: input.code,
            ...(input.rememberDevice === undefined
              ? {}
              : { rememberDevice: input.rememberDevice }),
          },
          anonymous: true,
        },
      );
    },

    async createConsoleSession(input = {}) {
      return requestJson<ApiConsoleSessionExchange>(
        "POST",
        "/v1/console-sessions",
        {
          body:
            input.rememberDevice === undefined
              ? {}
              : { rememberDevice: input.rememberDevice },
        },
      );
    },

    async logoutConsoleSession() {
      return requestJson<ApiConsoleSessionLogout>(
        "POST",
        "/v1/console-session/logout",
        {},
      );
    },

    async getConsoleSession() {
      return requestJson<ApiConsoleSession>("GET", "/v1/console-session");
    },

    async revokeConsoleSession(sessionId) {
      return requestJson<ApiConsoleSessionRevoke>(
        "POST",
        `/v1/console-sessions/${encodeURIComponent(sessionId)}/revoke`,
        {},
      );
    },

    async login(input) {
      return requestJson<ApiConsoleSessionExchange>("POST", "/v1/auth/login", {
        body: {
          loginName: input.loginName,
          password: input.password,
          ...(input.rememberDevice === undefined
            ? {}
            : { rememberDevice: input.rememberDevice }),
        },
        anonymous: true,
      });
    },

    async exchangeInvitation(input) {
      return requestJson<ApiConsoleSessionExchange>(
        "POST",
        "/v1/auth/invitations/exchange",
        {
          body: {
            code: input.code,
            password: input.password,
            ...(input.rememberDevice === undefined
              ? {}
              : { rememberDevice: input.rememberDevice }),
          },
          anonymous: true,
        },
      );
    },

    async changePassword(input) {
      return requestJson<ApiChangePassword>("POST", "/v1/auth/password", {
        body: input,
      });
    },

    async createPrincipal(input) {
      return requestJson<ApiPrincipal>("POST", "/v1/principals", {
        body: input,
      });
    },

    async listPrincipals(query = {}) {
      const search = queryString([
        ["limit", query.limit],
        ["cursor", query.cursor],
      ]);
      return requestJson<ApiPrincipalList>("GET", `/v1/principals${search}`);
    },

    async createInvitation(input) {
      return requestJson<ApiInvitation>("POST", "/v1/auth/invitations", {
        body: input,
      });
    },

    async disablePrincipal(principalId) {
      return requestJson<ApiPrincipalDisable>(
        "POST",
        `/v1/principals/${encodeURIComponent(principalId)}/disable`,
        { body: {} },
      );
    },

    async enablePrincipal(principalId) {
      return requestJson<ApiPrincipalEnable>(
        "POST",
        `/v1/principals/${encodeURIComponent(principalId)}/enable`,
        { body: {} },
      );
    },

    async listConsoleSessions(query = {}) {
      const search = queryString([
        ["principalId", query.principalId],
        ["limit", query.limit],
        ["cursor", query.cursor],
      ]);
      return requestJson<ApiConsoleSessionList>(
        "GET",
        `/v1/console-sessions${search}`,
      );
    },

    async listTenantAuditEvents(query = {}) {
      const search = queryString([
        ["action", query.action],
        ["limit", query.limit],
        ["cursor", query.cursor],
      ]);
      return requestJson<ApiTenantAuditEventList>(
        "GET",
        `/v1/tenant-audit-events${search}`,
      );
    },

    async createAgent(input) {
      return requestJson<CreateAgentResult>("POST", "/v1/agents", {
        body: { displayName: input.displayName },
      });
    },

    async listAgents(query = {}) {
      const search = queryString([["scope", query.scope]]);
      return requestJson<ApiAgentList>("GET", `/v1/agents${search}`);
    },

    async listAgentCredentials(agentId) {
      return requestJson<ApiAgentCredentialList>(
        "GET",
        `/v1/agents/${encodeURIComponent(agentId)}/credentials`,
      );
    },

    async issueAgentCredential(agentId, input = {}) {
      // The plaintext token is returned exactly once; the SDK never stores it.
      return requestJson<ApiAgentCredentialIssue>(
        "POST",
        `/v1/agents/${encodeURIComponent(agentId)}/credentials`,
        {
          body:
            input.ttlSeconds === undefined
              ? {}
              : { ttlSeconds: input.ttlSeconds },
        },
      );
    },

    async revokeAgentCredential(agentId, credentialId) {
      return requestJson<ApiAgentCredentialRevoke>(
        "POST",
        `/v1/agents/${encodeURIComponent(agentId)}/credentials/${encodeURIComponent(credentialId)}/revoke`,
        { body: {} },
      );
    },

    async freezeAgent(agentId) {
      return requestJson<ApiAgentFrozenState>(
        "POST",
        `/v1/agents/${encodeURIComponent(agentId)}/freeze`,
        { body: {} },
      );
    },

    async unfreezeAgent(agentId) {
      return requestJson<ApiAgentFrozenState>(
        "POST",
        `/v1/agents/${encodeURIComponent(agentId)}/unfreeze`,
        { body: {} },
      );
    },

    async getAgentRegistrationPolicy() {
      return requestJson<ApiAgentPolicy>("GET", "/v1/tenant/agent-policy");
    },

    async updateAgentRegistrationPolicy(registrationPolicy) {
      return requestJson<ApiAgentPolicy>("PUT", "/v1/tenant/agent-policy", {
        body: { registrationPolicy },
      });
    },

    async listAgentApplications(query = {}) {
      const search = queryString([["scope", query.scope]]);
      return requestJson<ApiAgentApplicationList>(
        "GET",
        `/v1/agent-applications${search}`,
      );
    },

    async approveAgentApplication(applicationId) {
      return requestJson<ApiAgentApplicationDecision>(
        "POST",
        `/v1/agent-applications/${encodeURIComponent(applicationId)}/approve`,
        { body: {} },
      );
    },

    async rejectAgentApplication(applicationId) {
      return requestJson<ApiAgentApplicationDecision>(
        "POST",
        `/v1/agent-applications/${encodeURIComponent(applicationId)}/reject`,
        { body: {} },
      );
    },

    async listUserCredentials() {
      return requestJson<ApiUserCredentialList>("GET", "/v1/user-credentials");
    },

    async issueUserCredential(input) {
      return requestJson<ApiUserCredentialIssue>("POST", "/v1/user-credentials", {
        body:
          input.ttlSeconds === undefined
            ? { label: input.label }
            : { label: input.label, ttlSeconds: input.ttlSeconds },
      });
    },

    async rotateUserCredential(credentialId, input = {}) {
      const body: Record<string, unknown> = {};
      if (input.label !== undefined) {
        body["label"] = input.label;
      }
      if (input.ttlSeconds !== undefined) {
        body["ttlSeconds"] = input.ttlSeconds;
      }
      return requestJson<ApiUserCredentialIssue>(
        "POST",
        `/v1/user-credentials/${encodeURIComponent(credentialId)}/rotate`,
        { body },
      );
    },

    async revokeUserCredential(credentialId) {
      return requestJson<ApiUserCredentialRevoke>(
        "POST",
        `/v1/user-credentials/${encodeURIComponent(credentialId)}/revoke`,
        { body: {} },
      );
    },
  };
}
