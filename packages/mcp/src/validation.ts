/**
 * Strict transport validation for MCP tool arguments (MCP).
 *
 * The JSON Schema carried by each tool definition is the single source of truth
 * for the accepted argument shape. This module validates an argument object
 * against that schema before any application method is called:
 *
 * - unknown and caller-supplied identity/audit fields are rejected;
 * - dangerous prototype keys and non-plain objects are rejected;
 * - `undefined` is treated as an omitted optional field while `null` stays a
 *   real nullable value, so commands never need a JSON round-trip;
 * - numbers must be finite and integers must be safe integers, which rejects
 *   `NaN`, `Infinity` and out-of-range revisions;
 * - every string is checked for NUL and isolated UTF-16 surrogates.
 *
 * Validation is transport-only. It never copies Core state machines, never
 * authorizes an action and never contacts Storage.
 */
import { isJsonObject, UNSAFE_JSON_KEYS } from "./json.js";
import type { McpJsonObject, McpJsonSchema } from "./types.js";

/** Bounded list page size shared with the HTTP transport. */
export const MIN_PAGE_LIMIT = 1;
export const MAX_PAGE_LIMIT = 100;

/** Same idempotency-key bound as the HTTP transport (HTTP API.1). */
export const MAX_IDEMPOTENCY_KEY_LENGTH = 200;

/** Same opaque cursor bound as the HTTP transport. */
export const MAX_CURSOR_LENGTH = 1000;

/** Same entity data filter bound as the HTTP transport. */
export const MAX_ENTITY_LIST_FILTER_LENGTH = 200;

/** HTTP API.3: item create/update accept at most 100 dependencies. */
export const MAX_ITEM_DEPENDENCIES = 100;

const MAX_VALIDATION_DEPTH = 32;

/** Mirrors the HTTP transport's safe field-name rule for error metadata. */
const SAFE_FIELD_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u;

/**
 * Fields an MCP caller must never supply. The tool schemas already list every
 * accepted field, so these would be rejected as unknown anyway; naming them
 * explicitly keeps the identity boundary auditable and gives a precise field.
 */
const FORBIDDEN_IDENTITY_FIELDS: ReadonlySet<string> = new Set<string>([
  "actor",
  "actorId",
  "actorKind",
  "tenantId",
  "authSubject",
  "role",
  "allowed",
  "onBehalfOf",
  "auditContext",
  "AuditContext",
  "requestId",
  "correlationId",
  "requestHash",
  "clientId",
  "principal",
  "principalId",
  "membership",
  "membershipId",
  "tenant",
  "auth",
  "authorization",
]);

/** Transport-level INVALID_REQUEST with the offending field when known. */
export class McpRequestValidationError extends Error {
  readonly code = "INVALID_REQUEST";
  readonly field: string | undefined;

  constructor(message: string, field?: string) {
    super(message);
    this.name = "McpRequestValidationError";
    this.field = field;
  }
}

export function invalidRequest(
  message: string,
  field?: string,
): McpRequestValidationError {
  return new McpRequestValidationError(message, field);
}

const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001F\u007F]/u;

/**
 * Enforces the entity-list data filter shape (1-200 characters, no surrounding
 * whitespace, no control characters) that the shared JSON Schema cannot express.
 * The value stays an opaque exact-match string: no Core status rule is copied.
 */
export function assertEntityListFilterValue(
  value: string,
  field: string,
): string {
  if (
    value.length === 0 ||
    value.length > MAX_ENTITY_LIST_FILTER_LENGTH ||
    value.trim() !== value ||
    CONTROL_CHARACTER_PATTERN.test(value)
  ) {
    throw invalidRequest(
      `${rootLabel(field)} must be 1-200 characters with no surrounding whitespace or control characters.`,
      field,
    );
  }
  return value;
}

function joinField(parent: string, key: string): string {
  return parent.length === 0 ? key : `${parent}.${key}`;
}

/**
 * Builds an error field only when the offending key is itself a safe field
 * name. Request keys are echoed only as metadata, never as raw content.
 */
function safeFieldPath(parent: string, key: string): string | undefined {
  return SAFE_FIELD_PATTERN.test(key) ? joinField(parent, key) : undefined;
}

function rootLabel(field: string): string {
  return field.length === 0 ? "arguments" : field;
}

