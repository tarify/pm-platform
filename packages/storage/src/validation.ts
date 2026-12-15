/**
 * Storage input validation.
 *
 * Validation is synchronous and happens before a transaction where possible.
 * It never trusts caller-provided roles, allowed flags, request hashes or
 * identity overrides: those fields are simply not part of the Storage requests.
 * Adapter code must not duplicate Core domain state machines; this module only
 * enforces the bounded shape and safety of the storage primitive inputs.
 */
import {
  MEMBERSHIP_ROLES,
  MEMBERSHIP_STATUSES,
  PRINCIPAL_KINDS,
  PROJECT_ACTIONS,
} from "@pm-platform/core";
import type {
  AuditContext,
  EntityId,
  IsoUtcTimestamp,
  Membership,
  MembershipRole,
  MembershipStatus,
  Principal,
  PrincipalKind,
  PrincipalReference,
  Project,
  ProjectAction,
} from "@pm-platform/core";
import {
  invalidRead,
  invalidWrite,
  storageFailure,
} from "./errors.js";
import type { StorageError } from "./errors.js";
import {
  assertJsonSize,
  assertNoSensitiveKeys,
  isJsonObject,
  validateJsonObject,
} from "./json.js";
import type { JsonObject } from "./json.js";
import {
  BRIEF_ENTRY_KINDS,
  ENTITY_LIST_VIEWS,
  ENTITY_TYPES,
  HISTORY_CHANGE_KINDS,
  OUTBOX_STATUSES,
} from "./types.js";
import type {
  BriefEntryInput,
  EntityChange,
  EntityHistoryInput,
  EntityListView,
  EntityTouchRef,
  EntityType,
  EntityVersionRef,
  HistoryFieldChange,
  OutboxStatus,
} from "./types.js";

export const MAX_CHANGES = 100;
export const MAX_READ_SET_ENTRIES = 10_000;
export const MAX_TOUCHES = 100;
export const MAX_OUTBOX_EVENTS = 50;
export const MAX_PAYLOAD_JSON_BYTES = 256 * 1024;
export const MAX_ID_LENGTH = 200;
export const MAX_COMMAND_TYPE_LENGTH = 200;
export const DEFAULT_LIST_LIMIT = 50;
export const MAX_LIST_LIMIT = 100;
export const DEFAULT_OUTBOX_MAX_ATTEMPTS = 5;
export const MAX_OUTBOX_MAX_ATTEMPTS = 20;
export const DEFAULT_CLAIM_LIMIT = 10;
export const DEFAULT_LEASE_SECONDS = 60;
export const MAX_LEASE_SECONDS = 24 * 60 * 60;

const PROJECT_ACTION_SET: ReadonlySet<string> = new Set<string>(
  PROJECT_ACTIONS,
);
const READ_ACTIONS: ReadonlySet<ProjectAction> = new Set<ProjectAction>([
  "project.read",
  "brief.read",
  "item.read",
  "milestone.read",
  "release.read",
  "decision.read",
]);
/**
 * Which project action may write each entity type. Publish is one owner
 * command that flips a Release and freezes its Milestone in the same write, so
 * both entity types accept `release.publish`; discard only rewrites the release
 * and is a separate owner-only action. The action itself is still re-authorized
 * by Core and is not widened here.
 */
const ENTITY_WRITE_ACTIONS: Readonly<
  Record<EntityType, readonly ProjectAction[]>
> = {
  brief: ["brief.write"],
  item: ["item.write"],
  milestone: ["milestone.write", "release.publish"],
  release: ["release.prepare", "release.publish", "release.discard"],
  decision: ["decision.record"],
};

const UTC_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/u;

export function assertText(
  value: unknown,
  field: string,
  maxLength = 4096,
): string {
  if (typeof value !== "string") {
    throw invalidWrite(`${field} must be a string.`, field);
  }
  if (value.trim().length === 0) {
    throw invalidWrite(`${field} must not be empty.`, field);
  }
  if (value !== value.trim()) {
    throw invalidWrite(
      `${field} must not have surrounding whitespace.`,
      field,
    );
  }
  if (value.length > maxLength) {
    throw invalidWrite(
      `${field} exceeds the maximum length of ${String(maxLength)}.`,
      field,
    );
  }
  return value;
}

export function assertId(value: unknown, field: string): EntityId {
  return assertText(value, field, MAX_ID_LENGTH);
}

export function assertUtcTimestamp(
  value: unknown,
  field: string,
): IsoUtcTimestamp {
  if (typeof value !== "string") {
    throw invalidWrite(
      `${field} must be an ISO-8601 UTC timestamp ending in Z.`,
      field,
    );
  }
  const match = UTC_TIMESTAMP_PATTERN.exec(value);
  if (match === null) {
    throw invalidWrite(
      `${field} must be an ISO-8601 UTC timestamp ending in Z.`,
      field,
    );
  }
  const [, year, month, day, hour, minute, second, fraction = ""] = match;
  const normalized = `${year}-${month}-${day}T${hour}:${minute}:${second}.${fraction.padEnd(3, "0")}Z`;
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString() !== normalized) {
    throw invalidWrite(
      `${field} must be a real ISO-8601 UTC calendar time.`,
      field,
    );
  }
  return normalized;
}

export function toSafeInteger(value: unknown, field: string): number {
  if (typeof value === "number") {
    if (Number.isSafeInteger(value)) {
      return value;
    }
  } else if (typeof value === "bigint") {
    if (
      value >= BigInt(Number.MIN_SAFE_INTEGER) &&
      value <= BigInt(Number.MAX_SAFE_INTEGER)
    ) {
      return Number(value);
    }
  } else if (typeof value === "string" && /^-?(?:0|[1-9]\d*)$/u.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) {
      return parsed;
    }
  }
  throw storageFailure(`${field} is not a safe integer.`);
}

function assertIntegerInRange(
  value: unknown,
  field: string,
  minimum: number,
  maximum: number,
  invalid: (message: string, field: string) => StorageError,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    throw invalid(
      `${field} must be an integer between ${String(minimum)} and ${String(maximum)}.`,
      field,
    );
  }
  return value;
}

export function assertExpectedRevision(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1
  ) {
    throw invalidWrite(
      "expectedRevision must be a positive safe integer.",
      "expectedRevision",
    );
  }
  return value;
}

