import type { PGlite } from "@electric-sql/pglite";
import {
  createAuditContext,
  createPrincipal,
  createProject,
  grantMembership,
  revokeMembership,
} from "@pm-platform/core";
import type {
  AuditContext,
  Membership,
  MembershipRole,
  Principal,
  PrincipalReference,
  Project,
  ProjectAction,
} from "@pm-platform/core";
import type {
  BootstrapProjectInput,
  EntityChange,
  EntityType,
  JsonObject,
  OutboxEventInput,
  ProjectUpdate,
  WriteRequest,
} from "@pm-platform/storage";

export const CREATED = "2026-12-02T00:00:00.000Z";
export const OCCURRED = "2026-12-02T00:00:01.000Z";
export const REVOKED_AT = "2026-12-02T00:00:02.000Z";
export const LATER = "2026-12-03T00:00:00.000Z";

export interface IdentityFixture {
  readonly project: Project;
  readonly principal: Principal;
  readonly membership: Membership;
  readonly audit: AuditContext;
}

export interface IdentityOptions {
  readonly suffix?: string;
  readonly tenantId?: string;
}

export function createIdentity(options: IdentityOptions = {}): IdentityFixture {
  const suffix = options.suffix ?? "one";
  const tenantId = options.tenantId ?? `tenant-${suffix}`;
  const project = createProject({
    id: `project-${suffix}`,
    tenantId,
    name: `Project ${suffix}`,
    createdAt: CREATED,
  });
  const principal = createPrincipal({
    id: `user-${suffix}`,
    kind: "user",
    tenantId,
    displayName: `User ${suffix}`,
    authSubject: `oidc|${suffix}`,
    createdAt: CREATED,
  });
  const membership = grantMembership({
    id: `membership-${suffix}`,
    tenantId,
    projectId: project.id,
    principalId: principal.id,
    role: "owner",
    createdAt: CREATED,
  });
  const audit = createAuditContext({
    actor: principal,
    clientId: `client-${suffix}`,
    requestId: `request-${suffix}-1`,
    correlationId: `correlation-${suffix}-1`,
  });
  return { project, principal, membership, audit };
}

export interface AuditOptions {
  readonly requestId?: string;
  readonly correlationId?: string;
  readonly clientId?: string;
  readonly onBehalfOf?: PrincipalReference | null;
}

export function createAudit(
  principal: Principal,
  options: AuditOptions = {},
): AuditContext {
  return createAuditContext({
    actor: principal,
    clientId: options.clientId ?? "client-test",
    requestId: options.requestId ?? "request-test",
    correlationId: options.correlationId ?? "correlation-test",
    ...(options.onBehalfOf === undefined
      ? {}
      : { onBehalfOf: options.onBehalfOf }),
  });
}

export interface BootstrapOptions {
  readonly audit?: AuditContext;
  readonly idempotencyKey?: string;
  readonly eventId?: string;
  readonly occurredAt?: string;
  readonly auditDetails?: JsonObject | null;
  readonly outbox?: readonly OutboxEventInput[];
}

export function bootstrapInput(
  identity: IdentityFixture,
  options: BootstrapOptions = {},
): BootstrapProjectInput {
  return {
    project: identity.project,
    principal: identity.principal,
    membership: identity.membership,
    audit: options.audit ?? identity.audit,
    idempotencyKey:
      options.idempotencyKey ?? `bootstrap-${identity.project.id}`,
    eventId: options.eventId ?? `bootstrap-event-${identity.project.id}`,
    occurredAt: options.occurredAt ?? OCCURRED,
    auditDetails: options.auditDetails ?? null,
    outbox: options.outbox ?? [],
  };
}

