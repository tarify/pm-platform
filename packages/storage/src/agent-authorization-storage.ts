/**
 * Browser one-click agent authorization (local access/D6), access layer.
 *
 * A human Console session confirms which subordinate agent a local CLI may
 * bind to a project. The server then issues a short-lived single-use
 * authorization code; a loopback CLI redeems it with its PKCE verifier and
 * receives a device-level `uat-` user credential. Codes are stored as a
 * SHA-256 digest only, the PKCE `code_verifier` is never stored, and the whole
 * flow is audited in `tenant_audit_events` without secrets or digests.
 *
 * This module never decides project permissions on its own: it re-reads the
 * current `memberships` / `principals` rows inside the same transaction as the
 * write, so a freeze or a revocation that happened while the confirmation page
 * was open is honoured.
 */
import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import {
  MEMBERSHIP_ROLES,
  authorizeProjectAction,
  createAuditContext,
} from "@pm-platform/core";
import type { Membership, MembershipRole, Principal } from "@pm-platform/core";
import { StorageError, invalidWrite } from "./errors.js";
import type { JsonObject } from "./json.js";
import {
  authorizationDenied,
  findPrincipal,
  findProject,
} from "./postgres-storage.js";
import { parseMembershipRow } from "./rows.js";
import type { SqlRunner, SqlTransaction } from "./sql.js";
import { appendTenantAudit } from "./tenant-audit.js";
import { UserCredentialStorage } from "./user-credential-storage.js";
import type { UserCredentialIssueResult } from "./user-credential-storage.js";
import { assertId, assertText } from "./validation.js";

/** The only first-party public client of the browser authorization flow. */
export const AGENT_AUTHORIZATION_CLIENT_ID = "pm-cli";

/** Authorization code lifetime (browser authorization item 3). */
export const AGENT_AUTHORIZATION_CODE_TTL_SECONDS = 90;
/** Hard upper bound for the code lifetime; a caller cannot extend past it. */
export const AGENT_AUTHORIZATION_CODE_MAX_TTL_SECONDS = 120;

/** Device credential lifetime issued by the token exchange (agent credentials). */
export const AGENT_AUTHORIZATION_CREDENTIAL_TTL_SECONDS = 90 * 24 * 60 * 60;

/** Legacy label used when the CLI cannot read its host name. */
export const AGENT_AUTHORIZATION_DEFAULT_LABEL_HOST = "unknown-host";

export const AGENT_AUTHORIZATION_LABEL_MAX_LENGTH = 64;
export const AGENT_AUTHORIZATION_REDIRECT_URI_MAX_LENGTH = 512;
export const AGENT_AUTHORIZATION_PROJECT_LIST_LIMIT = 50;

/** A 43-character base64url value (32 random bytes, unpadded). */
const BASE64URL_43 = /^[A-Za-z0-9_-]{43}$/u;
/** A PKCE verifier: 43-128 base64url characters (RFC 7636 §4.1). */
const BASE64URL_VERIFIER = /^[A-Za-z0-9_-]{43,128}$/u;
/** Only a temporary 127.0.0.1 listener may receive the callback. */
const REDIRECT_URI_PATTERN = /^http:\/\/127\.0\.0\.1:[0-9]{1,5}\/callback$/u;
/** `pm-cli@<hostname>`; the host name is informational only. */
const CREDENTIAL_LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@:-]*$/u;

const MEMBERSHIP_ROLE_SET: ReadonlySet<string> = new Set<string>(
  MEMBERSHIP_ROLES,
);

export type AgentAuthorizationCodeStatus =
  | "consumed"
  | "not_found"
  | "expired"
  | "already_consumed";

/** Why the context or the confirmation request was rejected. */
export type AgentAuthorizationRejectionReason =
  | "project-membership-inactive"
  | "agent-unavailable";

/**
 * A uniform, safe rejection raised by the adapter after the storage-level
 * checks failed. It deliberately does not distinguish "another user's agent"
 * from "a frozen agent" or "an unknown agent".
 */