export function assertEntityType(value: unknown, field: string): EntityType {
  if (
    typeof value !== "string" ||
    !(ENTITY_TYPES as readonly string[]).includes(value)
  ) {
    throw invalidWrite(
      `${field} must be one of: ${ENTITY_TYPES.join(", ")}.`,
      field,
    );
  }
  return value as EntityType;
}

export function assertOutboxStatus(
  value: unknown,
  field: string,
): OutboxStatus {
  if (
    typeof value !== "string" ||
    !(OUTBOX_STATUSES as readonly string[]).includes(value)
  ) {
    throw invalidRead(
      `${field} must be one of: ${OUTBOX_STATUSES.join(", ")}.`,
      field,
    );
  }
  return value as OutboxStatus;
}

function assertProjectAction(value: unknown): ProjectAction {
  if (
    typeof value !== "string" ||
    !PROJECT_ACTION_SET.has(value)
  ) {
    throw invalidWrite(
      `action must be one of: ${PROJECT_ACTIONS.join(", ")}.`,
      "action",
    );
  }
  return value as ProjectAction;
}

function assertPrincipalKind(value: unknown, field: string): PrincipalKind {
  if (
    typeof value !== "string" ||
    !(PRINCIPAL_KINDS as readonly string[]).includes(value)
  ) {
    throw invalidWrite(
      `${field} must be one of: ${PRINCIPAL_KINDS.join(", ")}.`,
      field,
    );
  }
  return value as PrincipalKind;
}

function assertMembershipRole(value: unknown, field: string): MembershipRole {
  if (
    typeof value !== "string" ||
    !(MEMBERSHIP_ROLES as readonly string[]).includes(value)
  ) {
    throw invalidWrite(
      `${field} must be one of: ${MEMBERSHIP_ROLES.join(", ")}.`,
      field,
    );
  }
  return value as MembershipRole;
}

function assertMembershipStatus(
  value: unknown,
  field: string,
): MembershipStatus {
  if (
    typeof value !== "string" ||
    !(MEMBERSHIP_STATUSES as readonly string[]).includes(value)
  ) {
    throw invalidWrite(
      `${field} must be one of: ${MEMBERSHIP_STATUSES.join(", ")}.`,
      field,
    );
  }
  return value as MembershipStatus;
}

export function assertAuditContext(
  value: unknown,
  field = "audit",
): AuditContext {
  if (!isJsonObject(value)) {
    throw invalidWrite(`${field} must be an object.`, field);
  }
  const actorId = assertId(value["actorId"], `${field}.actorId`);
  const actorKind = assertPrincipalKind(
    value["actorKind"],
    `${field}.actorKind`,
  );
  const tenantId = assertId(value["tenantId"], `${field}.tenantId`);
  const authSubject = assertText(
    value["authSubject"],
    `${field}.authSubject`,
    MAX_ID_LENGTH,
  );
  const onBehalfOfValue = value["onBehalfOf"];
  let onBehalfOf: PrincipalReference | null;
  if (onBehalfOfValue === null) {
    onBehalfOf = null;
  } else if (isJsonObject(onBehalfOfValue)) {
    const representedKind = onBehalfOfValue["kind"];
    if (representedKind !== "user") {
      throw invalidWrite(
        `${field}.onBehalfOf.kind must be "user".`,
        `${field}.onBehalfOf.kind`,
      );
    }
    onBehalfOf = {
      id: assertId(
        onBehalfOfValue["id"],
        `${field}.onBehalfOf.id`,
      ),
      kind: "user",
      tenantId: assertId(
        onBehalfOfValue["tenantId"],
        `${field}.onBehalfOf.tenantId`,
      ),
    };
  } else {
    throw invalidWrite(
      `${field}.onBehalfOf must be null or a user principal reference.`,
      `${field}.onBehalfOf`,
    );
  }

  return {
    actorId,
    actorKind,
    tenantId,
    authSubject,
    onBehalfOf,
    clientId: assertText(
      value["clientId"],
      `${field}.clientId`,
      MAX_ID_LENGTH,
    ),
    requestId: assertText(
      value["requestId"],
      `${field}.requestId`,
      MAX_ID_LENGTH,
    ),
    correlationId: assertText(
      value["correlationId"],
      `${field}.correlationId`,
      MAX_ID_LENGTH,
    ),
  };
}

export function assertProjectSnapshot(
  value: unknown,
  field = "project",
): Project {
  if (!isJsonObject(value)) {
    throw invalidWrite(`${field} must be an object.`, field);
  }
  const objectiveValue = value["objective"];
  return {
    id: assertId(value["id"], `${field}.id`),
    tenantId: assertId(value["tenantId"], `${field}.tenantId`),
    name: assertText(value["name"], `${field}.name`),
    objective:
      objectiveValue === null
        ? null
        : assertText(objectiveValue, `${field}.objective`),
    createdAt: assertUtcTimestamp(
      value["createdAt"],
      `${field}.createdAt`,
    ),
    updatedAt: assertUtcTimestamp(
      value["updatedAt"],
      `${field}.updatedAt`,
    ),
  };
}

export function assertPrincipalSnapshot(
  value: unknown,
  field = "principal",
): Principal {
  if (!isJsonObject(value)) {
    throw invalidWrite(`${field} must be an object.`, field);
  }
  const kind = assertPrincipalKind(value["kind"], `${field}.kind`);
  const rawOwner = value["ownerPrincipalId"];
  const ownerPrincipalId =
    rawOwner === undefined || rawOwner === null
      ? null
      : assertId(rawOwner, `${field}.ownerPrincipalId`);
  if (kind !== "agent" && ownerPrincipalId !== null) {
    throw invalidWrite(
      `Only agent principals may declare ${field}.ownerPrincipalId.`,
      `${field}.ownerPrincipalId`,
    );
  }
  const rawFrozen = value["frozenAt"];
  const frozenAt =
    rawFrozen === undefined || rawFrozen === null
      ? null
      : assertUtcTimestamp(rawFrozen, `${field}.frozenAt`);
  if (kind !== "agent" && frozenAt !== null) {
    throw invalidWrite(
      `Only agent principals may declare ${field}.frozenAt.`,
      `${field}.frozenAt`,
    );
  }
  return {
    id: assertId(value["id"], `${field}.id`),
    kind,
    tenantId: assertId(value["tenantId"], `${field}.tenantId`),
    displayName: assertText(
      value["displayName"],
      `${field}.displayName`,
    ),
    authSubject: assertText(
      value["authSubject"],
      `${field}.authSubject`,
      MAX_ID_LENGTH,
    ),
    ownerPrincipalId,
    frozenAt,
    createdAt: assertUtcTimestamp(
      value["createdAt"],
      `${field}.createdAt`,
    ),
    updatedAt: assertUtcTimestamp(
      value["updatedAt"],
      `${field}.updatedAt`,
    ),
  };
}

