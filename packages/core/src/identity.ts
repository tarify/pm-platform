/**
 * I006 — project identity, principals, memberships and default-deny authorization.
 *
 * SECURITY BOUNDARY: every function in this module is a synchronous pure function.
 * It does not authenticate callers, read the database, generate IDs/timestamps, or
 * cache decisions. The application service must verify the session/OIDC/OAuth/PAT
 * credential, load the current Principal and Membership snapshots from the PM
 * database, construct the AuditContext server-side, and pass those trusted values
 * here. Tool parameters must never be forwarded into actor/audit fields. Re-call
 * `authorizeProjectAction` for every write; never reuse a previous allow decision.
 */
import {
  DomainError,
  requireId,
  requireOneOf,
  requireText,
  requireUtcTimestamp,
} from "./common.js";
import type { EntityId, IsoUtcTimestamp } from "./common.js";

export const PRINCIPAL_KINDS = ["user", "agent", "service"] as const;
export type PrincipalKind = (typeof PRINCIPAL_KINDS)[number];

export const MEMBERSHIP_ROLES = [
  "owner",
  "maintainer",
  "contributor",
  "viewer",
  "agent",
] as const;
export type MembershipRole = (typeof MEMBERSHIP_ROLES)[number];

export const MEMBERSHIP_STATUSES = ["active", "revoked"] as const;
export type MembershipStatus = (typeof MEMBERSHIP_STATUSES)[number];

export const PROJECT_ACTIONS = [
  "project.read",
  "project.update",
  "brief.read",
  "brief.write",
  "brief.expectation.confirm",
  "item.read",
  "item.write",
  "milestone.read",
  "milestone.write",
  "release.read",
  "release.prepare",
  "release.publish",
  "release.discard",
  "decision.read",
  "decision.record",
  "project.policy.update",
] as const;
export type ProjectAction = (typeof PROJECT_ACTIONS)[number];

export interface Project {
  readonly id: EntityId;
  readonly tenantId: EntityId;
  readonly name: string;
  readonly objective: string | null;
  readonly createdAt: IsoUtcTimestamp;
  readonly updatedAt: IsoUtcTimestamp;
}

export interface Principal {
  readonly id: EntityId;
  readonly kind: PrincipalKind;
  readonly tenantId: EntityId;
  readonly displayName: string;
  readonly authSubject: string;
  /**
   * Owning user for `kind:"agent"` principals. Legacy workspace agents may carry
   * null until they are re-issued; every agent created through the agent
   * management path must reference a same-tenant user.
   */
  readonly ownerPrincipalId?: EntityId | null;
  /**
   * Freeze marker for `kind:"agent"` principals (agent credentials): a frozen agent is
   * rejected at declaration time and in every project authorization. Other
   * principal kinds must not carry a value.
   */
  readonly frozenAt?: IsoUtcTimestamp | null;
  readonly createdAt: IsoUtcTimestamp;
  readonly updatedAt: IsoUtcTimestamp;
}

export interface Membership {
  readonly id: EntityId;
  readonly tenantId: EntityId;
  readonly projectId: EntityId;
  readonly principalId: EntityId;
  readonly role: MembershipRole;
  readonly status: MembershipStatus;
  readonly createdAt: IsoUtcTimestamp;
  readonly updatedAt: IsoUtcTimestamp;
  readonly revokedAt: IsoUtcTimestamp | null;
}

/**
 * The represented principal reference used by AuditContext. Only user principals
 * can be represented; agent/service principals cannot be delegated to.
 */
export interface PrincipalReference {
  readonly id: EntityId;
  readonly kind: "user";
  readonly tenantId: EntityId;
}

export interface AuditContext {
  readonly actorId: EntityId;
  readonly actorKind: PrincipalKind;
  readonly tenantId: EntityId;
  readonly authSubject: string;
  readonly onBehalfOf: PrincipalReference | null;
  readonly clientId: string;
  readonly requestId: string;
  readonly correlationId: string;
}

export interface CreateProjectInput {
  readonly id: EntityId;
  readonly tenantId: EntityId;
  readonly name: string;
  readonly objective?: string | null;
  readonly createdAt: IsoUtcTimestamp;
}

export interface UpdateProjectInput {
  readonly project: Project;
  readonly name?: string;
  readonly objective?: string | null;
  readonly updatedAt: IsoUtcTimestamp;
}

