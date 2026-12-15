/**
 * User-level remote credentials (agent credentials). A `uat-` credential authenticates a
 * human `user` principal; interactive clients then declare an agent identity
 * per request. A user may hold several active credentials so each device or
 * client can be revoked independently. Only the sha256 digest is stored and
 * the plaintext appears exactly once in the issue/rotate response.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Principal } from "@pm-platform/core";
import {
  authorizationDenied,
  findPrincipal,
  translateStorageError,
} from "./postgres-storage.js";
import { StorageError, invalidWrite } from "./errors.js";
import type { SqlRunner, SqlTransaction } from "./sql.js";
import { appendTenantAudit } from "./tenant-audit.js";
import { assertId, assertText, toSafeInteger } from "./validation.js";

export const USER_CREDENTIAL_TOKEN_PATTERN =
  /^(uat-[A-Za-z0-9-]{1,64})_([A-Za-z0-9_-]{32,128})$/u;

export const USER_CREDENTIAL_DEFAULT_TTL_SECONDS = 90 * 24 * 60 * 60;
export const USER_CREDENTIAL_MAX_TTL_SECONDS = 366 * 24 * 60 * 60;
export const USER_CREDENTIAL_MAX_ACTIVE = 20;
export const USER_CREDENTIAL_LABEL_MAX_LENGTH = 64;

export type UserCredentialState = "unused" | "active" | "revoked" | "expired";

export interface UserCredentialSummary {
  readonly credentialId: string;
  readonly label: string;
  readonly state: UserCredentialState;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
  readonly lastUsedAt: string | null;
}

export interface UserCredentialAuthentication {
  readonly actor: Principal;
  readonly credentialId: string;
  readonly expiresAt: string;
  readonly clientId: string;
}

export interface IssueUserCredentialInput {
  readonly tenantId: string;
  readonly actor: Principal;
  readonly label: string;
  readonly ttlSeconds: number;
  readonly now: Date;
}

export interface RotateUserCredentialInput {
  readonly tenantId: string;
  readonly actor: Principal;
  readonly credentialId: string;
  readonly label?: string;
  readonly ttlSeconds: number;
  readonly now: Date;
}

export interface RevokeUserCredentialInput {
  readonly tenantId: string;
  readonly actor: Principal;
  readonly credentialId: string;
  readonly now: Date;
  /**
   * Set by the tenant-admin adapter after it has authorized the caller; the
   * self-service path must leave it unset.
   */
  readonly allowAnyOwner?: boolean;
}

export interface ListUserCredentialsInput {
  readonly tenantId: string;
  readonly actor: Principal;
  readonly now: Date;
}

export interface UserCredentialIssueResult {
  readonly credentialId: string;
  readonly label: string;
  readonly token: string;
  readonly expiresAt: string;
  readonly rotated: boolean;
}

interface UserCredentialRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly principal_id: string;
  readonly label: string;
  readonly token_hash: string;
  readonly status: string;
  readonly created_at: string;
  readonly expires_at: string;
  readonly revoked_at: string | null;
  readonly last_used_at: string | null;
}

function assertClock(now: Date): string {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw invalidWrite("now must be a valid Date.");
  }
  return now.toISOString();
}