export function assertMembershipSnapshot(
  value: unknown,
  field = "membership",
): Membership {
  if (!isJsonObject(value)) {
    throw invalidWrite(`${field} must be an object.`, field);
  }
  const status = assertMembershipStatus(
    value["status"],
    `${field}.status`,
  );
  const revokedAtValue = value["revokedAt"];
  const revokedAt =
    revokedAtValue === null
      ? null
      : assertUtcTimestamp(
          revokedAtValue,
          `${field}.revokedAt`,
        );
  if (status === "active" && revokedAt !== null) {
    throw invalidWrite(
      `${field}.revokedAt must be null when the membership is active.`,
      `${field}.revokedAt`,
    );
  }
  if (status === "revoked" && revokedAt === null) {
    throw invalidWrite(
      `${field}.revokedAt is required when the membership is revoked.`,
      `${field}.revokedAt`,
    );
  }
  const createdAt = assertUtcTimestamp(
    value["createdAt"],
    `${field}.createdAt`,
  );
  const updatedAt = assertUtcTimestamp(
    value["updatedAt"],
    `${field}.updatedAt`,
  );
  if (status === "revoked" && revokedAt !== updatedAt) {
    throw invalidWrite(
      `${field}.updatedAt must equal revokedAt for a revoked membership.`,
      `${field}.updatedAt`,
    );
  }
  return {
    id: assertId(value["id"], `${field}.id`),
    tenantId: assertId(value["tenantId"], `${field}.tenantId`),
    projectId: assertId(value["projectId"], `${field}.projectId`),
    principalId: assertId(
      value["principalId"],
      `${field}.principalId`,
    ),
    role: assertMembershipRole(value["role"], `${field}.role`),
    status,
    createdAt,
    updatedAt,
    revokedAt,
  };
}

function normalizeAuditDetails(
  value: unknown,
  field: string,
): JsonObject | null {
  if (value === undefined || value === null) {
    return null;
  }
  const details = validateJsonObject(value, field);
  assertNoSensitiveKeys(details, field);
  assertJsonSize(details, MAX_PAYLOAD_JSON_BYTES, field);
  return details;
}

/**
 * Validates and deep-copies an optional commandInput (HTTP API).
 *
 * The returned snapshot is what Storage hashes; caller-side mutation after the
 * call cannot change the command identity. A credential-like key is rejected
 * exactly like audit details/Outbox payloads so the new replay path cannot be
 * used to smuggle secrets into a durable request hash check.
 */
function normalizeCommandInput(
  value: unknown,
  field: string,
): JsonObject | null {
  if (value === undefined) {
    return null;
  }
  const commandInput = validateJsonObject(value, field);
  assertNoSensitiveKeys(commandInput, field);
  assertJsonSize(commandInput, MAX_PAYLOAD_JSON_BYTES, field);
  return commandInput;
}

function normalizeEntityData(
  value: unknown,
  entityType: EntityType,
  entityId: EntityId,
  field: string,
): JsonObject {
  const data = validateJsonObject(value, field);
  assertJsonSize(data, MAX_PAYLOAD_JSON_BYTES, field);
  const dataId = data["id"];
  if (typeof dataId !== "string" || dataId !== entityId) {
    throw invalidWrite(
      `${field}.id must equal the change entityId.`,
      `${field}.id`,
    );
  }
  const dataType = data["type"];
  if (dataType !== undefined && dataType !== entityType) {
    throw invalidWrite(
      `${field}.type must equal the change entityType.`,
      `${field}.type`,
    );
  }
  return data;
}

function entityRefKey(entityType: EntityType, entityId: EntityId): string {
  return `${entityType}\u0000${entityId}`;
}

function normalizeReadSet(value: unknown): readonly EntityVersionRef[] {
  if (!Array.isArray(value)) {
    throw invalidWrite("readSet must be an array.", "readSet");
  }
  if (value.length > MAX_READ_SET_ENTRIES) {
    throw invalidWrite(
      `readSet exceeds the maximum of ${String(MAX_READ_SET_ENTRIES)} entities.`,
      "readSet",
    );
  }
  const keys = new Set<string>();
  return value.map((entry, index) => {
    const field = `readSet[${String(index)}]`;
    if (!isJsonObject(entry)) {
      throw invalidWrite(`${field} must be an object.`, field);
    }
    const entityType = assertEntityType(
      entry["entityType"],
      `${field}.entityType`,
    );
    const entityId = assertId(entry["entityId"], `${field}.entityId`);
    const version = entry["version"];
    if (
      typeof version !== "number" ||
      !Number.isSafeInteger(version) ||
      version < 1
    ) {
      throw invalidWrite(
        `${field}.version must be a positive safe integer.`,
        `${field}.version`,
      );
    }
    const key = entityRefKey(entityType, entityId);
    if (keys.has(key)) {
      throw invalidWrite(
        "readSet must not contain the same entity more than once.",
        "readSet",
      );
    }
    keys.add(key);
    return { entityType, entityId, version };
  });
}

function normalizeTouches(
  value: unknown,
  readSet: readonly EntityVersionRef[] | null,
): readonly EntityTouchRef[] {
  if (!Array.isArray(value)) {
    throw invalidWrite("touch must be an array.", "touch");
  }
  if (value.length > MAX_TOUCHES) {
    throw invalidWrite(
      `touch exceeds the maximum of ${String(MAX_TOUCHES)} entities.`,
      "touch",
    );
  }
  const readable = new Set(
    (readSet ?? []).map((entry) => entityRefKey(entry.entityType, entry.entityId)),
  );
  const keys = new Set<string>();
  return value.map((entry, index) => {
    const field = `touch[${String(index)}]`;
    if (!isJsonObject(entry)) {
      throw invalidWrite(`${field} must be an object.`, field);
    }
    const entityType = assertEntityType(
      entry["entityType"],
      `${field}.entityType`,
    );
    const entityId = assertId(entry["entityId"], `${field}.entityId`);
    const key = entityRefKey(entityType, entityId);
    if (keys.has(key)) {
      throw invalidWrite(
        "touch must not contain the same entity more than once.",
        "touch",
      );
    }
    if (!readable.has(key)) {
      throw invalidWrite(
        "touch entities must also appear in readSet.",
        "touch",
      );
    }
    keys.add(key);
    return { entityType, entityId };
  });
}