export interface CreatePrincipalInput {
  readonly id: EntityId;
  readonly kind: PrincipalKind;
  readonly tenantId: EntityId;
  readonly displayName: string;
  readonly authSubject: string;
  readonly ownerPrincipalId?: EntityId | null;
  readonly frozenAt?: IsoUtcTimestamp | null;
  readonly createdAt: IsoUtcTimestamp;
}

export interface ChangePrincipalFrozenStateInput {
  readonly principal: Principal;
  readonly frozenAt: IsoUtcTimestamp | null;
  readonly updatedAt: IsoUtcTimestamp;
}

export interface UpdatePrincipalDisplayNameInput {
  readonly principal: Principal;
  readonly displayName: string;
  readonly updatedAt: IsoUtcTimestamp;
}

export interface GrantMembershipInput {
  readonly id: EntityId;
  readonly tenantId: EntityId;
  readonly projectId: EntityId;
  readonly principalId: EntityId;
  readonly role: MembershipRole;
  readonly createdAt: IsoUtcTimestamp;
}

export interface ChangeMembershipRoleInput {
  readonly membership: Membership;
  readonly role: MembershipRole;
  readonly updatedAt: IsoUtcTimestamp;
}

export interface RevokeMembershipInput {
  readonly membership: Membership;
  readonly revokedAt: IsoUtcTimestamp;
}

/**
 * Request correlation fields are supplied by the application layer. The actor
 * identity fields are always derived from `actor`; identity claims embedded in
 * extra input properties are ignored rather than trusted.
 *
 * `createAuditContext` copies the already-authenticated Principal. It does not
 * authenticate anything by itself, and a returned AuditContext is not proof that
 * authentication happened.
 */
export interface CreateAuditContextInput {
  readonly actor: Principal;
  readonly clientId: string;
  readonly requestId: string;
  readonly correlationId: string;
  readonly onBehalfOf?: PrincipalReference | null;
}

/**
 * The application service builds this from the authenticated actor, the current
 * database snapshots, and the server-side AuditContext. No field here can assert
 * `allowed` or an owner boolean; the decision is recomputed on every call.
 */
export interface AuthorizationInput {
  readonly actor: Principal;
  readonly audit: AuditContext;
  readonly project: Project;
  readonly actorMembership: Membership | null;
  readonly representedPrincipal?: Principal | null;
  readonly representedMembership?: Membership | null;
  readonly action: ProjectAction;
}

export const AUTHORIZATION_DENY_REASONS = [
  "INVALID_INPUT",
  "AUDIT_CONTEXT_MISMATCH",
  "TENANT_MISMATCH",
  "ACTOR_MEMBERSHIP_UNAVAILABLE",
  "ROLE_KIND_MISMATCH",
  "ACTOR_FROZEN",
  "DELEGATION_NOT_ALLOWED",
  "DELEGATION_MISMATCH",
  "REPRESENTED_MEMBERSHIP_UNAVAILABLE",
  "UNKNOWN_ACTION",
  "ACTION_NOT_PERMITTED",
] as const;
export type AuthorizationDenyReason =
  (typeof AUTHORIZATION_DENY_REASONS)[number];

export interface AuthorizationAllowed {
  readonly allowed: true;
  readonly action: ProjectAction;
  readonly actorRole: MembershipRole;
  readonly representedRole: MembershipRole | null;
}

export interface AuthorizationDenied {
  readonly allowed: false;
  readonly action: string;
  readonly reason: AuthorizationDenyReason;
}

export type AuthorizationResult = AuthorizationAllowed | AuthorizationDenied;

const PRINCIPAL_KIND_SET: ReadonlySet<string> = new Set<string>(
  PRINCIPAL_KINDS,
);
const MEMBERSHIP_ROLE_SET: ReadonlySet<string> = new Set<string>(
  MEMBERSHIP_ROLES,
);
const MEMBERSHIP_STATUS_SET: ReadonlySet<string> = new Set<string>(
  MEMBERSHIP_STATUSES,
);
const PROJECT_ACTION_SET: ReadonlySet<string> = new Set<string>(PROJECT_ACTIONS);

