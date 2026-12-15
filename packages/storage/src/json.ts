/**
 * Deterministic JSON canonicalization, request hashing and credential-field
 * rejection.
 *
 * The request hash is always computed inside Storage from a canonical
 * serialization. Callers cannot supply a hash, and request correlation fields
 * (clientId/requestId/correlationId) are excluded by the caller before hashing
 * so that a retry with new correlation identifiers still replays. Business
 * payload values are covered completely.
 */
import { createHash } from "node:crypto";
import { invalidWrite, storageFailure } from "./errors.js";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | readonly JsonValue[];
export interface JsonObject {
  readonly [key: string]: JsonValue;
}

const MAX_JSON_DEPTH = 64;
const MAX_CANONICAL_JSON_BYTES = 4 * 1024 * 1024;
const MAX_REQUEST_HASH_BYTES = 4 * 1024 * 1024;

/**
 * Key-name fragments that must never appear in audit details or Outbox
 * payloads. Names are compared after lowercasing and removing non-alphanumeric
 * characters, so `private_key`, `privateKey` and `PRIVATE-KEY` all match.
 */
const CREDENTIAL_KEY_FRAGMENTS = [
  "password",
  "passwd",
  "token",
  "secret",
  "credential",
  "authorization",
  "apikey",
  "privatekey",
] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function isJsonObject(value: unknown): value is JsonObject {
  return isPlainRecord(value);
}

export function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/gu, "");
  return CREDENTIAL_KEY_FRAGMENTS.some((fragment) =>
    normalized.includes(fragment),
  );
}

function childField(path: string, key: string): string {
  return `${path}.${key}`;
}

function indexField(path: string, index: number): string {
  return `${path}[${String(index)}]`;
}

function encodeNumber(value: number, field: string): string {
  if (!Number.isFinite(value)) {
    throw invalidWrite(`${field} must be a finite JSON number.`, field);
  }
  if (Object.is(value, -0)) {
    return "0";
  }
  return JSON.stringify(value);
}

function encodeValue(
  value: unknown,
  field: string,
  depth: number,
  seen: Set<object>,
): string {
  if (depth > MAX_JSON_DEPTH) {
    throw invalidWrite(
      `${field} exceeds the maximum JSON nesting depth.`,
      field,
    );
  }
  if (value === null) {
    return "null";
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "number") {
    return encodeNumber(value, field);
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "undefined") {
    throw invalidWrite(
      `${field} must be valid JSON; undefined is not allowed.`,
      field,
    );
  }
  if (typeof value === "bigint" || typeof value === "function") {
    throw invalidWrite(`${field} must be valid JSON.`, field);
  }
  if (typeof value === "symbol") {
    throw invalidWrite(`${field} must be valid JSON.`, field);
  }

  if (Array.isArray(value)) {
    if (seen.has(value)) {
      throw invalidWrite(`${field} must not contain circular references.`, field);
    }
    seen.add(value);
    const items = value.map((item, index) =>
      encodeValue(item, indexField(field, index), depth + 1, seen),
    );
    seen.delete(value);
    return `[${items.join(",")}]`;
  }

  if (!isPlainRecord(value)) {
    throw invalidWrite(
      `${field} must be a plain JSON object; class instances and binary values are not allowed.`,
      field,
    );
  }

  if (seen.has(value)) {
    throw invalidWrite(`${field} must not contain circular references.`, field);
  }
  seen.add(value);
  const keys = Object.keys(value).sort();
  const properties = keys.map(
    (key) =>
      `${JSON.stringify(key)}:${encodeValue(
        value[key],
        childField(field, key),
        depth + 1,
        seen,
      )}`,
  );
  seen.delete(value);
  return `{${properties.join(",")}}`;
}

/**
 * Serializes a JSON value with recursively sorted object keys and preserved
 * array order. Rejects non-JSON values (undefined, bigint, functions, class
 * instances, non-finite numbers and circular structures).
 */
export function canonicalJson(value: unknown, field = "value"): string {
  const encoded = encodeValue(value, field, 0, new Set<object>());
  if (Buffer.byteLength(encoded, "utf8") > MAX_CANONICAL_JSON_BYTES) {
    throw invalidWrite(`${field} exceeds the maximum JSON size.`, field);
  }
  return encoded;
}

