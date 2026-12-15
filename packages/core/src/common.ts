export type EntityId = string;
export type IsoUtcTimestamp = string;

export class DomainError extends Error {
  readonly code: string;
  readonly field: string | undefined;

  constructor(code: string, message: string, field?: string) {
    super(message);
    this.name = "DomainError";
    this.code = code;
    this.field = field;
  }
}

export function requireText(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new DomainError(
      "INVALID_TEXT",
      `${field} must be a non-empty string.`,
      field,
    );
  }
  return value.trim();
}

export function requireVerbatimText(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new DomainError(
      "INVALID_TEXT",
      `${field} must be a non-empty string.`,
      field,
    );
  }
  return value;
}

export function requireId(value: unknown, field: string): EntityId {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value !== value.trim()
  ) {
    throw new DomainError(
      "INVALID_ID",
      `${field} must be a non-empty string without surrounding whitespace.`,
      field,
    );
  }
  return value;
}

export function requireOneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  field: string,
): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new DomainError(
      "INVALID_CHOICE",
      `${field} must be one of: ${allowed.join(", ")}.`,
      field,
    );
  }
  return value as T;
}

const UTC_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/u;

export function requireUtcTimestamp(
  value: unknown,
  field: string,
): IsoUtcTimestamp {
  if (typeof value !== "string") {
    throw new DomainError(
      "INVALID_UTC_TIMESTAMP",
      `${field} must be an ISO-8601 UTC timestamp ending in Z.`,
      field,
    );
  }
  const match = UTC_TIMESTAMP_PATTERN.exec(value);
  if (match === null) {
    throw new DomainError(
      "INVALID_UTC_TIMESTAMP",
      `${field} must be an ISO-8601 UTC timestamp ending in Z.`,
      field,
    );
  }
  const [, year, month, day, hour, minute, second, fraction = ""] = match;
  const normalized = `${year}-${month}-${day}T${hour}:${minute}:${second}.${fraction.padEnd(3, "0")}Z`;
  const parsed = new Date(normalized);
  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.toISOString() !== normalized
  ) {
    throw new DomainError(
      "INVALID_UTC_TIMESTAMP",
      `${field} must be a real ISO-8601 UTC calendar time.`,
      field,
    );
  }
  return value;
}

/**
 * One field-level before/after pair for entity history (B072). Values are
 * serialized to text so a stored history row stays comparable and stable
 * regardless of the original JSON shape.
 */
export interface EntityFieldChange {
  readonly field: string;
  readonly from: string | null;
  readonly to: string | null;
}

export function fieldText(value: unknown): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value === "string") {
    return value;
  }
  const encoded = JSON.stringify(value);
  return encoded === undefined ? null : encoded;
}

/** Field differences between two entity snapshots, in the given field order. */
export function diffFields<T extends object>(
  before: T,
  after: T,
  fields: readonly (keyof T & string)[],
): readonly EntityFieldChange[] {
  const changes: EntityFieldChange[] = [];
  for (const field of fields) {
    const from = fieldText(before[field]);
    const to = fieldText(after[field]);
    if (from !== to) {
      changes.push({ field, from, to });
    }
  }
  return changes;
}

export function uniqueIds(
  values: readonly string[],
  field: string,
): readonly EntityId[] {
  if (!Array.isArray(values)) {
    throw new DomainError("INVALID_ID_LIST", `${field} must be an array.`, field);
  }
  const result = values.map((value, index) =>
    requireId(value, `${field}[${index}]`),
  );
  if (new Set(result).size !== result.length) {
    throw new DomainError(
      "DUPLICATE_ID",
      `${field} must not contain duplicate IDs.`,
      field,
    );
  }
  return result;
}
