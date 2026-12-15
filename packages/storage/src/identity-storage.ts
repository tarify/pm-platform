/**
 * Tenant-level identity, credentials, invitations and access audit.
 *
 * This is an access-layer concern: it lives outside `@pm-platform/core`, never
 * decides project permissions and never stores a credential in plaintext. One
 * transaction covers login counters plus session issuance and invitation
 * consumption plus session issuance, so a crash cannot spend a code or a
 * failure without its effect.
 */
import {
  createHash,
  randomBytes,
  randomUUID,
  scrypt,
  timingSafeEqual,
} from "node:crypto";
import type { Principal } from "@pm-platform/core";
import {
  generateAccessCode,
  insertConsoleSessionRow,
  listVisibleProjectsInTx,
  normalizePairingCode,
} from "./console-session-storage.js";
import type { ConsoleSessionProject } from "./console-session-types.js";
import {
  decodeSequenceCursor,
  decodeTimestampIdCursor,
  encodeSequenceCursor,
  encodeTimestampIdCursor,
} from "./cursor.js";
import { invalidRead, invalidWrite, StorageError, storageFailure } from "./errors.js";
import type { JsonObject } from "./json.js";
import { parseJsonObjectColumn } from "./json.js";
import { translateStorageError } from "./postgres-storage.js";
import type { SqlRunner, SqlTransaction } from "./sql.js";
import { assertId, toSafeInteger } from "./validation.js";

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;
export const LOGIN_FAILURE_LIMIT = 5;
export const LOGIN_LOCK_SECONDS = 15 * 60;
export const INVITATION_TTL_SECONDS = 300;
export const INVITATION_TTL_MAX_SECONDS = 600;
export const IDENTITY_LIST_LIMIT_MAX = 100;
export const IDENTITY_LIST_LIMIT_DEFAULT = 50;

const SCRYPT_N = 32_768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEY_LENGTH = 32;
const SCRYPT_SALT_BYTES = 16;
// 128 * N * r equals 32 MiB, exactly Node's default maxmem, so give scrypt
// explicit headroom instead of relying on the boundary.
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

// A real scrypt verifier for a password nobody knows. Missing accounts run the
// same work as existing accounts so login timing does not enumerate them.
const FAKE_PASSWORD_HASH =
  "scrypt$32768$8$1$2OlEBRsSc1YWP7qqwhUE3Q$jcHeqmdPmPV9Kdo5_vBdgzzk-xuirK8XM9j31qt0TdY";

const WEAK_PASSWORDS = new Set([
  "password1234",
  "123456789012",
  "qwertyuiop12",
  "letmein12345",
  "admin1234567",
  "iloveyou1234",
  "welcome12345",
  "changeme123",
  "passw0rd1234",
  "p@ssw0rd1234",
]);

export const TENANT_AUDIT_ACTIONS = [
  "principal.created",
  "principal.disabled",
  "principal.enabled",
  "invitation.issued",
  "invitation.consumed",
  "auth.login.succeeded",
  "auth.login.failed",
  "auth.locked",
  "auth.password.changed",
  "auth.password.reset",
  "session.revoked",
  "token.issued",
  "token.revoked",
  "agent.created",
  "agent.credential.issued",
  "agent.credential.revoked",
  "agent.credential.rotated",
  "agent.authorization.denied",
  "agent.frozen",
  "agent.unfrozen",
  "agent.declaration.denied",
  "agent.application.created",
  "agent.application.approved",
  "agent.application.rejected",
  "tenant.agent-policy.updated",
  "user.credential.issued",
  "user.credential.rotated",
  "user.credential.revoked",
  "agent.authorization.code.issued",
  "agent.authorization.code.redeemed",
] as const;
export type TenantAuditAction = (typeof TENANT_AUDIT_ACTIONS)[number];

export type TenantAuditActorKind = Principal["kind"] | "anonymous";

export interface TenantAuditActor {
  readonly id: string | null;
  readonly kind: TenantAuditActorKind;
  readonly displayName: string;
}

export interface TenantAuditRecord {
  readonly eventId: string;
  readonly action: TenantAuditAction;
  readonly actor: TenantAuditActor;
  readonly targetPrincipalId: string | null;
  readonly details: JsonObject | null;
  readonly occurredAt: string;
}

export interface IdentityPrincipalRecord {
  readonly principalId: string;
  readonly kind: Principal["kind"];
  readonly displayName: string;
  readonly loginName: string | null;
  readonly hasCredential: boolean;
  readonly disabled: boolean;
  readonly createdAt: string;
}

