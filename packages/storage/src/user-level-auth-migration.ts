import type { Migration } from "./schema.js";

export const USER_LEVEL_AUTH_MIGRATION: Migration = Object.freeze({
  version: 12,
  name: "user-level-auth-and-agent-governance",
  statements: Object.freeze([
    // User-level credentials (uat-). A user may hold several active credentials
    // (one per device/client label); only the sha256 digest is stored.
    `CREATE TABLE IF NOT EXISTS user_credentials (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      label TEXT NOT NULL,
      token_hash TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT,
      last_used_at TEXT,
      CONSTRAINT user_credentials_id_tenant_key UNIQUE (id, tenant_id),
      CONSTRAINT user_credentials_token_hash_key UNIQUE (token_hash),
      CONSTRAINT user_credentials_status_revoked_check CHECK ((status = 'active') = (revoked_at IS NULL)),
      CONSTRAINT user_credentials_principal_fk FOREIGN KEY (principal_id, tenant_id) REFERENCES principals (id, tenant_id)
    )`,
    `CREATE INDEX IF NOT EXISTS user_credentials_principal_idx ON user_credentials (principal_id, status)`,
    // Agent freeze marker. `data.frozenAt` is the canonical snapshot used by
    // core authorization; the column keeps tenant listings indexable.
    `ALTER TABLE principals ADD COLUMN IF NOT EXISTS frozen_at TEXT`,
    `UPDATE principals
       SET data = data || jsonb_build_object('frozenAt', NULL)
     WHERE NOT (data ? 'frozenAt')`,
    // Tenant-level agent registration review policy (agent credentials).
    `CREATE TABLE IF NOT EXISTS tenant_agent_policies (
      tenant_id TEXT PRIMARY KEY,
      registration_policy TEXT NOT NULL CHECK (registration_policy IN ('auto', 'review')),
      updated_at TEXT NOT NULL,
      updated_by TEXT NOT NULL
    )`,
    // Client-initiated agent applications when the tenant requires review.
    `CREATE TABLE IF NOT EXISTS agent_applications (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      applicant_principal_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
      agent_principal_id TEXT,
      created_at TEXT NOT NULL,
      decided_at TEXT,
      decided_by TEXT,
      CONSTRAINT agent_applications_state_check CHECK (
        (status = 'pending' AND decided_at IS NULL AND decided_by IS NULL AND agent_principal_id IS NULL)
        OR (status = 'approved' AND decided_at IS NOT NULL AND decided_by IS NOT NULL AND agent_principal_id IS NOT NULL)
        OR (status = 'rejected' AND decided_at IS NOT NULL AND decided_by IS NOT NULL AND agent_principal_id IS NULL)
      ),
      CONSTRAINT agent_applications_applicant_fk FOREIGN KEY (applicant_principal_id, tenant_id) REFERENCES principals (id, tenant_id)
    )`,
    `CREATE INDEX IF NOT EXISTS agent_applications_tenant_status_idx
     ON agent_applications (tenant_id, status, created_at)`,
    `CREATE INDEX IF NOT EXISTS agent_applications_applicant_idx
     ON agent_applications (applicant_principal_id, status)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS agent_applications_pending_name_key
     ON agent_applications (tenant_id, applicant_principal_id, display_name)
     WHERE status = 'pending'`,
  ]),
});
