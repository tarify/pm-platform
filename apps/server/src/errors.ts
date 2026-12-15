/**
 * HTTP error transport for the I010 node:http API.
 *
 * This module only translates errors. It does not create domain or storage
 * errors and it never echoes request headers, SQL, stack traces or raw database
 * details. Core `DomainError` and Storage `StorageError` codes/fields are
 * preserved so clients can branch on the stable machine-readable values.
 */
import { DomainError } from "@pm-platform/core";
import { StorageError } from "@pm-platform/storage";
import type { EntityVersionConflict } from "@pm-platform/storage";

export const API_VERSION = "1";

export const MAX_REQUEST_BODY_BYTES = 256 * 1024;

const SAFE_INTERNAL_MESSAGE = "An internal error occurred.";
const SAFE_STORAGE_MESSAGE = "The storage operation failed.";
const SAFE_NOT_FOUND_MESSAGE = "The requested resource does not exist.";
const SAFE_UNAUTHORIZED_MESSAGE = "Authentication is required.";
const SAFE_FORBIDDEN_MESSAGE =
  "Project action is not authorized for the supplied actor context.";
const SAFE_METHOD_MESSAGE = "The HTTP method is not allowed for this resource.";
const SAFE_PAYLOAD_MESSAGE = "The request payload is too large.";
const SAFE_MEDIA_TYPE_MESSAGE = "The request Content-Type must be application/json.";
const SAFE_INVALID_REQUEST_MESSAGE = "The request is invalid.";

export interface HttpApiErrorResponse {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly requestId: string;
    readonly retryable: boolean;
    readonly field?: string;
    readonly expectedRevision?: number;
    readonly actualRevision?: number;
    readonly conflicts?: readonly EntityVersionConflict[];
  };
}

/**
 * A transport-level error with an explicit status. Used for request shape,
 * routing, authentication and limit failures; domain/storage errors are mapped
 * separately so their original codes are preserved.
 */
export class HttpApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly field: string | undefined;
  readonly retryable: boolean;
  readonly expectedRevision: number | undefined;
  readonly actualRevision: number | undefined;
  readonly allow: readonly string[] | undefined;

  constructor(
    status: number,
    code: string,
    message: string,
    options: {
      readonly field?: string;
      readonly retryable?: boolean;
      readonly expectedRevision?: number;
      readonly actualRevision?: number;
      readonly allow?: readonly string[];
    } = {},
  ) {
    super(message);
    this.name = "HttpApiError";
    this.status = status;
    this.code = code;
    this.field = options.field;
    this.retryable = options.retryable ?? false;
    this.expectedRevision = options.expectedRevision;
    this.actualRevision = options.actualRevision;
    this.allow = options.allow;
  }
}

export function unauthenticated(): HttpApiError {
  return new HttpApiError(401, "UNAUTHENTICATED", SAFE_UNAUTHORIZED_MESSAGE);
}

export function forbidden(): HttpApiError {
  return new HttpApiError(403, "AUTHORIZATION_DENIED", SAFE_FORBIDDEN_MESSAGE);
}

export function routeNotFound(): HttpApiError {
  return new HttpApiError(404, "NOT_FOUND", SAFE_NOT_FOUND_MESSAGE);
}

export function methodNotAllowed(allowed: readonly string[]): HttpApiError {
  return new HttpApiError(405, "METHOD_NOT_ALLOWED", SAFE_METHOD_MESSAGE, {
    allow: allowed,
  });
}

export function rateLimited(): HttpApiError {
  return new HttpApiError(
    429,
    "RATE_LIMITED",
    "Too many pairing attempts. Try again in a minute.",
    { retryable: true },
  );
}

export function invalidRequest(message: string, field?: string): HttpApiError {
  return new HttpApiError(
    400,
    "INVALID_REQUEST",
    message.length === 0 ? SAFE_INVALID_REQUEST_MESSAGE : message,
    field === undefined ? {} : { field },
  );
}

export function invalidJson(message = "The request body must be valid JSON."): HttpApiError {
  return new HttpApiError(400, "INVALID_JSON", message);
}

/**
 * Solo: the target project, its membership for the current user, or the
 * requested subordinate agent cannot be authorized. One code and one message
 * cover "not mine", "frozen", "no project membership" and "unknown" so the
 * endpoint never discloses another user's agent.
 */
export function invalidAgentAuthorizationRequest(): HttpApiError {
  return new HttpApiError(
    400,
    "INVALID_AGENT_AUTHORIZATION_REQUEST",
    "The requested agent authorization is not allowed for the current user.",
  );
}

export function payloadTooLarge(): HttpApiError {
  return new HttpApiError(413, "PAYLOAD_TOO_LARGE", SAFE_PAYLOAD_MESSAGE);
}

export function unsupportedMediaType(): HttpApiError {
  return new HttpApiError(415, "UNSUPPORTED_MEDIA_TYPE", SAFE_MEDIA_TYPE_MESSAGE);
}

export function snapshotTooLarge(): HttpApiError {
  return new HttpApiError(
    409,
    "SNAPSHOT_TOO_LARGE",
    "The milestone item snapshot exceeds the supported 100-page/10,000-item scan bound.",
  );
}

/**
 * Core state-machine and frozen/blocked conflicts. These are transport
 * classifications only; the state machines themselves remain in Core.
 */