function assertSafeString(value: string, field: string): void {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0) {
      throw invalidRequest(
        `${rootLabel(field)} must not contain NUL characters.`,
        field,
      );
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const low =
        index + 1 < value.length ? value.charCodeAt(index + 1) : -1;
      if (low < 0xdc00 || low > 0xdfff) {
        throw invalidRequest(
          `${rootLabel(field)} must not contain isolated UTF-16 surrogates.`,
          field,
        );
      }
      index += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      throw invalidRequest(
        `${rootLabel(field)} must not contain isolated UTF-16 surrogates.`,
        field,
      );
    }
  }
}

function declaredTypes(schema: McpJsonSchema): readonly string[] | undefined {
  const type = schema.type;
  if (type === undefined) {
    return undefined;
  }
  return typeof type === "string" ? [type] : type;
}

function matchesType(type: string, value: unknown): boolean {
  switch (type) {
    case "object":
      return isJsonObject(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isSafeInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return false;
  }
}

function assertEnum(schema: McpJsonSchema, value: unknown, field: string): void {
  const allowed = schema.enum;
  if (allowed === undefined) {
    return;
  }
  if (!allowed.some((entry) => Object.is(entry, value))) {
    throw invalidRequest(
      `${rootLabel(field)} must be one of the supported values.`,
      field,
    );
  }
}

function validateArray(
  schema: McpJsonSchema,
  value: readonly unknown[],
  field: string,
  depth: number,
): readonly unknown[] {
  const minimum = schema.minItems;
  if (minimum !== undefined && value.length < minimum) {
    throw invalidRequest(
      `${rootLabel(field)} must contain at least ${String(minimum)} item(s).`,
      field,
    );
  }
  const maximum = schema.maxItems;
  if (maximum !== undefined && value.length > maximum) {
    throw invalidRequest(
      `${rootLabel(field)} must contain at most ${String(maximum)} item(s).`,
      field,
    );
  }
  const items = schema.items;
  if (items === undefined) {
    return value.map((entry, index) =>
      validateUntypedJson(entry, `${field}[${String(index)}]`, depth + 1),
    );
  }
  return value.map((entry, index) =>
    validateValue(items, entry, `${field}[${String(index)}]`, depth + 1),
  );
}

function validateObject(
  schema: McpJsonSchema,
  value: McpJsonObject,
  field: string,
  depth: number,
): McpJsonObject {
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw invalidRequest(
      `${rootLabel(field)} must not contain symbol keys.`,
      field.length === 0 ? undefined : field,
    );
  }

  const properties = schema.properties ?? {};
  const keys = Object.getOwnPropertyNames(value);
  for (const key of keys) {
    if (UNSAFE_JSON_KEYS.has(key)) {
      throw invalidRequest(
        `${rootLabel(field)} contains a disallowed object key.`,
      );
    }
    if (FORBIDDEN_IDENTITY_FIELDS.has(key)) {
      throw invalidRequest(
        `${rootLabel(field)} must not contain caller-supplied identity or audit fields.`,
        safeFieldPath(field, key),
      );
    }
    if (!Object.prototype.hasOwnProperty.call(properties, key)) {
      throw invalidRequest(
        `${rootLabel(field)} contains an unsupported field.`,
        safeFieldPath(field, key),
      );
    }
  }

  const required = schema.required ?? [];
  for (const key of required) {
    if (
      !Object.prototype.hasOwnProperty.call(value, key) ||
      value[key] === undefined
    ) {
      throw invalidRequest(
        `${joinField(field, key)} is required.`,
        joinField(field, key),
      );
    }
  }

  const result: McpJsonObject = {};
  for (const key of keys) {
    const entry = value[key];
    if (entry === undefined && !required.includes(key)) {
      // An optional field explicitly set to undefined is treated as omitted;
      // `null` is preserved below as a real nullable value.
      continue;
    }
    const propertySchema = properties[key];
    if (propertySchema === undefined) {
      // A required schema entry without a property definition is a programmer
      // error. It must never be reported as a client validation error.
      throw new Error("Tool schema is missing a property definition.");
    }
    const propertyField = joinField(field, key);
    const validated = validateValue(
      propertySchema,
      entry,
      propertyField,
      depth + 1,
    );
    if (
      key === "idempotencyKey" &&
      typeof validated === "string" &&
      (validated.length === 0 || validated.trim() !== validated)
    ) {
      throw invalidRequest(
        `${propertyField} must be 1-200 characters with no leading or trailing whitespace.`,
        propertyField,
      );
    }
    result[key] = validated;
  }
  return result;
}