export class AgentAuthorizationRejectedError extends StorageError {
  readonly reason: AgentAuthorizationRejectionReason;

  constructor(reason: AgentAuthorizationRejectionReason) {
    super(
      "INVALID_WRITE",
      "The requested agent authorization is not allowed for the current user.",
    );
    this.name = "AgentAuthorizationRejectedError";
    this.reason = reason;
  }
}

export interface AgentAuthorizationProject {
  readonly id: string;
  readonly name: string;
  readonly role: MembershipRole;
  readonly updatedAt: string;
}

/** A subordinate agent the current user may bind in the selected project. */
export interface AgentAuthorizationCandidate {
  readonly id: string;
  readonly displayName: string;
  /** The agent's role in the target project (`agent` for a valid binding). */
  readonly projectRole: MembershipRole;
  /** Agent role ∩ user role in the target project. */
  readonly effectiveRole: MembershipRole;
}

export interface AgentAuthorizationBaseInput {
  readonly tenantId: string;
  readonly user: Principal;
  readonly clientId?: string;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly codeChallengeMethod?: string;
  readonly projectId?: string | null;
  readonly agentId?: string | null;
  readonly label?: string | null;
  readonly now: Date;
}

export interface AgentAuthorizationContextInput
  extends AgentAuthorizationBaseInput {
  /** The user's project role, resolved by the caller's membership read. */
  readonly userProjectRole?: MembershipRole | null;
  /** Where `canManageMemberships` is computed; defaults to project owner. */
  readonly canManageMemberships?: boolean;
}

export interface AgentAuthorizationContextResult {
  readonly user: { readonly id: string; readonly displayName: string };
  readonly projects: readonly AgentAuthorizationProject[];
  readonly selectedProjectId: string | null;
  readonly candidates: readonly AgentAuthorizationCandidate[];
  readonly selectedAgentId: string | null;
  readonly canManageMemberships: boolean;
  readonly label: string | null;
}

export interface AgentAuthorizationIssueInput
  extends AgentAuthorizationBaseInput {
  readonly projectId: string;
  readonly agentId: string;
  readonly ttlSeconds?: number;
}

export interface AgentAuthorizationIssueResult {
  readonly code: string;
  readonly redirectUri: string;
  readonly expiresIn: number;
  readonly codeId: string;
  readonly expiresAt: string;
  readonly label: string | null;
}

export interface AgentAuthorizationExchangeInput {
  /**
   * Optional tenant filter. The token endpoint is anonymous, so the recorded
   * `tenant_id` on the authorization code is authoritative; when a caller does
   * supply a tenant it must match the recorded one.
   */
  readonly tenantId?: string;
  readonly code: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
  readonly label?: string | null;
  readonly now: Date;
}

export interface AgentAuthorizationExchangeResult {
  readonly credential: string;
  readonly credentialId: string;
  readonly expiresAt: string;
  readonly agentId: string;
  readonly projectId: string;
  readonly label: string;
  readonly userId: string;
}

interface AgentAuthorizationRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly user_principal_id: string;
  readonly agent_principal_id: string;
  readonly project_id: string;
  readonly code_hash: string;
  readonly code_challenge: string;
  readonly redirect_uri: string;
  readonly client_id: string;
  readonly label: string | null;
  readonly created_at: string;
  readonly expires_at: string;
  readonly consumed_at: string | null;
}

function assertClock(now: Date): string {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw invalidWrite("now must be a valid Date.");
  }
  return now.toISOString();
}

function assertUserActor(actor: Principal, tenantId: string): void {
  if (actor.kind !== "user" || actor.tenantId !== tenantId) {
    throw authorizationDenied();
  }
}

