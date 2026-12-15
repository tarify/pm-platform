/**
 * Solo identity bootstrap (Solo).
 *
 * The solo profile owns one tenant, one human owner and one default project.
 * All three are created through the normal PM write pipeline, so the project
 * gets a revision, an audit event and an idempotency record exactly like a
 * project created in the team profile.
 *
 * Every input of the bootstrap is deterministic. A repeated start therefore
 * replays the stored idempotency record instead of creating a second
 * project, and the default project id stays stable across restarts.
 */
import { randomUUID } from "node:crypto";
import {
  createAuditContext,
  createPrincipal,
  createProject,
  grantMembership,
} from "@pm-platform/core";
import type { PostgresStorage } from "@pm-platform/storage";
import { deriveMembershipId } from "./membership.js";
import {
  SOLO_DEFAULT_PROJECT_NAME,
  SOLO_DEFAULT_PROJECT_OBJECTIVE,
  SOLO_OWNER_AUTH_SUBJECT,
  SOLO_OWNER_DISPLAY_NAME,
} from "./solo-config.js";
import type { SoloConfig } from "./solo-config.js";

/**
 * Fixed creation time of the solo identity.
 *
 * The bootstrap request hash covers the server-generated timestamps, so a
 * fixed value is what makes a repeated start a replay instead of a conflict.
 */
export const SOLO_IDENTITY_CREATED_AT = "2024-01-01T00:00:00.000Z";

/** Fixed event id of the solo bootstrap. */
export const SOLO_BOOTSTRAP_EVENT_ID = "evt-solo-bootstrap";

/** Fixed idempotency key of the solo bootstrap. */
export const SOLO_BOOTSTRAP_IDEMPOTENCY_KEY = "solo-bootstrap-default-project";

/** Client id recorded for the solo bootstrap audit event. */
export const SOLO_BOOTSTRAP_CLIENT_ID = "solo-bootstrap";

/** Result of the solo identity bootstrap. */
export interface SoloIdentity {
  readonly projectId: string;
  readonly revision: number;
  /** False when the stored bootstrap was replayed. */
  readonly created: boolean;
}

/**
 * Creates the solo owner, the owner membership and the default project.
 *
 * The actor and its audit context are derived from the server-side owner
 * principal. Nothing is taken from a request, a query string or the
 * environment.
 */
export async function ensureSoloIdentity(
  storage: PostgresStorage,
  config: SoloConfig,
): Promise<SoloIdentity> {
  const createdAt = SOLO_IDENTITY_CREATED_AT;
  const project = createProject({
    id: config.projectId,
    tenantId: config.tenantId,
    name: SOLO_DEFAULT_PROJECT_NAME,
    objective: SOLO_DEFAULT_PROJECT_OBJECTIVE,
    createdAt,
  });
  const principal = createPrincipal({
    id: config.ownerId,
    kind: "user",
    tenantId: config.tenantId,
    displayName: SOLO_OWNER_DISPLAY_NAME,
    authSubject: SOLO_OWNER_AUTH_SUBJECT,
    createdAt,
  });
  const membership = grantMembership({
    id: deriveMembershipId(project.id, principal.id),
    tenantId: config.tenantId,
    projectId: project.id,
    principalId: principal.id,
    role: "owner",
    createdAt,
  });
  const audit = createAuditContext({
    actor: principal,
    clientId: SOLO_BOOTSTRAP_CLIENT_ID,
    requestId: randomUUID(),
    correlationId: randomUUID(),
  });
  const result = await storage.bootstrapProject({
    project,
    principal,
    membership,
    audit,
    idempotencyKey: SOLO_BOOTSTRAP_IDEMPOTENCY_KEY,
    eventId: SOLO_BOOTSTRAP_EVENT_ID,
    occurredAt: createdAt,
  });
  return {
    projectId: project.id,
    revision: result.revision,
    created: !result.idempotentReplay,
  };
}
