/**
 * Row parsing and normalization.
 *
 * PostgreSQL drivers differ in how they return BIGINT (number, bigint or
 * decimal string). Every integer read from a row goes through
 * `toSafeInteger`, and every JSONB value is revalidated before it becomes a
 * public Storage result. Corrupt rows surface as `STORAGE_FAILURE` without
 * echoing row values.
 */
import type {
  AuditContext,
  IsoUtcTimestamp,
  Membership,
  Principal,
  Project,
} from "@pm-platform/core";
import { storageFailure } from "./errors.js";
import { parseJsonObjectColumn } from "./json.js";
import type { JsonObject } from "./json.js";
import type { SqlRow } from "./sql.js";
import {
  OUTBOX_STATUSES,
} from "./types.js";
import type {
  AuditEventRecord,
  EntityRecord,
  EntityType,
  OutboxEventRecord,
  OutboxStatus,
  ProjectSnapshot,
} from "./types.js";
import {
  assertAuditContext,
  assertEntityType,
  assertMembershipSnapshot,
  assertPrincipalSnapshot,
  assertProjectSnapshot,
  assertUtcTimestamp,
  toSafeInteger,
} from "./validation.js";

function requireString(row: SqlRow, column: string): string {
  const value = row[column];
  if (typeof value !== "string" || value.length === 0) {
    throw storageFailure(`Stored column ${column} is invalid.`);
  }
  return value;
}

function optionalString(row: SqlRow, column: string): string | null {
  const value = row[column];
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== "string") {
    throw storageFailure(`Stored column ${column} is invalid.`);
  }
  return value;
}

function requireInteger(row: SqlRow, column: string): number {
  return toSafeInteger(row[column], `stored column ${column}`);
}

function requireTimestamp(row: SqlRow, column: string): IsoUtcTimestamp {
  const value = requireString(row, column);
  try {
    return assertUtcTimestamp(value, `stored column ${column}`);
  } catch {
    throw storageFailure(`Stored column ${column} is not a UTC timestamp.`);
  }
}

function optionalTimestamp(
  row: SqlRow,
  column: string,
): IsoUtcTimestamp | null {
  const value = optionalString(row, column);
  if (value === null) {
    return null;
  }
  try {
    return assertUtcTimestamp(value, `stored column ${column}`);
  } catch {
    throw storageFailure(`Stored column ${column} is not a UTC timestamp.`);
  }
}

function requireJsonObject(row: SqlRow, column: string): JsonObject {
  return parseJsonObjectColumn(row[column], `stored column ${column}`);
}

function isOutboxStatus(value: unknown): value is OutboxStatus {
  return (
    typeof value === "string" &&
    (OUTBOX_STATUSES as readonly string[]).includes(value)
  );
}

export function parseProjectRow(row: SqlRow): ProjectSnapshot {
  const data = requireJsonObject(row, "data");
  let project: Project;
  try {
    project = assertProjectSnapshot(data, "stored project data");
  } catch {
    throw storageFailure("Stored project data is invalid.");
  }
  if (
    project.id !== requireString(row, "id") ||
    project.tenantId !== requireString(row, "tenant_id") ||
    project.createdAt !== requireTimestamp(row, "created_at") ||
    project.updatedAt !== requireTimestamp(row, "updated_at")
  ) {
    throw storageFailure("Stored project columns do not match project data.");
  }
  return { project, revision: requireInteger(row, "revision") };
}

export function parsePrincipalRow(row: SqlRow): Principal {
  const data = requireJsonObject(row, "data");
  let principal: Principal;
  try {
    principal = assertPrincipalSnapshot(data, "stored principal data");
  } catch {
    throw storageFailure("Stored principal data is invalid.");
  }
  if (
    principal.id !== requireString(row, "id") ||
    principal.tenantId !== requireString(row, "tenant_id") ||
    principal.createdAt !== requireTimestamp(row, "created_at") ||
    principal.updatedAt !== requireTimestamp(row, "updated_at")
  ) {
    throw storageFailure(
      "Stored principal columns do not match principal data.",
    );
  }
  return principal;
}

