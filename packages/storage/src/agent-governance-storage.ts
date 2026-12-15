/**
 * Agent lifecycle governance (agent credentials): tenant-level registration review
 * policy, client-initiated agent applications, and immediate freeze/unfreeze.
 *
 * Freeze writes the canonical `data.frozenAt` field plus the `frozen_at`
 * column so core authorization (which reads principal snapshots) and tenant
 * listings agree. The storage does not decide who is a tenant administrator;
 * adapters authorize admin-only operations before calling in.
 */
import { randomUUID } from "node:crypto";
import { changePrincipalFrozenState, createPrincipal } from "@pm-platform/core";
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
import type { AgentSummary } from "./agent-credential-storage.js";

export const AGENT_MAX_PER_USER = 50;
export const AGENT_APPLICATION_MAX_PENDING_PER_USER = 20;
export const AGENT_APPLICATION_DISPLAY_NAME_MAX_LENGTH = 120;

export type AgentRegistrationPolicy = "auto" | "review";
export type AgentApplicationStatus = "pending" | "approved" | "rejected";

export interface AgentApplicationSummary {
  readonly applicationId: string;
  readonly tenantId: string;
  readonly applicantPrincipalId: string;
  readonly applicantDisplayName: string | null;
  readonly displayName: string;
  readonly status: AgentApplicationStatus;
  readonly agentId: string | null;
  readonly createdAt: string;
  readonly decidedAt: string | null;
  readonly decidedBy: string | null;
}

export interface AgentCreationRequestInput {
  readonly tenantId: string;
  readonly actor: Principal;
  readonly displayName: string;
  readonly now: Date;
}

export type AgentCreationRequestResult =
  | { readonly kind: "agent"; readonly agent: AgentSummary }
  | { readonly kind: "application"; readonly application: AgentApplicationSummary };

export interface ListAgentApplicationsInput {
  readonly tenantId: string;
  readonly actor: Principal;
  readonly scope: "self" | "tenant";
  readonly now: Date;
}

export interface DecideAgentApplicationInput {
  readonly tenantId: string;
  readonly actor: Principal;
  readonly applicationId: string;
  readonly decision: "approve" | "reject";
  readonly now: Date;
}

export interface DecideAgentApplicationResult {
  readonly application: AgentApplicationSummary;
  readonly agent: AgentSummary | null;
}

export interface SetAgentFrozenInput {
  readonly tenantId: string;
  readonly actor: Principal;
  readonly agentId: string;
  readonly frozen: boolean;
  readonly now: Date;
  /**
   * Set by the tenant-admin adapter after it has authorized the caller; the
   * owner self-service path must leave it unset.
   */
  readonly allowAnyOwner?: boolean;
}

export interface SetAgentFrozenResult {
  readonly agentId: string;
  readonly frozenAt: string | null;
}

export interface ResolveAgentForUserInput {
  readonly tenantId: string;
  readonly user: Principal;
  readonly agentId: string;
}

export interface RecordAgentDeclarationDeniedInput {
  readonly tenantId: string;
  readonly userActor: Principal;
  readonly credentialId: string;
  readonly agentId: string | null;
  readonly reason: string;
  readonly now: Date;
}

export interface GetAgentRegistrationPolicyInput {
  readonly tenantId: string;
}

export interface SetAgentRegistrationPolicyInput {
  readonly tenantId: string;
  readonly actor: Principal;
  readonly policy: AgentRegistrationPolicy;
  readonly now: Date;
}

function assertClock(now: Date): string {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw invalidWrite("now must be a valid Date.");
  }
  return now.toISOString();
}

function assertUserActor(actor: Principal, tenantId: string): void {
  if (actor.kind !== "user" || actor.tenantId !== tenantId) {
    throw authorizationDenied();
  }
}

function parsePolicy(value: unknown): AgentRegistrationPolicy {
  return value === "review" ? "review" : "auto";
}

function parseApplicationRow(row: Record<string, unknown>): AgentApplicationSummary {
  const status = String(row["status"]);
  return {
    applicationId: String(row["id"]),
    tenantId: String(row["tenant_id"]),
    applicantPrincipalId: String(row["applicant_principal_id"]),
    applicantDisplayName:
      typeof row["applicant_display_name"] === "string"
        ? row["applicant_display_name"]
        : null,
    displayName: String(row["display_name"]),
    status:
      status === "approved" || status === "rejected" ? status : "pending",
    agentId:
      typeof row["agent_principal_id"] === "string"
        ? row["agent_principal_id"]
        : null,
    createdAt: String(row["created_at"]),
    decidedAt: typeof row["decided_at"] === "string" ? row["decided_at"] : null,
    decidedBy: typeof row["decided_by"] === "string" ? row["decided_by"] : null,
  };
}