/** SHA-256 digest of an authorization code or PKCE verifier (hex). */
export function digestAgentAuthorizationSecret(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** BASE64URL(SHA-256(ascii verifier)) — RFC 7636 §4.2 `S256`. */
export function deriveCodeChallenge(codeVerifier: string): string {
  return createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
}

/** Constant-time comparison of two equal-length base64url/hex digests. */
export function constantTimeDigestEquals(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

export function assertAgentAuthorizationCode(value: unknown): string {
  if (typeof value !== "string" || !BASE64URL_43.test(value)) {
    throw invalidWrite("code must be a 43-character base64url value.", "code");
  }
  return value;
}

export function assertCodeChallenge(value: unknown): string {
  if (typeof value !== "string" || !BASE64URL_43.test(value)) {
    throw invalidWrite(
      "codeChallenge must be a 43-character base64url value.",
      "codeChallenge",
    );
  }
  return value;
}

export function assertCodeVerifier(value: unknown): string {
  if (typeof value !== "string" || !BASE64URL_VERIFIER.test(value)) {
    throw invalidWrite(
      "codeVerifier must be 43-128 base64url characters.",
      "codeVerifier",
    );
  }
  return value;
}

export function assertRedirectUri(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > AGENT_AUTHORIZATION_REDIRECT_URI_MAX_LENGTH ||
    !REDIRECT_URI_PATTERN.test(value)
  ) {
    throw invalidWrite(
      "redirectUri must match http://127.0.0.1:<port>/callback.",
      "redirectUri",
    );
  }
  const port = Number(value.slice("http://127.0.0.1:".length, -"/callback".length));
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw invalidWrite(
      "redirectUri must contain a valid TCP port.",
      "redirectUri",
    );
  }
  return value;
}

/** `pm-cli@<hostname>`; anything else falls back to the safe default. */
export function credentialLabelFor(
  rawLabel: string | null | undefined,
  hostname: string,
): string {
  const candidate = rawLabel === undefined || rawLabel === null
    ? null
    : rawLabel.trim();
  if (
    candidate !== null &&
    candidate.length > 0 &&
    candidate.length <= AGENT_AUTHORIZATION_LABEL_MAX_LENGTH &&
    CREDENTIAL_LABEL_PATTERN.test(candidate)
  ) {
    return candidate;
  }
  const normalizedHost =
    hostname.length > 0 && /^[A-Za-z0-9][A-Za-z0-9.-]{0,62}$/u.test(hostname)
      ? hostname
      : AGENT_AUTHORIZATION_DEFAULT_LABEL_HOST;
  const fallback = `pm-cli@${normalizedHost}`;
  return fallback.length <= AGENT_AUTHORIZATION_LABEL_MAX_LENGTH
    ? fallback
    : fallback.slice(0, AGENT_AUTHORIZATION_LABEL_MAX_LENGTH);
}

/**
 * Permission intersection (agent declaration): the effective role is the agent's
 * project role narrowed by the confirmed user's role. Every role above
 * `viewer` already implies the agent role's capabilities, so the intersection
 * is the lower of the two in the documented role order. Unknown combinations
 * fall back to `viewer`, never to a wider role.
 */
const ROLE_RANK: Readonly<Record<MembershipRole, number>> = Object.freeze({
  viewer: 0,
  agent: 1,
  contributor: 2,
  maintainer: 3,
  owner: 4,
});

export function intersectMembershipRoles(
  agentRole: MembershipRole,
  userRole: MembershipRole,
): MembershipRole {
  const narrowed = ROLE_RANK[agentRole] <= ROLE_RANK[userRole] ? agentRole : userRole;
  // An agent membership always outranks a bare reader when both are present.
  if (narrowed === "viewer" && (agentRole === "agent" || userRole === "agent")) {
    return "agent";
  }
  return narrowed;
}

/** A human may manage memberships in a project they own or maintain. */
export function canManageProjectMemberships(
  userRole: MembershipRole | null | undefined,
): boolean {
  return userRole === "owner" || userRole === "maintainer";
}

function normalizeOptionalLabel(
  value: string | null | undefined,
): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  return assertText(
    value.trim(),
    "label",
    AGENT_AUTHORIZATION_LABEL_MAX_LENGTH,
  );
}