function digestToken(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

function assertUserActor(actor: Principal, tenantId: string): void {
  if (actor.kind !== "user" || actor.tenantId !== tenantId) {
    throw authorizationDenied();
  }
}

function parseTtl(ttlSeconds: number): number {
  if (
    !Number.isInteger(ttlSeconds) ||
    ttlSeconds <= 0 ||
    ttlSeconds > USER_CREDENTIAL_MAX_TTL_SECONDS
  ) {
    throw invalidWrite("ttlSeconds is out of range.", "ttlSeconds");
  }
  return ttlSeconds;
}

function credentialState(
  row: UserCredentialRow,
  nowIso: string,
): UserCredentialState {
  if (row.status === "revoked" || row.revoked_at !== null) {
    return "revoked";
  }
  if (row.expires_at <= nowIso) {
    return "expired";
  }
  return row.last_used_at === null ? "unused" : "active";
}

function parseCredentialRow(
  row: UserCredentialRow,
  nowIso: string,
): UserCredentialSummary {
  return {
    credentialId: row.id,
    label: row.label,
    state: credentialState(row, nowIso),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    lastUsedAt: row.last_used_at,
  };
}

function parseRow(row: Record<string, unknown>): UserCredentialRow {
  return {
    id: String(row["id"]),
    tenant_id: String(row["tenant_id"]),
    principal_id: String(row["principal_id"]),
    label: String(row["label"]),
    token_hash: String(row["token_hash"]),
    status: String(row["status"]),
    created_at: String(row["created_at"]),
    expires_at: String(row["expires_at"]),
    revoked_at:
      typeof row["revoked_at"] === "string" ? row["revoked_at"] : null,
    last_used_at:
      typeof row["last_used_at"] === "string" ? row["last_used_at"] : null,
  };
}

/**
 * Shared issuance body for `issue` and `issueInTransaction`. Validation runs
 * before the caller's transaction reaches this point only for `issue`; the
 * embedded variant revalidates inside the enclosing transaction.
 */
async function issueWithinTransaction(
  tx: SqlTransaction,
  input: IssueUserCredentialInput,
): Promise<UserCredentialIssueResult> {
  const tenantId = assertId(input.tenantId, "tenantId");
  assertUserActor(input.actor, tenantId);
  const label = assertText(
    input.label,
    "label",
    USER_CREDENTIAL_LABEL_MAX_LENGTH,
  );
  const ttlSeconds = parseTtl(input.ttlSeconds);
  const occurredAt = assertClock(input.now);
  const expiresAt = new Date(
    input.now.getTime() + ttlSeconds * 1000,
  ).toISOString();
  const active = await tx.query(
    `SELECT COUNT(*) AS count FROM user_credentials
     WHERE principal_id = $1 AND status = 'active' AND expires_at > $2`,
    [input.actor.id, occurredAt],
  );
  if (
    toSafeInteger(active.rows[0]?.["count"] ?? 0, "count") >=
    USER_CREDENTIAL_MAX_ACTIVE
  ) {
    throw invalidWrite(
      "The user already has the maximum number of active credentials.",
      "label",
    );
  }
  const credentialId = `uat-${randomUUID()}`;
  const secret = randomBytes(32).toString("base64url");
  const token = `${credentialId}_${secret}`;
  await tx.query(
    `INSERT INTO user_credentials (
       id, tenant_id, principal_id, label, token_hash, status, created_at, expires_at, revoked_at, last_used_at
     ) VALUES ($1, $2, $3, $4, $5, 'active', $6, $7, NULL, NULL)`,
    [
      credentialId,
      tenantId,
      input.actor.id,
      label,
      digestToken(token).toString("hex"),
      occurredAt,
      expiresAt,
    ],
  );
  await appendTenantAudit(tx, {
    tenantId,
    action: "user.credential.issued",
    actor: input.actor,
    targetPrincipalId: input.actor.id,
    details: { operation: "user.credential.issue", credentialId, label, expiresAt },
    occurredAt,
  });
  return { credentialId, label, token, expiresAt, rotated: false };
}

export class UserCredentialStorage {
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

  async issue(
    input: IssueUserCredentialInput,
  ): Promise<UserCredentialIssueResult> {
    // Validate the whole request before a transaction is opened.
    assertUserActor(input.actor, assertId(input.tenantId, "tenantId"));
    assertText(input.label, "label", USER_CREDENTIAL_LABEL_MAX_LENGTH);
    parseTtl(input.ttlSeconds);
    assertClock(input.now);
    return this.#atomic((tx) => issueWithinTransaction(tx, input));
  }

  /**
   * Issues a credential inside an existing transaction owned by another
   * access-layer write (local access token exchange). The caller has already
   * authenticated the user and committed to the surrounding transaction; the
   * same active-credential cap and tenant audit apply unchanged.
   */
  async issueInTransaction(
    tx: SqlTransaction,
    input: IssueUserCredentialInput,
  ): Promise<UserCredentialIssueResult> {
    try {
      return await issueWithinTransaction(tx, input);
    } catch (error) {
      if (error instanceof StorageError) {
        throw error;
      }
      throw translateStorageError(error);
    }
  }

  async rotate(
    input: RotateUserCredentialInput,
  ): Promise<UserCredentialIssueResult> {
    const tenantId = assertId(input.tenantId, "tenantId");
    assertUserActor(input.actor, tenantId);
    const credentialId = assertId(input.credentialId, "credentialId");
    if (input.label !== undefined) {
      assertText(input.label, "label", USER_CREDENTIAL_LABEL_MAX_LENGTH);
    }
    const ttlSeconds = parseTtl(input.ttlSeconds);
    const occurredAt = assertClock(input.now);
    const expiresAt = new Date(
      input.now.getTime() + ttlSeconds * 1000,
    ).toISOString();

    return this.#atomic(async (tx) => {
      const revoked = await tx.query(
        `UPDATE user_credentials SET status = 'revoked', revoked_at = $3
         WHERE id = $1 AND principal_id = $2 AND status = 'active'
         RETURNING label`,
        [credentialId, input.actor.id, occurredAt],
      );
      const row = revoked.rows[0];
      if (row === undefined) {
        throw new StorageError(
          "ENTITY_NOT_FOUND",
          "The active user credential does not exist.",
        );
      }
      const label =
        input.label === undefined
          ? String(row["label"])
          : assertText(input.label, "label", USER_CREDENTIAL_LABEL_MAX_LENGTH);
      const newCredentialId = `uat-${randomUUID()}`;
      const secret = randomBytes(32).toString("base64url");
      const token = `${newCredentialId}_${secret}`;
      await tx.query(
        `INSERT INTO user_credentials (
           id, tenant_id, principal_id, label, token_hash, status, created_at, expires_at, revoked_at, last_used_at
         ) VALUES ($1, $2, $3, $4, $5, 'active', $6, $7, NULL, NULL)`,
        [
          newCredentialId,
          tenantId,
          input.actor.id,
          label,
          digestToken(token).toString("hex"),
          occurredAt,
          expiresAt,
        ],
      );
      await appendTenantAudit(tx, {
        tenantId,
        action: "user.credential.rotated",
        actor: input.actor,
        targetPrincipalId: input.actor.id,
        details: {
          operation: "user.credential.rotate",
          previousCredentialId: credentialId,
          credentialId: newCredentialId,
          label,
          expiresAt,
        },
        occurredAt,
      });
      return {
        credentialId: newCredentialId,
        label,
        token,
        expiresAt,
        rotated: true,
      };
    });
  }

  async revoke(
    input: RevokeUserCredentialInput,
  ): Promise<{ readonly credentialId: string; readonly revokedAt: string }> {
    const tenantId = assertId(input.tenantId, "tenantId");
    assertUserActor(input.actor, tenantId);
    const credentialId = assertId(input.credentialId, "credentialId");
    const occurredAt = assertClock(input.now);

    return this.#atomic(async (tx) => {
      const updated =
        input.allowAnyOwner === true
          ? await tx.query(
              `UPDATE user_credentials SET status = 'revoked', revoked_at = $3
               WHERE id = $1 AND tenant_id = $2 AND status = 'active'`,
              [credentialId, tenantId, occurredAt],
            )
          : await tx.query(
              `UPDATE user_credentials SET status = 'revoked', revoked_at = $3
               WHERE id = $1 AND principal_id = $2 AND status = 'active'`,
              [credentialId, input.actor.id, occurredAt],
            );
      if ((updated.rowCount ?? 0) === 0) {
        throw new StorageError(
          "ENTITY_NOT_FOUND",
          "The active user credential does not exist.",
        );
      }
      await appendTenantAudit(tx, {
        tenantId,
        action: "user.credential.revoked",
        actor: input.actor,
        targetPrincipalId: input.actor.id,
        details: { operation: "user.credential.revoke", credentialId },
        occurredAt,
      });
      return { credentialId, revokedAt: occurredAt };
    });
  }

  async list(
    input: ListUserCredentialsInput,
  ): Promise<readonly UserCredentialSummary[]> {
    const tenantId = assertId(input.tenantId, "tenantId");
    assertUserActor(input.actor, tenantId);
    const nowIso = assertClock(input.now);

    return this.#atomic(async (tx) => {
      const rows = await tx.query(
        `SELECT id, tenant_id, principal_id, label, token_hash, status, created_at, expires_at, revoked_at, last_used_at
         FROM user_credentials WHERE principal_id = $1
         ORDER BY created_at DESC, id DESC`,
        [input.actor.id],
      );
      return rows.rows.map((row) => parseCredentialRow(parseRow(row), nowIso));
    });
  }

  async authenticate(
    rawToken: string,
    now = new Date(),
  ): Promise<UserCredentialAuthentication | null> {
    const match = USER_CREDENTIAL_TOKEN_PATTERN.exec(rawToken);
    if (match === null) {
      return null;
    }
    const credentialId = match[1]!;
    const nowIso = now.toISOString();
    return this.#atomic(async (tx) => {
      const result = await tx.query(
        `SELECT id, tenant_id, principal_id, label, token_hash, status, created_at, expires_at, revoked_at, last_used_at
         FROM user_credentials WHERE id = $1`,
        [credentialId],
      );
      const row = result.rows[0];
      if (row === undefined || row["status"] !== "active") {
        return null;
      }
      if (
        !timingSafeEqual(
          digestToken(rawToken),
          Buffer.from(String(row["token_hash"]), "hex"),
        )
      ) {
        return null;
      }
      const expiresAt = String(row["expires_at"]);
      if (expiresAt <= nowIso) {
        return null;
      }
      const tenantId = String(row["tenant_id"]);
      const disabled = await tx.query(
        `SELECT disabled_at FROM principals WHERE id = $1 AND tenant_id = $2`,
        [String(row["principal_id"]), tenantId],
      );
      const disabledRow = disabled.rows[0];
      if (
        disabledRow === undefined ||
        typeof disabledRow["disabled_at"] === "string"
      ) {
        return null;
      }
      const actor = await findPrincipal(tx, String(row["principal_id"]));
      if (actor === null || actor.kind !== "user" || actor.tenantId !== tenantId) {
        return null;
      }
      await tx.query(
        "UPDATE user_credentials SET last_used_at = $2 WHERE id = $1",
        [credentialId, nowIso],
      );
      return {
        actor,
        credentialId,
        expiresAt,
        clientId: `user-credential:${credentialId}`,
      };
    });
  }
}
