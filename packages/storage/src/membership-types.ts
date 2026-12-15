/**
 * I015 Storage request/response types for transactional membership management.
 *
 * These types are transport-neutral and contain no SQL or driver details. They
 * deliberately omit role/allowed/tenant override/request-hash fields: the
 * current Principal and Membership are loaded from the database, the fixed
 * authorization action is `project.update`, and the command-level replay hash is
 * computed inside Storage (HTTP API).
 *
 * `commandInput` is the raw, server-validated business command (for example
 * `{ principalId, role }`; the derived membershipId stays a separate top-level
 * Storage field). It is required so a retry with fresh
 * server-generated event IDs/timestamps still replays, while a different
 * command payload under the same key is rejected instead of silently reusing a
 * previous response. Storage canonicalizes it itself and never trusts a
 * caller-supplied hash.
 */
import type {
  AuditContext,
  EntityId,
  IsoUtcTimestamp,
  Membership,
  MembershipRole,
  PrincipalKind,
  ProjectAction,
} from "@pm-platform/core";
import type { JsonObject } from "./json.js";

export interface MembershipWriteBase {
  readonly projectId: EntityId;
  readonly expectedRevision: number;
  readonly idempotencyKey: string;
  readonly audit: AuditContext;
  readonly eventId: string;
  readonly occurredAt: IsoUtcTimestamp;
  readonly commandInput: JsonObject;
}

export interface GrantMembershipInput extends MembershipWriteBase {
  readonly membershipId: EntityId;
  readonly principalId: EntityId;
  readonly role: MembershipRole;
}

export interface ChangeMembershipRoleInput extends MembershipWriteBase {
  readonly membershipId: EntityId;
  readonly role: MembershipRole;
}

export interface RevokeMembershipInput extends MembershipWriteBase {
  readonly membershipId: EntityId;
}

export interface ListMembershipsInput {
  readonly projectId: EntityId;
  readonly audit: AuditContext;
  readonly limit?: number;
  readonly cursor?: string;
}

/**
 * Committed membership mutation. `outboxIds` is always empty: membership
 * management has no external side effect and therefore never writes Outbox
 * events inside the transaction.
 */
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

/**
 * One listed membership with the principal's directory identity. The name is
 * read-only display data joined from `principals`; a missing principal or an
 * empty name yields `null` so a caller never has to invent one.
 */
export interface MembershipListItem extends Membership {
  readonly principalDisplayName: string | null;
  readonly principalKind: PrincipalKind | null;
  /**
   * B071: the owning user whose membership caused this agent to join
   * automatically. Null for explicit memberships.
   */
  readonly autoGrantedForUserId: EntityId | null;
}

export interface MembershipListResult {
  readonly items: readonly MembershipListItem[];
  readonly nextCursor: string | null;
}

/**
 * The caller's own effective project capabilities (release ownership). Minimal
 * disclosure: only the acting principal ID, its role and the actions Core
 * allows right now. No other member or membership is read or returned.
 */
export interface ProjectCapabilitiesInput {
  readonly projectId: EntityId;
  readonly audit: AuditContext;
}

export interface ProjectCapabilitiesResult {
  readonly principalId: EntityId;
  readonly role: MembershipRole;
  readonly actions: readonly ProjectAction[];
}