// This is an allow-list built from the frozen authorization matrix. Unknown future
// actions are not in any set and therefore default to deny. Never invert this
// into "everything is allowed except a short deny-list".
const READ_ACTIONS: readonly ProjectAction[] = [
  "project.read",
  "brief.read",
  "item.read",
  "milestone.read",
  "release.read",
  "decision.read",
];

const ROLE_PERMISSIONS: Readonly<
  Record<MembershipRole, ReadonlySet<ProjectAction>>
> = {
  viewer: new Set<ProjectAction>(READ_ACTIONS),
  contributor: new Set<ProjectAction>([
    ...READ_ACTIONS,
    "brief.write",
    "item.write",
  ]),
  maintainer: new Set<ProjectAction>([
    ...READ_ACTIONS,
    "brief.write",
    "item.write",
    "decision.record",
    "project.update",
    "milestone.write",
    "release.prepare",
  ]),
  owner: new Set<ProjectAction>([
    ...READ_ACTIONS,
    "brief.write",
    "item.write",
    "decision.record",
    "project.update",
    "milestone.write",
    "release.prepare",
    "brief.expectation.confirm",
    "release.publish",
    "release.discard",
    "project.policy.update",
  ]),
  // The agent role deliberately mirrors maintainer, never owner-only actions.
  agent: new Set<ProjectAction>([
    ...READ_ACTIONS,
    "brief.write",
    "item.write",
    "decision.record",
    "project.update",
    "milestone.write",
    "release.prepare",
  ]),
};

const CREDENTIAL_FIELD_FRAGMENTS = [
  "password",
  "passwd",
  "token",
  "secret",
  "credential",
  "apikey",
  "privatekey",
  "authorization",
] as const;

function isNonEmptyText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isUtcTimestamp(value: unknown): value is IsoUtcTimestamp {
  if (typeof value !== "string") {
    return false;
  }
  try {
    requireUtcTimestamp(value, "value");
    return true;
  } catch {
    return false;
  }
}

function isCredentialFieldName(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[_-]/gu, "");
  return CREDENTIAL_FIELD_FRAGMENTS.some((fragment) =>
    normalized.includes(fragment),
  );
}

function requireAuthSubject(value: unknown, field: string): string {
  const authSubject = requireText(value, field);
  if (authSubject !== value) {
    throw new DomainError(
      "INVALID_AUTH_SUBJECT",
      `${field} must not have surrounding whitespace.`,
      field,
    );
  }
  return authSubject;
}

function isPrincipalKind(value: unknown): value is PrincipalKind {
  return typeof value === "string" && PRINCIPAL_KIND_SET.has(value);
}

function isMembershipRole(value: unknown): value is MembershipRole {
  return typeof value === "string" && MEMBERSHIP_ROLE_SET.has(value);
}

function isMembershipStatus(value: unknown): value is MembershipStatus {
  return typeof value === "string" && MEMBERSHIP_STATUS_SET.has(value);
}