export interface NormalizedProjectUpdate {
  readonly id: EntityId;
  readonly tenantId: EntityId;
  readonly updatedAt: IsoUtcTimestamp;
  readonly name?: string;
  readonly objective?: string | null;
}

function normalizeProjectUpdate(value: unknown): NormalizedProjectUpdate {
  if (!isJsonObject(value)) {
    throw invalidWrite("projectUpdate must be an object.", "projectUpdate");
  }
  const id = assertId(value["id"], "projectUpdate.id");
  const tenantId = assertId(
    value["tenantId"],
    "projectUpdate.tenantId",
  );
  const updatedAt = assertUtcTimestamp(
    value["updatedAt"],
    "projectUpdate.updatedAt",
  );
  const nameValue = value["name"];
  const objectiveValue = value["objective"];
  if (nameValue === undefined && objectiveValue === undefined) {
    throw invalidWrite(
      "projectUpdate must change name or objective.",
      "projectUpdate",
    );
  }
  const name =
    nameValue === undefined
      ? undefined
      : assertText(nameValue, "projectUpdate.name");
  const objective =
    objectiveValue === undefined
      ? undefined
      : objectiveValue === null
        ? null
        : assertText(objectiveValue, "projectUpdate.objective");
  return {
    id,
    tenantId,
    updatedAt,
    ...(name === undefined ? {} : { name }),
    ...(objective === undefined ? {} : { objective }),
  };
}

export interface NormalizedOutboxEvent {
  readonly id: string;
  readonly eventType: string;
  readonly payload: JsonObject;
  readonly maxAttempts: number;
  readonly availableAt: IsoUtcTimestamp;
}

function normalizeOutboxEvent(
  value: unknown,
  field: string,
  defaultAvailableAt: IsoUtcTimestamp,
  eventType: string,
): NormalizedOutboxEvent {
  if (!isJsonObject(value)) {
    throw invalidWrite(`${field} must be an object.`, field);
  }
  const id = assertId(value["id"], `${field}.id`);
  const payload = validateJsonObject(value["payload"], `${field}.payload`);
  assertNoSensitiveKeys(payload, `${field}.payload`);
  assertJsonSize(payload, MAX_PAYLOAD_JSON_BYTES, `${field}.payload`);
  const maxAttemptsValue = value["maxAttempts"];
  const maxAttempts =
    maxAttemptsValue === undefined
      ? DEFAULT_OUTBOX_MAX_ATTEMPTS
      : assertIntegerInRange(
          maxAttemptsValue,
          `${field}.maxAttempts`,
          1,
          MAX_OUTBOX_MAX_ATTEMPTS,
          invalidWrite,
        );
  const availableAtValue = value["availableAt"];
  const availableAt =
    availableAtValue === undefined
      ? defaultAvailableAt
      : assertUtcTimestamp(availableAtValue, `${field}.availableAt`);
  return { id, eventType, payload, maxAttempts, availableAt };
}

function normalizeOutboxEvents(
  value: unknown,
  field: string,
  defaultAvailableAt: IsoUtcTimestamp,
  eventType: string,
): readonly NormalizedOutboxEvent[] {
  if (!Array.isArray(value)) {
    throw invalidWrite(`${field} must be an array.`, field);
  }
  if (value.length > MAX_OUTBOX_EVENTS) {
    throw invalidWrite(
      `${field} exceeds the maximum of ${String(MAX_OUTBOX_EVENTS)} events.`,
      field,
    );
  }
  const events = value.map((item, index) =>
    normalizeOutboxEvent(
      item,
      `${field}[${String(index)}]`,
      defaultAvailableAt,
      eventType,
    ),
  );
  const ids = new Set<string>();
  for (const event of events) {
    if (ids.has(event.id)) {
      throw invalidWrite(
        `${field} must not contain duplicate outbox ids.`,
        field,
      );
    }
    ids.add(event.id);
  }
  return events;
}

function normalizeChanges(
  value: unknown,
): readonly EntityChange[] {
  if (!Array.isArray(value)) {
    throw invalidWrite("changes must be an array.", "changes");
  }
  if (value.length > MAX_CHANGES) {
    throw invalidWrite(
      `changes exceeds the maximum of ${String(MAX_CHANGES)} changes.`,
      "changes",
    );
  }
  const keys = new Set<string>();
  return value.map((item, index) => {
    const field = `changes[${String(index)}]`;
    if (!isJsonObject(item)) {
      throw invalidWrite(`${field} must be an object.`, field);
    }
    const op = item["op"];
    if (op !== "insert" && op !== "replace" && op !== "delete") {
      throw invalidWrite(
        `${field}.op must be insert, replace or delete.`,
        `${field}.op`,
      );
    }
    const entityType = assertEntityType(
      item["entityType"],
      `${field}.entityType`,
    );
    const entityId = assertId(item["entityId"], `${field}.entityId`);
    const key = `${entityType}\u0000${entityId}`;
    if (keys.has(key)) {
      throw invalidWrite(
        "changes must not contain the same entity more than once.",
        "changes",
      );
    }
    keys.add(key);

    if (op === "delete") {
      return { op, entityType, entityId } satisfies EntityChange;
    }

    const data = normalizeEntityData(
      item["data"],
      entityType,
      entityId,
      `${field}.data`,
    );
    const updatedAt = assertUtcTimestamp(
      item["updatedAt"],
      `${field}.updatedAt`,
    );
    if (op === "replace") {
      return {
        op,
        entityType,
        entityId,
        data,
        updatedAt,
      } satisfies EntityChange;
    }

    const createdAt = assertUtcTimestamp(
      item["createdAt"],
      `${field}.createdAt`,
    );
    if (updatedAt < createdAt) {
      throw invalidWrite(
        `${field}.updatedAt must not be before createdAt.`,
        `${field}.updatedAt`,
      );
    }
    return {
      op,
      entityType,
      entityId,
      data,
      createdAt,
      updatedAt,
    } satisfies EntityChange;
  });
}

