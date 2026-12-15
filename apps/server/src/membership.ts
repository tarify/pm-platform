/**
 * I015 membership application service: the host-independent RBAC command
 * surface for granting, changing the role of, revoking and listing
 * memberships.
 *
 * Responsibilities:
 * - accept an already-authenticated server-side `PmRequestContext`;
 * - build the `AuditContext` with Core `createAuditContext` from the trusted
 *   actor and the per-request client/request/correlation identifiers (never
 *   from the command body);
 * - derive the actor-scoped Storage idempotency key (HTTP API.2) and
 *   generate the server event ID / occurredAt;
 * - derive the grant membership ID server-side from `projectId` and
 *   `principalId`, so a client can neither choose nor probe membership IDs;
 * - map the raw business command to a stable `commandInput: JsonObject` that
 *   Storage hashes for command-level replay (HTTP API);
 * - delegate exactly one call to Storage and return its result unchanged.
 *
 * NOT implemented here, and deliberately left to Storage inside one
 * transaction: database transactions, re-authorization against the current
 * database Membership, last-owner protection, immediate revocation semantics
 * and the role matrix. Core/Storage own authorization; this module must not
 * fork a second role matrix, retry, publish an Outbox event itself, or treat a
 * mutation response as the current entity snapshot.
 *
 * SECURITY BOUNDARY: `MembershipApplication` and `PmRequestContext.actor` are
 * for a trusted in-process composition root only. A network adapter must
 * authenticate the caller first and must never forward an unauthenticated or
 * request-supplied Principal into this port. Commands never carry actor,
 * tenant, role-allowed, authSubject, audit or onBehalfOf overrides: the
 * commandInput below is rebuilt field by field, so extra runtime properties
 * are ignored rather than forwarded.
 */
import { createAuditContext } from "@pm-platform/core";
import type {
  AuditContext,
  EntityId,
  IsoUtcTimestamp,
  Membership,
  MembershipRole,
  ProjectAction,
} from "@pm-platform/core";
import type { JsonObject, MembershipListItem } from "@pm-platform/storage";
import { createHash, randomUUID } from "node:crypto";
import type { PmRequestContext, PmWriteContext } from "./application.js";
import { deriveStorageIdempotencyKey } from "./application.js";

const MEMBERSHIP_ID_PREFIX = "mem_";
const MEMBERSHIP_ID_HEX_LENGTH = 32;

/**
 * Derives the stable membership ID for a grant from the project and principal
 * (`mem_<first 32 lowercase hex of SHA-256(projectId NUL principalId)>`).
 *
 * The client never supplies this ID. The same grant retry therefore targets the
 * same membership, while a caller cannot choose an arbitrary ID to probe
 * another tenant's membership. `projectId` and `principalId` are separated by a
 * NUL byte so concatenation cannot alias different pairs.
 */
export function deriveMembershipId(
  projectId: EntityId,
  principalId: EntityId,
): string {
  const digest = createHash("sha256")
    .update(`${projectId}\u0000${principalId}`, "utf8")
    .digest("hex");
  return `${MEMBERSHIP_ID_PREFIX}${digest.slice(0, MEMBERSHIP_ID_HEX_LENGTH)}`;
}

/** Request-independent business fields hashed by Storage for replay. */
export interface GrantMembershipStorageInput {
  readonly projectId: EntityId;
  readonly expectedRevision: number;
  readonly idempotencyKey: string;
  readonly audit: AuditContext;
  readonly eventId: string;
  readonly occurredAt: IsoUtcTimestamp;
  readonly commandInput: JsonObject;
  readonly membershipId: EntityId;
  readonly principalId: EntityId;
  readonly role: MembershipRole;
}

export interface ChangeMembershipRoleStorageInput {
  readonly projectId: EntityId;
  readonly expectedRevision: number;
  readonly idempotencyKey: string;
  readonly audit: AuditContext;
  readonly eventId: string;
  readonly occurredAt: IsoUtcTimestamp;
  readonly commandInput: JsonObject;
  readonly membershipId: EntityId;
  readonly role: MembershipRole;
}

export interface RevokeMembershipStorageInput {
  readonly projectId: EntityId;
  readonly expectedRevision: number;
  readonly idempotencyKey: string;
  readonly audit: AuditContext;
  readonly eventId: string;
  readonly occurredAt: IsoUtcTimestamp;
  readonly commandInput: JsonObject;
  readonly membershipId: EntityId;
}

export interface ListMembershipsStorageInput {
  readonly projectId: EntityId;
  readonly audit: AuditContext;
  readonly limit?: number;
  readonly cursor?: string;
}

/** Storage's committed membership mutation, including its replay flag. */
export interface MembershipMutationResult {
  readonly projectId: EntityId;
  readonly previousRevision: number;
  readonly newRevision: number;
  readonly auditEventId: string;
  readonly auditSequence: number;
  readonly outboxIds: readonly string[];
  readonly idempotentReplay: boolean;
  readonly membership: Membership;
}

export interface MembershipListResult {
  readonly items: readonly MembershipListItem[];
  readonly nextCursor: string | null;
}

export interface ProjectCapabilitiesStorageInput {
  readonly projectId: EntityId;
  readonly audit: AuditContext;
}

/**
 * The caller's own effective capabilities. Minimal disclosure: only the
 * acting principal, its role and the actions Core allows.
 */
export interface ProjectCapabilitiesResult {
  readonly principalId: EntityId;
  readonly role: MembershipRole;
  readonly actions: readonly ProjectAction[];
}

/**
 * Structural Storage port. `PostgresStorage` implements the same method
 * signatures; this interface deliberately exposes no runners, SQL, replay or
 * authorization bypass. The authorization action is NOT a caller input: each
 * write method fixes it to `project.update` internally and, in one
 * transaction, loads the caller's current Membership, re-authorizes that
 * action, enforces the last-owner invariant, applies the membership change,
 * appends audit and records the command idempotency entry.
 */