function isProjectAction(value: unknown): value is ProjectAction {
  return typeof value === "string" && PROJECT_ACTION_SET.has(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPrincipalReference(value: unknown): value is PrincipalReference {
  return (
    isRecord(value) &&
    isNonEmptyText(value.id) &&
    value.kind === "user" &&
    isNonEmptyText(value.tenantId)
  );
}

function isPrincipalSnapshot(value: unknown): value is Principal {
  return (
    isRecord(value) &&
    isNonEmptyText(value.id) &&
    isPrincipalKind(value.kind) &&
    isNonEmptyText(value.tenantId) &&
    isNonEmptyText(value.displayName) &&
    isNonEmptyText(value.authSubject) &&
    (value.ownerPrincipalId === undefined ||
      value.ownerPrincipalId === null ||
      isNonEmptyText(value.ownerPrincipalId)) &&
    (value.kind === "agent" ||
      value.ownerPrincipalId === undefined ||
      value.ownerPrincipalId === null) &&
    (value.frozenAt === undefined ||
      value.frozenAt === null ||
      isUtcTimestamp(value.frozenAt)) &&
    (value.kind === "agent" ||
      value.frozenAt === undefined ||
      value.frozenAt === null) &&
    isUtcTimestamp(value.createdAt) &&
    isUtcTimestamp(value.updatedAt)
  );
}

function isMembershipSnapshot(value: unknown): value is Membership {
  return (
    isRecord(value) &&
    isNonEmptyText(value.id) &&
    isNonEmptyText(value.tenantId) &&
    isNonEmptyText(value.projectId) &&
    isNonEmptyText(value.principalId) &&
    isMembershipRole(value.role) &&
    isMembershipStatus(value.status) &&
    (value.revokedAt === null || isUtcTimestamp(value.revokedAt)) &&
    isUtcTimestamp(value.createdAt) &&
    isUtcTimestamp(value.updatedAt)
  );
}

function isProjectSnapshot(value: unknown): value is Project {
  return (
    isRecord(value) &&
    isNonEmptyText(value.id) &&
    isNonEmptyText(value.tenantId) &&
    isNonEmptyText(value.name) &&
    (value.objective === null || isNonEmptyText(value.objective)) &&
    isUtcTimestamp(value.createdAt) &&
    isUtcTimestamp(value.updatedAt)
  );
}

function isAuditContextSnapshot(value: unknown): value is AuditContext {
  return (
    isRecord(value) &&
    isNonEmptyText(value.actorId) &&
    isPrincipalKind(value.actorKind) &&
    isNonEmptyText(value.tenantId) &&
    isNonEmptyText(value.authSubject) &&
    (value.onBehalfOf === null || isPrincipalReference(value.onBehalfOf)) &&
    isNonEmptyText(value.clientId) &&
    isNonEmptyText(value.requestId) &&
    isNonEmptyText(value.correlationId)
  );
}

function roleAllows(role: MembershipRole, action: ProjectAction): boolean {
  return ROLE_PERMISSIONS[role]?.has(action) ?? false;
}

function normalizeNullableText(
  value: string | null | undefined,
  field: string,
): string | null {
  return value === undefined || value === null
    ? null
    : requireText(value, field);
}

function assertNoCredentialFields(value: unknown, field: string): void {
  if (!isRecord(value)) {
    return;
  }
  for (const key of Object.keys(value)) {
    if (isCredentialFieldName(key)) {
      throw new DomainError(
        "CREDENTIALS_NOT_ACCEPTED",
        `${field} must not contain credential fields.`,
        field,
      );
    }
  }
}

function assertPrincipalSnapshot(principal: Principal): void {
  if (!isPrincipalSnapshot(principal)) {
    throw new DomainError(
      "INVALID_PRINCIPAL",
      "principal must be a complete principal snapshot.",
      "principal",
    );
  }
  requireId(principal.id, "principal.id");
  requireOneOf(principal.kind, PRINCIPAL_KINDS, "principal.kind");
  requireId(principal.tenantId, "principal.tenantId");
  requireText(principal.displayName, "principal.displayName");
  requireAuthSubject(principal.authSubject, "principal.authSubject");
  if (principal.ownerPrincipalId !== undefined && principal.ownerPrincipalId !== null) {
    requireId(principal.ownerPrincipalId, "principal.ownerPrincipalId");
  }
  if (
    principal.kind !== "agent" &&
    principal.ownerPrincipalId !== undefined &&
    principal.ownerPrincipalId !== null
  ) {
    throw new DomainError(
      "INVALID_PRINCIPAL",
      "Only agent principals may declare an ownerPrincipalId.",
      "principal.ownerPrincipalId",
    );
  }
  if (principal.frozenAt !== undefined && principal.frozenAt !== null) {
    requireUtcTimestamp(principal.frozenAt, "principal.frozenAt");
    if (principal.kind !== "agent") {
      throw new DomainError(
        "INVALID_PRINCIPAL",
        "Only agent principals may be frozen.",
        "principal.frozenAt",
      );
    }
  }
  requireUtcTimestamp(principal.createdAt, "principal.createdAt");
  requireUtcTimestamp(principal.updatedAt, "principal.updatedAt");
}

function assertProjectSnapshot(project: Project): void {
  if (!isProjectSnapshot(project)) {
    throw new DomainError(
      "INVALID_PROJECT",
      "project must be a complete project snapshot.",
      "project",
    );
  }
  requireId(project.id, "project.id");
  requireId(project.tenantId, "project.tenantId");
  requireText(project.name, "project.name");
  if (project.objective !== null) {
    requireText(project.objective, "project.objective");
  }
  requireUtcTimestamp(project.createdAt, "project.createdAt");
  requireUtcTimestamp(project.updatedAt, "project.updatedAt");
}

function assertMembershipSnapshot(membership: Membership): void {
  if (!isMembershipSnapshot(membership)) {
    throw new DomainError(
      "INVALID_MEMBERSHIP",
      "membership must be a complete membership snapshot.",
      "membership",
    );
  }
  requireId(membership.id, "membership.id");
  requireId(membership.tenantId, "membership.tenantId");
  requireId(membership.projectId, "membership.projectId");
  requireId(membership.principalId, "membership.principalId");
  requireOneOf(membership.role, MEMBERSHIP_ROLES, "membership.role");
  requireOneOf(membership.status, MEMBERSHIP_STATUSES, "membership.status");
  if (membership.revokedAt !== null) {
    requireUtcTimestamp(membership.revokedAt, "membership.revokedAt");
  }
  requireUtcTimestamp(membership.createdAt, "membership.createdAt");
  requireUtcTimestamp(membership.updatedAt, "membership.updatedAt");
  if (membership.status === "active" && membership.revokedAt !== null) {
    throw new DomainError(
      "INVALID_MEMBERSHIP",
      "An active membership must not have revokedAt.",
      "membership.revokedAt",
    );
  }
  if (membership.status === "revoked" && membership.revokedAt === null) {
    throw new DomainError(
      "INVALID_MEMBERSHIP",
      "A revoked membership must have revokedAt.",
      "membership.revokedAt",
    );
  }
}

export function createProject(input: CreateProjectInput): Project {
  const createdAt = requireUtcTimestamp(input.createdAt, "createdAt");
  return {
    id: requireId(input.id, "id"),
    tenantId: requireId(input.tenantId, "tenantId"),
    name: requireText(input.name, "name"),
    objective: normalizeNullableText(input.objective, "objective"),
    createdAt,
    updatedAt: createdAt,
  };
}

export function updateProject(input: UpdateProjectInput): Project {
  const project = input.project;
  assertProjectSnapshot(project);
  return {
    id: project.id,
    tenantId: project.tenantId,
    name:
      input.name === undefined
        ? project.name
        : requireText(input.name, "name"),
    objective:
      input.objective === undefined
        ? project.objective
        : normalizeNullableText(input.objective, "objective"),
    createdAt: project.createdAt,
    updatedAt: requireUtcTimestamp(input.updatedAt, "updatedAt"),
  };
}

export function createPrincipal(input: CreatePrincipalInput): Principal {
  assertNoCredentialFields(input, "input");
  const createdAt = requireUtcTimestamp(input.createdAt, "createdAt");
  const kind = requireOneOf(input.kind, PRINCIPAL_KINDS, "kind");
  const owner =
    input.ownerPrincipalId === undefined || input.ownerPrincipalId === null
      ? null
      : requireId(input.ownerPrincipalId, "ownerPrincipalId");
  if (kind === "agent" && owner === null) {
    throw new DomainError(
      "INVALID_OWNER_PRINCIPAL",
      "An agent principal must declare the owning user.",
      "ownerPrincipalId",
    );
  }
  if (kind !== "agent" && owner !== null) {
    throw new DomainError(
      "INVALID_OWNER_PRINCIPAL",
      "Only agent principals may declare an ownerPrincipalId.",
      "ownerPrincipalId",
    );
  }
  const frozenAt =
    input.frozenAt === undefined || input.frozenAt === null
      ? null
      : requireUtcTimestamp(input.frozenAt, "frozenAt");
  if (frozenAt !== null && kind !== "agent") {
    throw new DomainError(
      "INVALID_PRINCIPAL",
      "Only agent principals may be frozen.",
      "frozenAt",
    );
  }
  return {
    id: requireId(input.id, "id"),
    kind,
    tenantId: requireId(input.tenantId, "tenantId"),
    displayName: requireText(input.displayName, "displayName"),
    authSubject: requireAuthSubject(input.authSubject, "authSubject"),
    ownerPrincipalId: owner,
    frozenAt,
    createdAt,
    updatedAt: createdAt,
  };
}

export function updatePrincipalDisplayName(
  input: UpdatePrincipalDisplayNameInput,
): Principal {
  const principal = input.principal;
  assertNoCredentialFields(input, "input");
  assertPrincipalSnapshot(principal);
  return {
    id: principal.id,
    kind: principal.kind,
    tenantId: principal.tenantId,
    displayName: requireText(input.displayName, "displayName"),
    authSubject: principal.authSubject,
    ownerPrincipalId: principal.ownerPrincipalId ?? null,
    frozenAt: principal.frozenAt ?? null,
    createdAt: principal.createdAt,
    updatedAt: requireUtcTimestamp(input.updatedAt, "updatedAt"),
  };
}

export function changePrincipalFrozenState(
  input: ChangePrincipalFrozenStateInput,
): Principal {
  const principal = input.principal;
  assertNoCredentialFields(input, "input");
  assertPrincipalSnapshot(principal);
  if (principal.kind !== "agent") {
    throw new DomainError(
      "INVALID_PRINCIPAL",
      "Only agent principals may be frozen.",
      "principal",
    );
  }
  const frozenAt =
    input.frozenAt === null
      ? null
      : requireUtcTimestamp(input.frozenAt, "frozenAt");
  return {
    id: principal.id,
    kind: principal.kind,
    tenantId: principal.tenantId,
    displayName: principal.displayName,
    authSubject: principal.authSubject,
    ownerPrincipalId: principal.ownerPrincipalId ?? null,
    frozenAt,
    createdAt: principal.createdAt,
    updatedAt: requireUtcTimestamp(input.updatedAt, "updatedAt"),
  };
}

export function grantMembership(input: GrantMembershipInput): Membership {
  const createdAt = requireUtcTimestamp(input.createdAt, "createdAt");
  return {
    id: requireId(input.id, "id"),
    tenantId: requireId(input.tenantId, "tenantId"),
    projectId: requireId(input.projectId, "projectId"),
    principalId: requireId(input.principalId, "principalId"),
    role: requireOneOf(input.role, MEMBERSHIP_ROLES, "role"),
    status: "active",
    createdAt,
    updatedAt: createdAt,
    revokedAt: null,
  };
}

export function changeMembershipRole(
  input: ChangeMembershipRoleInput,
): Membership {
  const membership = input.membership;
  assertMembershipSnapshot(membership);
  if (membership.status !== "active" || membership.revokedAt !== null) {
    throw new DomainError(
      "MEMBERSHIP_NOT_ACTIVE",
      "Only an active membership can change role.",
      "membership",
    );
  }
  return {
    id: membership.id,
    tenantId: membership.tenantId,
    projectId: membership.projectId,
    principalId: membership.principalId,
    role: requireOneOf(input.role, MEMBERSHIP_ROLES, "role"),
    status: "active",
    createdAt: membership.createdAt,
    updatedAt: requireUtcTimestamp(input.updatedAt, "updatedAt"),
    revokedAt: null,
  };
}

export function revokeMembership(input: RevokeMembershipInput): Membership {
  const membership = input.membership;
  assertMembershipSnapshot(membership);
  if (membership.status !== "active" || membership.revokedAt !== null) {
    throw new DomainError(
      "MEMBERSHIP_NOT_ACTIVE",
      "Only an active membership can be revoked.",
      "membership",
    );
  }
  const revokedAt = requireUtcTimestamp(input.revokedAt, "revokedAt");
  return {
    id: membership.id,
    tenantId: membership.tenantId,
    projectId: membership.projectId,
    principalId: membership.principalId,
    role: membership.role,
    status: "revoked",
    createdAt: membership.createdAt,
    updatedAt: revokedAt,
    revokedAt,
  };
}

/**
 * Builds a server-side AuditContext from an already-authenticated Principal.
 * The identity fields are copied from `actor`; they are never accepted from the
 * request. Only an agent principal may name a same-tenant user in onBehalfOf.
 *
 * This function cannot prove that authentication happened: the application layer
 * is responsible for constructing the trusted `actor` input.
 */
export function createAuditContext(
  input: CreateAuditContextInput,
): AuditContext {
  assertNoCredentialFields(input, "input");
  const actor = input.actor;
  assertNoCredentialFields(actor, "actor");
  assertPrincipalSnapshot(actor);

  const onBehalfOf = input.onBehalfOf ?? null;
  if (onBehalfOf !== null) {
    if (actor.kind !== "agent") {
      throw new DomainError(
        "ON_BEHALF_OF_NOT_ALLOWED",
        "Only an agent principal may act on behalf of a user.",
        "onBehalfOf",
      );
    }
    if (!isPrincipalReference(onBehalfOf)) {
      throw new DomainError(
        "INVALID_ON_BEHALF_OF",
        "onBehalfOf must reference a user principal.",
        "onBehalfOf",
      );
    }
    if (onBehalfOf.tenantId !== actor.tenantId) {
      throw new DomainError(
        "ON_BEHALF_OF_TENANT_MISMATCH",
        "An agent may only represent a user in the same tenant.",
        "onBehalfOf",
      );
    }
  }

  return {
    actorId: actor.id,
    actorKind: actor.kind,
    tenantId: actor.tenantId,
    authSubject: actor.authSubject,
    onBehalfOf:
      onBehalfOf === null
        ? null
        : {
            id: onBehalfOf.id,
            kind: "user",
            tenantId: onBehalfOf.tenantId,
          },
    clientId: requireText(input.clientId, "clientId"),
    requestId: requireText(input.requestId, "requestId"),
    correlationId: requireText(input.correlationId, "correlationId"),
  };
}

/**
 * Recomputes a project authorization decision from the supplied snapshots.
 * The function never consults a cache and never trusts a caller-provided allow
 * flag. Missing, forged, cross-tenant, cross-project, revoked, role/kind
 * mismatched, or unknown inputs are denied explicitly.
 */
export function authorizeProjectAction(
  input: AuthorizationInput,
): AuthorizationResult {
  const raw: unknown = input;
  if (!isRecord(raw)) {
    return { allowed: false, action: "", reason: "INVALID_INPUT" };
  }

  const action = typeof raw.action === "string" ? raw.action : "";
  const deny = (reason: AuthorizationDenyReason): AuthorizationDenied => ({
    allowed: false,
    action,
    reason,
  });

  const actor = raw.actor;
  const audit = raw.audit;
  const project = raw.project;
  if (
    !isPrincipalSnapshot(actor) ||
    !isAuditContextSnapshot(audit) ||
    !isProjectSnapshot(project)
  ) {
    return deny("INVALID_INPUT");
  }

  // 1. The server-built AuditContext must describe exactly this actor, and the
  //    project must belong to the actor's tenant.
  if (
    audit.actorId !== actor.id ||
    audit.actorKind !== actor.kind ||
    audit.tenantId !== actor.tenantId ||
    audit.authSubject !== actor.authSubject
  ) {
    return deny("AUDIT_CONTEXT_MISMATCH");
  }
  if (project.tenantId !== actor.tenantId) {
    return deny("TENANT_MISMATCH");
  }

  // 2. The actor membership must be the current active snapshot and all three
  //    foreign keys must match. Missing/revoked/cross-project/cross-tenant
  //    memberships deliberately share one reason so other projects' membership
  //    existence is not disclosed.
  const actorMembership = raw.actorMembership;
  if (actorMembership === null || !isMembershipSnapshot(actorMembership)) {
    return deny("ACTOR_MEMBERSHIP_UNAVAILABLE");
  }
  if (
    actorMembership.status !== "active" ||
    actorMembership.revokedAt !== null ||
    actorMembership.tenantId !== actor.tenantId ||
    actorMembership.projectId !== project.id ||
    actorMembership.principalId !== actor.id
  ) {
    return deny("ACTOR_MEMBERSHIP_UNAVAILABLE");
  }

  // 3. The agent role is reserved for agent principals; agent principals cannot
  //    use user/service roles. Owner is human-only: service principals top out at
  //    maintainer so owner-only actions retain human confirmation.
  if (actorMembership.role === "agent" && actor.kind !== "agent") {
    return deny("ROLE_KIND_MISMATCH");
  }
  if (actor.kind === "agent" && actorMembership.role !== "agent") {
    return deny("ROLE_KIND_MISMATCH");
  }
  if (actorMembership.role === "owner" && actor.kind !== "user") {
    return deny("ROLE_KIND_MISMATCH");
  }

  // A frozen agent is rejected before any action evaluation. The check lives in
  // the same authorization read as the write, so freezing takes effect on the
  // next call without a client restart (agent credentials).
  if (
    actor.kind === "agent" &&
    actor.frozenAt !== undefined &&
    actor.frozenAt !== null
  ) {
    return deny("ACTOR_FROZEN");
  }

  if (!isProjectAction(action)) {
    return deny("UNKNOWN_ACTION");
  }

  const onBehalfOf = audit.onBehalfOf;
  const representedPrincipal = raw.representedPrincipal ?? null;
  const representedMembership = raw.representedMembership ?? null;
  const hasRepresented =
    representedPrincipal !== null || representedMembership !== null;

  // 4. Non-agent principals cannot delegate at all.
  if (actor.kind !== "agent") {
    if (onBehalfOf !== null || hasRepresented) {
      return deny("DELEGATION_NOT_ALLOWED");
    }
    if (!roleAllows(actorMembership.role, action)) {
      return deny("ACTION_NOT_PERMITTED");
    }
    return {
      allowed: true,
      action,
      actorRole: actorMembership.role,
      representedRole: null,
    };
  }

  // 5. An agent without a delegation is evaluated only on the agent matrix.
  if (onBehalfOf === null) {
    if (hasRepresented) {
      return deny("DELEGATION_MISMATCH");
    }
    if (!roleAllows(actorMembership.role, action)) {
      return deny("ACTION_NOT_PERMITTED");
    }
    return {
      allowed: true,
      action,
      actorRole: actorMembership.role,
      representedRole: null,
    };
  }

  // 6. A delegated agent must have an internally consistent represented user and
  //    represented membership in the same tenant and project.
  if (representedPrincipal === null || representedMembership === null) {
    return deny("DELEGATION_MISMATCH");
  }
  if (
    !isPrincipalSnapshot(representedPrincipal) ||
    !isPrincipalReference(onBehalfOf)
  ) {
    return deny("DELEGATION_MISMATCH");
  }
  if (
    onBehalfOf.id !== representedPrincipal.id ||
    onBehalfOf.tenantId !== representedPrincipal.tenantId ||
    onBehalfOf.kind !== representedPrincipal.kind
  ) {
    return deny("DELEGATION_MISMATCH");
  }
  if (
    representedPrincipal.kind !== "user" ||
    representedPrincipal.tenantId !== actor.tenantId
  ) {
    return deny("DELEGATION_MISMATCH");
  }
  // An agent with a recorded owner may only represent that owner. Legacy
  // workspace agents (ownerPrincipalId absent) keep the old delegation-free path.
  if (
    actor.ownerPrincipalId !== undefined &&
    actor.ownerPrincipalId !== null &&
    actor.ownerPrincipalId !== representedPrincipal.id
  ) {
    return deny("DELEGATION_MISMATCH");
  }

  if (!isMembershipSnapshot(representedMembership)) {
    return deny("REPRESENTED_MEMBERSHIP_UNAVAILABLE");
  }
  if (
    representedMembership.status !== "active" ||
    representedMembership.revokedAt !== null ||
    representedMembership.tenantId !== representedPrincipal.tenantId ||
    representedMembership.projectId !== project.id ||
    representedMembership.principalId !== representedPrincipal.id
  ) {
    return deny("REPRESENTED_MEMBERSHIP_UNAVAILABLE");
  }
  if (representedMembership.role === "agent") {
    // A user principal cannot hold the agent role.
    return deny("REPRESENTED_MEMBERSHIP_UNAVAILABLE");
  }

  // 7. Effective permission is the intersection of the agent matrix and the
  //    represented user's matrix. Delegation never widens the agent's rights,
  //    so representing an owner still cannot perform owner-only actions.
  if (
    !roleAllows(actorMembership.role, action) ||
    !roleAllows(representedMembership.role, action)
  ) {
    return deny("ACTION_NOT_PERMITTED");
  }
  return {
    allowed: true,
    action,
    actorRole: actorMembership.role,
    representedRole: representedMembership.role,
  };
}

/**
 * Throws DomainError("AUTHORIZATION_DENIED") on any deny decision. The message is
 * intentionally generic and does not disclose membership details from other
 * projects. On allow it returns void.
 */
export function assertProjectAction(input: AuthorizationInput): void {
  const decision = authorizeProjectAction(input);
  if (decision.allowed) {
    return;
  }
  throw new DomainError(
    "AUTHORIZATION_DENIED",
    "Project action is not authorized for the supplied actor context.",
  );
}