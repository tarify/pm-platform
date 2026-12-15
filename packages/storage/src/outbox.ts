/**
 * Outbox lifecycle primitives.
 *
 * Claims and state transitions are short, project-scoped transactions. No
 * external side effect is ever executed here; a trusted service worker claims,
 * performs its own effect outside the database transaction, then calls
 * complete/fail. Every method receives a project id, a server-built service
 * AuditContext and a unique audit event id from PostgresStorage, which performs
 * the re-authorization and append-only audit before/after these state changes.
 *
 * Claims prefer `FOR UPDATE SKIP LOCKED`; PGlite supports it in the integration
 * suite. Terminal replay is intentionally strict: a completed event can only be
 * replayed by the same worker, and a failed/retry state can only be replayed by
 * the same worker with the same failedAt/retryAt/error summary.
 */
import { StorageError, storageFailure } from "./errors.js";
import { redactErrorSummary } from "./json.js";
import { parseOutboxEventRow } from "./rows.js";
import type { SqlTransaction } from "./sql.js";
import type {
  OutboxEventRecord,
  OutboxOperationResult,
} from "./types.js";
import type {
  NormalizedClaimOutboxInput,
  NormalizedCompleteOutboxInput,
  NormalizedFailOutboxInput,
  NormalizedOutboxEvent,
} from "./validation.js";

/**
 * The generic claim path owns every outbox event. No event type is reserved for
 * another storage owner: the dedicated release-binding lane was removed with the
 * Git association layer (D095), so nothing is excluded here any more.
 */
const CLAIM_SQL = `
WITH candidate AS (
  SELECT id
  FROM outbox_events
  WHERE project_id = $5
    AND (
      (status = 'pending' AND available_at <= $1)
      OR (status = 'in_progress' AND lease_expires_at IS NOT NULL AND lease_expires_at <= $1)
    )
    AND attempts < max_attempts
  ORDER BY available_at ASC, id ASC
  LIMIT $2
  FOR UPDATE SKIP LOCKED
)
UPDATE outbox_events AS event
SET status = 'in_progress',
    attempts = event.attempts + 1,
    worker_id = $3,
    lease_expires_at = $4,
    last_error = NULL,
    updated_at = $1
FROM candidate
WHERE event.id = candidate.id
RETURNING event.*`;

const RECOVER_EXPIRED_MAXED_SQL = `
UPDATE outbox_events
SET status = 'failed',
    lease_expires_at = NULL,
    last_error = COALESCE(last_error, $2),
    updated_at = $1
WHERE project_id = $3
  AND status = 'in_progress'
  AND lease_expires_at IS NOT NULL
  AND lease_expires_at <= $1
  AND attempts >= max_attempts
RETURNING id`;

const COMPLETE_SQL = `
UPDATE outbox_events
SET status = 'completed',
    lease_expires_at = NULL,
    last_error = NULL,
    updated_at = $4
WHERE id = $1 AND project_id = $2 AND status = 'in_progress' AND worker_id = $3
RETURNING *`;

const FAIL_SQL = `
UPDATE outbox_events
SET status = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'pending' END,
    available_at = CASE WHEN attempts >= max_attempts THEN available_at ELSE $5 END,
    lease_expires_at = NULL,
    last_error = $6,
    updated_at = $4
WHERE id = $1 AND project_id = $2 AND status = 'in_progress' AND worker_id = $3
RETURNING *`;

const SELECT_BY_ID_SQL =
  "SELECT * FROM outbox_events WHERE id = $1 AND project_id = $2";

function addSeconds(now: string, seconds: number): string {
  return new Date(Date.parse(now) + seconds * 1000).toISOString();
}

function firstRow(
  rows: readonly Readonly<Record<string, unknown>>[],
): Readonly<Record<string, unknown>> {
  const row = rows[0];
  if (row === undefined) {
    throw storageFailure("Outbox state transition returned no row.");
  }
  return row;
}

export interface ClaimOutboxResult {
  readonly events: readonly OutboxEventRecord[];
  readonly recoveredFailedIds: readonly string[];
}