export interface IdentitySessionPolicy {
  readonly sessionTtlSeconds: number;
  readonly rememberTtlSeconds: number;
  readonly absoluteMaxSeconds: number;
}

export interface IdentitySessionResult {
  readonly sessionId: string;
  readonly sessionToken: string;
  readonly expiresAt: string;
  readonly principal: {
    readonly kind: Principal["kind"];
    readonly displayName: string;
  };
  readonly projects: readonly ConsoleSessionProject[];
}

export type IdentityLoginStatus = "ok" | "failed" | "locked" | "disabled";

export interface IdentityLoginInput {
  readonly tenantId: string;
  readonly loginName: string;
  readonly password: string;
  readonly clientId: string;
  readonly rememberDevice: boolean;
  readonly now: Date;
  readonly session: IdentitySessionPolicy;
}

export interface IdentityLoginResult {
  readonly status: IdentityLoginStatus;
  readonly session?: IdentitySessionResult;
}

export interface IdentityCreatePrincipalInput {
  readonly tenantId: string;
  readonly displayName: string;
  readonly loginName: string;
  readonly actor: Principal;
  readonly now: Date;
}

export interface IdentitySetDisabledInput {
  readonly tenantId: string;
  readonly principalId: string;
  readonly disabled: boolean;
  readonly actor: Principal;
  readonly now: Date;
}

export interface IdentitySetDisabledResult {
  readonly principalId: string;
  readonly disabledAt: string | null;
  readonly revokedSessions: number;
}

export interface IdentityIssueInvitationInput {
  readonly tenantId: string;
  readonly principalId: string;
  readonly purpose: "invite" | "reset";
  readonly actor: Principal;
  readonly now: Date;
  readonly ttlSeconds: number;
}

export interface IdentityInvitationResult {
  readonly invitationId: string;
  readonly code: string;
  readonly expiresAt: string;
}

export interface IdentityExchangeInvitationInput {
  readonly tenantId: string;
  readonly code: string;
  readonly password: string;
  readonly clientId: string;
  readonly rememberDevice: boolean;
  readonly now: Date;
  readonly session: IdentitySessionPolicy;
}

export interface IdentityExchangeInvitationResult {
  readonly sessionId: string;
  readonly sessionToken: string;
  readonly expiresAt: string;
  readonly principal: {
    readonly kind: Principal["kind"];
    readonly displayName: string;
  };
  readonly projects: readonly ConsoleSessionProject[];
}

export interface IdentityChangePasswordInput {
  readonly tenantId: string;
  readonly principalId: string;
  readonly currentPassword: string;
  readonly newPassword: string;
  readonly currentSessionId: string | null;
  readonly actor: Principal;
  readonly now: Date;
}

export interface IdentityChangePasswordResult {
  readonly changed: boolean;
  readonly revokedSessions: number;
}

export interface IdentityAppendAuditInput {
  readonly tenantId: string;
  readonly action: TenantAuditAction;
  readonly actor: TenantAuditActor;
  readonly targetPrincipalId: string | null;
  readonly details: JsonObject | null;
  readonly now: Date;
}

export interface IdentityAuditListInput {
  readonly tenantId: string;
  readonly action: TenantAuditAction | null;
  readonly limit: number;
  readonly cursor: string | null;
}

export interface IdentityAuditListResult {
  readonly events: readonly TenantAuditRecord[];
  readonly nextCursor: string | null;
}

export function normalizeLoginName(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length < 3 || trimmed.length > 64 || /\s/u.test(trimmed)) {
    return null;
  }
  return trimmed.toLowerCase();
}

export function assertPasswordPolicy(password: unknown): string {
  if (typeof password !== "string") {
    throw invalidWrite("The password must be a string.");
  }
  if (
    password.length < PASSWORD_MIN_LENGTH ||
    password.length > PASSWORD_MAX_LENGTH
  ) {
    throw invalidWrite(
      `The password must be ${String(PASSWORD_MIN_LENGTH)}-${String(PASSWORD_MAX_LENGTH)} characters.`,
    );
  }
  if (WEAK_PASSWORDS.has(password.toLowerCase())) {
    throw invalidWrite("The password is too common.");
  }
  return password;
}

function assertClock(now: Date): string {
  if (Number.isNaN(now.getTime())) {
    throw invalidWrite("The identity clock is invalid.");
  }
  return now.toISOString();
}