export interface MembershipStorage {
  grantMembership(
    input: GrantMembershipStorageInput,
  ): Promise<MembershipMutationResult>;
  changeMembershipRole(
    input: ChangeMembershipRoleStorageInput,
  ): Promise<MembershipMutationResult>;
  revokeMembership(
    input: RevokeMembershipStorageInput,
  ): Promise<MembershipMutationResult>;
  listMemberships(
    input: ListMembershipsStorageInput,
  ): Promise<MembershipListResult>;
  getProjectCapabilities(
    input: ProjectCapabilitiesStorageInput,
  ): Promise<ProjectCapabilitiesResult>;
}

export interface MembershipApplicationOptions {
  readonly storage: MembershipStorage;
  readonly clock?: () => Date;
  readonly idGenerator?: () => string;
}

/**
 * Grant command. It deliberately has no `membershipId`: the application derives
 * it from `projectId` + `principalId` so the client cannot select or probe one.
 */
export interface GrantMembershipCommand {
  readonly principalId: EntityId;
  readonly role: MembershipRole;
  readonly expectedRevision: number;
}

export interface ChangeMembershipRoleCommand {
  readonly membershipId: EntityId;
  readonly role: MembershipRole;
  readonly expectedRevision: number;
}

export interface RevokeMembershipCommand {
  readonly membershipId: EntityId;
  readonly expectedRevision: number;
}

export interface ListMembershipsQuery {
  readonly limit?: number;
  readonly cursor?: string;
}

interface PreparedWrite {
  readonly audit: AuditContext;
  readonly idempotencyKey: string;
  readonly eventId: string;
  readonly occurredAt: IsoUtcTimestamp;
}

function buildAuditContext(context: PmRequestContext): AuditContext {
  return createAuditContext({
    actor: context.actor,
    clientId: context.clientId,
    requestId: context.requestId,
    correlationId: context.correlationId,
    onBehalfOf: null,
  });
}

export class MembershipApplication {
  readonly #storage: MembershipStorage;
  readonly #clock: () => Date;
  readonly #idGenerator: () => string;

  constructor(options: MembershipApplicationOptions) {
    this.#storage = options.storage;
    this.#clock = options.clock ?? (() => new Date());
    this.#idGenerator = options.idGenerator ?? (() => randomUUID());
  }

  async grant(
    projectId: EntityId,
    context: PmWriteContext,
    command: GrantMembershipCommand,
  ): Promise<MembershipMutationResult> {
    const membershipId = deriveMembershipId(projectId, command.principalId);
    const prepared = this.#prepareWrite(context);
    return this.#storage.grantMembership({
      projectId,
      expectedRevision: command.expectedRevision,
      ...prepared,
      commandInput: {
        principalId: command.principalId,
        role: command.role,
      },
      membershipId,
      principalId: command.principalId,
      role: command.role,
    });
  }

  async changeRole(
    projectId: EntityId,
    context: PmWriteContext,
    command: ChangeMembershipRoleCommand,
  ): Promise<MembershipMutationResult> {
    const prepared = this.#prepareWrite(context);
    return this.#storage.changeMembershipRole({
      projectId,
      expectedRevision: command.expectedRevision,
      ...prepared,
      commandInput: {
        membershipId: command.membershipId,
        role: command.role,
      },
      membershipId: command.membershipId,
      role: command.role,
    });
  }

  async revoke(
    projectId: EntityId,
    context: PmWriteContext,
    command: RevokeMembershipCommand,
  ): Promise<MembershipMutationResult> {
    const prepared = this.#prepareWrite(context);
    return this.#storage.revokeMembership({
      projectId,
      expectedRevision: command.expectedRevision,
      ...prepared,
      commandInput: {
        membershipId: command.membershipId,
      },
      membershipId: command.membershipId,
    });
  }

  /**
   * Reads the caller's own role and allowed actions. Authorization and the
   * action set are computed inside Storage from the current database state.
   */
  async capabilities(
    projectId: EntityId,
    context: PmRequestContext,
  ): Promise<ProjectCapabilitiesResult> {
    const audit = buildAuditContext(context);
    return this.#storage.getProjectCapabilities({ projectId, audit });
  }

  async list(
    projectId: EntityId,
    context: PmRequestContext,
    query: ListMembershipsQuery = {},
  ): Promise<MembershipListResult> {
    const audit = buildAuditContext(context);
    return this.#storage.listMemberships({
      projectId,
      audit,
      ...(query.limit === undefined ? {} : { limit: query.limit }),
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
    });
  }

  /**
   * Builds all server-owned write metadata once per command. The audit context
   * and idempotency key come only from the trusted request context; event ID
   * and timestamp come only from the injected server clock/ID generator.
   */
  #prepareWrite(context: PmWriteContext): PreparedWrite {
    const audit = buildAuditContext(context);
    const occurredAt = this.#now();
    return {
      audit,
      idempotencyKey: deriveStorageIdempotencyKey(
        context.actor.id,
        context.idempotencyKey,
      ),
      eventId: this.#nextEventId(),
      occurredAt,
    };
  }

  #now(): IsoUtcTimestamp {
    const value = this.#clock();
    if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
      throw new Error("The server clock returned an invalid date.");
    }
    return value.toISOString();
  }

  #nextEventId(): string {
    const value = this.#idGenerator();
    if (typeof value !== "string" || value.length === 0) {
      throw new Error("The server ID generator returned an invalid event id.");
    }
    return value;
  }
}

export function createMembershipApplication(
  options: MembershipApplicationOptions,
): MembershipApplication {
  return new MembershipApplication(options);
}