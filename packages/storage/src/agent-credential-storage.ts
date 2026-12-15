/**
 * User-owned agent identities and long-lived agent credentials.
 *
 * An agent principal belongs to exactly one user (`ownerPrincipalId`) and may
 * hold one active credential at a time. Credentials are `agt-<uuid>_<secret>`
 * strings; only their sha256 digest is stored, and the plaintext is returned
 * exactly once from `issue`. Every issue/rotate/revoke appends a tenant-level
 * audit event. Authentication derives the actor from the credential and the
 * represented user from the ownership link; callers never supply identity.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { DomainError, createPrincipal } from "@pm-platform/core";
import type {
  Principal,
  PrincipalReference,
} from "@pm-platform/core";
import {
  authorizationDenied,
  findPrincipal,
  translateStorageError,
} from "./postgres-storage.js";
import {
  StorageError,
  invalidWrite,
} from "./errors.js";
import type { SqlRunner, SqlTransaction } from "./sql.js";
import { appendTenantAudit } from "./tenant-audit.js";
import { assertId, assertText } from "./validation.js";

export const AGENT_CREDENTIAL_TOKEN_PATTERN =
  /^(agt-[A-Za-z0-9-]{1,64})_([A-Za-z0-9_-]{32,128})$/u;

export const AGENT_CREDENTIAL_DEFAULT_TTL_SECONDS = 90 * 24 * 60 * 60;
export const AGENT_CREDENTIAL_MAX_TTL_SECONDS = 366 * 24 * 60 * 60;

export type AgentCredentialState = "unused" | "active" | "revoked" | "expired";

export interface AgentCredentialSummary {
  readonly credentialId: string;
  readonly state: AgentCredentialState;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
  readonly lastUsedAt: string | null;
}

export interface AgentSummary {
  readonly agentId: string;
  readonly displayName: string;
  readonly ownerPrincipalId: string;
  readonly ownerDisplayName: string | null;
  readonly createdAt: string;
  readonly frozenAt: string | null;
  readonly credentials: readonly AgentCredentialSummary[];
}

export interface CreateAgentInput {
  readonly tenantId: string;
  readonly actor: Principal;
  readonly displayName: string;
  readonly now: Date;
}

export interface IssueAgentCredentialInput {
  readonly tenantId: string;
  readonly actor: Principal;
  readonly agentId: string;
  readonly now: Date;
  readonly ttlSeconds: number;
}

export interface AgentCredentialIssueResult {
  readonly agentId: string;
  readonly credentialId: string;
  readonly token: string;
  readonly expiresAt: string;
  readonly rotated: boolean;
}

export interface AgentCredentialAuthentication {
  readonly actor: Principal;
  readonly onBehalfOf: PrincipalReference;
  readonly credentialId: string;
  readonly expiresAt: string;
  readonly clientId: string;
}

export interface RevokeAgentCredentialInput {
  readonly tenantId: string;
  readonly actor: Principal;
  readonly agentId: string;
  readonly credentialId: string;
  readonly now: Date;
  /**
   * Set by the tenant-admin adapter after it has authorized the caller; the
   * self-service path must leave it unset and stays owner-only.
   */
  readonly allowAnyOwner?: boolean;
}

export interface ListAgentsInput {
  readonly tenantId: string;
  readonly actor: Principal;
  readonly now: Date;
}

export interface ListTenantAgentsInput {
  readonly tenantId: string;
  readonly actor: Principal;
  readonly now: Date;
}

export interface RecordAuthorizationDeniedInput {
  readonly tenantId: string;
  readonly actor: Principal;
  readonly onBehalfOf: PrincipalReference | null;
  readonly projectId: string | null;
  readonly requestedAction: string | null;
  readonly now: Date;
}

interface CredentialRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly principal_id: string;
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

function assertOwnerActor(actor: Principal, tenantId: string): void {
  if (actor.kind !== "user" || actor.tenantId !== tenantId) {
    throw authorizationDenied();
  }
}

function credentialState(
  row: CredentialRow,
  nowIso: string,
): AgentCredentialState {
  if (row.status === "revoked" || row.revoked_at !== null) {
    return "revoked";
  }
  if (row.expires_at <= nowIso) {
    return "expired";
  }
  return row.last_used_at === null ? "unused" : "active";
}