const STATE_CONFLICT_CODES: ReadonlySet<string> = new Set<string>([
  "INVALID_BRIEF_TRANSITION",
  "BRIEF_ADOPTION_REQUIRES_LINK",
  "BRIEF_FROZEN",
  "BRIEF_PUBLISHED_FROZEN",
  "INVALID_ITEM_TRANSITION",
  "ITEM_BLOCKED",
  "ITEM_DEPENDENCY_UNSATISFIED",
  "ITEM_BLOCK_NOT_ALLOWED",
  "MILESTONE_FROZEN",
  "INVALID_MILESTONE_TRANSITION",
  "RELEASE_MILESTONE_NOT_OPEN",
  "RELEASE_MILESTONE_HAS_RELEASE",
  "RELEASE_MILESTONE_MISMATCH",
  "RELEASE_TAG_CONFLICT",
  "RELEASE_INCLUDED_ITEM_NOT_DONE",
  "RELEASE_NOT_PREPARED",
  "RELEASE_ALREADY_PUBLISHED",
  "INVALID_DECISION_TRANSITION",
  "LAST_OWNER_REQUIRED",
  "MEMBERSHIP_NOT_ACTIVE",
  "GITHUB_DELIVERY_CONFLICT",
]);

const STORAGE_NOT_FOUND_CODES: ReadonlySet<string> = new Set<string>([
  "PROJECT_NOT_FOUND",
  "ENTITY_NOT_FOUND",
]);

const STORAGE_CONFLICT_CODES: ReadonlySet<string> = new Set<string>([
  "REVISION_CONFLICT",
  "IDEMPOTENCY_CONFLICT",
  "PROJECT_EXISTS",
  "ENTITY_EXISTS",
  "PRINCIPAL_CONFLICT",
  "MEMBERSHIP_CONFLICT",
  "AUDIT_EVENT_EXISTS",
]);

const STORAGE_INPUT_CODES: ReadonlySet<string> = new Set<string>([
  "INVALID_WRITE",
  "INVALID_READ",
]);

export interface MappedHttpError {
  readonly status: number;
  readonly body: HttpApiErrorResponse;
  readonly allow?: readonly string[];
}

function buildErrorBody(
  code: string,
  message: string,
  requestId: string,
  retryable: boolean,
  field?: string,
  expectedRevision?: number,
  actualRevision?: number,
): HttpApiErrorResponse {
  return {
    error: {
      code,
      message,
      requestId,
      retryable,
      ...(field === undefined ? {} : { field }),
      ...(expectedRevision === undefined ? {} : { expectedRevision }),
      ...(actualRevision === undefined ? {} : { actualRevision }),
    },
  };
}

/**
 * Maps any thrown value to the structured HTTP API error envelope. Unknown
 * failures deliberately collapse to a fixed 500 message: stack traces, SQL,
 * connection strings, credentials and raw database detail must never cross the
 * HTTP boundary.
 */
export function mapHttpError(
  error: unknown,
  requestId: string,
): MappedHttpError {
  if (error instanceof HttpApiError) {
    return {
      status: error.status,
      body: buildErrorBody(
        error.code,
        error.message,
        requestId,
        error.retryable,
        error.field,
        error.expectedRevision,
        error.actualRevision,
      ),
      ...(error.allow === undefined ? {} : { allow: error.allow }),
    };
  }

  if (error instanceof StorageError) {
    if (STORAGE_NOT_FOUND_CODES.has(error.code)) {
      return {
        status: 404,
        body: buildErrorBody(
          error.code,
          error.message,
          requestId,
          false,
          error.field,
        ),
      };
    }
    if (STORAGE_CONFLICT_CODES.has(error.code)) {
      return {
        status: 409,
        body: {
          error: {
            ...buildErrorBody(
              error.code,
              error.message,
              requestId,
              false,
              error.code === "REVISION_CONFLICT"
                ? (error.field ?? "expectedRevision")
                : error.field,
              error.expectedRevision,
              error.actualRevision,
            ).error,
            ...(error.conflicts === undefined
              ? {}
              : { conflicts: error.conflicts }),
          },
        },
      };
    }
    if (STORAGE_INPUT_CODES.has(error.code)) {
      return {
        status: 400,
        body: buildErrorBody(
          error.code,
          error.message,
          requestId,
          false,
          error.field,
        ),
      };
    }
    // STORAGE_FAILURE / MIGRATION_FAILED and any future storage code: fixed
    // safe message, retryable, never the underlying database detail.
    return {
      status: 500,
      body: buildErrorBody(
        "STORAGE_FAILURE",
        SAFE_STORAGE_MESSAGE,
        requestId,
        true,
      ),
    };
  }

  if (error instanceof DomainError) {
    if (error.code === "AUTHORIZATION_DENIED") {
      return {
        status: 403,
        body: buildErrorBody(
          "AUTHORIZATION_DENIED",
          SAFE_FORBIDDEN_MESSAGE,
          requestId,
          false,
        ),
      };
    }
    if (STATE_CONFLICT_CODES.has(error.code)) {
      return {
        status: 409,
        body: buildErrorBody(
          error.code,
          error.message,
          requestId,
          false,
          error.field,
        ),
      };
    }
    return {
      status: 400,
      body: buildErrorBody(
        error.code,
        error.message,
        requestId,
        false,
        error.field,
      ),
    };
  }

  return {
    status: 500,
    body: buildErrorBody(
      "INTERNAL_ERROR",
      SAFE_INTERNAL_MESSAGE,
      requestId,
      false,
    ),
  };
}