export function assertJsonSize(
  value: unknown,
  maxBytes: number,
  field: string,
): void {
  const encoded = canonicalJson(value, field);
  if (Buffer.byteLength(encoded, "utf8") > maxBytes) {
    throw invalidWrite(
      `${field} exceeds the maximum allowed size of ${String(maxBytes)} bytes.`,
      field,
    );
  }
}

/**
 * Recursively rejects credential-like object keys. The error names the field
 * path only; the offending value is never embedded in the message.
 */
export function assertNoSensitiveKeys(
  value: unknown,
  field = "value",
  depth = 0,
): void {
  if (depth > MAX_JSON_DEPTH) {
    throw invalidWrite(
      `${field} exceeds the maximum JSON nesting depth.`,
      field,
    );
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      assertNoSensitiveKeys(item, indexField(field, index), depth + 1);
    });
    return;
  }
  if (!isPlainRecord(value)) {
    return;
  }
  for (const key of Object.keys(value)) {
    const path = childField(field, key);
    if (isSensitiveKey(key)) {
      throw invalidWrite("A credential-like field was rejected.");
    }
    assertNoSensitiveKeys(value[key], path, depth + 1);
  }
}

export function validateJsonObject(value: unknown, field: string): JsonObject {
  if (!isPlainRecord(value)) {
    throw invalidWrite(`${field} must be a JSON object.`, field);
  }
  const cloned = validateJsonValue(value, field);
  if (!isJsonObject(cloned)) {
    throw invalidWrite(`${field} must be a JSON object.`, field);
  }
  return cloned;
}

/**
 * Validates and deep-copies a JSON value. Returning an isolated snapshot is a
 * deliberate TOCTOU defence: request hashes are computed from these snapshots,
 * and later caller-side mutation must not change what is validated, hashed or
 * persisted.
 */
export function validateJsonValue(value: unknown, field: string): JsonValue {
  const encoded = canonicalJson(value, field);
  return JSON.parse(encoded) as JsonValue;
}

/**
 * Computes a lowercase SHA-256 hex digest over canonical JSON. The canonical
 * bytes are size-bounded before hashing.
 */
export function computeRequestHash(payload: unknown): string {
  const canonical = canonicalJson(payload, "request");
  if (Buffer.byteLength(canonical, "utf8") > MAX_REQUEST_HASH_BYTES) {
    throw invalidWrite("Request payload exceeds the maximum allowed size.");
  }
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Normalizes a JSONB column value. node-postgres and PGlite both decode JSONB
 * into objects, but a driver configured with a text parser may return a string;
 * both forms are accepted and revalidated.
 */
export function parseJsonColumn(value: unknown, field: string): JsonValue {
  let parsed: unknown = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      throw storageFailure(`${field} contains invalid JSON.`);
    }
  }
  if (parsed === undefined) {
    throw storageFailure(`${field} is missing from the stored row.`);
  }
  try {
    return validateJsonValue(parsed, field);
  } catch {
    throw storageFailure(`${field} contains invalid JSON.`);
  }
}

export function parseJsonObjectColumn(
  value: unknown,
  field: string,
): JsonObject {
  const parsed = parseJsonColumn(value, field);
  if (!isJsonObject(parsed)) {
    throw storageFailure(`${field} must contain a JSON object.`);
  }
  return parsed;
}

const MAX_ERROR_SUMMARY_LENGTH = 2000;
const REDACTED_CREDENTIAL_ERROR = "[REDACTED CREDENTIAL ERROR]";