function assertWriteActionConsistency(
  action: ProjectAction,
  changes: readonly EntityChange[],
  projectUpdate: NormalizedProjectUpdate | null,
): void {
  if (READ_ACTIONS.has(action)) {
    throw invalidWrite(
      `action "${action}" is a read action and cannot be used for a write.`,
      "action",
    );
  }
  if (projectUpdate !== null && action !== "project.update") {
    throw invalidWrite(
      'projectUpdate requires the "project.update" action.',
      "action",
    );
  }
  for (const change of changes) {
    const allowed = ENTITY_WRITE_ACTIONS[change.entityType];
    if (!allowed.includes(action)) {
      throw invalidWrite(
        `Entity type "${change.entityType}" requires action ${allowed
          .map((entry) => `"${entry}"`)
          .join(" or ")}.`,
        "action",
      );
    }
  }
}

export const MAX_HISTORY_ROWS = 50;
export const MAX_BRIEF_ENTRIES = 5;
export const MAX_RESYNC_PROJECTIONS = 20;
const MAX_HISTORY_TEXT_LENGTH = 8192;

/**
 * Append-only history rows (B070). Actor and timestamp are filled from the
 * request AuditContext and occurredAt, so a caller can only describe what
 * changed, never who did it or when.
 */
function normalizeHistory(input: unknown): readonly EntityHistoryInput[] {
  if (!Array.isArray(input)) {
    throw invalidWrite("history must be an array.", "history");
  }
  if (input.length > MAX_HISTORY_ROWS) {
    throw invalidWrite(
      `history exceeds the maximum of ${String(MAX_HISTORY_ROWS)} rows.`,
      "history",
    );
  }
  const seen = new Set<string>();
  return input.map((entry, index) => {
    const field = `history[${String(index)}]`;
    if (!isJsonObject(entry)) {
      throw invalidWrite(`${field} must be an object.`, field);
    }
    const historyId = assertId(entry["historyId"], `${field}.historyId`);
    if (seen.has(historyId)) {
      throw invalidWrite(
        "history must not contain duplicate historyId values.",
        "history",
      );
    }
    seen.add(historyId);
    const changeKind = entry["changeKind"];
    if (
      typeof changeKind !== "string" ||
      !(HISTORY_CHANGE_KINDS as readonly string[]).includes(changeKind)
    ) {
      throw invalidWrite(
        `${field}.changeKind must be one of: ${HISTORY_CHANGE_KINDS.join(", ")}.`,
        `${field}.changeKind`,
      );
    }
    const from = entry["from"];
    const to = entry["to"];
    if (
      (from !== undefined && from !== null && typeof from !== "string") ||
      (to !== undefined && to !== null && typeof to !== "string")
    ) {
      throw invalidWrite(
        `${field}.from and ${field}.to must be strings or null.`,
        `${field}.from`,
      );
    }
    const fieldsValue = entry["fields"];
    let fields: readonly HistoryFieldChange[] | null = null;
    if (fieldsValue !== undefined && fieldsValue !== null) {
      if (!Array.isArray(fieldsValue)) {
        throw invalidWrite(`${field}.fields must be an array.`, `${field}.fields`);
      }
      fields = fieldsValue.map((change, changeIndex) => {
        const changeField = `${field}.fields[${String(changeIndex)}]`;
        if (!isJsonObject(change)) {
          throw invalidWrite(`${changeField} must be an object.`, changeField);
        }
        const name = assertText(change["field"], `${changeField}.field`, 200);
        const before = change["from"];
        const after = change["to"];
        if (
          (before !== null && typeof before !== "string") ||
          (after !== null && typeof after !== "string")
        ) {
          throw invalidWrite(
            `${changeField}.from and ${changeField}.to must be strings or null.`,
            `${changeField}.from`,
          );
        }
        if (
          (typeof before === "string" &&
            before.length > MAX_HISTORY_TEXT_LENGTH) ||
          (typeof after === "string" && after.length > MAX_HISTORY_TEXT_LENGTH)
        ) {
          throw invalidWrite(
            `${changeField} exceeds the maximum history value length.`,
            changeField,
          );
        }
        return { field: name, from: before, to: after };
      });
    }
    return {
      historyId,
      entityType: assertEntityType(entry["entityType"], `${field}.entityType`),
      entityId: assertId(entry["entityId"], `${field}.entityId`),
      changeKind: changeKind as EntityHistoryInput["changeKind"],
      commandType: assertText(
        entry["commandType"],
        `${field}.commandType`,
        MAX_COMMAND_TYPE_LENGTH,
      ),
      from: from ?? null,
      to: to ?? null,
      fields,
    };
  });
}

/**
 * Append-only Brief entries (B069). The body is preserved verbatim: trimming
 * user wording would rewrite the record the entry exists to protect.
 */
function normalizeBriefEntries(input: unknown): readonly BriefEntryInput[] {
  if (!Array.isArray(input)) {
    throw invalidWrite("briefEntries must be an array.", "briefEntries");
  }
  if (input.length > MAX_BRIEF_ENTRIES) {
    throw invalidWrite(
      `briefEntries exceeds the maximum of ${String(MAX_BRIEF_ENTRIES)} entries.`,
      "briefEntries",
    );
  }
  const seen = new Set<string>();
  return input.map((entry, index) => {
    const field = `briefEntries[${String(index)}]`;
    if (!isJsonObject(entry)) {
      throw invalidWrite(`${field} must be an object.`, field);
    }
    const entryId = assertId(entry["entryId"], `${field}.entryId`);
    if (seen.has(entryId)) {
      throw invalidWrite(
        "briefEntries must not contain duplicate entryId values.",
        "briefEntries",
      );
    }
    seen.add(entryId);
    const entryKind = entry["entryKind"];
    if (
      typeof entryKind !== "string" ||
      !(BRIEF_ENTRY_KINDS as readonly string[]).includes(entryKind)
    ) {
      throw invalidWrite(
        `${field}.entryKind must be one of: ${BRIEF_ENTRY_KINDS.join(", ")}.`,
        `${field}.entryKind`,
      );
    }
    const body = entry["body"];
    if (typeof body !== "string" || body.trim().length === 0) {
      throw invalidWrite(`${field}.body must be a non-empty string.`, `${field}.body`);
    }
    if (body.length > MAX_HISTORY_TEXT_LENGTH) {
      throw invalidWrite(
        `${field}.body exceeds the maximum length of ${String(MAX_HISTORY_TEXT_LENGTH)}.`,
        `${field}.body`,
      );
    }
    return {
      entryId,
      briefId: assertId(entry["briefId"], `${field}.briefId`),
      entryKind: entryKind as BriefEntryInput["entryKind"],
      body,
    };
  });
}