export async function claimOutboxEvents(
  tx: SqlTransaction,
  input: NormalizedClaimOutboxInput,
): Promise<ClaimOutboxResult> {
  const leaseExpiresAt = addSeconds(input.now, input.leaseSeconds);
  const recovered = await tx.query(RECOVER_EXPIRED_MAXED_SQL, [
    input.now,
    "lease expired after maximum attempts",
    input.projectId,
  ]);
  const recoveredFailedIds = recovered.rows.map((row) => {
    const id = row["id"];
    if (typeof id !== "string" || id.length === 0) {
      throw storageFailure("Recovered outbox id is invalid.");
    }
    return id;
  });
  const claimed = await tx.query(CLAIM_SQL, [
    input.now,
    input.limit,
    input.workerId,
    leaseExpiresAt,
    input.projectId,
  ]);
  return {
    events: claimed.rows.map((row) => parseOutboxEventRow(row)),
    recoveredFailedIds,
  };
}

async function findOutboxEvent(
  tx: SqlTransaction,
  id: string,
  projectId: string,
): Promise<OutboxEventRecord | null> {
  const result = await tx.query(SELECT_BY_ID_SQL, [id, projectId]);
  const row = result.rows[0];
  return row === undefined ? null : parseOutboxEventRow(row);
}

function stateConflict(
  id: string,
  status: string,
  expected: string,
): StorageError {
  return new StorageError(
    "OUTBOX_STATE_CONFLICT",
    `Outbox event ${id} is in state "${status}" and cannot transition from ${expected}.`,
  );
}

export async function completeOutboxEvent(
  tx: SqlTransaction,
  input: NormalizedCompleteOutboxInput,
): Promise<OutboxOperationResult> {
  const updated = await tx.query(COMPLETE_SQL, [
    input.id,
    input.projectId,
    input.workerId,
    input.completedAt,
  ]);
  if (updated.rowCount > 0) {
    return {
      event: parseOutboxEventRow(firstRow(updated.rows)),
      idempotentReplay: false,
    };
  }

  const existing = await findOutboxEvent(tx, input.id, input.projectId);
  if (existing === null) {
    throw new StorageError(
      "OUTBOX_NOT_FOUND",
      `Outbox event ${input.id} does not exist in this project.`,
    );
  }
  if (
    existing.status === "completed" &&
    existing.workerId === input.workerId
  ) {
    return { event: existing, idempotentReplay: true };
  }
  throw stateConflict(input.id, existing.status, "complete");
}

export async function failOutboxEvent(
  tx: SqlTransaction,
  input: NormalizedFailOutboxInput,
): Promise<OutboxOperationResult> {
  const errorSummary = redactErrorSummary(input.errorSummary);
  const updated = await tx.query(FAIL_SQL, [
    input.id,
    input.projectId,
    input.workerId,
    input.failedAt,
    input.retryAt,
    errorSummary,
  ]);
  if (updated.rowCount > 0) {
    return {
      event: parseOutboxEventRow(firstRow(updated.rows)),
      idempotentReplay: false,
    };
  }

  const existing = await findOutboxEvent(tx, input.id, input.projectId);
  if (existing === null) {
    throw new StorageError(
      "OUTBOX_NOT_FOUND",
      `Outbox event ${input.id} does not exist in this project.`,
    );
  }
  if (
    existing.workerId === input.workerId &&
    existing.lastError === errorSummary
  ) {
    if (
      existing.status === "failed" &&
      existing.updatedAt === input.failedAt
    ) {
      return { event: existing, idempotentReplay: true };
    }
    if (
      existing.status === "pending" &&
      existing.updatedAt === input.failedAt &&
      existing.availableAt === input.retryAt
    ) {
      return { event: existing, idempotentReplay: true };
    }
  }
  throw stateConflict(input.id, existing.status, "fail");
}

export async function insertOutboxEvents(
  tx: SqlTransaction,
  projectId: string,
  events: readonly NormalizedOutboxEvent[],
  occurredAt: string,
): Promise<readonly string[]> {
  for (const event of events) {
    await tx.query(
      `INSERT INTO outbox_events (
        id, project_id, event_type, payload, status, attempts, max_attempts,
        available_at, lease_expires_at, worker_id, last_error, created_at, updated_at
      ) VALUES ($1, $2, $3, $4::jsonb, 'pending', 0, $5, $6, NULL, NULL, NULL, $7, $7)`,
      [
        event.id,
        projectId,
        event.eventType,
        JSON.stringify(event.payload),
        event.maxAttempts,
        event.availableAt,
        occurredAt,
      ],
    );
  }
  return events.map((event) => event.id);
}