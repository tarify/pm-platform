/**
 * Opaque, bounded list cursors. Cursors carry only the keys of the last row and
 * a version; they are not signed and they are not an authorization token. Every
 * read re-authorizes and re-filters by project.
 */
import { invalidRead } from "./errors.js";
import { isJsonObject, validateJsonObject } from "./json.js";
import type { JsonObject } from "./json.js";
import type { EntityType } from "./types.js";
import { assertEntityType, toSafeInteger } from "./validation.js";

export function encodeCursor(payload: JsonObject): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeCursorObject(cursor: unknown, field: string): JsonObject {
  if (
    typeof cursor !== "string" ||
    cursor.length === 0 ||
    cursor.length > 1000
  ) {
    throw invalidRead(`${field} must be a valid cursor.`, field);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8"),
    );
  } catch {
    throw invalidRead(`${field} must be a valid cursor.`, field);
  }
  if (!isJsonObject(parsed) || parsed["v"] !== 1) {
    throw invalidRead(`${field} must be a valid cursor.`, field);
  }
  try {
    return validateJsonObject(parsed, field);
  } catch {
    throw invalidRead(`${field} must be a valid cursor.`, field);
  }
}

export interface EntityCursor {
  readonly entityType: EntityType;
  readonly entityId: string;
}

export function decodeEntityCursor(cursor: unknown): EntityCursor {
  const decoded = decodeCursorObject(cursor, "cursor");
  try {
    return {
      entityType: assertEntityType(decoded["entityType"], "cursor.entityType"),
      entityId: decodeCursorId(decoded["entityId"]),
    };
  } catch {
    throw invalidRead("cursor must be a valid cursor.", "cursor");
  }
}

export function encodeEntityCursor(cursor: EntityCursor): string {
  return encodeCursor({
    v: 1,
    entityType: cursor.entityType,
    entityId: cursor.entityId,
  });
}

export interface SequenceCursor {
  readonly sequence: number;
}

export function decodeSequenceCursor(cursor: unknown): SequenceCursor {
  const decoded = decodeCursorObject(cursor, "cursor");
  try {
    return {
      sequence: toSafeInteger(decoded["sequence"], "cursor.sequence"),
    };
  } catch {
    throw invalidRead("cursor must be a valid cursor.", "cursor");
  }
}

export function encodeSequenceCursor(cursor: SequenceCursor): string {
  return encodeCursor({ v: 1, sequence: cursor.sequence });
}

export interface IdCursor {
  readonly id: string;
}

export function decodeIdCursor(cursor: unknown): IdCursor {
  const decoded = decodeCursorObject(cursor, "cursor");
  try {
    return { id: decodeCursorId(decoded["id"]) };
  } catch {
    throw invalidRead("cursor must be a valid cursor.", "cursor");
  }
}

export function encodeIdCursor(cursor: IdCursor): string {
  return encodeCursor({ v: 1, id: cursor.id });
}

function decodeCursorId(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    throw invalidRead("cursor id must be a non-empty string.", "cursor");
  }
  return value;
}

export interface TimestampIdCursor {
  readonly createdAt: string;
  readonly id: string;
}

export function decodeTimestampIdCursor(cursor: unknown): TimestampIdCursor {
  const decoded = decodeCursorObject(cursor, "cursor");
  const createdAt = decoded["createdAt"];
  if (typeof createdAt !== "string" || createdAt.length === 0) {
    throw invalidRead("cursor must be a valid cursor.", "cursor");
  }
  try {
    return { createdAt, id: decodeCursorId(decoded["id"]) };
  } catch {
    throw invalidRead("cursor must be a valid cursor.", "cursor");
  }
}

export function encodeTimestampIdCursor(cursor: TimestampIdCursor): string {
  return encodeCursor({ v: 1, createdAt: cursor.createdAt, id: cursor.id });
}