/** Brief projections the server rebuilds; callers only name the briefs. */
function normalizeResyncProjections(input: unknown): readonly EntityId[] {
  if (!Array.isArray(input)) {
    throw invalidWrite(
      "resyncBriefProjections must be an array.",
      "resyncBriefProjections",
    );
  }
  if (input.length > MAX_RESYNC_PROJECTIONS) {
    throw invalidWrite(
      `resyncBriefProjections exceeds the maximum of ${String(MAX_RESYNC_PROJECTIONS)} entries.`,
      "resyncBriefProjections",
    );
  }
  const seen = new Set<string>();
  return input.map((value, index) => {
    const id = assertId(value, `resyncBriefProjections[${String(index)}]`);
    if (seen.has(id)) {
      throw invalidWrite(
        "resyncBriefProjections must not contain duplicate IDs.",
        "resyncBriefProjections",
      );
    }
    seen.add(id);
    return id;
  });
}

export interface NormalizedWriteRequest {
  readonly projectId: EntityId;
  readonly expectedRevision: number | undefined;
  readonly readSet: readonly EntityVersionRef[] | null;
  readonly touch: readonly EntityTouchRef[];
  readonly idempotencyKey: string;
  readonly commandType: string;
  readonly action: ProjectAction;
  readonly audit: AuditContext;
  readonly eventId: string;
  readonly occurredAt: IsoUtcTimestamp;
  readonly auditEntityType: EntityType | null;
  readonly auditEntityId: EntityId | null;
  readonly auditDetails: JsonObject | null;
  readonly changes: readonly EntityChange[];
  readonly projectUpdate: NormalizedProjectUpdate | null;
  readonly outbox: readonly NormalizedOutboxEvent[];
  readonly commandInput: JsonObject | null;
  readonly history: readonly EntityHistoryInput[];
  readonly briefEntries: readonly BriefEntryInput[];
  readonly resyncBriefProjections: readonly EntityId[];
}

export function normalizeWriteRequest(input: unknown): NormalizedWriteRequest {
  if (!isJsonObject(input)) {
    throw invalidWrite("write input must be an object.");
  }
  const projectId = assertId(input["projectId"], "projectId");
  const readSetValue = input["readSet"];
  const readSet =
    readSetValue === undefined ? null : normalizeReadSet(readSetValue);
  const touch =
    input["touch"] === undefined
      ? []
      : normalizeTouches(input["touch"], readSet);
  let expectedRevision: number | undefined;
  if (readSet === null) {
    if (touch.length > 0) {
      throw invalidWrite(
        "touch requires a readSet-based write.",
        "touch",
      );
    }
    expectedRevision = assertExpectedRevision(input["expectedRevision"]);
  } else {
    if (input["expectedRevision"] !== undefined) {
      throw invalidWrite(
        "expectedRevision and readSet are mutually exclusive.",
        "expectedRevision",
      );
    }
  }
  const idempotencyKey = assertId(
    input["idempotencyKey"],
    "idempotencyKey",
  );
  const commandType = assertText(
    input["commandType"],
    "commandType",
    MAX_COMMAND_TYPE_LENGTH,
  );
  const action = assertProjectAction(input["action"]);
  const audit = assertAuditContext(input["audit"]);
  const eventId = assertId(input["eventId"], "eventId");
  const occurredAt = assertUtcTimestamp(
    input["occurredAt"],
    "occurredAt",
  );
  const auditEntityTypeValue = input["auditEntityType"];
  const auditEntityType =
    auditEntityTypeValue === undefined || auditEntityTypeValue === null
      ? null
      : assertEntityType(
          auditEntityTypeValue,
          "auditEntityType",
        );
  const auditEntityIdValue = input["auditEntityId"];
  const auditEntityId =
    auditEntityIdValue === undefined || auditEntityIdValue === null
      ? null
      : assertId(auditEntityIdValue, "auditEntityId");
  if ((auditEntityType === null) !== (auditEntityId === null)) {
    throw invalidWrite(
      "auditEntityType and auditEntityId must be provided together.",
      "auditEntityType",
    );
  }
  const auditDetails = normalizeAuditDetails(
    input["auditDetails"],
    "auditDetails",
  );
  const changesValue = input["changes"];
  const changes =
    changesValue === undefined ? [] : normalizeChanges(changesValue);
  const projectUpdateValue = input["projectUpdate"];
  const projectUpdate =
    projectUpdateValue === undefined
      ? null
      : normalizeProjectUpdate(projectUpdateValue);
  if (projectUpdate !== null && readSet !== null) {
    throw invalidWrite(
      "projectUpdate requires expectedRevision mode, not readSet.",
      "projectUpdate",
    );
  }
  const outboxValue = input["outbox"];
  const outbox =
    outboxValue === undefined
      ? []
      : normalizeOutboxEvents(
          outboxValue,
          "outbox",
          occurredAt,
          action,
        );
  const commandInput = normalizeCommandInput(
    input["commandInput"],
    "commandInput",
  );
  const history =
    input["history"] === undefined ? [] : normalizeHistory(input["history"]);
  const briefEntries =
    input["briefEntries"] === undefined
      ? []
      : normalizeBriefEntries(input["briefEntries"]);
  const resyncBriefProjections =
    input["resyncBriefProjections"] === undefined
      ? []
      : normalizeResyncProjections(input["resyncBriefProjections"]);

  assertWriteActionConsistency(action, changes, projectUpdate);
  // Entries and projections are written beside entity changes, so they stay
  // bound to the command that owns them instead of becoming a side channel.
  if (briefEntries.length > 0 && action !== "brief.write") {
    throw invalidWrite(
      'briefEntries requires the "brief.write" action.',
      "briefEntries",
    );
  }
  if (resyncBriefProjections.length > 0 && action !== "item.write") {
    throw invalidWrite(
      'resyncBriefProjections requires the "item.write" action.',
      "resyncBriefProjections",
    );
  }

  if (auditEntityType !== null) {
    const matchesChange = changes.some(
      (change) =>
        change.entityType === auditEntityType &&
        change.entityId === auditEntityId,
    );
    if (!matchesChange) {
      throw invalidWrite(
        "auditEntityType and auditEntityId must reference an entity changed by this write.",
        "auditEntityType",
      );
    }
  }

  return {
    projectId,
    expectedRevision,
    readSet,
    touch,
    idempotencyKey,
    commandType,
    action,
    audit,
    eventId,
    occurredAt,
    auditEntityType,
    auditEntityId,
    auditDetails,
    changes,
    projectUpdate,
    outbox,
    commandInput,
    history,
    briefEntries,
    resyncBriefProjections,
  };
}