function assertListLimit(limit: number): void {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > IDENTITY_LIST_LIMIT_MAX
  ) {
    throw invalidRead(
      `limit must be between 1 and ${String(IDENTITY_LIST_LIMIT_MAX)}.`,
      "limit",
    );
  }
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function encodePasswordHash(salt: Buffer, hash: Buffer): string {
  return [
    "scrypt",
    String(SCRYPT_N),
    String(SCRYPT_R),
    String(SCRYPT_P),
    salt.toString("base64url"),
    hash.toString("base64url"),
  ].join("$");
}

function scryptKey(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password,
      salt,
      SCRYPT_KEY_LENGTH,
      { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM },
      (error, key) => {
        if (error !== null) {
          reject(error);
          return;
        }
        resolve(key);
      },
    );
  });
}

async function createPasswordHash(password: string): Promise<string> {
  const salt = randomBytes(SCRYPT_SALT_BYTES);
  const hash = await scryptKey(password, salt);
  return encodePasswordHash(salt, hash);
}

async function verifyPasswordHash(
  password: string,
  encoded: string,
): Promise<boolean> {
  const parts = encoded.split("$");
  if (
    parts.length !== 6 ||
    parts[0] !== "scrypt" ||
    parts[1] !== String(SCRYPT_N) ||
    parts[2] !== String(SCRYPT_R) ||
    parts[3] !== String(SCRYPT_P)
  ) {
    return false;
  }
  let salt: Buffer;
  let expected: Buffer;
  try {
    salt = Buffer.from(parts[4] ?? "", "base64url");
    expected = Buffer.from(parts[5] ?? "", "base64url");
  } catch {
    return false;
  }
  if (salt.length !== SCRYPT_SALT_BYTES || expected.length !== SCRYPT_KEY_LENGTH) {
    return false;
  }
  const actual = await scryptKey(password, salt);
  return timingSafeEqual(actual, expected);
}

function parsePrincipal(value: unknown): Principal {
  let record: unknown = value;
  if (typeof value === "string") {
    try {
      record = JSON.parse(value) as unknown;
    } catch {
      throw storageFailure("The stored principal is invalid.");
    }
  }
  if (typeof record !== "object" || record === null) {
    throw storageFailure("The stored principal is invalid.");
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
    throw storageFailure("The stored principal is invalid.");
  }
  return candidate as Principal;
}

function loginNameOf(principal: Principal): string | null {
  const prefix = "password|";
  return principal.authSubject.startsWith(prefix)
    ? principal.authSubject.slice(prefix.length)
    : null;
}

function anonymousActor(): TenantAuditActor {
  return { id: null, kind: "anonymous", displayName: "Anonymous" };
}

function principalActor(principal: Principal): TenantAuditActor {
  return {
    id: principal.id,
    kind: principal.kind,
    displayName: principal.displayName,
  };
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === "23505"
  );
}

interface CredentialRow {
  readonly passwordHash: string;
  readonly failedAttempts: number;
  readonly lockedUntil: string | null;
}

export class IdentityStorage {
  readonly #runner: SqlRunner;

  constructor(runner: SqlRunner) {
    this.#runner = runner;
  }

