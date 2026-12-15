/**
 * I015 Storage — transactional membership management (grant / changeRole /
 * revoke / list).
 *
 * Every write runs in exactly one `runner.transaction` and follows the I007
 * primitive order:
 *
 *   1. load the Project and the current database Principal/Membership and
 *      re-authorize the fixed `project.update` action with Core; additionally
 *      require a non-delegated human actor and recompute owner status with Core
 *      `project.policy.update` (owner is never taken from caller input);
 *   2. look up the idempotency record and replay only after the same current
 *      human/owner management check;
 *   3. conditionally `UPDATE projects SET revision = revision + 1 WHERE...`
 *      which both enforces the expected revision and locks the project row;
 *   4. re-read the actor/target Membership and the current owner state, then
 *      apply the membership business rules (role/kind compatibility and
 *      last-active-human-owner protection);
 *   5. write the memberships row + JSON snapshot timestamps;
 *   6. append the fixed audit event (`membership.grant` / `.changeRole` /
 *      `.revoke`) with no credentials or authSubject;
 *   7. store the idempotency response and COMMIT.
 *
 * There is deliberately no Outbox insertion and no external call in the
 * transaction. Any failure rolls back revision, membership, audit and
 * idempotency together.
 */
import {
  DomainError,
  MEMBERSHIP_ROLES,
  PRINCIPAL_KINDS,
  PROJECT_ACTIONS,
  authorizeProjectAction,
  changeMembershipRole as changeMembershipRoleDomain,
  grantMembership as grantMembershipDomain,
  revokeMembership as revokeMembershipDomain,
} from "@pm-platform/core";
import type {
  AuditContext,
  Membership,
  MembershipRole,
  Principal,
  PrincipalKind,
  Project,
  ProjectAction,
} from "@pm-platform/core";
import { randomUUID } from "node:crypto";
import { decodeIdCursor, encodeIdCursor } from "./cursor.js";
import {
  StorageError,
  invalidWrite,
  revisionConflict,
  storageFailure,
} from "./errors.js";
import {
  assertJsonSize,
  assertNoSensitiveKeys,
  computeRequestHash,
  isJsonObject,
  validateJsonObject,
} from "./json.js";
import type { JsonObject } from "./json.js";
import type {
  ChangeMembershipRoleInput,
  GrantMembershipInput,
  ListMembershipsInput,
  MembershipListResult,
  MembershipMutationResult,
  ProjectCapabilitiesInput,
  ProjectCapabilitiesResult,
  RevokeMembershipInput,
} from "./membership-types.js";
import { parseMembershipRow } from "./rows.js";
import { runMigrations } from "./schema.js";
import type { MigrationResult } from "./schema.js";
import {
  authorizationDenied,
  findIdempotencyRecord,
  findPrincipal,
  findProject,
  insertAuditEvent,
  insertIdempotencyRecord,
  loadAuthorization,
  translateStorageError,
} from "./postgres-storage.js";
import type { SqlRunner, SqlTransaction } from "./sql.js";
import type { ProjectSnapshot } from "./types.js";
import {
  MAX_PAYLOAD_JSON_BYTES,
  assertAuditContext,
  assertExpectedRevision,
  assertId,
  assertListLimit,
  assertMembershipSnapshot,
  assertOptionalCursor,
  assertUtcTimestamp,
  toSafeInteger,
} from "./validation.js";

/** Membership management never authorizes a different project action. */
const MEMBERSHIP_ACTION: ProjectAction = "project.update";

/** Fixed command types; reused as the append-only audit action strings. */
const MEMBERSHIP_COMMAND_TYPES = {
  grant: "membership.grant",
  changeRole: "membership.changeRole",
  revoke: "membership.revoke",
} as const;

const MEMBERSHIP_COLUMNS =
  "id, tenant_id, project_id, principal_id, role, status, data, created_at, updated_at, revoked_at";

