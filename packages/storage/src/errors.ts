/**
 * Stable storage error codes.
 *
 * These codes are part of the Storage public contract. Adapters and transports
 * may map them to their own responses but must not reinterpret authorization
 * denials as success. Messages are deliberately generic: they never include a
 * database detail payload, SQL parameter value, credential or raw row content.
 */
export const STORAGE_ERROR_CODES = [
  "INVALID_WRITE",
  "INVALID_READ",
  "PROJECT_NOT_FOUND",
  "PROJECT_EXISTS",
  "REVISION_CONFLICT",
  "IDEMPOTENCY_CONFLICT",
  "ENTITY_EXISTS",
  "ENTITY_NOT_FOUND",
  "AUDIT_EVENT_EXISTS",
  "PRINCIPAL_CONFLICT",
  "MEMBERSHIP_CONFLICT",
  "OUTBOX_NOT_FOUND",
  "OUTBOX_STATE_CONFLICT",
  "MIGRATION_FAILED",
  "STORAGE_FAILURE",
] as const;

export type StorageErrorCode = (typeof STORAGE_ERROR_CODES)[number];

export interface EntityVersionConflict {
  readonly entityType: string;
  readonly entityId: string;
  readonly expectedVersion: number;
  readonly actualVersion: number | null;
}

export interface StorageErrorOptions {
  readonly field?: string;
  readonly expectedRevision?: number;
  readonly actualRevision?: number;
  readonly conflicts?: readonly EntityVersionConflict[];
}

/**
 * A storage-level failure with a stable, machine-readable code.
 *
 * `expectedRevision`/`actualRevision` are only populated for
 * `REVISION_CONFLICT` and contain safe numeric metadata; they never include
 * row contents. Read-set conflicts also expose safe entity-level metadata in
 * `conflicts`. No error message contains secrets or SQL parameter values.
 */
export class StorageError extends Error {
  readonly code: StorageErrorCode;
  readonly field: string | undefined;
  readonly expectedRevision: number | undefined;
  readonly actualRevision: number | undefined;
  readonly conflicts: readonly EntityVersionConflict[] | undefined;

  constructor(
    code: StorageErrorCode,
    message: string,
    options: StorageErrorOptions = {},
  ) {
    super(message);
    this.name = "StorageError";
    this.code = code;
    this.field = options.field;
    this.expectedRevision = options.expectedRevision;
    this.actualRevision = options.actualRevision;
    this.conflicts = options.conflicts;
  }
}

export function revisionConflict(
  expectedRevision: number,
  actualRevision: number,
): StorageError {
  return new StorageError(
    "REVISION_CONFLICT",
    `Expected revision ${String(expectedRevision)} but the project is at revision ${String(actualRevision)}.`,
    { expectedRevision, actualRevision },
  );
}

export function entityVersionConflict(
  conflicts: readonly EntityVersionConflict[],
): StorageError {
  const first = conflicts[0];
  return new StorageError(
    "REVISION_CONFLICT",
    first === undefined
      ? "One or more entities changed since they were read."
      : `Entity ${first.entityType}/${first.entityId} changed since it was read.`,
    { conflicts },
  );
}

export function storageFailure(message: string): StorageError {
  return new StorageError("STORAGE_FAILURE", message);
}

export function invalidWrite(message: string, field?: string): StorageError {
  return new StorageError(
    "INVALID_WRITE",
    message,
    field === undefined ? {} : { field },
  );
}

export function invalidRead(message: string, field?: string): StorageError {
  return new StorageError(
    "INVALID_READ",
    message,
    field === undefined ? {} : { field },
  );
}