const AUTHORIZATION_HEADER_PATTERN =
  /\b(?:proxy-)?authorization\b[\s"']*[:=]/iu;
const COOKIE_HEADER_PATTERN = /\b(?:set-cookie|cookie)\b[\s"']*[:=]/iu;

/**
 * High-confidence provider credential shapes. A truncated token, JWT segment
 * or URL password is still a usable secret, so these are never redacted
 * partially: the whole summary becomes the fixed sentinel instead. The
 * patterns stay narrow (minimum lengths, token character sets and boundaries)
 * so ordinary identifiers, plain GitHub URLs and prose are preserved.
 *
 * - GitHub classic tokens (`ghp_`, plus the `gho_`/`ghu_`/`ghs_`/`ghr_`
 *   siblings) carry 36 body characters; the minimums below leave margin
 *   without matching a bare prefix such as `ghp_`.
 * - GitHub fine-grained personal access tokens start with `github_pat_` and
 *   may contain underscores in the body.
 * - AWS access key ids are `AKIA` plus 16 uppercase alphanumerics.
 */
const GITHUB_ACCESS_TOKEN_PATTERN =
  /(?:^|[^A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{20,}(?![A-Za-z0-9])/u;
const GITHUB_FINE_GRAINED_TOKEN_PATTERN =
  /(?:^|[^A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,}/u;
const AWS_ACCESS_KEY_ID_PATTERN =
  /(?:^|[^A-Za-z0-9])AKIA[0-9A-Z]{16}(?![0-9A-Z])/u;

/**
 * Three-segment base64url JSON Web Tokens. A JOSE header always begins with
 * `eyJ` (the base64url form of `{"`), so that shape is accepted with short
 * segments; the generic form requires every segment to be long (20+
 * characters, 62+ in total) so dotted identifiers and short `a.b.c` values
 * never match. The trailing lookahead rejects dotted hostnames, file paths and
 * longer dotted chains instead of treating them as tokens.
 */
const JWT_PREFIXED_PATTERN =
  /(?:^|[^A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]{2,}(?![A-Za-z0-9_-])/u;
const JWT_GENERIC_PATTERN =
  /(?:^|[^A-Za-z0-9_-])[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-]|\.[A-Za-z0-9_-])/u;

/**
 * `http(s)` URLs that carry userinfo: a password, or a token used as either
 * the username or the password (for example
 * `https://x-access-token:<token>@github.com`). A plain GitHub URL has no `@`
 * before its first path separator, so it is preserved.
 */
const URL_USERINFO_PATTERN = /https?:\/\/[^\s/?#@]+@/iu;

const HIGH_CONFIDENCE_CREDENTIAL_PATTERNS: readonly RegExp[] = [
  GITHUB_ACCESS_TOKEN_PATTERN,
  GITHUB_FINE_GRAINED_TOKEN_PATTERN,
  AWS_ACCESS_KEY_ID_PATTERN,
  JWT_PREFIXED_PATTERN,
  JWT_GENERIC_PATTERN,
  URL_USERINFO_PATTERN,
];

function containsHighConfidenceCredential(summary: string): boolean {
  return HIGH_CONFIDENCE_CREDENTIAL_PATTERNS.some((pattern) =>
    pattern.test(summary),
  );
}

/**
 * Produces a bounded, redacted error summary for Outbox `last_error`.
 *
 * Credential-bearing HTTP headers (Authorization/Proxy-Authorization with any
 * scheme, including Basic/Bearer/Digest/Negotiate, and Cookie/Set-Cookie) are
 * replaced wholesale with a fixed sentinel. The same applies to
 * high-confidence provider credentials (GitHub/AWS tokens, JSON Web Tokens and
 * `http(s)` URL userinfo): keeping a partial token, JWT segment or password is
 * not safe, so the entire summary is discarded when one is detected. Other
 * key=value credential forms are redacted in place.
 */
export function redactErrorSummary(summary: string): string {
  if (
    AUTHORIZATION_HEADER_PATTERN.test(summary) ||
    COOKIE_HEADER_PATTERN.test(summary) ||
    containsHighConfidenceCredential(summary)
  ) {
    return REDACTED_CREDENTIAL_ERROR;
  }
  const normalized = summary.replace(/\s+/gu, " ").trim();
  const redacted = normalized
    .replace(
      /\bbearer\s+[A-Za-z0-9._~+/=-]+/giu,
      "bearer [REDACTED]",
    )
    .replace(
      /\b(password|passwd|token|secret|credential|authorization|api[_-]?key|private[_-]?key)\b\s*[:=]\s*("[^"]*"|'[^']*'|\S+)/giu,
      "$1=[REDACTED]",
    )
    .replace(
      /("?(?:password|passwd|token|secret|credential|authorization|api[_-]?key|private[_-]?key)"?\s*:\s*)("[^"]*"|'[^']*'|[^,}\s]+)/giu,
      "$1[REDACTED]",
    );
  return redacted.length > MAX_ERROR_SUMMARY_LENGTH
    ? redacted.slice(0, MAX_ERROR_SUMMARY_LENGTH)
    : redacted;
}