function parseAuthorizationRow(
  row: Readonly<Record<string, unknown>>,
): AgentAuthorizationRow {
  return {
    id: String(row["id"]),
    tenant_id: String(row["tenant_id"]),
    user_principal_id: String(row["user_principal_id"]),
    agent_principal_id: String(row["agent_principal_id"]),
    project_id: String(row["project_id"]),
    code_hash: String(row["code_hash"]),
    code_challenge: String(row["code_challenge"]),
    redirect_uri: String(row["redirect_uri"]),
    client_id: String(row["client_id"]),
    label: typeof row["label"] === "string" ? row["label"] : null,
    created_at: String(row["created_at"]),
    expires_at: String(row["expires_at"]),
    consumed_at: typeof row["consumed_at"] === "string" ? row["consumed_at"] : null,
  };
}

/** Reads the active membership of `principalId` in `projectId`, if any. */
async function findActiveMembership(
  tx: SqlTransaction,
  projectId: string,
  principalId: string,
): Promise<Membership | null> {
  const result = await tx.query(
    `SELECT id, tenant_id, project_id, principal_id, role, status, data,
            created_at, updated_at, revoked_at
     FROM memberships
     WHERE principal_id = $1 AND project_id = $2 AND status = 'active'`,
    [principalId, projectId],
  );
  const row = result.rows[0];
  if (row === undefined) {
    return null;
  }
  const membership = parseMembershipRow(row);
  return membership.status === "active" && membership.revokedAt === null
    ? membership
    : null;
}

/**
 * Re-reads the user project membership and the subordinate agent's ownership,
 * freeze state and project membership inside the caller's transaction. The
 * agent must be owned by the confirming user, unfrozen, and hold an active
 * membership in the target project.
 */
async function requireAuthorizationTarget(
  tx: SqlTransaction,
  input: {
    readonly tenantId: string;
    readonly user: Principal;
    readonly projectId: string;
    readonly agentId: string;
  },
): Promise<{ readonly userMembership: Membership; readonly agent: Principal; readonly agentMembership: Membership }> {
  const actor = await findPrincipal(tx, input.user.id);
  if (actor === null || actor.kind !== "user" || actor.tenantId !== input.tenantId) {
    throw new AgentAuthorizationRejectedError("project-membership-inactive");
  }
  const userMembership = await findActiveMembership(
    tx,
    input.projectId,
    actor.id,
  );
  if (userMembership === null) {
    throw new AgentAuthorizationRejectedError("project-membership-inactive");
  }
  const agent = await findPrincipal(tx, input.agentId);
  if (
    agent === null ||
    agent.kind !== "agent" ||
    agent.tenantId !== input.tenantId ||
    agent.ownerPrincipalId !== actor.id ||
    (agent.frozenAt !== undefined && agent.frozenAt !== null)
  ) {
    throw new AgentAuthorizationRejectedError("agent-unavailable");
  }
  const agentMembership = await findActiveMembership(
    tx,
    input.projectId,
    agent.id,
  );
  if (agentMembership === null || agentMembership.role !== "agent") {
    throw new AgentAuthorizationRejectedError("agent-unavailable");
  }
  // Reuse Core's fixed role/kind matrix so an inconsistent snapshot (for
  // example a human-owned project role on an agent principal) is never
  // silently accepted here.
  const authorized = await authorizeBinding(tx, {
    projectId: input.projectId,
    actor,
    userMembership,
    agent,
    agentMembership,
  });
  if (!authorized) {
    throw new AgentAuthorizationRejectedError("agent-unavailable");
  }
  return { userMembership, agent, agentMembership };
}

function auditContextForBinding(
  agent: Principal,
  user: Principal,
): ReturnType<typeof createAuditContext> {
  return createAuditContext({
    actor: agent,
    onBehalfOf: {
      id: user.id,
      kind: "user",
      tenantId: user.tenantId,
    },
    clientId: "agent-authorization",
    requestId: "agent-authorization",
    correlationId: "agent-authorization",
  });
}