export interface WriteOptions {
  readonly expectedRevision: number;
  readonly idempotencyKey: string;
  readonly eventId: string;
  readonly changes?: readonly EntityChange[];
  readonly projectUpdate?: ProjectUpdate;
  readonly action?: ProjectAction;
  readonly commandType?: string;
  readonly occurredAt?: string;
  readonly audit?: AuditContext;
  readonly auditDetails?: JsonObject | null;
  readonly auditEntityType?: EntityType | null;
  readonly auditEntityId?: string | null;
  readonly outbox?: readonly OutboxEventInput[];
  readonly commandInput?: JsonObject;
}

export function writeInput(
  identity: IdentityFixture,
  options: WriteOptions,
): WriteRequest {
  return {
    projectId: identity.project.id,
    expectedRevision: options.expectedRevision,
    idempotencyKey: options.idempotencyKey,
    commandType: options.commandType ?? "item.write",
    action: options.action ?? "item.write",
    audit: options.audit ?? identity.audit,
    eventId: options.eventId,
    occurredAt: options.occurredAt ?? OCCURRED,
    auditDetails: options.auditDetails ?? null,
    changes: options.changes ?? [],
    outbox: options.outbox ?? [],
    ...(options.projectUpdate === undefined
      ? {}
      : { projectUpdate: options.projectUpdate }),
    ...(options.auditEntityType === undefined
      ? {}
      : { auditEntityType: options.auditEntityType }),
    ...(options.auditEntityId === undefined
      ? {}
      : { auditEntityId: options.auditEntityId }),
    ...(options.commandInput === undefined
      ? {}
      : { commandInput: options.commandInput }),
  };
}

export function itemData(
  entityId: string,
  title = `Item ${entityId}`,
): JsonObject {
  return { id: entityId, title, status: "todo" };
}

export function itemInsert(
  entityId: string,
  options: {
    readonly title?: string;
    readonly data?: JsonObject;
    readonly createdAt?: string;
    readonly updatedAt?: string;
  } = {},
): EntityChange {
  return {
    op: "insert",
    entityType: "item",
    entityId,
    data: options.data ?? itemData(entityId, options.title),
    createdAt: options.createdAt ?? OCCURRED,
    updatedAt: options.updatedAt ?? OCCURRED,
  };
}

export function itemReplace(
  entityId: string,
  options: {
    readonly title?: string;
    readonly data?: JsonObject;
    readonly updatedAt?: string;
  } = {},
): EntityChange {
  return {
    op: "replace",
    entityType: "item",
    entityId,
    data: options.data ?? itemData(entityId, options.title),
    updatedAt: options.updatedAt ?? OCCURRED,
  };
}

export function itemDelete(entityId: string): EntityChange {
  return { op: "delete", entityType: "item", entityId };
}

export function outboxEvent(
  id: string,
  options: {
    readonly payload?: JsonObject;
    readonly maxAttempts?: number;
    readonly availableAt?: string;
  } = {},
): OutboxEventInput {
  return {
    id,
    payload: options.payload ?? { itemId: id },
    ...(options.maxAttempts === undefined
      ? {}
      : { maxAttempts: options.maxAttempts }),
    ...(options.availableAt === undefined
      ? {}
      : { availableAt: options.availableAt }),
  };
}

export type TableName =
  | "projects"
  | "principals"
  | "memberships"
  | "entities"
  | "audit_events"
  | "idempotency_records"
  | "outbox_events"
  | "schema_migrations";

export async function countRows(
  db: PGlite,
  table: TableName,
): Promise<number> {
  const result = await db.query<{ count: number }>(
    `SELECT COUNT(*)::integer AS count FROM ${table}`,
  );
  return result.rows[0]?.count ?? -1;
}

export async function readRevision(
  db: PGlite,
  projectId: string,
): Promise<number | undefined> {
  const result = await db.query<{ revision: number | string | bigint }>(
    "SELECT revision FROM projects WHERE id = $1",
    [projectId],
  );
  const value = result.rows[0]?.revision;
  return value === undefined ? undefined : Number(value);
}