function parseCredentialRow(row: CredentialRow, nowIso: string): AgentCredentialSummary {
  return {
    credentialId: row.id,
    state: credentialState(row, nowIso),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    lastUsedAt: row.last_used_at,
  };
}

export class AgentCredentialStorage {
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

  async createAgent(input: CreateAgentInput): Promise<AgentSummary> {
    const tenantId = assertId(input.tenantId, "tenantId");
    assertOwnerActor(input.actor, tenantId);
    const displayName = assertText(input.displayName, "displayName");
    const createdAt = assertClock(input.now);

    return this.#atomic(async (tx) => {
      const agentId = `agent-${randomUUID()}`;
      const agent = createPrincipal({
        id: agentId,
        kind: "agent",
        tenantId,
        displayName,
        authSubject: `agent|${agentId}`,
        ownerPrincipalId: input.actor.id,
        createdAt,
      });
      await tx.query(
        `INSERT INTO principals (id, tenant_id, data, owner_principal_id, created_at, updated_at)
         VALUES ($1, $2, $3::jsonb, $4, $5, $6)`,
        [
          agent.id,
          agent.tenantId,
          JSON.stringify(agent),
          input.actor.id,
          createdAt,
          createdAt,
        ],
      );
      await appendTenantAudit(tx, {
        tenantId,
        action: "agent.created",
        actor: input.actor,
        targetPrincipalId: agent.id,
        details: { operation: "agent.created" },
        occurredAt: createdAt,
      });
      return {
        agentId: agent.id,
        displayName: agent.displayName,
        ownerPrincipalId: input.actor.id,
        ownerDisplayName: input.actor.displayName,
        createdAt,
        frozenAt: null,
        credentials: [],
      };
    });
  }

  async listAgents(input: ListAgentsInput): Promise<readonly AgentSummary[]> {
    const tenantId = assertId(input.tenantId, "tenantId");
    assertOwnerActor(input.actor, tenantId);
    const nowIso = assertClock(input.now);

    return this.#atomic(async (tx) => {
      const agents = await tx.query(
        `SELECT id, data, created_at FROM principals
         WHERE tenant_id = $1 AND owner_principal_id = $2
         ORDER BY created_at ASC, id ASC`,
        [tenantId, input.actor.id],
      );
      const summaries: AgentSummary[] = [];
      for (const row of agents.rows) {
        summaries.push(
          await this.#summarizeAgent(
            tx,
            row,
            nowIso,
            input.actor.id,
            input.actor.displayName,
          ),
        );
      }
      return summaries;
    });
  }

  /**
   * Lists every user-owned agent in the tenant for the tenant-admin caller.
   * The adapter must authorize the actor before calling this method; ownership
   * is deliberately not filtered here.
   */
  async listTenantAgents(
    input: ListTenantAgentsInput,
  ): Promise<readonly AgentSummary[]> {
    const tenantId = assertId(input.tenantId, "tenantId");
    assertOwnerActor(input.actor, tenantId);
    const nowIso = assertClock(input.now);

    return this.#atomic(async (tx) => {
      const agents = await tx.query(
        `SELECT p.id, p.data, p.created_at, p.owner_principal_id, o.data AS owner_data
         FROM principals p
         LEFT JOIN principals o ON o.id = p.owner_principal_id
         WHERE p.tenant_id = $1 AND p.owner_principal_id IS NOT NULL
         ORDER BY p.created_at ASC, p.id ASC`,
        [tenantId],
      );
      const summaries: AgentSummary[] = [];
      for (const row of agents.rows) {
        const ownerData =
          row["owner_data"] !== null && typeof row["owner_data"] === "object"
            ? (row["owner_data"] as Record<string, unknown>)
            : null;
        const ownerDisplayName =
          ownerData !== null && typeof ownerData["displayName"] === "string"
            ? ownerData["displayName"]
            : null;
        summaries.push(
          await this.#summarizeAgent(
            tx,
            row,
            nowIso,
            String(row["owner_principal_id"]),
            ownerDisplayName,
          ),
        );
      }
      return summaries;
    });
  }

  async #summarizeAgent(
    tx: SqlTransaction,
    row: Record<string, unknown>,
    nowIso: string,
    ownerPrincipalId: string,
    ownerDisplayName: string | null,
  ): Promise<AgentSummary> {
    const agentId = String(row["id"]);
    const data =
      row["data"] !== null && typeof row["data"] === "object"
        ? (row["data"] as Record<string, unknown>)
        : null;
    const displayName =
      data !== null && typeof data["displayName"] === "string"
        ? data["displayName"]
        : agentId;
    const frozenAt =
      data !== null && typeof data["frozenAt"] === "string"
        ? data["frozenAt"]
        : null;
    const credentials = await this.#listCredentialRows(tx, agentId);
    return {
      agentId,
      displayName,
      ownerPrincipalId,
      ownerDisplayName,
      createdAt: String(row["created_at"]),
      frozenAt,
      credentials: credentials.map((credential) =>
        parseCredentialRow(credential, nowIso),
      ),
    };
  }

  async issue(
    input: IssueAgentCredentialInput,
  ): Promise<AgentCredentialIssueResult> {
    const tenantId = assertId(input.tenantId, "tenantId");
    assertOwnerActor(input.actor, tenantId);
    const agentId = assertId(input.agentId, "agentId");
    const occurredAt = assertClock(input.now);
    if (
      !Number.isInteger(input.ttlSeconds) ||
      input.ttlSeconds <= 0 ||
      input.ttlSeconds > AGENT_CREDENTIAL_MAX_TTL_SECONDS
    ) {
      throw invalidWrite("ttlSeconds is out of range.", "ttlSeconds");
    }
    const expiresAt = new Date(
      input.now.getTime() + input.ttlSeconds * 1000,
    ).toISOString();
    const credentialId = `agt-${randomUUID()}`;
    const secret = randomBytes(32).toString("base64url");
    const token = `${credentialId}_${secret}`;

    return this.#atomic(async (tx) => {
      const agent = await findPrincipal(tx, agentId);
      if (
        agent === null ||
        agent.kind !== "agent" ||
        agent.tenantId !== tenantId ||
        agent.ownerPrincipalId === undefined ||
        agent.ownerPrincipalId === null ||
        agent.ownerPrincipalId !== input.actor.id
      ) {
        throw authorizationDenied();
      }
      const revoked = await tx.query(
        `UPDATE agent_credentials SET status = 'revoked', revoked_at = $2
         WHERE principal_id = $1 AND status = 'active'`,
        [agentId, occurredAt],
      );
      const rotated = (revoked.rowCount ?? 0) > 0;
      await tx.query(
        `INSERT INTO agent_credentials (
           id, tenant_id, principal_id, token_hash, status, created_at, expires_at, revoked_at, last_used_at
         ) VALUES ($1, $2, $3, $4, 'active', $5, $6, NULL, NULL)`,
        [
          credentialId,
          tenantId,
          agentId,
          digestToken(token).toString("hex"),
          occurredAt,
          expiresAt,
        ],
      );
      await appendTenantAudit(tx, {
        tenantId,
        action: rotated ? "agent.credential.rotated" : "agent.credential.issued",
        actor: input.actor,
        targetPrincipalId: agentId,
        details: { operation: "agent.credential.issue", credentialId, expiresAt, rotated },
        occurredAt,
      });
      return { agentId, credentialId, token, expiresAt, rotated };
    });
  }

  async authenticate(
    rawToken: string,
    now = new Date(),
  ): Promise<AgentCredentialAuthentication | null> {
    const match = AGENT_CREDENTIAL_TOKEN_PATTERN.exec(rawToken);
    if (match === null) {
      return null;
    }
    const credentialId = match[1]!;
    const nowIso = now.toISOString();
    return this.#atomic(async (tx) => {
      const result = await tx.query(
        `SELECT id, tenant_id, principal_id, token_hash, status, created_at, expires_at, revoked_at, last_used_at
         FROM agent_credentials WHERE id = $1`,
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
      const agent = await findPrincipal(tx, String(row["principal_id"]));
      if (
        agent === null ||
        agent.kind !== "agent" ||
        agent.tenantId !== tenantId ||
        agent.ownerPrincipalId === undefined ||
        agent.ownerPrincipalId === null
      ) {
        return null;
      }
      const owner = await findPrincipal(tx, agent.ownerPrincipalId);
      if (
        owner === null ||
        owner.kind !== "user" ||
        owner.tenantId !== tenantId
      ) {
        return null;
      }
      await tx.query(
        "UPDATE agent_credentials SET last_used_at = $2 WHERE id = $1",
        [credentialId, nowIso],
      );
      return {
        actor: agent,
        onBehalfOf: {
          id: owner.id,
          kind: "user",
          tenantId: owner.tenantId,
        },
        credentialId,
        expiresAt,
        clientId: `agent-credential:${credentialId}`,
      };
    });
  }

  async revoke(
    input: RevokeAgentCredentialInput,
  ): Promise<{ readonly credentialId: string; readonly revokedAt: string }> {
    const tenantId = assertId(input.tenantId, "tenantId");
    assertOwnerActor(input.actor, tenantId);
    const agentId = assertId(input.agentId, "agentId");
    const credentialId = assertId(input.credentialId, "credentialId");
    const occurredAt = assertClock(input.now);

    return this.#atomic(async (tx) => {
      const agent = await findPrincipal(tx, agentId);
      if (
        agent === null ||
        agent.kind !== "agent" ||
        agent.tenantId !== tenantId
      ) {
        throw authorizationDenied();
      }
      if (input.allowAnyOwner !== true && agent.ownerPrincipalId !== input.actor.id) {
        throw authorizationDenied();
      }
      const updated = await tx.query(
        `UPDATE agent_credentials SET status = 'revoked', revoked_at = $3
         WHERE id = $1 AND principal_id = $2 AND status = 'active'`,
        [credentialId, agentId, occurredAt],
      );
      if ((updated.rowCount ?? 0) === 0) {
        throw new StorageError(
          "ENTITY_NOT_FOUND",
          "The active agent credential does not exist.",
        );
      }
      await appendTenantAudit(tx, {
        tenantId,
        action: "agent.credential.revoked",
        actor: input.actor,
        targetPrincipalId: agentId,
        details: { operation: "agent.credential.revoke", credentialId },
        occurredAt,
      });
      return { credentialId, revokedAt: occurredAt };
    });
  }

  /**
   * Records a project-scoped authorization denial for an agent credential at
   * the tenant level, because `audit_events.project_id` cannot hold a denial
   * for a missing project or a project-less action.
   */
  async recordAuthorizationDenied(
    input: RecordAuthorizationDeniedInput,
  ): Promise<void> {
    const tenantId = assertId(input.tenantId, "tenantId");
    if (input.actor.kind !== "agent" || input.actor.tenantId !== tenantId) {
      return;
    }
    const occurredAt = assertClock(input.now);
    await this.#atomic(async (tx) => {
      await appendTenantAudit(tx, {
        tenantId,
        action: "agent.authorization.denied",
        actor: input.actor,
        targetPrincipalId: input.actor.id,
        details: {
          operation: "agent.authorization.denied",
          projectId: input.projectId,
          requestedAction: input.requestedAction,
          onBehalfOfId: input.onBehalfOf?.id ?? null,
        },
        occurredAt,
      });
    });
  }

  async #listCredentialRows(
    tx: SqlTransaction,
    agentId: string,
  ): Promise<readonly CredentialRow[]> {
    const result = await tx.query(
      `SELECT id, tenant_id, principal_id, token_hash, status, created_at, expires_at, revoked_at, last_used_at
       FROM agent_credentials WHERE principal_id = $1
       ORDER BY created_at DESC, id DESC`,
      [agentId],
    );
    return result.rows.map((row) => ({
      id: String(row["id"]),
      tenant_id: String(row["tenant_id"]),
      principal_id: String(row["principal_id"]),
      token_hash: String(row["token_hash"]),
      status: String(row["status"]),
      created_at: String(row["created_at"]),
      expires_at: String(row["expires_at"]),
      revoked_at:
        typeof row["revoked_at"] === "string" ? row["revoked_at"] : null,
      last_used_at:
        typeof row["last_used_at"] === "string" ? row["last_used_at"] : null,
    }));
  }
}