export interface NormalizedBootstrapRequest {
  readonly project: Project;
  readonly principal: Principal;
  readonly membership: Membership;
  readonly audit: AuditContext;
  readonly idempotencyKey: string;
  readonly eventId: string;
  readonly occurredAt: IsoUtcTimestamp;
  readonly auditDetails: JsonObject | null;
  readonly outbox: readonly NormalizedOutboxEvent[];
  readonly commandInput: JsonObject | null;
}

export function normalizeBootstrapRequest(
  input: unknown,
): NormalizedBootstrapRequest {
  if (!isJsonObject(input)) {
    throw invalidWrite("bootstrap input must be an object.");
  }
  const project = assertProjectSnapshot(input["project"]);
  const principal = assertPrincipalSnapshot(input["principal"]);
  const membership = assertMembershipSnapshot(input["membership"]);
  const audit = assertAuditContext(input["audit"]);
  const idempotencyKey = assertId(
    input["idempotencyKey"],
    "idempotencyKey",
  );
  const eventId = assertId(input["eventId"], "eventId");
  const occurredAt = assertUtcTimestamp(
    input["occurredAt"],
    "occurredAt",
  );
  const auditDetails = normalizeAuditDetails(
    input["auditDetails"],
    "auditDetails",
  );
  const outboxValue = input["outbox"];
  const outbox =
    outboxValue === undefined
      ? []
      : normalizeOutboxEvents(
          outboxValue,
          "outbox",
          occurredAt,
          "project.bootstrap",
        );
  const commandInput = normalizeCommandInput(
    input["commandInput"],
    "commandInput",
  );

  assertBootstrapConsistency(project, principal, membership, audit);

  return {
    project,
    principal,
    membership,
    audit,
    idempotencyKey,
    eventId,
    occurredAt,
    auditDetails,
    outbox,
    commandInput,
  };
}

function assertBootstrapConsistency(
  project: Project,
  principal: Principal,
  membership: Membership,
  audit: AuditContext,
): void {
  if (project.createdAt !== project.updatedAt) {
    throw invalidWrite(
      "A newly bootstrapped project must have equal createdAt and updatedAt.",
      "project.updatedAt",
    );
  }
  // A Principal may already exist with a later updatedAt because its display
  // name changed; only the stable createdAt is checked by the bootstrap write
  // path (HTTP API.1). Project/Membership freshness rules are unchanged.
  if (membership.status !== "active" || membership.revokedAt !== null) {
    throw invalidWrite(
      "A bootstrapped membership must be active.",
      "membership.status",
    );
  }
  if (membership.createdAt !== membership.updatedAt) {
    throw invalidWrite(
      "A newly bootstrapped membership must have equal createdAt and updatedAt.",
      "membership.updatedAt",
    );
  }
  if (principal.kind !== "user" || membership.role !== "owner") {
    throw invalidWrite(
      "Bootstrap requires a human user with the owner role.",
      "membership.role",
    );
  }
  if (audit.actorKind !== "user" || audit.onBehalfOf !== null) {
    throw invalidWrite(
      "Bootstrap requires a direct human AuditContext without delegation.",
      "audit",
    );
  }
  if (
    project.tenantId !== principal.tenantId ||
    project.tenantId !== membership.tenantId ||
    project.tenantId !== audit.tenantId
  ) {
    throw invalidWrite(
      "Project, principal, membership and audit must share one tenant.",
      "tenantId",
    );
  }
  if (
    membership.projectId !== project.id ||
    membership.principalId !== principal.id
  ) {
    throw invalidWrite(
      "Membership must reference the bootstrapped project and principal.",
      "membership",
    );
  }
  if (
    audit.actorId !== principal.id ||
    audit.authSubject !== principal.authSubject
  ) {
    throw invalidWrite(
      "AuditContext actor must match the bootstrapped principal.",
      "audit",
    );
  }
}

export interface NormalizedReplayWriteInput {
  readonly projectId: EntityId;
  readonly expectedRevision: number | undefined;
  readonly idempotencyKey: string;
  readonly commandType: string;
  readonly action: ProjectAction;
  readonly audit: AuditContext;
  readonly commandInput: JsonObject;
}

/**
 * Normalizes a command-level replay lookup. commandInput is required: the whole
 * point of the replay path is a stable business-command hash, so a lookup
 * without it would fall back to the legacy derived-change hash and reintroduce
 * the HTTP API retry bug.
 */
export function normalizeReplayWriteInput(
  input: unknown,
): NormalizedReplayWriteInput {
  if (!isJsonObject(input)) {
    throw invalidWrite("replayWrite input must be an object.");
  }
  const commandInput = normalizeRequiredCommandInput(input["commandInput"]);
  const expectedRevisionValue = input["expectedRevision"];
  return {
    projectId: assertId(input["projectId"], "projectId"),
    expectedRevision:
      expectedRevisionValue === undefined
        ? undefined
        : assertExpectedRevision(expectedRevisionValue),
    idempotencyKey: assertId(
      input["idempotencyKey"],
      "idempotencyKey",
    ),
    commandType: assertText(
      input["commandType"],
      "commandType",
      MAX_COMMAND_TYPE_LENGTH,
    ),
    action: assertProjectAction(input["action"]),
    audit: assertAuditContext(input["audit"]),
    commandInput,
  };
}

export interface NormalizedReplayBootstrapInput {
  readonly projectId: EntityId;
  readonly idempotencyKey: string;
  readonly audit: AuditContext;
  readonly commandInput: JsonObject;
}

export function normalizeReplayBootstrapInput(
  input: unknown,
): NormalizedReplayBootstrapInput {
  if (!isJsonObject(input)) {
    throw invalidWrite("replayBootstrap input must be an object.");
  }
  const commandInput = normalizeRequiredCommandInput(input["commandInput"]);
  return {
    projectId: assertId(input["projectId"], "projectId"),
    idempotencyKey: assertId(
      input["idempotencyKey"],
      "idempotencyKey",
    ),
    audit: assertAuditContext(input["audit"]),
    commandInput,
  };
}