export async function insertPrincipalRow(
  db: PGlite,
  principal: Principal,
): Promise<void> {
  await db.query(
    `INSERT INTO principals (id, tenant_id, data, owner_principal_id, created_at, updated_at)
     VALUES ($1, $2, $3::jsonb, $4, $5, $6)`,
    [
      principal.id,
      principal.tenantId,
      JSON.stringify(principal),
      principal.ownerPrincipalId ?? null,
      principal.createdAt,
      principal.updatedAt,
    ],
  );
}

export async function insertMembershipRow(
  db: PGlite,
  membership: Membership,
): Promise<void> {
  await db.query(
    `INSERT INTO memberships (
       id, tenant_id, project_id, principal_id, role, status, data,
       created_at, updated_at, revoked_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10)`,
    [
      membership.id,
      membership.tenantId,
      membership.projectId,
      membership.principalId,
      membership.role,
      membership.status,
      JSON.stringify(membership),
      membership.createdAt,
      membership.updatedAt,
      membership.revokedAt,
    ],
  );
}

export async function revokeMembershipRow(
  db: PGlite,
  membership: Membership,
  revokedAt = REVOKED_AT,
): Promise<Membership> {
  const revoked = revokeMembership({ membership, revokedAt });
  await db.query(
    `UPDATE memberships
     SET status = $2, revoked_at = $3, updated_at = $3, data = $4::jsonb
     WHERE id = $1`,
    [
      membership.id,
      revoked.status,
      revoked.revokedAt,
      JSON.stringify(revoked),
    ],
  );
  return revoked;
}

export async function readOutboxRow(
  db: PGlite,
  id: string,
): Promise<Record<string, unknown> | undefined> {
  const result = await db.query<Record<string, unknown>>(
    "SELECT * FROM outbox_events WHERE id = $1",
    [id],
  );
  return result.rows[0];
}

export interface RoleFixture {
  readonly principal: Principal;
  readonly membership: Membership;
  readonly audit: AuditContext;
}

export async function insertServiceWorker(
  db: PGlite,
  identity: IdentityFixture,
  options: { readonly suffix?: string; readonly role?: MembershipRole } = {},
): Promise<RoleFixture> {
  const suffix = options.suffix ?? "worker-1";
  const principal = createPrincipal({
    id: `service-${suffix}`,
    kind: "service",
    tenantId: identity.project.tenantId,
    displayName: `Service ${suffix}`,
    authSubject: `service|${suffix}`,
    createdAt: CREATED,
  });
  const membership = grantMembership({
    id: `membership-service-${suffix}`,
    tenantId: identity.project.tenantId,
    projectId: identity.project.id,
    principalId: principal.id,
    role: options.role ?? "maintainer",
    createdAt: CREATED,
  });
  await insertPrincipalRow(db, principal);
  await insertMembershipRow(db, membership);
  return {
    principal,
    membership,
    audit: createAudit(principal, {
      requestId: `worker-request-${suffix}`,
      correlationId: `worker-correlation-${suffix}`,
    }),
  };
}

export async function insertUserWithRole(
  db: PGlite,
  identity: IdentityFixture,
  role: Exclude<MembershipRole, "owner">,
  suffix = "secondary",
): Promise<RoleFixture> {
  const principal = createPrincipal({
    id: `user-${suffix}`,
    kind: "user",
    tenantId: identity.project.tenantId,
    displayName: `User ${suffix}`,
    authSubject: `oidc|${suffix}`,
    createdAt: CREATED,
  });
  const membership = grantMembership({
    id: `membership-user-${suffix}`,
    tenantId: identity.project.tenantId,
    projectId: identity.project.id,
    principalId: principal.id,
    role,
    createdAt: CREATED,
  });
  await insertPrincipalRow(db, principal);
  await insertMembershipRow(db, membership);
  return {
    principal,
    membership,
    audit: createAudit(principal, {
      requestId: `role-request-${suffix}`,
      correlationId: `role-correlation-${suffix}`,
    }),
  };
}

export function jsonObject(value: unknown): JsonObject {
  return value as JsonObject;
}