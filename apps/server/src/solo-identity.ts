/**
 * Solo identity bootstrap.
 *
 * The profile owns one tenant and one human owner. Startup creates only that
 * principal through the storage write boundary, with a tenant audit event.
 * Projects, memberships and repository bindings are deliberately absent: the
 * owner creates projects through the ordinary API and chooses which one to
 * bind per repository.
 */
import { createPrincipal } from "@pm-platform/core";
import type { PostgresStorage } from "@pm-platform/storage";
import {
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

/** Client id recorded for the solo bootstrap audit event. */
export const SOLO_BOOTSTRAP_CLIENT_ID = "solo-bootstrap";

/** Result of the solo identity bootstrap. */
export interface SoloIdentity {
  readonly ownerId: string;
  /** False when the stored bootstrap was replayed. */
  readonly created: boolean;
}

/**
 * Ensures the solo owner exists. No project is created, selected or bound.
 */
export async function ensureSoloIdentity(
  storage: PostgresStorage,
  config: SoloConfig,
): Promise<SoloIdentity> {
  const createdAt = SOLO_IDENTITY_CREATED_AT;
  const principal = createPrincipal({
    id: config.ownerId,
    kind: "user",
    tenantId: config.tenantId,
    displayName: SOLO_OWNER_DISPLAY_NAME,
    authSubject: SOLO_OWNER_AUTH_SUBJECT,
    createdAt,
  });
  const result = await storage.ensureBootstrapOwner({
    principal,
    occurredAt: createdAt,
  });
  return {
    ownerId: result.principalId,
    created: result.created,
  };
}
