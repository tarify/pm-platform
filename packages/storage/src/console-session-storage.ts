/**
 * Console pairing codes and 12-hour console sessions (Console session).
 *
 * Only sha256 digests are persisted; a pairing code or session token exists in
 * plaintext for a single response and is never read back from the database.
 * Pairings are single-use and expire in minutes; sessions inherit the issuing
 * principal and can be revoked. This module is an access-layer concern and
 * deliberately lives outside `@pm-platform/core`.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { DomainError } from "@pm-platform/core";
import type { MembershipRole, Principal } from "@pm-platform/core";
import type {
  ConsolePairingExchangeInput,
  ConsolePairingIssueInput,
  ConsolePairingResult,
  ConsoleSessionAuthentication,
  ConsoleSessionExchangeResult,
  ConsoleSessionIssueInput,
  ConsoleSessionIssueResult,
  ConsoleSessionListInput,
  ConsoleSessionListResult,
  ConsoleSessionProject,
  ConsoleSessionRecord,
  ConsoleSessionRevokeAllInput,
  ConsoleSessionRevokeForTenantInput,
  ConsoleSessionRevokeInput,
  ConsoleSessionRevokeResult,
} from "./console-session-types.js";
import { decodeTimestampIdCursor, encodeTimestampIdCursor } from "./cursor.js";
import { invalidRead, invalidWrite, StorageError, storageFailure } from "./errors.js";
import { parseJsonObjectColumn } from "./json.js";
import { translateStorageError } from "./postgres-storage.js";
import type { SqlRunner, SqlTransaction } from "./sql.js";
import { assertId, toSafeInteger } from "./validation.js";

export const CONSOLE_PAIRING_TTL_MAX_SECONDS = 600;
export const CONSOLE_PAIRING_TTL_DEFAULT_SECONDS = 300;
export const CONSOLE_SESSION_TTL_SECONDS = 12 * 60 * 60;
export const CONSOLE_SESSION_REMEMBER_TTL_SECONDS = 30 * 24 * 60 * 60;
export const CONSOLE_SESSION_ABSOLUTE_MAX_SECONDS = 30 * 24 * 60 * 60;
export const CONSOLE_SESSION_LIST_LIMIT_MAX = 100;
export const CONSOLE_SESSION_LIST_LIMIT_DEFAULT = 50;

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 8;
const SESSION_TOKEN_PATTERN = /^cs_[A-Za-z0-9_-]{43}$/u;
const PROJECT_LIST_LIMIT = 50;
const PAIRING_LABEL_MAX_LENGTH = 80;

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function hashesEqual(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && timingSafeEqual(left, right);
}

function assertClock(now: Date): string {
  if (Number.isNaN(now.getTime())) {
    throw invalidWrite("The console clock is invalid.");
  }
  return now.toISOString();
}

export function normalizePairingCode(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const compact = value.replace(/[\s-]/gu, "").toUpperCase();
  if (compact.length !== CODE_LENGTH) {
    return null;
  }
  for (const character of compact) {
    if (!CODE_ALPHABET.includes(character)) {
      return null;
    }
  }
  return compact;
}

export function formatPairingCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

export function generateAccessCode(): string {
  return generatePairingCode();
}

function generatePairingCode(): string {
  let code = "";
  // Rejection sampling keeps every character uniformly distributed over the
  // 31-character alphabet (248 is the largest multiple below 256).
  while (code.length < CODE_LENGTH) {
    for (const byte of randomBytes(CODE_LENGTH - code.length)) {
      if (byte >= 248) {
        continue;
      }
      code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
      if (code.length === CODE_LENGTH) {
        break;
      }
    }
  }
  return code;
}

function generateSessionToken(): string {
  return `cs_${randomBytes(32).toString("base64url")}`;
}

function assertPrincipalSnapshot(principal: Principal): void {
  if (
    typeof principal.id !== "string" ||
    principal.id.length === 0 ||
    typeof principal.tenantId !== "string" ||
    principal.tenantId.length === 0 ||
    typeof principal.kind !== "string" ||
    typeof principal.displayName !== "string" ||
    typeof principal.authSubject !== "string"
  ) {
    throw invalidWrite("The session principal is invalid.");
  }
}

function assertSessionPolicy(input: {
  readonly rememberDevice: boolean;
  readonly sessionTtlSeconds: number;
  readonly sessionRememberTtlSeconds: number;
  readonly absoluteMaxSeconds: number;
}): void {
  if (typeof input.rememberDevice !== "boolean") {
    throw invalidWrite("The remember-device flag is invalid.");
  }
  for (const seconds of [
    input.sessionTtlSeconds,
    input.sessionRememberTtlSeconds,
    input.absoluteMaxSeconds,
  ]) {
    if (!Number.isSafeInteger(seconds) || seconds < 60) {
      throw invalidWrite("The console session TTL is invalid.");
    }
  }
}

export async function insertConsoleSessionRow(
  tx: SqlTransaction,
  input: {
    readonly principal: Principal;
    readonly clientId: string;
    readonly pairingId: string | null;
    readonly rememberDevice: boolean;
    readonly sessionTtlSeconds: number;
    readonly sessionRememberTtlSeconds: number;
    readonly absoluteMaxSeconds: number;
    readonly nowMs: number;
    readonly createdAt: string;
  },
): Promise<ConsoleSessionIssueResult> {
  const ttlSeconds = input.rememberDevice
    ? input.sessionRememberTtlSeconds
    : input.sessionTtlSeconds;
  const absoluteExpiresAt = new Date(
    input.nowMs + input.absoluteMaxSeconds * 1_000,
  ).toISOString();
  const candidateExpiry = new Date(
    input.nowMs + ttlSeconds * 1_000,
  ).toISOString();
  const expiresAt =
    candidateExpiry <= absoluteExpiresAt ? candidateExpiry : absoluteExpiresAt;
  const sessionId = `cses_${randomUUID()}`;
  const sessionToken = generateSessionToken();
  await tx.query(
    `INSERT INTO console_sessions (
       id, token_hash, tenant_id, principal_id, principal_kind, principal_data,
       client_id, pairing_id, created_at, expires_at, revoked_at,
       last_seen_at, remember_device, absolute_expires_at
     ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, NULL, $9, $11, $12)`,
    [
      sessionId,
      digest(sessionToken).toString("hex"),
      input.principal.tenantId,
      input.principal.id,
      input.principal.kind,
      JSON.stringify(input.principal),
      input.clientId,
      input.pairingId,
      input.createdAt,
      expiresAt,
      input.rememberDevice,
      absoluteExpiresAt,
    ],
  );
  return { sessionId, sessionToken, expiresAt, absoluteExpiresAt };
}

export async function listVisibleProjectsInTx(
  tx: SqlTransaction,
  principalId: string,
  tenantId: string,
): Promise<readonly ConsoleSessionProject[]> {
  const result = await tx.query(
    `SELECT p.id, p.data, p.revision, p.updated_at, m.role
     FROM memberships m
     JOIN projects p ON p.id = m.project_id AND p.tenant_id = m.tenant_id
     WHERE m.principal_id = $1 AND m.tenant_id = $2 AND m.status = 'active'
     ORDER BY p.updated_at DESC, p.id ASC
     LIMIT ${String(PROJECT_LIST_LIMIT)}`,
    [principalId, tenantId],
  );
  const projects: ConsoleSessionProject[] = [];
  for (const row of result.rows) {
    const id = String(row["id"]);
    const data = parseJsonObjectColumn(row["data"], "console project snapshot");
    const name =
      typeof data["name"] === "string" && data["name"].length > 0
        ? data["name"]
        : id;
    projects.push({
      id,
      name,
      role: String(row["role"]) as MembershipRole,
      revision: toSafeInteger(row["revision"], "projects.revision"),
      updatedAt: String(row["updated_at"]),
    });
  }
  return projects;
}

function parsePrincipalColumn(value: unknown, field: string): Principal {
  let record: unknown = value;
  if (typeof value === "string") {
    try {
      record = JSON.parse(value) as unknown;
    } catch {
      throw storageFailure(`The stored ${field} is invalid.`);
    }
  }
  if (typeof record !== "object" || record === null) {
    throw storageFailure(`The stored ${field} is invalid.`);
  }
  const candidate = record as Partial<Principal>;
  if (
    typeof candidate.id !== "string" ||
    typeof candidate.kind !== "string" ||
    typeof candidate.tenantId !== "string" ||
    typeof candidate.displayName !== "string" ||
    typeof candidate.authSubject !== "string" ||
    typeof candidate.createdAt !== "string" ||
    typeof candidate.updatedAt !== "string"
  ) {
    throw storageFailure(`The stored ${field} is invalid.`);
  }
  return candidate as Principal;
}

export class ConsoleSessionStorage {
  readonly #runner: SqlRunner;

  constructor(runner: SqlRunner) {
    this.#runner = runner;
  }

  async #atomic<T>(work: (tx: SqlTransaction) => Promise<T>): Promise<T> {
    try {
      return await this.#runner.transaction(work);
    } catch (error) {
      if (error instanceof StorageError || error instanceof DomainError) {
        throw error;
      }
      throw translateStorageError(error);
    }
  }

  async issueSession(input: ConsoleSessionIssueInput): Promise<ConsoleSessionIssueResult> {
    assertPrincipalSnapshot(input.principal);
    assertSessionPolicy(input);
    if (typeof input.clientId !== "string" || input.clientId.length === 0) {
      throw invalidWrite("The session client ID is invalid.");
    }
    const createdAt = assertClock(input.now);
    return this.#atomic((tx) =>
      insertConsoleSessionRow(tx, {
        principal: input.principal,
        clientId: input.clientId,
        pairingId: null,
        rememberDevice: input.rememberDevice,
        sessionTtlSeconds: input.sessionTtlSeconds,
        sessionRememberTtlSeconds: input.sessionRememberTtlSeconds,
        absoluteMaxSeconds: input.absoluteMaxSeconds,
        nowMs: input.now.getTime(),
        createdAt,
      }),
    );
  }

  async issuePairing(input: ConsolePairingIssueInput): Promise<ConsolePairingResult> {
    const principal = input.principal;
    if (typeof principal.id !== "string" || principal.id.length === 0) {
      throw invalidWrite("The pairing principal is invalid.");
    }
    const ttlSeconds = input.ttlSeconds;
    if (
      !Number.isSafeInteger(ttlSeconds) ||
      ttlSeconds < 1 ||
      ttlSeconds > CONSOLE_PAIRING_TTL_MAX_SECONDS
    ) {
      throw invalidWrite(
        `Pairing TTL must be between 1 and ${String(CONSOLE_PAIRING_TTL_MAX_SECONDS)} seconds.`,
      );
    }
    const createdAt = assertClock(input.now);
    const label = input.label === null ? null : input.label.trim();
    if (
      label !== null &&
      (label.length === 0 || label.length > PAIRING_LABEL_MAX_LENGTH)
    ) {
      throw invalidWrite(
        `The pairing label must be 1-${String(PAIRING_LABEL_MAX_LENGTH)} characters.`,
      );
    }
    const pairingId = `cpair_${randomUUID()}`;
    const code = generatePairingCode();
    const expiresAt = new Date(input.now.getTime() + ttlSeconds * 1_000).toISOString();
    const codeHash = digest(code).toString("hex");

    return this.#atomic(async (tx) => {
      await tx.query(
        `INSERT INTO console_pairings (id, code_hash, tenant_id, principal_id, principal_kind, principal_data, client_id, label, created_at, expires_at, consumed_at, failed_attempts)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, NULL, 0)`,
        [
          pairingId,
          codeHash,
          principal.tenantId,
          principal.id,
          principal.kind,
          JSON.stringify(principal),
          input.clientId,
          label,
          createdAt,
          expiresAt,
        ],
      );
      return { pairingId, code, expiresAt };
    });
  }

  async exchange(input: ConsolePairingExchangeInput): Promise<ConsoleSessionExchangeResult | null> {
    const normalized = normalizePairingCode(input.code);
    if (normalized === null) {
      return null;
    }
    const now = assertClock(input.now);
    assertSessionPolicy(input);
    const codeHash = digest(normalized);

    return this.#atomic(async (tx) => {
      const lookup = await tx.query(
        `SELECT id, code_hash, principal_data, client_id, consumed_at, expires_at
         FROM console_pairings WHERE code_hash = $1 FOR UPDATE`,
        [codeHash.toString("hex")],
      );
      const row = lookup.rows[0];
      if (row === undefined) {
        return null;
      }
      if (!hashesEqual(codeHash, Buffer.from(String(row["code_hash"]), "hex"))) {
        return null;
      }
      const pairingId = String(row["id"]);
      const consumedAt = row["consumed_at"];
      if (consumedAt !== null && consumedAt !== undefined) {
        return null;
      }
      if (String(row["expires_at"]) <= now) {
        await tx.query(
          "UPDATE console_pairings SET failed_attempts = failed_attempts + 1 WHERE id = $1",
          [pairingId],
        );
        return null;
      }
      const consumed = await tx.query(
        "UPDATE console_pairings SET consumed_at = $2 WHERE id = $1 AND consumed_at IS NULL RETURNING id",
        [pairingId, now],
      );
      if (consumed.rowCount === 0) {
        return null;
      }
      const principal = parsePrincipalColumn(
        row["principal_data"],
        "console pairing principal",
      );
      const issued = await insertConsoleSessionRow(tx, {
        principal,
        clientId: String(row["client_id"]),
        pairingId,
        rememberDevice: input.rememberDevice,
        sessionTtlSeconds: input.sessionTtlSeconds,
        sessionRememberTtlSeconds: input.sessionRememberTtlSeconds,
        absoluteMaxSeconds: input.absoluteMaxSeconds,
        nowMs: input.now.getTime(),
        createdAt: now,
      });
      const projects = await listVisibleProjectsInTx(
        tx,
        principal.id,
        principal.tenantId,
      );
      return {
        sessionId: issued.sessionId,
        sessionToken: issued.sessionToken,
        expiresAt: issued.expiresAt,
        principal: { kind: principal.kind, displayName: principal.displayName },
        projects,
      };
    });
  }

  async authenticate(
    rawToken: string,
    now = new Date(),
  ): Promise<ConsoleSessionAuthentication | null> {
    if (!SESSION_TOKEN_PATTERN.test(rawToken)) {
      return null;
    }
    const tokenHash = digest(rawToken);
    return this.#atomic(async (tx) => {
      const result = await tx.query(
        `SELECT id, token_hash, principal_data, client_id, expires_at, revoked_at,
                last_seen_at, remember_device, absolute_expires_at
         FROM console_sessions WHERE token_hash = $1`,
        [tokenHash.toString("hex")],
      );
      const row = result.rows[0];
      if (row === undefined) {
        return null;
      }
      if (!hashesEqual(tokenHash, Buffer.from(String(row["token_hash"]), "hex"))) {
        return null;
      }
      const revokedAt = row["revoked_at"];
      if (revokedAt !== null && revokedAt !== undefined) {
        return null;
      }
      const expiresAt = String(row["expires_at"]);
      const absoluteExpiresAt =
        typeof row["absolute_expires_at"] === "string"
          ? row["absolute_expires_at"]
          : null;
      if (expiresAt <= now.toISOString()) {
        return null;
      }
      if (absoluteExpiresAt !== null && absoluteExpiresAt <= now.toISOString()) {
        return null;
      }
      const principal = parsePrincipalColumn(
        row["principal_data"],
        "console session principal",
      );
      return {
        actor: principal,
        clientId: String(row["client_id"]),
        session: {
          id: String(row["id"]),
          expiresAt,
          rememberDevice: row["remember_device"] === true,
          lastSeenAt:
            typeof row["last_seen_at"] === "string"
              ? row["last_seen_at"]
              : null,
          absoluteExpiresAt,
        },
      };
    });
  }

  async revokeSession(
    input: ConsoleSessionRevokeInput,
  ): Promise<ConsoleSessionRevokeResult | null> {
    const sessionId = assertId(input.sessionId, "sessionId");
    const principalId = assertId(input.principalId, "principalId");
    const now = assertClock(input.now);
    return this.#atomic(async (tx) => {
      const existing = await tx.query(
        "SELECT principal_id, revoked_at FROM console_sessions WHERE id = $1",
        [sessionId],
      );
      const row = existing.rows[0];
      if (row === undefined || String(row["principal_id"]) !== principalId) {
        return null;
      }
      const revokedAt = row["revoked_at"];
      if (typeof revokedAt === "string") {
        return { sessionId, revokedAt };
      }
      const updated = await tx.query(
        "UPDATE console_sessions SET revoked_at = $2 WHERE id = $1 AND revoked_at IS NULL RETURNING revoked_at",
        [sessionId, now],
      );
      const value = updated.rows[0]?.["revoked_at"];
      return typeof value === "string"
        ? { sessionId, revokedAt: value }
        : null;
    });
  }

  async revokeAllForPrincipal(
    input: ConsoleSessionRevokeAllInput,
  ): Promise<number> {
    const tenantId = assertId(input.tenantId, "tenantId");
    const principalId = assertId(input.principalId, "principalId");
    const now = assertClock(input.now);
    return this.#atomic(async (tx) => {
      const result = await tx.query(
        `UPDATE console_sessions SET revoked_at = $3
         WHERE tenant_id = $1 AND principal_id = $2 AND revoked_at IS NULL
         RETURNING id`,
        [tenantId, principalId, now],
      );
      return result.rowCount ?? 0;
    });
  }

  async revokeSessionForTenant(
    input: ConsoleSessionRevokeForTenantInput,
  ): Promise<ConsoleSessionRevokeResult | null> {
    const sessionId = assertId(input.sessionId, "sessionId");
    const tenantId = assertId(input.tenantId, "tenantId");
    const now = assertClock(input.now);
    return this.#atomic(async (tx) => {
      const existing = await tx.query(
        "SELECT revoked_at FROM console_sessions WHERE id = $1 AND tenant_id = $2",
        [sessionId, tenantId],
      );
      const row = existing.rows[0];
      if (row === undefined) {
        return null;
      }
      if (typeof row["revoked_at"] === "string") {
        return { sessionId, revokedAt: row["revoked_at"] };
      }
      const updated = await tx.query(
        `UPDATE console_sessions SET revoked_at = $2
         WHERE id = $1 AND tenant_id = $3 AND revoked_at IS NULL
         RETURNING revoked_at`,
        [sessionId, now, tenantId],
      );
      const value = updated.rows[0]?.["revoked_at"];
      return typeof value === "string" ? { sessionId, revokedAt: value } : null;
    });
  }

  async listSessions(
    input: ConsoleSessionListInput,
  ): Promise<ConsoleSessionListResult> {
    const tenantId = assertId(input.tenantId, "tenantId");
    const principalId =
      input.principalId === null ? null : assertId(input.principalId, "principalId");
    if (
      !Number.isSafeInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > CONSOLE_SESSION_LIST_LIMIT_MAX
    ) {
      throw invalidRead(
        `limit must be between 1 and ${String(CONSOLE_SESSION_LIST_LIMIT_MAX)}.`,
        "limit",
      );
    }
    const cursor =
      input.cursor === null ? null : decodeTimestampIdCursor(input.cursor);
    return this.#atomic(async (tx) => {
      const result = await tx.query(
        `SELECT id, principal_id, principal_data, client_id, remember_device,
                created_at, expires_at, absolute_expires_at, last_seen_at, revoked_at
         FROM console_sessions
         WHERE tenant_id = $1
           AND ($2::text IS NULL OR principal_id = $2)
           AND (
             $3::text IS NULL
             OR created_at < $3
             OR (created_at = $3 AND id < $4)
           )
         ORDER BY created_at DESC, id DESC
         LIMIT $5`,
        [
          tenantId,
          principalId,
          cursor === null ? null : cursor.createdAt,
          cursor === null ? null : cursor.id,
          input.limit + 1,
        ],
      );
      const records: ConsoleSessionRecord[] = [];
      for (const row of result.rows.slice(0, input.limit)) {
        const sessionId = String(row["id"]);
        const ownerId = String(row["principal_id"]);
        let displayName = ownerId;
        try {
          const data = parseJsonObjectColumn(
            row["principal_data"],
            "console session principal",
          );
          if (typeof data["displayName"] === "string" && data["displayName"].length > 0) {
            displayName = data["displayName"];
          }
        } catch {
          displayName = ownerId;
        }
        records.push({
          sessionId,
          principalId: ownerId,
          displayName,
          clientId: String(row["client_id"]),
          rememberDevice: row["remember_device"] === true,
          createdAt: String(row["created_at"]),
          expiresAt: String(row["expires_at"]),
          absoluteExpiresAt:
            typeof row["absolute_expires_at"] === "string"
              ? row["absolute_expires_at"]
              : null,
          lastSeenAt:
            typeof row["last_seen_at"] === "string" ? row["last_seen_at"] : null,
          revokedAt:
            typeof row["revoked_at"] === "string" ? row["revoked_at"] : null,
        });
      }
      const hasMore = result.rows.length > input.limit;
      const last = records[records.length - 1];
      return {
        sessions: records,
        nextCursor:
          hasMore && last !== undefined
            ? encodeTimestampIdCursor({ createdAt: last.createdAt, id: last.sessionId })
            : null,
      };
    });
  }

  async listVisibleProjects(
    principal: Pick<Principal, "id" | "tenantId">,
  ): Promise<readonly ConsoleSessionProject[]> {
    return this.#atomic((tx) =>
      listVisibleProjectsInTx(tx, principal.id, principal.tenantId),
    );
  }
}
