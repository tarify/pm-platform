/**
 * Shared tenant-audit append helper for access-layer storages (agent
 * credentials, user credentials, agent governance). Tenant audit events are
 * append-only and actor snapshots never include credentials.
 */
import { randomUUID } from "node:crypto";
import type { Principal } from "@pm-platform/core";
import type { JsonObject } from "./json.js";
import type { SqlTransaction } from "./sql.js";
import type { TenantAuditAction } from "./identity-storage.js";

export function actorSnapshot(actor: Principal): JsonObject {
  return {
    id: actor.id,
    kind: actor.kind,
    displayName: actor.displayName,
  };
}

export async function appendTenantAudit(
  tx: SqlTransaction,
  input: {
    readonly tenantId: string;
    readonly action: TenantAuditAction;
    readonly actor: Principal;
    readonly targetPrincipalId: string | null;
    readonly details: JsonObject | null;
    readonly occurredAt: string;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO tenant_audit_events (
       event_id, tenant_id, action, actor, target_principal_id, details, occurred_at
     ) VALUES ($1, $2, $3, $4::jsonb, $5, $6::jsonb, $7)`,
    [
      randomUUID(),
      input.tenantId,
      input.action,
      JSON.stringify(actorSnapshot(input.actor)),
      input.targetPrincipalId,
      input.details === null ? null : JSON.stringify(input.details),
      input.occurredAt,
    ],
  );
}