export class AgentGovernanceStorage {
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

  async getRegistrationPolicy(
    input: GetAgentRegistrationPolicyInput,
  ): Promise<AgentRegistrationPolicy> {
    const tenantId = assertId(input.tenantId, "tenantId");
    return this.#atomic(async (tx) => {
      const result = await tx.query(
        "SELECT registration_policy FROM tenant_agent_policies WHERE tenant_id = $1",
        [tenantId],
      );
      return parsePolicy(result.rows[0]?.["registration_policy"]);
    });
  }

  async setRegistrationPolicy(
    input: SetAgentRegistrationPolicyInput,
  ): Promise<AgentRegistrationPolicy> {
    const tenantId = assertId(input.tenantId, "tenantId");
    assertUserActor(input.actor, tenantId);
    const occurredAt = assertClock(input.now);
    const policy = parsePolicy(input.policy);

    return this.#atomic(async (tx) => {
      await tx.query(
        `INSERT INTO tenant_agent_policies (tenant_id, registration_policy, updated_at, updated_by)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (tenant_id) DO UPDATE
         SET registration_policy = EXCLUDED.registration_policy,
             updated_at = EXCLUDED.updated_at,
             updated_by = EXCLUDED.updated_by`,
        [tenantId, policy, occurredAt, input.actor.id],
      );
      await appendTenantAudit(tx, {
        tenantId,
        action: "tenant.agent-policy.updated",
        actor: input.actor,
        targetPrincipalId: null,
        details: { operation: "tenant.agent-policy.update", registrationPolicy: policy },
        occurredAt,
      });
      return policy;
    });
  }

  async requestAgentCreation(
    input: AgentCreationRequestInput,
  ): Promise<AgentCreationRequestResult> {
    const tenantId = assertId(input.tenantId, "tenantId");
    assertUserActor(input.actor, tenantId);
    const displayName = assertText(
      input.displayName,
      "displayName",
      AGENT_APPLICATION_DISPLAY_NAME_MAX_LENGTH,
    );
    const occurredAt = assertClock(input.now);

    return this.#atomic(async (tx) => {
      const agentsCount = await tx.query(
        `SELECT COUNT(*) AS count FROM principals
         WHERE tenant_id = $1 AND owner_principal_id = $2`,
        [tenantId, input.actor.id],
      );
      if (
        toSafeInteger(agentsCount.rows[0]?.["count"] ?? 0, "count") >=
        AGENT_MAX_PER_USER
      ) {
        throw invalidWrite(
          "The user already has the maximum number of agents.",
          "displayName",
        );
      }
      const policyRow = await tx.query(
        "SELECT registration_policy FROM tenant_agent_policies WHERE tenant_id = $1",
        [tenantId],
      );
      const policy = parsePolicy(policyRow.rows[0]?.["registration_policy"]);

      if (policy === "auto") {
        const agent = await this.#insertAgent(tx, {
          tenantId,
          owner: input.actor,
          displayName,
          occurredAt,
        });
        await appendTenantAudit(tx, {
          tenantId,
          action: "agent.created",
          actor: input.actor,
          targetPrincipalId: agent.agentId,
          details: { operation: "agent.created" },
          occurredAt,
        });
        return { kind: "agent", agent };
      }

      const pending = await tx.query(
        `SELECT COUNT(*) AS count FROM agent_applications
         WHERE tenant_id = $1 AND applicant_principal_id = $2 AND status = 'pending'`,
        [tenantId, input.actor.id],
      );
      if (
        toSafeInteger(pending.rows[0]?.["count"] ?? 0, "count") >=
        AGENT_APPLICATION_MAX_PENDING_PER_USER
      ) {
        throw invalidWrite(
          "The user already has the maximum number of pending agent applications.",
          "displayName",
        );
      }
      const duplicate = await tx.query(
        `SELECT id FROM agent_applications
         WHERE tenant_id = $1 AND applicant_principal_id = $2
           AND display_name = $3 AND status = 'pending'`,
        [tenantId, input.actor.id, displayName],
      );
      if (duplicate.rows[0] !== undefined) {
        throw new StorageError(
          "ENTITY_EXISTS",
          "A pending agent application with this name already exists.",
        );
      }
      const applicationId = `aap-${randomUUID()}`;
      await tx.query(
        `INSERT INTO agent_applications (
           id, tenant_id, applicant_principal_id, display_name, status,
           agent_principal_id, created_at, decided_at, decided_by
         ) VALUES ($1, $2, $3, $4, 'pending', NULL, $5, NULL, NULL)`,
        [applicationId, tenantId, input.actor.id, displayName, occurredAt],
      );
      await appendTenantAudit(tx, {
        tenantId,
        action: "agent.application.created",
        actor: input.actor,
        targetPrincipalId: null,
        details: { operation: "agent.application.create", applicationId, displayName },
        occurredAt,
      });
      return {
        kind: "application",
        application: {
          applicationId,
          tenantId,
          applicantPrincipalId: input.actor.id,
          applicantDisplayName: input.actor.displayName,
          displayName,
          status: "pending",
          agentId: null,
          createdAt: occurredAt,
          decidedAt: null,
          decidedBy: null,
        },
      };
    });
  }

  async listApplications(
    input: ListAgentApplicationsInput,
  ): Promise<readonly AgentApplicationSummary[]> {
    const tenantId = assertId(input.tenantId, "tenantId");
    assertUserActor(input.actor, tenantId);

    return this.#atomic(async (tx) => {
      const where =
        input.scope === "tenant"
          ? "a.tenant_id = $1"
          : "a.tenant_id = $1 AND a.applicant_principal_id = $2";
      const params =
        input.scope === "tenant" ? [tenantId] : [tenantId, input.actor.id];
      const result = await tx.query(
        `SELECT a.id, a.tenant_id, a.applicant_principal_id, a.display_name,
                a.status, a.agent_principal_id, a.created_at, a.decided_at, a.decided_by,
                p.data->>'displayName' AS applicant_display_name
         FROM agent_applications a
         LEFT JOIN principals p ON p.id = a.applicant_principal_id
         WHERE ${where}
         ORDER BY a.created_at DESC, a.id DESC
         LIMIT 100`,
        params,
      );
      return result.rows.map((row) => parseApplicationRow(row));
    });
  }

  async decideApplication(
    input: DecideAgentApplicationInput,
  ): Promise<DecideAgentApplicationResult> {
    const tenantId = assertId(input.tenantId, "tenantId");
    assertUserActor(input.actor, tenantId);
    const applicationId = assertId(input.applicationId, "applicationId");
    const occurredAt = assertClock(input.now);

    return this.#atomic(async (tx) => {
      const found = await tx.query(
        `SELECT id, tenant_id, applicant_principal_id, display_name, status,
                agent_principal_id, created_at, decided_at, decided_by
         FROM agent_applications
         WHERE id = $1 AND tenant_id = $2
         FOR UPDATE`,
        [applicationId, tenantId],
      );
      const row = found.rows[0];
      if (row === undefined || row["status"] !== "pending") {
        throw new StorageError(
          "ENTITY_NOT_FOUND",
          "The pending agent application does not exist.",
        );
      }
      const applicant = await findPrincipal(tx, String(row["applicant_principal_id"]));
      if (
        applicant === null ||
        applicant.kind !== "user" ||
        applicant.tenantId !== tenantId
      ) {
        throw authorizationDenied();
      }

      if (input.decision === "reject") {
        await tx.query(
          `UPDATE agent_applications SET status = 'rejected', decided_at = $2, decided_by = $3
           WHERE id = $1`,
          [applicationId, occurredAt, input.actor.id],
        );
        await appendTenantAudit(tx, {
          tenantId,
          action: "agent.application.rejected",
          actor: input.actor,
          targetPrincipalId: null,
          details: { operation: "agent.application.reject", applicationId },
          occurredAt,
        });
        return {
          application: {
            applicationId,
            tenantId,
            applicantPrincipalId: applicant.id,
            applicantDisplayName: applicant.displayName,
            displayName: String(row["display_name"]),
            status: "rejected",
            agentId: null,
            createdAt: String(row["created_at"]),
            decidedAt: occurredAt,
            decidedBy: input.actor.id,
          },
          agent: null,
        };
      }

      const agentsCount = await tx.query(
        `SELECT COUNT(*) AS count FROM principals
         WHERE tenant_id = $1 AND owner_principal_id = $2`,
        [tenantId, applicant.id],
      );
      if (
        toSafeInteger(agentsCount.rows[0]?.["count"] ?? 0, "count") >=
        AGENT_MAX_PER_USER
      ) {
        throw invalidWrite(
          "The applicant already has the maximum number of agents.",
          "applicationId",
        );
      }
      const agent = await this.#insertAgent(tx, {
        tenantId,
        owner: applicant,
        displayName: String(row["display_name"]),
        occurredAt,
      });
      await tx.query(
        `UPDATE agent_applications
         SET status = 'approved', decided_at = $2, decided_by = $3, agent_principal_id = $4
         WHERE id = $1`,
        [applicationId, occurredAt, input.actor.id, agent.agentId],
      );
      await appendTenantAudit(tx, {
        tenantId,
        action: "agent.application.approved",
        actor: input.actor,
        targetPrincipalId: agent.agentId,
        details: {
          operation: "agent.application.approve",
          applicationId,
          applicantPrincipalId: applicant.id,
        },
        occurredAt,
      });
      await appendTenantAudit(tx, {
        tenantId,
        action: "agent.created",
        actor: applicant,
        targetPrincipalId: agent.agentId,
        details: { operation: "agent.created", applicationId },
        occurredAt,
      });
      return {
        application: {
          applicationId,
          tenantId,
          applicantPrincipalId: applicant.id,
          applicantDisplayName: applicant.displayName,
          displayName: agent.displayName,
          status: "approved",
          agentId: agent.agentId,
          createdAt: String(row["created_at"]),
          decidedAt: occurredAt,
          decidedBy: input.actor.id,
        },
        agent,
      };
    });
  }

  async setAgentFrozen(input: SetAgentFrozenInput): Promise<SetAgentFrozenResult> {
    const tenantId = assertId(input.tenantId, "tenantId");
    assertUserActor(input.actor, tenantId);
    const agentId = assertId(input.agentId, "agentId");
    const occurredAt = assertClock(input.now);
    const frozenAt = input.frozen ? occurredAt : null;

    return this.#atomic(async (tx) => {
      const agent = await findPrincipal(tx, agentId);
      if (agent === null || agent.kind !== "agent" || agent.tenantId !== tenantId) {
        throw authorizationDenied();
      }
      if (input.allowAnyOwner !== true && agent.ownerPrincipalId !== input.actor.id) {
        throw authorizationDenied();
      }
      const updated = changePrincipalFrozenState({
        principal: agent,
        frozenAt,
        updatedAt: occurredAt,
      });
      await tx.query(
        `UPDATE principals SET data = $3::jsonb, frozen_at = $4, updated_at = $5
         WHERE id = $1 AND tenant_id = $2`,
        [agentId, tenantId, JSON.stringify(updated), frozenAt, occurredAt],
      );
      await appendTenantAudit(tx, {
        tenantId,
        action: input.frozen ? "agent.frozen" : "agent.unfrozen",
        actor: input.actor,
        targetPrincipalId: agentId,
        details: {
          operation: input.frozen ? "agent.freeze" : "agent.unfreeze",
          frozenAt,
        },
        occurredAt,
      });
      return { agentId, frozenAt };
    });
  }

  async resolveAgentForUser(
    input: ResolveAgentForUserInput,
  ): Promise<Principal | null> {
    const tenantId = assertId(input.tenantId, "tenantId");
    const agentId = assertId(input.agentId, "agentId");
    return this.#atomic(async (tx) => {
      const agent = await findPrincipal(tx, agentId);
      if (
        agent === null ||
        agent.kind !== "agent" ||
        agent.tenantId !== tenantId ||
        agent.ownerPrincipalId === undefined ||
        agent.ownerPrincipalId === null ||
        agent.ownerPrincipalId !== input.user.id ||
        (agent.frozenAt !== undefined && agent.frozenAt !== null)
      ) {
        return null;
      }
      return agent;
    });
  }

  async recordDeclarationDenied(
    input: RecordAgentDeclarationDeniedInput,
  ): Promise<void> {
    const tenantId = assertId(input.tenantId, "tenantId");
    if (input.userActor.kind !== "user" || input.userActor.tenantId !== tenantId) {
      return;
    }
    const occurredAt = assertClock(input.now);
    await this.#atomic(async (tx) => {
      await appendTenantAudit(tx, {
        tenantId,
        action: "agent.declaration.denied",
        actor: input.userActor,
        targetPrincipalId: null,
        details: {
          operation: "agent.declaration.denied",
          credentialId: input.credentialId,
          agentId: input.agentId,
          reason: input.reason,
        },
        occurredAt,
      });
    });
  }

  async #insertAgent(
    tx: SqlTransaction,
    input: {
      readonly tenantId: string;
      readonly owner: Principal;
      readonly displayName: string;
      readonly occurredAt: string;
    },
  ): Promise<AgentSummary> {
    const agentId = `agent-${randomUUID()}`;
    const agent = createPrincipal({
      id: agentId,
      kind: "agent",
      tenantId: input.tenantId,
      displayName: input.displayName,
      authSubject: `agent|${agentId}`,
      ownerPrincipalId: input.owner.id,
      createdAt: input.occurredAt,
    });
    await tx.query(
      `INSERT INTO principals (id, tenant_id, data, owner_principal_id, created_at, updated_at)
       VALUES ($1, $2, $3::jsonb, $4, $5, $6)`,
      [
        agent.id,
        agent.tenantId,
        JSON.stringify(agent),
        input.owner.id,
        input.occurredAt,
        input.occurredAt,
      ],
    );
    return {
      agentId: agent.id,
      displayName: agent.displayName,
      ownerPrincipalId: input.owner.id,
      ownerDisplayName: input.owner.displayName,
      createdAt: input.occurredAt,
      frozenAt: null,
      credentials: [],
    };
  }
}