  async #atomic<T>(work: (tx: SqlTransaction) => Promise<T>): Promise<T> {
    try {
      return await this.#runner.transaction(work);
    } catch (error) {
      if (error instanceof StorageError) {
        throw error;
      }
      throw translateStorageError(error);
    }
  }

  async #appendAudit(
    tx: SqlTransaction,
    input: {
      readonly tenantId: string;
      readonly action: TenantAuditAction;
      readonly actor: TenantAuditActor;
      readonly targetPrincipalId: string | null;
      readonly details: JsonObject | null;
      readonly occurredAt: string;
    },
  ): Promise<void> {
    await tx.query(
      `INSERT INTO tenant_audit_events (
         event_id, tenant_id, action, actor, target_principal_id, details, occurred_at
       ) VALUES ($1, $2, $3, $4::jsonb, $5, $6::jsonb, $7)`,
      [
        randomUUID(),
        input.tenantId,
        input.action,
        JSON.stringify(input.actor),
        input.targetPrincipalId,
        input.details === null ? null : JSON.stringify(input.details),
        input.occurredAt,
      ],
    );
  }

  async #findByLoginName(
    tx: SqlTransaction,
    tenantId: string,
    loginName: string,
  ): Promise<{ principal: Principal; disabledAt: string | null } | null> {
    const result = await tx.query(
      `SELECT data, disabled_at FROM principals
       WHERE tenant_id = $1 AND data->>'authSubject' = $2`,
      [tenantId, `password|${loginName}`],
    );
    const row = result.rows[0];
    if (row === undefined) {
      return null;
    }
    return {
      principal: parsePrincipal(row["data"]),
      disabledAt:
        typeof row["disabled_at"] === "string" ? row["disabled_at"] : null,
    };
  }

  async #findById(
    tx: SqlTransaction,
    tenantId: string,
    principalId: string,
  ): Promise<{ principal: Principal; disabledAt: string | null } | null> {
    const result = await tx.query(
      "SELECT data, disabled_at FROM principals WHERE tenant_id = $1 AND id = $2",
      [tenantId, principalId],
    );
    const row = result.rows[0];
    if (row === undefined) {
      return null;
    }
    return {
      principal: parsePrincipal(row["data"]),
      disabledAt:
        typeof row["disabled_at"] === "string" ? row["disabled_at"] : null,
    };
  }

  async #readCredential(
    tx: SqlTransaction,
    tenantId: string,
    principalId: string,
  ): Promise<CredentialRow | null> {
    const result = await tx.query(
      `SELECT password_hash, failed_attempts, locked_until
       FROM principal_credentials
       WHERE tenant_id = $1 AND principal_id = $2`,
      [tenantId, principalId],
    );
    const row = result.rows[0];
    if (row === undefined) {
      return null;
    }
    return {
      passwordHash: String(row["password_hash"]),
      failedAttempts: toSafeInteger(
        row["failed_attempts"],
        "principal_credentials.failed_attempts",
      ),
      lockedUntil:
        typeof row["locked_until"] === "string" ? row["locked_until"] : null,
    };
  }

  async #writeCredential(
    tx: SqlTransaction,
    input: {
      readonly principalId: string;
      readonly tenantId: string;
      readonly passwordHash: string;
      readonly now: string;
    },
  ): Promise<void> {
    await tx.query(
      `INSERT INTO principal_credentials (
         principal_id, tenant_id, algorithm, password_hash,
         failed_attempts, locked_until, created_at, updated_at
       ) VALUES ($1, $2, 'scrypt', $3, 0, NULL, $4, $4)
       ON CONFLICT (principal_id) DO UPDATE SET
         password_hash = EXCLUDED.password_hash,
         failed_attempts = 0,
         locked_until = NULL,
         updated_at = EXCLUDED.updated_at`,
      [input.principalId, input.tenantId, input.passwordHash, input.now],
    );
  }

  async #issueIdentitySession(
    tx: SqlTransaction,
    input: {
      readonly principal: Principal;
      readonly clientId: string;
      readonly rememberDevice: boolean;
      readonly now: Date;
      readonly session: IdentitySessionPolicy;
    },
  ): Promise<IdentitySessionResult> {
    const issued = await insertConsoleSessionRow(tx, {
      principal: input.principal,
      clientId: input.clientId,
      pairingId: null,
      rememberDevice: input.rememberDevice,
      sessionTtlSeconds: input.session.sessionTtlSeconds,
      sessionRememberTtlSeconds: input.session.rememberTtlSeconds,
      absoluteMaxSeconds: input.session.absoluteMaxSeconds,
      nowMs: input.now.getTime(),
      createdAt: input.now.toISOString(),
    });
    const projects = await listVisibleProjectsInTx(
      tx,
      input.principal.id,
      input.principal.tenantId,
    );
    return {
      sessionId: issued.sessionId,
      sessionToken: issued.sessionToken,
      expiresAt: issued.expiresAt,
      principal: {
        kind: input.principal.kind,
        displayName: input.principal.displayName,
      },
      projects,
    };
  }

  async createPrincipal(
    input: IdentityCreatePrincipalInput,
  ): Promise<IdentityPrincipalRecord> {
    const tenantId = assertId(input.tenantId, "tenantId");
    const displayName = input.displayName.trim();
    if (displayName.length === 0 || displayName.length > 80) {
      throw invalidWrite("displayName must be 1-80 characters.");
    }
    const loginName = normalizeLoginName(input.loginName);
    if (loginName === null) {
      throw invalidWrite(
        "loginName must be 3-64 characters without whitespace.",
      );
    }
    const now = assertClock(input.now);
    const principal: Principal = {
      id: `user_${randomUUID()}`,
      kind: "user",
      tenantId,
      displayName,
      authSubject: `password|${loginName}`,
      createdAt: now,
      updatedAt: now,
    };
    return this.#atomic(async (tx) => {
      try {
        await tx.query(
          `INSERT INTO principals (id, tenant_id, data, created_at, updated_at)
           VALUES ($1, $2, $3::jsonb, $4, $5)`,
          [
            principal.id,
            tenantId,
            JSON.stringify(principal),
            principal.createdAt,
            principal.updatedAt,
          ],
        );
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new StorageError(
            "PRINCIPAL_CONFLICT",
            "An account with this login name already exists.",
          );
        }
        throw error;
      }
      await this.#appendAudit(tx, {
        tenantId,
        action: "principal.created",
        actor: principalActor(input.actor),
        targetPrincipalId: principal.id,
        details: { loginName },
        occurredAt: now,
      });
      return {
        principalId: principal.id,
        kind: principal.kind,
        displayName: principal.displayName,
        loginName,
        hasCredential: false,
        disabled: false,
        createdAt: principal.createdAt,
      };
    });
  }

  async listPrincipals(input: {
    readonly tenantId: string;
    readonly limit: number;
    readonly cursor: string | null;
  }): Promise<{ principals: readonly IdentityPrincipalRecord[]; nextCursor: string | null }> {
    const tenantId = assertId(input.tenantId, "tenantId");
    assertListLimit(input.limit);
    const cursor =
      input.cursor === null ? null : decodeTimestampIdCursor(input.cursor);
    return this.#atomic(async (tx) => {
      const result = await tx.query(
        `SELECT p.id, p.data, p.disabled_at, p.created_at,
                (c.principal_id IS NOT NULL) AS has_credential
         FROM principals p
         LEFT JOIN principal_credentials c
           ON c.principal_id = p.id AND c.tenant_id = p.tenant_id
         WHERE p.tenant_id = $1
           AND (
             $2::text IS NULL
             OR p.created_at < $2
             OR (p.created_at = $2 AND p.id < $3)
           )
         ORDER BY p.created_at DESC, p.id DESC
         LIMIT $4`,
        [
          tenantId,
          cursor === null ? null : cursor.createdAt,
          cursor === null ? null : cursor.id,
          input.limit + 1,
        ],
      );
      const principals: IdentityPrincipalRecord[] = [];
      for (const row of result.rows.slice(0, input.limit)) {
        const principal = parsePrincipal(row["data"]);
        principals.push({
          principalId: principal.id,
          kind: principal.kind,
          displayName: principal.displayName,
          loginName: loginNameOf(principal),
          hasCredential: row["has_credential"] === true,
          disabled: typeof row["disabled_at"] === "string",
          createdAt: String(row["created_at"]),
        });
      }
      const hasMore = result.rows.length > input.limit;
      const last = principals[principals.length - 1];
      return {
        principals,
        nextCursor:
          hasMore && last !== undefined
            ? encodeTimestampIdCursor({
                createdAt: last.createdAt,
                id: last.principalId,
              })
            : null,
      };
    });
  }

  async setDisabled(
    input: IdentitySetDisabledInput,
  ): Promise<IdentitySetDisabledResult | null> {
    const tenantId = assertId(input.tenantId, "tenantId");
    const principalId = assertId(input.principalId, "principalId");
    const now = assertClock(input.now);
    return this.#atomic(async (tx) => {
      const found = await this.#findById(tx, tenantId, principalId);
      if (found === null) {
        return null;
      }
      await tx.query(
        "UPDATE principals SET disabled_at = $3, updated_at = $4 WHERE tenant_id = $1 AND id = $2",
        [tenantId, principalId, input.disabled ? now : null, now],
      );
      let revokedSessions = 0;
      if (input.disabled) {
        const revoked = await tx.query(
          `UPDATE console_sessions SET revoked_at = $3
           WHERE tenant_id = $1 AND principal_id = $2 AND revoked_at IS NULL
           RETURNING id`,
          [tenantId, principalId, now],
        );
        revokedSessions = revoked.rowCount ?? 0;
      } else {
        await tx.query(
          `UPDATE principal_credentials
           SET failed_attempts = 0, locked_until = NULL, updated_at = $3
           WHERE tenant_id = $1 AND principal_id = $2`,
          [tenantId, principalId, now],
        );
      }
      await this.#appendAudit(tx, {
        tenantId,
        action: input.disabled ? "principal.disabled" : "principal.enabled",
        actor: principalActor(input.actor),
        targetPrincipalId: principalId,
        details: input.disabled ? { revokedSessions } : null,
        occurredAt: now,
      });
      return {
        principalId,
        disabledAt: input.disabled ? now : null,
        revokedSessions,
      };
    });
  }

  async login(input: IdentityLoginInput): Promise<IdentityLoginResult> {
    const tenantId = assertId(input.tenantId, "tenantId");
    const loginName = normalizeLoginName(input.loginName);
    if (loginName === null) {
      return { status: "failed" };
    }
    const now = assertClock(input.now);
    return this.#atomic(async (tx) => {
      const found = await this.#findByLoginName(tx, tenantId, loginName);
      const credential =
        found === null
          ? null
          : await this.#readCredential(tx, tenantId, found.principal.id);
      // Always pay the scrypt cost, even for an unknown account.
      const verified = await verifyPasswordHash(
        input.password,
        credential?.passwordHash ?? FAKE_PASSWORD_HASH,
      );
      const actor =
        found === null ? anonymousActor() : principalActor(found.principal);
      if (found === null || credential === null) {
        await this.#appendAudit(tx, {
          tenantId,
          action: "auth.login.failed",
          actor,
          targetPrincipalId: found === null ? null : found.principal.id,
          details: { loginName },
          occurredAt: now,
        });
        return { status: "failed" };
      }
      if (credential.lockedUntil !== null && credential.lockedUntil > now) {
        await this.#appendAudit(tx, {
          tenantId,
          action: "auth.login.failed",
          actor,
          targetPrincipalId: found.principal.id,
          details: { loginName, reason: "locked" },
          occurredAt: now,
        });
        return { status: "locked" };
      }
      if (!verified) {
        const attempts = credential.failedAttempts + 1;
        const locked = attempts >= LOGIN_FAILURE_LIMIT;
        const lockedUntil = locked
          ? new Date(input.now.getTime() + LOGIN_LOCK_SECONDS * 1_000).toISOString()
          : null;
        await tx.query(
          `UPDATE principal_credentials
           SET failed_attempts = $3, locked_until = $4, updated_at = $5
           WHERE tenant_id = $1 AND principal_id = $2`,
          [tenantId, found.principal.id, attempts, lockedUntil, now],
        );
        await this.#appendAudit(tx, {
          tenantId,
          action: "auth.login.failed",
          actor,
          targetPrincipalId: found.principal.id,
          details: { loginName, failedAttempts: attempts },
          occurredAt: now,
        });
        if (locked) {
          await this.#appendAudit(tx, {
            tenantId,
            action: "auth.locked",
            actor,
            targetPrincipalId: found.principal.id,
            details: { lockedUntil },
            occurredAt: now,
          });
        }
        return { status: locked ? "locked" : "failed" };
      }
      if (found.disabledAt !== null) {
        await this.#appendAudit(tx, {
          tenantId,
          action: "auth.login.failed",
          actor,
          targetPrincipalId: found.principal.id,
          details: { loginName, reason: "disabled" },
          occurredAt: now,
        });
        return { status: "disabled" };
      }
      await tx.query(
        `UPDATE principal_credentials
         SET failed_attempts = 0, locked_until = NULL, updated_at = $3
         WHERE tenant_id = $1 AND principal_id = $2`,
        [tenantId, found.principal.id, now],
      );
      const session = await this.#issueIdentitySession(tx, {
        principal: found.principal,
        clientId: input.clientId,
        rememberDevice: input.rememberDevice,
        now: input.now,
        session: input.session,
      });
      await this.#appendAudit(tx, {
        tenantId,
        action: "auth.login.succeeded",
        actor,
        targetPrincipalId: found.principal.id,
        details: {
          clientId: input.clientId,
          rememberDevice: input.rememberDevice,
        },
        occurredAt: now,
      });
      return { status: "ok", session };
    });
  }

  async issueInvitation(
    input: IdentityIssueInvitationInput,
  ): Promise<IdentityInvitationResult | null> {
    const tenantId = assertId(input.tenantId, "tenantId");
    const principalId = assertId(input.principalId, "principalId");
    if (input.purpose !== "invite" && input.purpose !== "reset") {
      throw invalidWrite("The invitation purpose is invalid.");
    }
    if (
      !Number.isSafeInteger(input.ttlSeconds) ||
      input.ttlSeconds < 1 ||
      input.ttlSeconds > INVITATION_TTL_MAX_SECONDS
    ) {
      throw invalidWrite(
        `Invitation TTL must be between 1 and ${String(INVITATION_TTL_MAX_SECONDS)} seconds.`,
      );
    }
    const now = assertClock(input.now);
    return this.#atomic(async (tx) => {
      const found = await this.#findById(tx, tenantId, principalId);
      if (found === null) {
        return null;
      }
      const credential = await this.#readCredential(tx, tenantId, principalId);
      if (input.purpose === "invite" && credential !== null) {
        throw new StorageError(
          "INVALID_WRITE",
          "This account already has a password; issue a reset instead.",
        );
      }
      if (input.purpose === "reset" && credential === null) {
        throw new StorageError(
          "INVALID_WRITE",
          "This account has no password yet; issue an invitation instead.",
        );
      }
      const code = generateAccessCode();
      const invitationId = `inv_${randomUUID()}`;
      const expiresAt = new Date(
        input.now.getTime() + input.ttlSeconds * 1_000,
      ).toISOString();
      await tx.query(
        `INSERT INTO auth_invitations (
           id, code_hash, tenant_id, principal_id, principal_kind, principal_data,
           purpose, created_by, created_at, expires_at, consumed_at, failed_attempts
         ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, NULL, 0)`,
        [
          invitationId,
          digest(code).toString("hex"),
          tenantId,
          found.principal.id,
          found.principal.kind,
          JSON.stringify(found.principal),
          input.purpose,
          input.actor.id,
          now,
          expiresAt,
        ],
      );
      await this.#appendAudit(tx, {
        tenantId,
        action: "invitation.issued",
        actor: principalActor(input.actor),
        targetPrincipalId: principalId,
        details: { purpose: input.purpose, expiresAt },
        occurredAt: now,
      });
      return { invitationId, code, expiresAt };
    });
  }

  async exchangeInvitation(
    input: IdentityExchangeInvitationInput,
  ): Promise<IdentityExchangeInvitationResult | null> {
    const tenantId = assertId(input.tenantId, "tenantId");
    const normalized = normalizePairingCode(input.code);
    if (normalized === null) {
      return null;
    }
    const password = assertPasswordPolicy(input.password);
    const now = assertClock(input.now);
    const codeHash = digest(normalized);
    return this.#atomic(async (tx) => {
      const lookup = await tx.query(
        `SELECT id, code_hash, tenant_id, principal_id, principal_kind, principal_data,
                purpose, expires_at, consumed_at
         FROM auth_invitations WHERE code_hash = $1 AND tenant_id = $2 FOR UPDATE`,
        [codeHash.toString("hex"), tenantId],
      );
      const row = lookup.rows[0];
      if (row === undefined) {
        return null;
      }
      if (!timingSafeEqual(codeHash, Buffer.from(String(row["code_hash"]), "hex"))) {
        return null;
      }
      const invitationId = String(row["id"]);
      if (row["consumed_at"] !== null && row["consumed_at"] !== undefined) {
        return null;
      }
      if (String(row["expires_at"]) <= now) {
        await tx.query(
          "UPDATE auth_invitations SET failed_attempts = failed_attempts + 1 WHERE id = $1",
          [invitationId],
        );
        return null;
      }
      const principal = parsePrincipal(row["principal_data"]);
      const purpose = String(row["purpose"]);
      if (purpose !== "invite" && purpose !== "reset") {
        return null;
      }
      const stored = await this.#findById(tx, tenantId, principal.id);
      if (stored !== null && stored.disabledAt !== null) {
        return null;
      }
      const credential = await this.#readCredential(tx, tenantId, principal.id);
      if (purpose === "invite" && credential !== null) {
        return null;
      }
      if (purpose === "reset" && credential === null) {
        return null;
      }
      const consumed = await tx.query(
        "UPDATE auth_invitations SET consumed_at = $2 WHERE id = $1 AND consumed_at IS NULL RETURNING id",
        [invitationId, now],
      );
      if (consumed.rowCount === 0) {
        return null;
      }
      const passwordHash = await createPasswordHash(password);
      await this.#writeCredential(tx, {
        principalId: principal.id,
        tenantId,
        passwordHash,
        now,
      });
      const actor = principalActor(principal);
      await this.#appendAudit(tx, {
        tenantId,
        action: "invitation.consumed",
        actor,
        targetPrincipalId: principal.id,
        details: { purpose },
        occurredAt: now,
      });
      if (purpose === "reset") {
        await this.#appendAudit(tx, {
          tenantId,
          action: "auth.password.reset",
          actor,
          targetPrincipalId: principal.id,
          details: null,
          occurredAt: now,
        });
      }
      const session = await this.#issueIdentitySession(tx, {
        principal,
        clientId: input.clientId,
        rememberDevice: input.rememberDevice,
        now: input.now,
        session: input.session,
      });
      return {
        sessionId: session.sessionId,
        sessionToken: session.sessionToken,
        expiresAt: session.expiresAt,
        principal: session.principal,
        projects: session.projects,
      };
    });
  }

  async changePassword(
    input: IdentityChangePasswordInput,
  ): Promise<IdentityChangePasswordResult> {
    const tenantId = assertId(input.tenantId, "tenantId");
    const principalId = assertId(input.principalId, "principalId");
    const newPassword = assertPasswordPolicy(input.newPassword);
    const now = assertClock(input.now);
    return this.#atomic(async (tx) => {
      const credential = await this.#readCredential(tx, tenantId, principalId);
      if (credential === null) {
        return { changed: false, revokedSessions: 0 };
      }
      const verified = await verifyPasswordHash(
        input.currentPassword,
        credential.passwordHash,
      );
      if (!verified) {
        return { changed: false, revokedSessions: 0 };
      }
      const passwordHash = await createPasswordHash(newPassword);
      await this.#writeCredential(tx, {
        principalId,
        tenantId,
        passwordHash,
        now,
      });
      const revoked = await tx.query(
        `UPDATE console_sessions SET revoked_at = $3
         WHERE tenant_id = $1 AND principal_id = $2
           AND revoked_at IS NULL
           AND ($4::text IS NULL OR id <> $4)
         RETURNING id`,
        [tenantId, principalId, now, input.currentSessionId],
      );
      const revokedSessions = revoked.rowCount ?? 0;
      await this.#appendAudit(tx, {
        tenantId,
        action: "auth.password.changed",
        actor: principalActor(input.actor),
        targetPrincipalId: principalId,
        details: { revokedSessions },
        occurredAt: now,
      });
      return { changed: true, revokedSessions };
    });
  }

  async appendAudit(input: IdentityAppendAuditInput): Promise<void> {
    const tenantId = assertId(input.tenantId, "tenantId");
    if (!(TENANT_AUDIT_ACTIONS as readonly string[]).includes(input.action)) {
      throw invalidWrite("The tenant audit action is invalid.");
    }
    const occurredAt = assertClock(input.now);
    await this.#atomic((tx) =>
      this.#appendAudit(tx, {
        tenantId,
        action: input.action,
        actor: input.actor,
        targetPrincipalId: input.targetPrincipalId,
        details: input.details,
        occurredAt,
      }),
    );
  }

  async listAuditEvents(
    input: IdentityAuditListInput,
  ): Promise<IdentityAuditListResult> {
    const tenantId = assertId(input.tenantId, "tenantId");
    if (
      input.action !== null &&
      !(TENANT_AUDIT_ACTIONS as readonly string[]).includes(input.action)
    ) {
      throw invalidRead("action must be a known tenant audit action.", "action");
    }
    assertListLimit(input.limit);
    const cursor =
      input.cursor === null ? null : decodeSequenceCursor(input.cursor);
    return this.#atomic(async (tx) => {
      const result = await tx.query(
        `SELECT sequence, event_id, action, actor, target_principal_id, details, occurred_at
         FROM tenant_audit_events
         WHERE tenant_id = $1
           AND ($2::text IS NULL OR action = $2)
           AND ($3::bigint IS NULL OR sequence < $3)
         ORDER BY sequence DESC
         LIMIT $4`,
        [
          tenantId,
          input.action,
          cursor === null ? null : cursor.sequence,
          input.limit + 1,
        ],
      );
      const events: TenantAuditRecord[] = [];
      let lastSequence: number | null = null;
      for (const row of result.rows.slice(0, input.limit)) {
        const action = String(row["action"]);
        if (!(TENANT_AUDIT_ACTIONS as readonly string[]).includes(action)) {
          throw storageFailure("The stored tenant audit action is invalid.");
        }
        const actor = parseJsonObjectColumn(row["actor"], "tenant audit actor");
        const actorKind = actor["kind"];
        const actorDisplayName = actor["displayName"];
        if (
          typeof actorKind !== "string" ||
          typeof actorDisplayName !== "string"
        ) {
          throw storageFailure("The stored tenant audit actor is invalid.");
        }
        events.push({
          eventId: String(row["event_id"]),
          action: action as TenantAuditAction,
          actor: {
            id: typeof actor["id"] === "string" ? actor["id"] : null,
            kind: actorKind as TenantAuditActorKind,
            displayName: actorDisplayName,
          },
          targetPrincipalId:
            typeof row["target_principal_id"] === "string"
              ? row["target_principal_id"]
              : null,
          details:
            row["details"] === null || row["details"] === undefined
              ? null
              : parseJsonObjectColumn(row["details"], "tenant audit details"),
          occurredAt: String(row["occurred_at"]),
        });
        lastSequence = toSafeInteger(row["sequence"], "tenant_audit_events.sequence");
      }
      const hasMore = result.rows.length > input.limit;
      return {
        events,
        nextCursor:
          hasMore && lastSequence !== null
            ? encodeSequenceCursor({ sequence: lastSequence })
            : null,
      };
    });
  }
}