function normalizeRequiredCommandInput(value: unknown): JsonObject {
  const commandInput = normalizeCommandInput(value, "commandInput");
  if (commandInput === null) {
    throw invalidWrite("commandInput is required.", "commandInput");
  }
  return commandInput;
}

export function assertListLimit(value: unknown, field = "limit"): number {
  if (value === undefined) {
    return DEFAULT_LIST_LIMIT;
  }
  return assertIntegerInRange(
    value,
    field,
    1,
    MAX_LIST_LIMIT,
    invalidRead,
  );
}

export function assertOptionalCursor(
  value: unknown,
  field = "cursor",
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || value.length === 0) {
    throw invalidRead(`${field} must be a non-empty string.`, field);
  }
  if (value.length > 1000) {
    throw invalidRead(`${field} is too long.`, field);
  }
  return value;
}

/**
 * Control characters never belong in an entity data filter value. The check is
 * intentionally independent of any Core status vocabulary: this only bounds
 * the transport shape of an exact-match filter.
 */
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001F\u007F]/u;

/**
 * Validates one optional entity-list data filter (`status`, `milestoneId`,
 * `originBriefId`). The value is compared as an opaque string against the
 * corresponding top-level JSONB field, so no Core rule is re-implemented here.
 */
export function assertEntityListFilter(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw invalidRead(`${field} must be a string.`, field);
  }
  if (value.trim().length === 0) {
    throw invalidRead(`${field} must not be empty.`, field);
  }
  if (value !== value.trim()) {
    throw invalidRead(
      `${field} must not have surrounding whitespace.`,
      field,
    );
  }
  if (value.length > MAX_ID_LENGTH) {
    throw invalidRead(
      `${field} exceeds the maximum length of ${String(MAX_ID_LENGTH)}.`,
      field,
    );
  }
  if (CONTROL_CHARACTER_PATTERN.test(value)) {
    throw invalidRead(
      `${field} must not contain control characters.`,
      field,
    );
  }
  return value;
}

export function assertEntityListView(
  value: unknown,
  field = "view",
): EntityListView {
  if (
    typeof value !== "string" ||
    !(ENTITY_LIST_VIEWS as readonly string[]).includes(value)
  ) {
    throw invalidRead(
      `${field} must be one of: ${ENTITY_LIST_VIEWS.join(", ")}.`,
      field,
    );
  }
  return value as EntityListView;
}

export interface NormalizedClaimOutboxInput {
  readonly projectId: string;
  readonly audit: AuditContext;
  readonly eventId: string;
  readonly workerId: string;
  readonly now: IsoUtcTimestamp;
  readonly limit: number;
  readonly leaseSeconds: number;
}

export function normalizeClaimOutboxInput(
  input: unknown,
): NormalizedClaimOutboxInput {
  if (!isJsonObject(input)) {
    throw invalidWrite("claimOutbox input must be an object.");
  }
  const workerId = assertId(input["workerId"], "workerId");
  const now = assertUtcTimestamp(input["now"], "now");
  const limitValue = input["limit"];
  const limit =
    limitValue === undefined
      ? DEFAULT_CLAIM_LIMIT
      : assertIntegerInRange(
          limitValue,
          "limit",
          1,
          MAX_LIST_LIMIT,
          invalidWrite,
        );
  const leaseValue = input["leaseSeconds"];
  const leaseSeconds =
    leaseValue === undefined
      ? DEFAULT_LEASE_SECONDS
      : assertIntegerInRange(
          leaseValue,
          "leaseSeconds",
          1,
          MAX_LEASE_SECONDS,
          invalidWrite,
        );
  return {
    projectId: assertId(input["projectId"], "projectId"),
    audit: assertAuditContext(input["audit"]),
    eventId: assertId(input["eventId"], "eventId"),
    workerId,
    now,
    limit,
    leaseSeconds,
  };
}

export interface NormalizedCompleteOutboxInput {
  readonly projectId: string;
  readonly audit: AuditContext;
  readonly eventId: string;
  readonly id: string;
  readonly workerId: string;
  readonly completedAt: IsoUtcTimestamp;
}

export function normalizeCompleteOutboxInput(
  input: unknown,
): NormalizedCompleteOutboxInput {
  if (!isJsonObject(input)) {
    throw invalidWrite("completeOutbox input must be an object.");
  }
  return {
    projectId: assertId(input["projectId"], "projectId"),
    audit: assertAuditContext(input["audit"]),
    eventId: assertId(input["eventId"], "eventId"),
    id: assertId(input["id"], "id"),
    workerId: assertId(input["workerId"], "workerId"),
    completedAt: assertUtcTimestamp(
      input["completedAt"],
      "completedAt",
    ),
  };
}

export interface NormalizedFailOutboxInput {
  readonly projectId: string;
  readonly audit: AuditContext;
  readonly eventId: string;
  readonly id: string;
  readonly workerId: string;
  readonly failedAt: IsoUtcTimestamp;
  readonly errorSummary: string;
  readonly retryAt: IsoUtcTimestamp;
}

export function normalizeFailOutboxInput(
  input: unknown,
): NormalizedFailOutboxInput {
  if (!isJsonObject(input)) {
    throw invalidWrite("failOutbox input must be an object.");
  }
  const failedAt = assertUtcTimestamp(
    input["failedAt"],
    "failedAt",
  );
  const errorSummaryValue = input["errorSummary"];
  if (
    typeof errorSummaryValue !== "string" ||
    errorSummaryValue.trim().length === 0
  ) {
    throw invalidWrite(
      "errorSummary must be a non-empty string.",
      "errorSummary",
    );
  }
  const retryAtValue = input["retryAt"];
  return {
    projectId: assertId(input["projectId"], "projectId"),
    audit: assertAuditContext(input["audit"]),
    eventId: assertId(input["eventId"], "eventId"),
    id: assertId(input["id"], "id"),
    workerId: assertId(input["workerId"], "workerId"),
    failedAt,
    errorSummary: errorSummaryValue,
    retryAt:
      retryAtValue === undefined
        ? failedAt
        : assertUtcTimestamp(retryAtValue, "retryAt"),
  };
}
