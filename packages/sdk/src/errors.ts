/**
 * HTTP error mapping for the PM API.
 *
 * The SDK only trusts the structured `{ error: {...} }` shape defined by
 * HTTP API. A malformed or non-JSON error response becomes a generic
 * `INVALID_RESPONSE` error: the raw body is deliberately never copied into the
 * message or onto the error, so credentials, SQL detail or HTML cannot leak to
 * callers.
 */

import type { ApiEntityVersionConflict } from "./types.js";

export interface PmApiErrorInit {
  readonly status: number;
  readonly code: string;
  readonly message: string;
  readonly field?: string | null;
  readonly requestId?: string | null;
  readonly retryable?: boolean;
  readonly expectedRevision?: number;
  readonly actualRevision?: number;
  readonly conflicts?: readonly ApiEntityVersionConflict[];
}

export const INVALID_RESPONSE = "INVALID_RESPONSE";

const GENERIC_MESSAGE = "The server returned an error response the SDK could not interpret.";
const INVALID_JSON_MESSAGE = "The server returned a response that is not valid JSON.";

export class PmApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly field: string | null;
  readonly requestId: string | null;
  readonly retryable: boolean;
  readonly expectedRevision: number | undefined;
  readonly actualRevision: number | undefined;
  readonly conflicts: readonly ApiEntityVersionConflict[] | undefined;

  constructor(init: PmApiErrorInit) {
    super(init.message);
    this.name = "PmApiError";
    this.status = init.status;
    this.code = init.code;
    this.field = init.field ?? null;
    this.requestId = init.requestId ?? null;
    this.retryable = init.retryable ?? false;
    this.conflicts = init.conflicts;
    if (init.expectedRevision !== undefined) {
      this.expectedRevision = init.expectedRevision;
    }
    if (init.actualRevision !== undefined) {
      this.actualRevision = init.actualRevision;
    }
  }
}

export function invalidJsonResponse(status: number): PmApiError {
  return new PmApiError({
    status,
    code: INVALID_RESPONSE,
    message: INVALID_JSON_MESSAGE,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function optionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function optionalConflicts(
  value: unknown,
): readonly ApiEntityVersionConflict[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const conflicts: ApiEntityVersionConflict[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) {
      continue;
    }
    const entityType = optionalString(entry["entityType"]);
    const entityId = optionalString(entry["entityId"]);
    const expectedVersion = optionalFiniteNumber(entry["expectedVersion"]);
    const rawActual = entry["actualVersion"];
    const actualVersion =
      rawActual === null ? null : optionalFiniteNumber(rawActual);
    if (
      entityType === null ||
      entityId === null ||
      expectedVersion === undefined ||
      actualVersion === undefined
    ) {
      continue;
    }
    conflicts.push({ entityType, entityId, expectedVersion, actualVersion });
  }
  return conflicts.length === 0 ? undefined : conflicts;
}

/**
 * Builds a `PmApiError` from a non-2xx response. `text` is parsed as JSON only;
 * it is never interpolated into the resulting error.
 */
export function parseErrorResponse(status: number, text: string): PmApiError {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return new PmApiError({
      status,
      code: INVALID_RESPONSE,
      message: GENERIC_MESSAGE,
    });
  }

  if (!isRecord(parsed) || !isRecord(parsed["error"])) {
    return new PmApiError({
      status,
      code: INVALID_RESPONSE,
      message: GENERIC_MESSAGE,
    });
  }

  const error = parsed["error"];
  const code = optionalString(error["code"]) ?? INVALID_RESPONSE;
  const message = optionalString(error["message"]) ?? GENERIC_MESSAGE;
  const expectedRevision = optionalFiniteNumber(error["expectedRevision"]);
  const actualRevision = optionalFiniteNumber(error["actualRevision"]);
  const conflicts = optionalConflicts(error["conflicts"]);

  return new PmApiError({
    status,
    code,
    message,
    field: optionalString(error["field"]),
    requestId: optionalString(error["requestId"]),
    retryable: error["retryable"] === true,
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
    ...(actualRevision !== undefined ? { actualRevision } : {}),
    ...(conflicts !== undefined ? { conflicts } : {}),
  });
}