export function parseMembershipRow(row: SqlRow): Membership {
  const data = requireJsonObject(row, "data");
  let membership: Membership;
  try {
    membership = assertMembershipSnapshot(data, "stored membership data");
  } catch {
    throw storageFailure("Stored membership data is invalid.");
  }
  if (
    membership.id !== requireString(row, "id") ||
    membership.tenantId !== requireString(row, "tenant_id") ||
    membership.projectId !== requireString(row, "project_id") ||
    membership.principalId !== requireString(row, "principal_id") ||
    membership.role !== requireString(row, "role") ||
    membership.status !== requireString(row, "status") ||
    membership.revokedAt !== optionalTimestamp(row, "revoked_at") ||
    membership.createdAt !== requireTimestamp(row, "created_at") ||
    membership.updatedAt !== requireTimestamp(row, "updated_at")
  ) {
    throw storageFailure(
      "Stored membership columns do not match membership data.",
    );
  }
  return membership;
}

export function parseEntityRow(row: SqlRow): EntityRecord {
  const entityType = assertStoredEntityType(
    requireString(row, "entity_type"),
  );
  const entityId = requireString(row, "entity_id");
  const data = requireJsonObject(row, "data");
  if (data["id"] !== entityId) {
    throw storageFailure("Stored entity data id does not match entity_id.");
  }
  if (data["type"] !== undefined && data["type"] !== entityType) {
    throw storageFailure("Stored entity data type does not match entity_type.");
  }
  return {
    projectId: requireString(row, "project_id"),
    entityType,
    entityId,
    data,
    version: requireInteger(row, "version"),
    createdAt: requireTimestamp(row, "created_at"),
    updatedAt: requireTimestamp(row, "updated_at"),
  };
}

export function parseAuditEventRow(row: SqlRow): AuditEventRecord {
  const entityTypeValue = optionalString(row, "entity_type");
  const entityId = optionalString(row, "entity_id");
  let actor: AuditContext;
  try {
    actor = assertAuditContext(
      requireJsonObject(row, "actor"),
      "stored audit actor",
    );
  } catch {
    throw storageFailure("Stored audit actor is invalid.");
  }
  const detailsValue = row["details"];
  return {
    sequence: requireInteger(row, "sequence"),
    eventId: requireString(row, "event_id"),
    projectId: requireString(row, "project_id"),
    revision: requireInteger(row, "revision"),
    action: requireString(row, "action"),
    actor,
    entityType:
      entityTypeValue === null
        ? null
        : assertStoredEntityType(entityTypeValue),
    entityId,
    details:
      detailsValue === null || detailsValue === undefined
        ? null
        : parseJsonObjectColumn(detailsValue, "stored audit details"),
    occurredAt: requireTimestamp(row, "occurred_at"),
  };
}

export function parseOutboxEventRow(row: SqlRow): OutboxEventRecord {
  const status = row["status"];
  if (!isOutboxStatus(status)) {
    throw storageFailure("Stored outbox status is invalid.");
  }
  return {
    id: requireString(row, "id"),
    projectId: requireString(row, "project_id"),
    eventType: requireString(row, "event_type"),
    payload: requireJsonObject(row, "payload"),
    status,
    attempts: requireInteger(row, "attempts"),
    maxAttempts: requireInteger(row, "max_attempts"),
    availableAt: requireTimestamp(row, "available_at"),
    leaseExpiresAt: optionalTimestamp(row, "lease_expires_at"),
    workerId: optionalString(row, "worker_id"),
    lastError: optionalString(row, "last_error"),
    createdAt: requireTimestamp(row, "created_at"),
    updatedAt: requireTimestamp(row, "updated_at"),
  };
}

function assertStoredEntityType(value: string): EntityType {
  try {
    return assertEntityType(value, "stored entity_type");
  } catch {
    throw storageFailure("Stored entity_type is invalid.");
  }
}