async function authorizeBinding(
  tx: SqlTransaction,
  input: {
    readonly projectId: string;
    readonly actor: Principal;
    readonly userMembership: Membership;
    readonly agent: Principal;
    readonly agentMembership: Membership;
  },
): Promise<boolean> {
  const snapshot = await findProject(tx, input.projectId);
  if (snapshot === null || snapshot.project.tenantId !== input.actor.tenantId) {
    return false;
  }
  return authorizeProjectAction({
    actor: input.agent,
    audit: auditContextForBinding(input.agent, input.actor),
    project: snapshot.project,
    actorMembership: input.agentMembership,
    representedPrincipal: input.actor,
    representedMembership: input.userMembership,
    action: "project.read",
  }).allowed;
}

export class AgentAuthorizationStorage {
  readonly #runner: SqlRunner;
  readonly #userCredentials: UserCredentialStorage;

  constructor(runner: SqlRunner, userCredentials?: UserCredentialStorage) {
    this.#runner = runner;
    this.#userCredentials = userCredentials ?? new UserCredentialStorage(runner);
  }

  async #atomic<T>(work: (tx: SqlTransaction) => Promise<T>): Promise<T> {
    try {
      return await this.#runner.transaction(work);
    } catch (error) {
      throw error;
    }
  }

  /** Validates the shared request shape before any transaction starts. */
  #normalizeBase(input: AgentAuthorizationBaseInput): {
    readonly tenantId: string;
    readonly redirectUri: string;
    readonly codeChallenge: string;
    readonly label: string | null;
    readonly occurredAt: string;
  } {
    const tenantId = assertId(input.tenantId, "tenantId");
    assertUserActor(input.user, tenantId);
    const redirectUri = assertRedirectUri(input.redirectUri);
    const codeChallenge = assertCodeChallenge(input.codeChallenge);
    const method = input.codeChallengeMethod ?? "S256";
    if (method !== "S256") {
      throw invalidWrite("codeChallengeMethod must be S256.", "codeChallengeMethod");
    }
    return {
      tenantId,
      redirectUri,
      codeChallenge,
      label: normalizeOptionalLabel(input.label),
      occurredAt: assertClock(input.now),
    };
  }

  /** Projects where the current user holds an active membership. */
  async listUserProjects(input: {
    readonly tenantId: string;
    readonly user: Principal;
  }): Promise<readonly AgentAuthorizationProject[]> {
    const tenantId = assertId(input.tenantId, "tenantId");
    assertUserActor(input.user, tenantId);
    return this.#atomic(async (tx) => {
      const result = await tx.query(
        `SELECT p.id, p.data, p.updated_at, m.role
         FROM memberships m
         JOIN projects p ON p.id = m.project_id AND p.tenant_id = m.tenant_id
         WHERE m.principal_id = $1 AND m.tenant_id = $2 AND m.status = 'active'
         ORDER BY p.updated_at DESC, p.id ASC
         LIMIT ${String(AGENT_AUTHORIZATION_PROJECT_LIST_LIMIT)}`,
        [input.user.id, tenantId],
      );
      const projects: AgentAuthorizationProject[] = [];
      for (const row of result.rows) {
        const role = row["role"];
        if (typeof role !== "string" || !MEMBERSHIP_ROLE_SET.has(role)) {
          continue;
        }
        const data = row["data"];
        const name =
          typeof data === "object" &&
          data !== null &&
          typeof (data as Record<string, unknown>)["name"] === "string"
            ? ((data as Record<string, unknown>)["name"] as string)
            : String(row["id"]);
        projects.push({
          id: String(row["id"]),
          name,
          role: role as MembershipRole,
          updatedAt: String(row["updated_at"]),
        });
      }
      return projects;
    });
  }

  /**
   * Candidates for the confirmation page: only agents owned by the current
   * user, unfrozen, and holding an active membership in the target project.
   */
  async listCandidates(input: {
    readonly tenantId: string;
    readonly user: Principal;
    readonly projectId: string;
  }): Promise<readonly AgentAuthorizationCandidate[]> {
    const tenantId = assertId(input.tenantId, "tenantId");
    assertUserActor(input.user, tenantId);
    const projectId = assertId(input.projectId, "projectId");
    return this.#atomic(async (tx) => {
      const me = await findActiveMembership(tx, projectId, input.user.id);
      if (me === null) {
        throw new AgentAuthorizationRejectedError("project-membership-inactive");
      }
      const result = await tx.query(
        `SELECT p.id, p.data, p.created_at, p.frozen_at, m.role AS project_role
         FROM principals p
         JOIN memberships m
           ON m.principal_id = p.id AND m.tenant_id = p.tenant_id
          AND m.project_id = $3 AND m.status = 'active'
         WHERE p.tenant_id = $1
           AND p.owner_principal_id = $2
           AND p.frozen_at IS NULL
           AND m.role = 'agent'
         ORDER BY p.created_at ASC, p.id ASC`,
        [tenantId, input.user.id, projectId],
      );
      const candidates: AgentAuthorizationCandidate[] = [];
      for (const row of result.rows) {
        const data = row["data"];
        const record =
          typeof data === "object" && data !== null
            ? (data as Record<string, unknown>)
            : null;
        if (record === null) {
          continue;
        }
        const frozenAt = record["frozenAt"];
        if (typeof frozenAt === "string" && frozenAt.length > 0) {
          continue;
        }
        const projectRole = row["project_role"];
        if (typeof projectRole !== "string" || !MEMBERSHIP_ROLE_SET.has(projectRole)) {
          continue;
        }
        const id = String(row["id"]);
        const rawDisplayName = record["displayName"];
        candidates.push({
          id,
          displayName:
            typeof rawDisplayName === "string" && rawDisplayName.length > 0
              ? rawDisplayName
              : id,
          projectRole: projectRole as MembershipRole,
          effectiveRole: intersectMembershipRoles(
            projectRole as MembershipRole,
            me.role,
          ),
        });
      }
      return candidates;
    });
  }

  /**
   * Builds the confirmation-page context (browser authorization item 2). Explicitly
   * requested projects and agents are validated instead of being filtered, so
   * the page can show a precise, uniform rejection.
   */
  async describeContext(
    input: AgentAuthorizationContextInput,
  ): Promise<AgentAuthorizationContextResult> {
    const base = this.#normalizeBase(input);
    const projects = await this.listUserProjects({
      tenantId: base.tenantId,
      user: input.user,
    });
    const requestedProjectId =
      input.projectId === undefined || input.projectId === null
        ? null
        : assertId(input.projectId, "projectId");
    const selectedProject = requestedProjectId === null
      ? null
      : projects.find((project) => project.id === requestedProjectId) ?? null;
    if (requestedProjectId !== null && selectedProject === null) {
      throw new AgentAuthorizationRejectedError("project-membership-inactive");
    }
    const selectedProjectId = selectedProject?.id ?? null;
    const userRole = selectedProject?.role ?? null;
    const candidates =
      selectedProjectId === null
        ? []
        : await this.listCandidates({
            tenantId: base.tenantId,
            user: input.user,
            projectId: selectedProjectId,
          });
    const requestedAgentId =
      input.agentId === undefined || input.agentId === null
        ? null
        : assertId(input.agentId, "agentId");
    let selectedAgentId: string | null = null;
    if (requestedAgentId !== null) {
      const candidate = candidates.find((entry) => entry.id === requestedAgentId);
      if (candidate === undefined) {
        throw new AgentAuthorizationRejectedError("agent-unavailable");
      }
      selectedAgentId = candidate.id;
    }
    return {
      user: { id: input.user.id, displayName: input.user.displayName },
      projects: projects.map((project) => ({
        id: project.id,
        name: project.name,
        role: project.role,
        updatedAt: project.updatedAt,
      })),
      selectedProjectId,
      candidates,
      selectedAgentId,
      canManageMemberships:
        input.canManageMemberships ??
        canManageProjectMemberships(userRole),
      label: base.label,
    };
  }

  /**
   * Issues a single-use authorization code. The user membership and the agent
   * ownership/freeze/membership checks run in the same transaction as the
   * insert, so a confirmation page left open during a concurrent revoke or
   * freeze cannot produce a usable code.
   */
  async issueCode(
    input: AgentAuthorizationIssueInput,
  ): Promise<AgentAuthorizationIssueResult> {
    const base = this.#normalizeBase(input);
    const projectId = assertId(input.projectId, "projectId");
    const agentId = assertId(input.agentId, "agentId");
    const ttlSeconds = input.ttlSeconds ?? AGENT_AUTHORIZATION_CODE_TTL_SECONDS;
    if (
      !Number.isSafeInteger(ttlSeconds) ||
      ttlSeconds <= 0 ||
      ttlSeconds > AGENT_AUTHORIZATION_CODE_MAX_TTL_SECONDS
    ) {
      throw invalidWrite(
        `ttlSeconds must be between 1 and ${String(AGENT_AUTHORIZATION_CODE_MAX_TTL_SECONDS)}.`,
        "ttlSeconds",
      );
    }
    const expiresAt = new Date(
      input.now.getTime() + ttlSeconds * 1000,
    ).toISOString();
    const code = randomBytes(32).toString("base64url");
    const codeHash = digestAgentAuthorizationSecret(code);
    const codeId = `agcode_${randomUUID()}`;

    return this.#atomic(async (tx) => {
      await requireAuthorizationTarget(tx, {
        tenantId: base.tenantId,
        user: input.user,
        projectId,
        agentId,
      });
      await tx.query(
        `INSERT INTO agent_authorization_codes (
           id, tenant_id, user_principal_id, agent_principal_id, project_id,
           code_hash, code_challenge, redirect_uri, client_id, label,
           created_at, expires_at, consumed_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NULL)`,
        [
          codeId,
          base.tenantId,
          input.user.id,
          agentId,
          projectId,
          codeHash,
          base.codeChallenge,
          base.redirectUri,
          AGENT_AUTHORIZATION_CLIENT_ID,
          base.label,
          base.occurredAt,
          expiresAt,
        ],
      );
      await appendTenantAudit(tx, {
        tenantId: base.tenantId,
        action: "agent.authorization.code.issued",
        actor: input.user,
        targetPrincipalId: agentId,
        details: {
          operation: "agent.authorization.code.issue",
          authorizationCodeId: codeId,
          agentId,
          projectId,
          label: base.label,
          expiresAt,
        },
        occurredAt: base.occurredAt,
      });
      return {
        code,
        redirectUri: base.redirectUri,
        expiresIn: ttlSeconds,
        codeId,
        expiresAt,
        label: base.label,
      };
    });
  }

  /**
   * Atomically consumes the code (single `UPDATE … WHERE consumed_at IS NULL
   * AND expires_at > $now`) and verifies redirect URI and PKCE. Every failure
   * is reported as `null` so the transport can answer one uniform 401 that
   * never distinguishes unknown, expired, replayed or mismatched codes.
   */
  async consumeCode(
    input: AgentAuthorizationExchangeInput,
  ): Promise<AgentAuthorizationRowView | null> {
    const tenantId =
      input.tenantId === undefined ? null : assertId(input.tenantId, "tenantId");
    const code = assertAgentAuthorizationCode(input.code);
    const codeVerifier = assertCodeVerifier(input.codeVerifier);
    const redirectUri = assertRedirectUri(input.redirectUri);
    const nowIso = assertClock(input.now);
    const codeHash = digestAgentAuthorizationSecret(code);
    const derivedChallenge = deriveCodeChallenge(codeVerifier);
    return this.#atomic(async (tx) => {
      const updated = await tx.query(
        `UPDATE agent_authorization_codes
            SET consumed_at = $2
          WHERE code_hash = $1
            AND consumed_at IS NULL
            AND expires_at > $2
            AND ($3::text IS NULL OR tenant_id = $3)
          RETURNING id, tenant_id, user_principal_id, agent_principal_id,
                    project_id, code_hash, code_challenge, redirect_uri,
                    client_id, label, created_at, expires_at, consumed_at`,
        [codeHash, nowIso, tenantId],
      );
      const row = updated.rows[0];
      if (row === undefined) {
        return null;
      }
      const record = parseAuthorizationRow(row);
      if (
        record.redirect_uri !== redirectUri ||
        !constantTimeDigestEquals(record.code_challenge, derivedChallenge)
      ) {
        // The row is already consumed: neither a retry nor an attacker that
        // observed the code can complete the exchange after a failed PKCE.
        return null;
      }
      return {
        codeId: record.id,
        tenantId: record.tenant_id,
        userId: record.user_principal_id,
        agentId: record.agent_principal_id,
        projectId: record.project_id,
        clientId: record.client_id,
        label: record.label,
      };
    });
  }

  /**
   * Token endpoint: consume the code and issue a device-level `uat-` credential
   * in one transaction. The consumed code is re-verified through its recorded
   * user/agent pair before any credential is minted.
   */
  async exchange(
    input: AgentAuthorizationExchangeInput,
  ): Promise<AgentAuthorizationExchangeResult | null> {
    const requestedTenantId =
      input.tenantId === undefined ? null : assertId(input.tenantId, "tenantId");
    const nowIso = assertClock(input.now);
    const consumed = await this.consumeCode(input);
    if (consumed === null) {
      return null;
    }
    if (requestedTenantId !== null && requestedTenantId !== consumed.tenantId) {
      return null;
    }
    const tenantId = consumed.tenantId;
    try {
      return await this.#atomic(async (tx) => {
        const user = await findPrincipal(tx, consumed.userId);
        if (
          user === null ||
          user.kind !== "user" ||
          user.tenantId !== tenantId
        ) {
          return null;
        }
        const agent = await findPrincipal(tx, consumed.agentId);
        if (
          agent === null ||
          agent.kind !== "agent" ||
          agent.ownerPrincipalId !== user.id ||
          (agent.frozenAt !== undefined && agent.frozenAt !== null)
        ) {
          return null;
        }
        const membership = await findActiveMembership(
          tx,
          consumed.projectId,
          agent.id,
        );
        if (membership === null) {
          return null;
        }
        const issued: UserCredentialIssueResult =
          await this.#userCredentials.issueInTransaction(tx, {
            tenantId,
            actor: user,
            label: consumed.label ?? credentialLabelFor(null, ""),
            ttlSeconds: AGENT_AUTHORIZATION_CREDENTIAL_TTL_SECONDS,
            now: input.now,
          });
        await appendTenantAudit(tx, {
          tenantId,
          action: "agent.authorization.code.redeemed",
          actor: user,
          targetPrincipalId: consumed.agentId,
          details: {
            operation: "agent.authorization.code.redeem",
            authorizationCodeId: consumed.codeId,
            userId: user.id,
            agentId: consumed.agentId,
            projectId: consumed.projectId,
            credentialId: issued.credentialId,
            label: issued.label,
            expiresAt: issued.expiresAt,
          } satisfies JsonObject,
          occurredAt: nowIso,
        });
        return {
          credential: issued.token,
          credentialId: issued.credentialId,
          expiresAt: issued.expiresAt,
          agentId: consumed.agentId,
          projectId: consumed.projectId,
          label: issued.label,
          userId: user.id,
        };
      });
    } catch (error) {
      // Any storage failure after a successful consume is still a failed
      // exchange: the code is burnt and the caller receives a uniform 401.
      if (error instanceof StorageError) {
        return null;
      }
      throw error;
    }
  }
}

export interface AgentAuthorizationRowView {
  readonly codeId: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly agentId: string;
  readonly projectId: string;
  readonly clientId: string;
  readonly label: string | null;
}