/** A joined principal column is optional: a deleted or unnamed principal yields null. */
function optionalText(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

const MEMBERSHIP_ROLE_SET: ReadonlySet<string> = new Set<string>(
  MEMBERSHIP_ROLES,
);

interface NormalizedMembershipWriteBase {
  readonly projectId: string;
  readonly expectedRevision: number;
  readonly idempotencyKey: string;
  readonly audit: AuditContext;
  readonly eventId: string;
  readonly occurredAt: string;
  readonly commandInput: JsonObject;
}

interface NormalizedGrantMembershipInput
  extends NormalizedMembershipWriteBase {
  readonly membershipId: string;
  readonly principalId: string;
  readonly role: MembershipRole;
}

interface NormalizedChangeMembershipRoleInput
  extends NormalizedMembershipWriteBase {
  readonly membershipId: string;
  readonly role: MembershipRole;
}

interface NormalizedRevokeMembershipInput
  extends NormalizedMembershipWriteBase {
  readonly membershipId: string;
}

interface StoredMembershipResponse {
  readonly commandType: string;
  readonly projectId: string;
  readonly previousRevision: number;
  readonly newRevision: number;
  readonly auditEventId: string;
  readonly auditSequence: number;
  /**
   * Internal replay guard: true when the first execution was an owner-only
   * command (granting `owner`, changing/revoking an active owner). It is never
   * returned to callers, but it lets a replay re-check the management privilege
   * even after the target state has already changed.
   */
  readonly ownerRequired: boolean;
  readonly membership: Membership;
}

interface ManagerState {
  readonly snapshot: ProjectSnapshot;
  readonly actor: Principal;
  readonly isOwner: boolean;
}

function idempotencyConflict(): StorageError {
  return new StorageError(
    "IDEMPOTENCY_CONFLICT",
    "The idempotency key was already used with a different request payload.",
  );
}

function roleKindMismatch(): DomainError {
  return new DomainError(
    "ROLE_KIND_MISMATCH",
    "The target Principal kind cannot hold the requested membership role.",
  );
}

function lastOwnerRequired(): DomainError {
  return new DomainError(
    "LAST_OWNER_REQUIRED",
    "At least one active human owner must remain in the project.",
  );
}

function requireString(response: JsonObject, key: string): string {
  const value = response[key];
  if (typeof value !== "string" || value.length === 0) {
    throw storageFailure("A stored membership response is invalid.");
  }
  return value;
}

function requireInteger(response: JsonObject, key: string): number {
  return toSafeInteger(response[key], `stored response ${key}`);
}

function stableActorFields(audit: AuditContext): Record<string, unknown> {
  return {
    actorId: audit.actorId,
    actorKind: audit.actorKind,
    tenantId: audit.tenantId,
    authSubject: audit.authSubject,
    onBehalfOf: audit.onBehalfOf,
  };
}

/**
 * Command-level replay hash (HTTP API, same rule as normal writes): covers
 * projectId, expectedRevision, commandType, the fixed action, stable actor
 * fields and the raw commandInput. Server-generated eventId/occurredAt and
 * derived membership snapshots are deliberately excluded so a retry replays.
 */
function computeMembershipCommandHash(
  commandType: string,
  request: NormalizedMembershipWriteBase,
): string {
  return computeRequestHash({
    kind: "membership",
    commandType,
    action: MEMBERSHIP_ACTION,
    projectId: request.projectId,
    expectedRevision: request.expectedRevision,
    actor: stableActorFields(request.audit),
    commandInput: request.commandInput,
  });
}

function assertMembershipRoleValue(
  value: unknown,
  field: string,
): MembershipRole {
  if (typeof value !== "string" || !MEMBERSHIP_ROLE_SET.has(value)) {
    throw invalidWrite(
      `${field} must be one of: ${MEMBERSHIP_ROLES.join(", ")}.`,
      field,
    );
  }
  return value as MembershipRole;
}

function requireCommandField(
  commandInput: JsonObject,
  key: string,
  value: unknown,
): void {
  if (commandInput[key] !== value) {
    throw invalidWrite(
      `commandInput.${key} must match the membership command.`,
      `commandInput.${key}`,
    );
  }
}

function normalizeWriteBase(input: unknown): NormalizedMembershipWriteBase {
  if (!isJsonObject(input)) {
    throw invalidWrite("Membership write input must be an object.");
  }
  const commandInput = validateJsonObject(
    input["commandInput"],
    "commandInput",
  );
  assertNoSensitiveKeys(commandInput, "commandInput");
  assertJsonSize(
    commandInput,
    MAX_PAYLOAD_JSON_BYTES,
    "commandInput",
  );
  return {
    projectId: assertId(input["projectId"], "projectId"),
    expectedRevision: assertExpectedRevision(input["expectedRevision"]),
    idempotencyKey: assertId(input["idempotencyKey"], "idempotencyKey"),
    audit: assertAuditContext(input["audit"]),
    eventId: assertId(input["eventId"], "eventId"),
    occurredAt: assertUtcTimestamp(input["occurredAt"], "occurredAt"),
    commandInput,
  };
}

/**
 * Gives the user's default agent the `agent` role in the project (B071).
 *
 * The default agent is resolved from server-owned data only: the earliest
 * created, non-frozen `agent` principal whose `owner_principal_id` is this user.
 * A client can never name the agent. The call is idempotent: an existing
 * membership or a previous auto grant (even a revoked one) stops the write, so a
 * revocation is never silently undone. Authorization is unchanged because the
 * `agent` role carries its own bounded action set.
 */
export async function autoJoinDefaultAgent(
  tx: SqlTransaction,
  params: {
    readonly projectId: string;
    readonly tenantId: string;
    readonly ownerPrincipalId: string;
    readonly occurredAt: string;
  },
): Promise<string | null> {
  const candidates = await tx.query(
    `SELECT id FROM principals
     WHERE tenant_id = $1 AND owner_principal_id = $2
       AND data->>'kind' = 'agent'
       AND data->>'frozenAt' IS NULL
     ORDER BY created_at ASC, id ASC
     LIMIT 1`,
    [params.tenantId, params.ownerPrincipalId],
  );
  const agentId = candidates.rows[0]?.["id"];
  if (typeof agentId !== "string" || agentId.length === 0) {
    return null;
  }
  const granted = await tx.query(
    `SELECT 1 AS present FROM membership_auto_grants
     WHERE project_id = $1 AND agent_principal_id = $2`,
    [params.projectId, agentId],
  );
  if (granted.rowCount > 0) {
    return null;
  }
  const existing = await tx.query(
    `SELECT 1 AS present FROM memberships
     WHERE project_id = $1 AND principal_id = $2`,
    [params.projectId, agentId],
  );
  if (existing.rowCount > 0) {
    return null;
  }
  const membership = grantMembershipDomain({
    id: randomUUID(),
    tenantId: params.tenantId,
    projectId: params.projectId,
    principalId: agentId,
    role: "agent",
    createdAt: params.occurredAt,
  });
  await tx.query(
    `INSERT INTO memberships (
       id, tenant_id, project_id, principal_id, role, status, data,
       created_at, updated_at, revoked_at
     ) VALUES ($1, $2, $3, $4, $5, 'active', $6::jsonb, $7, $8, NULL)`,
    [
      membership.id,
      membership.tenantId,
      membership.projectId,
      membership.principalId,
      membership.role,
      JSON.stringify(membership),
      membership.createdAt,
      membership.updatedAt,
    ],
  );
  await tx.query(
    `INSERT INTO membership_auto_grants (
       membership_id, project_id, tenant_id, agent_principal_id,
       owner_principal_id, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      membership.id,
      params.projectId,
      params.tenantId,
      agentId,
      params.ownerPrincipalId,
      params.occurredAt,
    ],
  );
  return membership.id;
}

function normalizeGrantMembershipInput(
  input: unknown,
): NormalizedGrantMembershipInput {
  const base = normalizeWriteBase(input);
  if (!isJsonObject(input)) {
    throw invalidWrite("grantMembership input must be an object.");
  }
  const membershipId = assertId(input["membershipId"], "membershipId");
  const principalId = assertId(input["principalId"], "principalId");
  const role = assertMembershipRoleValue(input["role"], "role");
  requireCommandField(base.commandInput, "principalId", principalId);
  requireCommandField(base.commandInput, "role", role);
  return { ...base, membershipId, principalId, role };
}

function normalizeChangeMembershipRoleInput(
  input: unknown,
): NormalizedChangeMembershipRoleInput {
  const base = normalizeWriteBase(input);
  if (!isJsonObject(input)) {
    throw invalidWrite("changeMembershipRole input must be an object.");
  }
  const membershipId = assertId(input["membershipId"], "membershipId");
  const role = assertMembershipRoleValue(input["role"], "role");
  requireCommandField(base.commandInput, "membershipId", membershipId);
  requireCommandField(base.commandInput, "role", role);
  return { ...base, membershipId, role };
}

function normalizeRevokeMembershipInput(
  input: unknown,
): NormalizedRevokeMembershipInput {
  const base = normalizeWriteBase(input);
  if (!isJsonObject(input)) {
    throw invalidWrite("revokeMembership input must be an object.");
  }
  const membershipId = assertId(input["membershipId"], "membershipId");
  requireCommandField(base.commandInput, "membershipId", membershipId);
  return { ...base, membershipId };
}

async function findMembershipById(
  tx: SqlTransaction,
  tenantId: string,
  projectId: string,
  membershipId: string,
): Promise<Membership | null> {
  const result = await tx.query(
    `SELECT ${MEMBERSHIP_COLUMNS} FROM memberships
     WHERE id = $1 AND tenant_id = $2 AND project_id = $3`,
    [membershipId, tenantId, projectId],
  );
  const row = result.rows[0];
  return row === undefined ? null : parseMembershipRow(row);
}

async function findMembershipForPrincipal(
  tx: SqlTransaction,
  tenantId: string,
  projectId: string,
  principalId: string,
): Promise<Membership | null> {
  const result = await tx.query(
    `SELECT ${MEMBERSHIP_COLUMNS} FROM memberships
     WHERE tenant_id = $1 AND project_id = $2 AND principal_id = $3`,
    [tenantId, projectId, principalId],
  );
  const row = result.rows[0];
  return row === undefined ? null : parseMembershipRow(row);
}

async function membershipIdExists(
  tx: SqlTransaction,
  membershipId: string,
): Promise<boolean> {
  const result = await tx.query(
    "SELECT 1 AS present FROM memberships WHERE id = $1",
    [membershipId],
  );
  return result.rowCount > 0;
}

async function membershipExistsForPrincipal(
  tx: SqlTransaction,
  projectId: string,
  principalId: string,
): Promise<boolean> {
  const result = await tx.query(
    `SELECT 1 AS present FROM memberships
     WHERE project_id = $1 AND principal_id = $2`,
    [projectId, principalId],
  );
  return result.rowCount > 0;
}

async function countOtherActiveHumanOwners(
  tx: SqlTransaction,
  tenantId: string,
  projectId: string,
  excludedPrincipalId: string,
): Promise<number> {
  const result = await tx.query(
    `SELECT COUNT(*)::integer AS count
     FROM memberships AS m
     JOIN principals AS p
       ON p.id = m.principal_id AND p.tenant_id = m.tenant_id
     WHERE m.tenant_id = $1 AND m.project_id = $2
       AND m.role = 'owner' AND m.status = 'active'
       AND m.principal_id <> $3
       AND p.data->>'kind' = 'user'`,
    [tenantId, projectId, excludedPrincipalId],
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw storageFailure("The database did not return the owner count.");
  }
  return toSafeInteger(row["count"], "memberships.ownerCount");
}

function isActiveOwner(membership: Membership | null): boolean {
  return (
    membership !== null &&
    membership.role === "owner" &&
    membership.status === "active"
  );
}

function assertRoleKindCompatible(
  principal: Principal,
  role: MembershipRole,
): void {
  // authorization: owner is human-only, the agent role is reserved for agent
  // principals, and an agent principal cannot hold a non-agent role. Service
  // principals may hold maintainer/contributor/viewer but never owner.
  if (role === "owner" && principal.kind !== "user") {
    throw roleKindMismatch();
  }
  if (role === "agent" && principal.kind !== "agent") {
    throw roleKindMismatch();
  }
  if (principal.kind === "agent" && role !== "agent") {
    throw roleKindMismatch();
  }
}

async function findTargetPrincipal(
  tx: SqlTransaction,
  tenantId: string,
  principalId: string,
): Promise<Principal> {
  const principal = await findPrincipal(tx, principalId);
  // Missing and cross-tenant targets share one safe denial so a caller cannot
  // use grant errors as a principal/tenant existence oracle.
  if (principal === null || principal.tenantId !== tenantId) {
    throw authorizationDenied();
  }
  return principal;
}

/**
 * Recomputes whether the actor is the *current* human owner. Core
 * `authorizeProjectAction` is the only role matrix: `project.policy.update` is
 * allowed for a human owner and denied for every other role/kind, so no
 * duplicated owner rule lives here.
 */
async function isCurrentOwner(
  tx: SqlTransaction,
  project: Project,
  actor: Principal,
  audit: AuditContext,
): Promise<boolean> {
  if (actor.kind !== "user" || audit.onBehalfOf !== null) {
    return false;
  }
  const actorMembership = await findMembershipForPrincipal(
    tx,
    project.tenantId,
    project.id,
    actor.id,
  );
  if (actorMembership === null) {
    return false;
  }
  return authorizeProjectAction({
    actor,
    audit,
    project,
    actorMembership,
    representedPrincipal: null,
    representedMembership: null,
    action: "project.policy.update",
  }).allowed;
}

/**
 * Loads the current actor/project snapshot, requires a human (non-agent,
 * non-service, non-delegated) actor allowed to `project.update`, and derives
 * owner status from the database. Membership management by an agent or service
 * is rejected even when its role would pass `project.update`.
 */
async function loadManager(
  tx: SqlTransaction,
  projectId: string,
  audit: AuditContext,
): Promise<ManagerState> {
  const authorization = await loadAuthorization(
    tx,
    projectId,
    audit,
    MEMBERSHIP_ACTION,
  );
  if (
    authorization.actor.kind !== "user" ||
    audit.onBehalfOf !== null
  ) {
    throw authorizationDenied();
  }
  const snapshot = authorization.snapshot;
  return {
    snapshot,
    actor: authorization.actor,
    isOwner: await isCurrentOwner(
      tx,
      snapshot.project,
      authorization.actor,
      audit,
    ),
  };
}

function requireOwner(isOwner: boolean): void {
  if (!isOwner) {
    throw authorizationDenied();
  }
}

async function assertLastOwnerRemains(
  tx: SqlTransaction,
  tenantId: string,
  projectId: string,
  membership: Membership,
  principal: Principal,
): Promise<void> {
  if (
    membership.role !== "owner" ||
    membership.status !== "active" ||
    principal.kind !== "user"
  ) {
    return;
  }
  const remaining = await countOtherActiveHumanOwners(
    tx,
    tenantId,
    projectId,
    membership.principalId,
  );
  if (remaining === 0) {
    throw lastOwnerRequired();
  }
}

function parseStoredMembershipResponse(
  response: JsonObject,
): StoredMembershipResponse {
  if (response["kind"] !== "membership") {
    throw storageFailure("A stored membership response is invalid.");
  }
  const outboxIds = response["outboxIds"];
  if (!Array.isArray(outboxIds) || outboxIds.length !== 0) {
    throw storageFailure("A stored membership response is invalid.");
  }
  const ownerRequired = response["ownerRequired"];
  if (typeof ownerRequired !== "boolean") {
    throw storageFailure("A stored membership response is invalid.");
  }
  const projectId = requireString(response, "projectId");
  let membership: Membership;
  try {
    membership = assertMembershipSnapshot(
      response["membership"],
      "stored response membership",
    );
  } catch {
    throw storageFailure("A stored membership response is invalid.");
  }
  if (membership.projectId !== projectId) {
    throw storageFailure("A stored membership response is inconsistent.");
  }
  return {
    commandType: requireString(response, "commandType"),
    projectId,
    previousRevision: requireInteger(response, "previousRevision"),
    newRevision: requireInteger(response, "newRevision"),
    auditEventId: requireString(response, "auditEventId"),
    auditSequence: requireInteger(response, "auditSequence"),
    ownerRequired,
    membership,
  };
}

async function findMembershipReplay(
  tx: SqlTransaction,
  request: NormalizedMembershipWriteBase,
  requestHash: string,
  commandType: string,
): Promise<StoredMembershipResponse | null> {
  const record = await findIdempotencyRecord(
    tx,
    request.projectId,
    request.idempotencyKey,
  );
  if (record === null) {
    return null;
  }
  if (
    record.requestHash !== requestHash ||
    record.commandType !== commandType
  ) {
    throw idempotencyConflict();
  }
  const stored = parseStoredMembershipResponse(record.response);
  if (stored.commandType !== commandType || stored.projectId !== request.projectId) {
    throw idempotencyConflict();
  }
  return stored;
}

function replayResult(
  stored: StoredMembershipResponse,
): MembershipMutationResult {
  return {
    projectId: stored.projectId,
    previousRevision: stored.previousRevision,
    newRevision: stored.newRevision,
    auditEventId: stored.auditEventId,
    auditSequence: stored.auditSequence,
    outboxIds: [],
    idempotentReplay: true,
    membership: stored.membership,
  };
}

/**
 * A replay is still an operation: the current database Membership must still
 * authorize human membership management, and an originally owner-only command
 * still requires the actor to be the current human owner.
 */
async function replayIfStillAllowed(
  tx: SqlTransaction,
  manager: ManagerState,
  audit: AuditContext,
  stored: StoredMembershipResponse,
): Promise<MembershipMutationResult> {
  if (stored.ownerRequired) {
    const stillOwner = await isCurrentOwner(
      tx,
      manager.snapshot.project,
      manager.actor,
      audit,
    );
    requireOwner(stillOwner);
  }
  return replayResult(stored);
}

async function bumpProjectRevision(
  tx: SqlTransaction,
  projectId: string,
  expectedRevision: number,
): Promise<number | null> {
  const updated = await tx.query(
    `UPDATE projects SET revision = revision + 1
     WHERE id = $1 AND revision = $2
     RETURNING revision`,
    [projectId, expectedRevision],
  );
  if (updated.rowCount === 0) {
    return null;
  }
  const row = updated.rows[0];
  if (row === undefined) {
    throw storageFailure("The database did not return the new revision.");
  }
  return toSafeInteger(row["revision"], "projects.revision");
}

/**
 * Advances the project revision (also taking the row lock) or, when the
 * expected revision is stale, replays a concurrent same-key request before
 * reporting REVISION_CONFLICT. No business row is written before this point.
 */
async function requireRevisionOrReplay(
  tx: SqlTransaction,
  request: NormalizedMembershipWriteBase,
  requestHash: string,
  commandType: string,
): Promise<number | StoredMembershipResponse> {
  const newRevision = await bumpProjectRevision(
    tx,
    request.projectId,
    request.expectedRevision,
  );
  if (newRevision !== null) {
    return newRevision;
  }
  const raced = await findMembershipReplay(
    tx,
    request,
    requestHash,
    commandType,
  );
  if (raced !== null) {
    return raced;
  }
  const actual = await findProject(tx, request.projectId);
  if (actual === null) {
    throw new StorageError(
      "PROJECT_NOT_FOUND",
      `Project ${request.projectId} does not exist.`,
    );
  }
  throw revisionConflict(request.expectedRevision, actual.revision);
}

export class MembershipStorage {
  readonly #runner: SqlRunner;

  constructor(runner: SqlRunner) {
    this.#runner = runner;
  }

  migrate(): Promise<MigrationResult> {
    return runMigrations(this.#runner);
  }

  async #runAtomic<T>(
    work: (tx: SqlTransaction) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.#runner.transaction(work);
    } catch (error) {
      if (error instanceof StorageError || error instanceof DomainError) {
        throw error;
      }
      throw translateStorageError(error);
    }
  }

  async grantMembership(
    input: GrantMembershipInput,
  ): Promise<MembershipMutationResult> {
    const request = normalizeGrantMembershipInput(input);
    const commandType = MEMBERSHIP_COMMAND_TYPES.grant;
    const requestHash = computeMembershipCommandHash(commandType, request);

    return this.#runAtomic(async (tx) => {
      const manager = await loadManager(tx, request.projectId, request.audit);
      // Granting owner is owner-only. A maintainer is never allowed to mint an
      // owner even though maintainer passes project.update.
      const ownerRequired = request.role === "owner";
      if (ownerRequired) {
        requireOwner(manager.isOwner);
      }

      const earlyReplay = await findMembershipReplay(
        tx,
        request,
        requestHash,
        commandType,
      );
      if (earlyReplay !== null) {
        return replayIfStillAllowed(tx, manager, request.audit, earlyReplay);
      }

      const resolved = await requireRevisionOrReplay(
        tx,
        request,
        requestHash,
        commandType,
      );
      if (typeof resolved !== "number") {
        return replayIfStillAllowed(tx, manager, request.audit, resolved);
      }
      const newRevision = resolved;

      const currentIsOwner = await isCurrentOwner(
        tx,
        manager.snapshot.project,
        manager.actor,
        request.audit,
      );
      if (ownerRequired) {
        requireOwner(currentIsOwner);
      }

      const principal = await findTargetPrincipal(
        tx,
        manager.snapshot.project.tenantId,
        request.principalId,
      );
      assertRoleKindCompatible(principal, request.role);

      if (await membershipIdExists(tx, request.membershipId)) {
        throw new StorageError(
          "MEMBERSHIP_CONFLICT",
          "The membership id is already in use.",
        );
      }
      if (
        await membershipExistsForPrincipal(
          tx,
          request.projectId,
          request.principalId,
        )
      ) {
        throw new StorageError(
          "MEMBERSHIP_CONFLICT",
          "A membership for this principal already exists in the project.",
        );
      }

      const membership = grantMembershipDomain({
        id: request.membershipId,
        tenantId: manager.snapshot.project.tenantId,
        projectId: request.projectId,
        principalId: request.principalId,
        role: request.role,
        createdAt: request.occurredAt,
      });

      await tx.query(
        `INSERT INTO memberships (
           id, tenant_id, project_id, principal_id, role, status, data,
           created_at, updated_at, revoked_at
         ) VALUES ($1, $2, $3, $4, $5, 'active', $6::jsonb, $7, $8, NULL)`,
        [
          membership.id,
          membership.tenantId,
          membership.projectId,
          membership.principalId,
          membership.role,
          JSON.stringify(membership),
          membership.createdAt,
          membership.updatedAt,
        ],
      );

      // B071: the user's default agent follows the user into the project. It is
      // resolved server-side and never widens the new member's permissions.
      const autoAgentMembershipId =
        principal.kind === "user"
          ? await autoJoinDefaultAgent(tx, {
              projectId: request.projectId,
              tenantId: manager.snapshot.project.tenantId,
              ownerPrincipalId: principal.id,
              occurredAt: request.occurredAt,
            })
          : null;

      const auditEvent = await insertAuditEvent(tx, {
        eventId: request.eventId,
        projectId: request.projectId,
        revision: newRevision,
        action: commandType,
        actor: request.audit,
        entityType: null,
        entityId: null,
        details: {
          membershipId: membership.id,
          principalId: membership.principalId,
          role: membership.role,
          status: membership.status,
          ...(autoAgentMembershipId === null
            ? {}
            : { autoAgentMembershipId }),
        },
        occurredAt: request.occurredAt,
      });
      await insertIdempotencyRecord(tx, {
        projectId: request.projectId,
        key: request.idempotencyKey,
        commandType,
        requestHash,
        response: {
          kind: "membership",
          commandType,
          projectId: request.projectId,
          previousRevision: manager.snapshot.revision,
          newRevision,
          auditEventId: auditEvent.eventId,
          auditSequence: auditEvent.sequence,
          outboxIds: [],
          ownerRequired,
          membership: { ...membership },
        },
        revision: newRevision,
        createdAt: request.occurredAt,
      });

      return {
        projectId: request.projectId,
        previousRevision: manager.snapshot.revision,
        newRevision,
        auditEventId: auditEvent.eventId,
        auditSequence: auditEvent.sequence,
        outboxIds: [],
        idempotentReplay: false,
        membership,
      };
    });
  }

  async changeMembershipRole(
    input: ChangeMembershipRoleInput,
  ): Promise<MembershipMutationResult> {
    const request = normalizeChangeMembershipRoleInput(input);
    const commandType = MEMBERSHIP_COMMAND_TYPES.changeRole;
    const requestHash = computeMembershipCommandHash(commandType, request);

    return this.#runAtomic(async (tx) => {
      const manager = await loadManager(tx, request.projectId, request.audit);
      const initialTarget = await findMembershipById(
        tx,
        manager.snapshot.project.tenantId,
        request.projectId,
        request.membershipId,
      );
      // Only the current human owner may promote to owner or modify/revoke an
      // existing owner. Maintainers may manage every other role.
      const ownerRequired =
        request.role === "owner" || isActiveOwner(initialTarget);
      if (ownerRequired) {
        requireOwner(manager.isOwner);
      }

      const earlyReplay = await findMembershipReplay(
        tx,
        request,
        requestHash,
        commandType,
      );
      if (earlyReplay !== null) {
        return replayIfStillAllowed(tx, manager, request.audit, earlyReplay);
      }

      const resolved = await requireRevisionOrReplay(
        tx,
        request,
        requestHash,
        commandType,
      );
      if (typeof resolved !== "number") {
        return replayIfStillAllowed(tx, manager, request.audit, resolved);
      }
      const newRevision = resolved;

      const currentIsOwner = await isCurrentOwner(
        tx,
        manager.snapshot.project,
        manager.actor,
        request.audit,
      );
      const target = await findMembershipById(
        tx,
        manager.snapshot.project.tenantId,
        request.projectId,
        request.membershipId,
      );
      if (isActiveOwner(target) || request.role === "owner") {
        requireOwner(currentIsOwner);
      }
      if (target === null) {
        throw new StorageError(
          "ENTITY_NOT_FOUND",
          "The membership does not exist in this project.",
        );
      }

      const principal = await findPrincipal(tx, target.principalId);
      if (principal === null) {
        throw storageFailure("The membership principal disappeared.");
      }
      assertRoleKindCompatible(principal, request.role);

      // Core owns the active-only state machine; revoked/frozen memberships
      // surface the original DomainError code.
      const next = changeMembershipRoleDomain({
        membership: target,
        role: request.role,
        updatedAt: request.occurredAt,
      });
      if (target.role === "owner" && next.role !== "owner") {
        await assertLastOwnerRemains(
          tx,
          manager.snapshot.project.tenantId,
          request.projectId,
          target,
          principal,
        );
      }

      const updated = await tx.query(
        `UPDATE memberships
         SET role = $1, data = $2::jsonb, updated_at = $3
         WHERE id = $4 AND tenant_id = $5 AND project_id = $6
           AND status = 'active'`,
        [
          next.role,
          JSON.stringify(next),
          next.updatedAt,
          next.id,
          next.tenantId,
          next.projectId,
        ],
      );
      if (updated.rowCount === 0) {
        throw storageFailure(
          "The membership disappeared before it could be updated.",
        );
      }

      const auditEvent = await insertAuditEvent(tx, {
        eventId: request.eventId,
        projectId: request.projectId,
        revision: newRevision,
        action: commandType,
        actor: request.audit,
        entityType: null,
        entityId: null,
        details: {
          membershipId: next.id,
          principalId: next.principalId,
          role: next.role,
          status: next.status,
        },
        occurredAt: request.occurredAt,
      });
      await insertIdempotencyRecord(tx, {
        projectId: request.projectId,
        key: request.idempotencyKey,
        commandType,
        requestHash,
        response: {
          kind: "membership",
          commandType,
          projectId: request.projectId,
          previousRevision: manager.snapshot.revision,
          newRevision,
          auditEventId: auditEvent.eventId,
          auditSequence: auditEvent.sequence,
          outboxIds: [],
          ownerRequired,
          membership: { ...next },
        },
        revision: newRevision,
        createdAt: request.occurredAt,
      });

      return {
        projectId: request.projectId,
        previousRevision: manager.snapshot.revision,
        newRevision,
        auditEventId: auditEvent.eventId,
        auditSequence: auditEvent.sequence,
        outboxIds: [],
        idempotentReplay: false,
        membership: next,
      };
    });
  }

  async revokeMembership(
    input: RevokeMembershipInput,
  ): Promise<MembershipMutationResult> {
    const request = normalizeRevokeMembershipInput(input);
    const commandType = MEMBERSHIP_COMMAND_TYPES.revoke;
    const requestHash = computeMembershipCommandHash(commandType, request);

    return this.#runAtomic(async (tx) => {
      const manager = await loadManager(tx, request.projectId, request.audit);
      const initialTarget = await findMembershipById(
        tx,
        manager.snapshot.project.tenantId,
        request.projectId,
        request.membershipId,
      );
      const ownerRequired = isActiveOwner(initialTarget);
      if (ownerRequired) {
        requireOwner(manager.isOwner);
      }

      const earlyReplay = await findMembershipReplay(
        tx,
        request,
        requestHash,
        commandType,
      );
      if (earlyReplay !== null) {
        return replayIfStillAllowed(tx, manager, request.audit, earlyReplay);
      }

      const resolved = await requireRevisionOrReplay(
        tx,
        request,
        requestHash,
        commandType,
      );
      if (typeof resolved !== "number") {
        return replayIfStillAllowed(tx, manager, request.audit, resolved);
      }
      const newRevision = resolved;

      const currentIsOwner = await isCurrentOwner(
        tx,
        manager.snapshot.project,
        manager.actor,
        request.audit,
      );
      const target = await findMembershipById(
        tx,
        manager.snapshot.project.tenantId,
        request.projectId,
        request.membershipId,
      );
      if (isActiveOwner(target)) {
        requireOwner(currentIsOwner);
      }
      if (target === null) {
        throw new StorageError(
          "ENTITY_NOT_FOUND",
          "The membership does not exist in this project.",
        );
      }

      const principal = await findPrincipal(tx, target.principalId);
      if (principal === null) {
        throw storageFailure("The membership principal disappeared.");
      }
      await assertLastOwnerRemains(
        tx,
        manager.snapshot.project.tenantId,
        request.projectId,
        target,
        principal,
      );

      // Core propagates MEMBERSHIP_NOT_ACTIVE for an already revoked row.
      const revoked = revokeMembershipDomain({
        membership: target,
        revokedAt: request.occurredAt,
      });

      const updated = await tx.query(
        `UPDATE memberships
         SET status = 'revoked', revoked_at = $1, updated_at = $1,
             data = $2::jsonb
         WHERE id = $3 AND tenant_id = $4 AND project_id = $5
           AND status = 'active'`,
        [
          revoked.revokedAt,
          JSON.stringify(revoked),
          revoked.id,
          revoked.tenantId,
          revoked.projectId,
        ],
      );
      if (updated.rowCount === 0) {
        throw storageFailure(
          "The membership disappeared before it could be revoked.",
        );
      }

      // B071 AC3: a user leaving takes the auto-joined default agent with them.
      // An explicitly granted agent membership is untouched because it has no
      // auto-grant provenance row.
      const revokedAutoMembershipIds: string[] = [];
      if (principal.kind === "user") {
        const autoRows = await tx.query(
          `SELECT g.membership_id AS membership_id
           FROM membership_auto_grants g
           JOIN memberships m ON m.id = g.membership_id
           WHERE g.project_id = $1 AND g.owner_principal_id = $2
             AND m.status = 'active'`,
          [request.projectId, principal.id],
        );
        for (const autoRow of autoRows.rows) {
          const autoId = autoRow["membership_id"];
          if (typeof autoId !== "string" || autoId.length === 0) {
            continue;
          }
          const autoMembership = await findMembershipById(
            tx,
            manager.snapshot.project.tenantId,
            request.projectId,
            autoId,
          );
          if (autoMembership === null) {
            continue;
          }
          const autoRevoked = revokeMembershipDomain({
            membership: autoMembership,
            revokedAt: request.occurredAt,
          });
          await tx.query(
            `UPDATE memberships
             SET status = 'revoked', revoked_at = $1, updated_at = $1,
                 data = $2::jsonb
             WHERE id = $3 AND tenant_id = $4 AND project_id = $5
               AND status = 'active'`,
            [
              autoRevoked.revokedAt,
              JSON.stringify(autoRevoked),
              autoRevoked.id,
              autoRevoked.tenantId,
              autoRevoked.projectId,
            ],
          );
          revokedAutoMembershipIds.push(autoId);
        }
      }

      const auditEvent = await insertAuditEvent(tx, {
        eventId: request.eventId,
        projectId: request.projectId,
        revision: newRevision,
        action: commandType,
        actor: request.audit,
        entityType: null,
        entityId: null,
        details: {
          membershipId: revoked.id,
          principalId: revoked.principalId,
          role: revoked.role,
          status: revoked.status,
          ...(revokedAutoMembershipIds.length === 0
            ? {}
            : { revokedAutoMembershipIds }),
        },
        occurredAt: request.occurredAt,
      });
      await insertIdempotencyRecord(tx, {
        projectId: request.projectId,
        key: request.idempotencyKey,
        commandType,
        requestHash,
        response: {
          kind: "membership",
          commandType,
          projectId: request.projectId,
          previousRevision: manager.snapshot.revision,
          newRevision,
          auditEventId: auditEvent.eventId,
          auditSequence: auditEvent.sequence,
          outboxIds: [],
          ownerRequired,
          membership: { ...revoked },
        },
        revision: newRevision,
        createdAt: request.occurredAt,
      });

      return {
        projectId: request.projectId,
        previousRevision: manager.snapshot.revision,
        newRevision,
        auditEventId: auditEvent.eventId,
        auditSequence: auditEvent.sequence,
        outboxIds: [],
        idempotentReplay: false,
        membership: revoked,
      };
    });
  }

  /**
   * Returns only the caller's own role and allowed actions. The actor and its
   * membership are loaded from the database and each action is re-decided by
   * Core; a caller-provided role or action list is never trusted. The project
   * read is authorized first so a non-member cannot probe the matrix.
   */
  async getProjectCapabilities(
    input: ProjectCapabilitiesInput,
  ): Promise<ProjectCapabilitiesResult> {
    const projectId = assertId(input.projectId, "projectId");
    const audit = assertAuditContext(input.audit);

    return this.#runAtomic(async (tx) => {
      const authorization = await loadAuthorization(
        tx,
        projectId,
        audit,
        "project.read",
      );
      const project = authorization.snapshot.project;
      const actor = authorization.actor;
      const actorMembership = await findMembershipForPrincipal(
        tx,
        project.tenantId,
        project.id,
        actor.id,
      );
      if (actorMembership === null) {
        throw authorizationDenied();
      }

      let representedPrincipal: Principal | null = null;
      let representedMembership: Membership | null = null;
      if (audit.onBehalfOf !== null) {
        representedPrincipal = await findPrincipal(tx, audit.onBehalfOf.id);
        if (representedPrincipal === null) {
          throw authorizationDenied();
        }
        representedMembership = await findMembershipForPrincipal(
          tx,
          project.tenantId,
          project.id,
          representedPrincipal.id,
        );
      }

      const actions = PROJECT_ACTIONS.filter(
        (action) =>
          authorizeProjectAction({
            actor,
            audit,
            project,
            actorMembership,
            representedPrincipal,
            representedMembership,
            action,
          }).allowed,
      );
      return {
        principalId: actor.id,
        role: actorMembership.role,
        actions,
      };
    });
  }

  async listMemberships(
    input: ListMembershipsInput,
  ): Promise<MembershipListResult> {
    const projectId = assertId(input.projectId, "projectId");
    const audit = assertAuditContext(input.audit);
    const limit = assertListLimit(input.limit);
    const cursor = assertOptionalCursor(input.cursor);

    return this.#runAtomic(async (tx) => {
      const authorization = await loadAuthorization(
        tx,
        projectId,
        audit,
        "project.read",
      );
      const values: unknown[] = [
        projectId,
        authorization.snapshot.project.tenantId,
      ];
      let where = "m.project_id = $1 AND m.tenant_id = $2";
      if (cursor !== undefined) {
        values.push(decodeIdCursor(cursor).id);
        where += ` AND m.id > $${String(values.length)}`;
      }
      values.push(limit + 1);
      const result = await tx.query(
        `SELECT m.id, m.tenant_id, m.project_id, m.principal_id, m.role, m.status,
                m.data, m.created_at, m.updated_at, m.revoked_at,
                p.data->>'displayName' AS principal_display_name,
                p.data->>'kind' AS principal_kind,
                g.owner_principal_id AS auto_granted_for_user_id
         FROM memberships m
         LEFT JOIN principals p
           ON p.id = m.principal_id AND p.tenant_id = m.tenant_id
         LEFT JOIN membership_auto_grants g
           ON g.membership_id = m.id
         WHERE ${where}
         ORDER BY m.id ASC
         LIMIT $${String(values.length)}`,
        values,
      );
      const items = result.rows.slice(0, limit).map((row) => {
        const membership = parseMembershipRow(row);
        const kind = row["principal_kind"];
        return {
          ...membership,
          principalDisplayName: optionalText(row["principal_display_name"]),
          principalKind:
            typeof kind === "string" &&
            (PRINCIPAL_KINDS as readonly string[]).includes(kind)
              ? (kind as PrincipalKind)
              : null,
          autoGrantedForUserId:
            typeof row["auto_granted_for_user_id"] === "string"
              ? row["auto_granted_for_user_id"]
              : null,
        };
      });
      const last = items[items.length - 1];
      return {
        items,
        nextCursor:
          result.rows.length > limit && last !== undefined
            ? encodeIdCursor({ id: last.id })
            : null,
      };
    });
  }
}