/**
 * Fallback for an array schema without an `items` schema. Tool definitions all
 * declare items; this keeps the validator safe if one is ever added without it.
 */
function validateUntypedJson(
  value: unknown,
  field: string,
  depth: number,
): unknown {
  if (depth > MAX_VALIDATION_DEPTH) {
    throw invalidRequest(
      `${rootLabel(field)} exceeds the maximum nesting depth.`,
      field.length === 0 ? undefined : field,
    );
  }
  if (value === null || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    assertSafeString(value, field);
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw invalidRequest(
        `${rootLabel(field)} must be a finite number.`,
        field,
      );
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((entry, index) =>
      validateUntypedJson(entry, `${field}[${String(index)}]`, depth + 1),
    );
  }
  if (isJsonObject(value)) {
    const result: McpJsonObject = {};
    for (const key of Object.getOwnPropertyNames(value)) {
      if (UNSAFE_JSON_KEYS.has(key)) {
        throw invalidRequest(
          `${rootLabel(field)} contains a disallowed object key.`,
        );
      }
      result[key] = validateUntypedJson(
        value[key],
        joinField(field, key),
        depth + 1,
      );
    }
    return result;
  }
  throw invalidRequest(
    `${rootLabel(field)} must be a JSON value.`,
    field.length === 0 ? undefined : field,
  );
}

function validateValue(
  schema: McpJsonSchema,
  value: unknown,
  field: string,
  depth: number,
): unknown {
  if (depth > MAX_VALIDATION_DEPTH) {
    throw invalidRequest(
      `${rootLabel(field)} exceeds the maximum nesting depth.`,
      field.length === 0 ? undefined : field,
    );
  }

  const types = declaredTypes(schema);
  if (types !== undefined && !types.some((type) => matchesType(type, value))) {
    throw invalidRequest(
      `${rootLabel(field)} must be ${types.join(" or ")}.`,
      field.length === 0 ? "arguments" : field,
    );
  }

  assertEnum(schema, value, field);

  if (value === null) {
    return null;
  }

  if (typeof value === "string") {
    assertSafeString(value, field);
    const minimum = schema.minLength;
    if (minimum !== undefined && value.length < minimum) {
      throw invalidRequest(
        `${rootLabel(field)} must contain at least ${String(minimum)} character(s).`,
        field,
      );
    }
    const maximum = schema.maxLength;
    if (maximum !== undefined && value.length > maximum) {
      throw invalidRequest(
        `${rootLabel(field)} must contain at most ${String(maximum)} character(s).`,
        field,
      );
    }
    return value;
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw invalidRequest(
        `${rootLabel(field)} must be a finite number.`,
        field,
      );
    }
    const minimum = schema.minimum;
    if (minimum !== undefined && value < minimum) {
      throw invalidRequest(
        `${rootLabel(field)} must be at least ${String(minimum)}.`,
        field,
      );
    }
    const maximum = schema.maximum;
    if (maximum !== undefined && value > maximum) {
      throw invalidRequest(
        `${rootLabel(field)} must be at most ${String(maximum)}.`,
        field,
      );
    }
    return value;
  }

  if (typeof value === "boolean") {
    return value;
  }

  if (Array.isArray(value)) {
    return validateArray(schema, value, field, depth);
  }

  if (isJsonObject(value)) {
    return validateObject(schema, value, field, depth);
  }

  throw invalidRequest(
    `${rootLabel(field)} is not a supported JSON value.`,
    field.length === 0 ? undefined : field,
  );
}

/**
 * Validates one tool's arguments against its published input schema and
 * returns a fresh plain object containing only the accepted fields. The input
 * is never mutated.
 */
export function validateToolArguments(
  schema: McpJsonSchema,
  args: unknown,
): McpJsonObject {
  if (!isJsonObject(args)) {
    throw invalidRequest("arguments must be a JSON object.", "arguments");
  }
  const validated = validateValue(schema, args, "", 0);
  if (!isJsonObject(validated)) {
    throw invalidRequest("arguments must be a JSON object.", "arguments");
  }
  return validated;
}
