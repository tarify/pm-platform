import type { Migration } from "./schema.js";

export const AGENT_CREDENTIAL_MIGRATION: Migration = Object.freeze({
  version: 10,
  name: "agent-identity-and-credentials",
  statements: Object.freeze([
    `ALTER TABLE principals ADD COLUMN IF NOT EXISTS owner_principal_id TEXT`,
    `UPDATE principals
       SET data = data || jsonb_build_object('ownerPrincipalId', NULL)
     WHERE NOT (data ? 'ownerPrincipalId')`,
    `CREATE TABLE IF NOT EXISTS agent_credentials (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      token_hash TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT,
      last_used_at TEXT,
      CONSTRAINT agent_credentials_id_tenant_key UNIQUE (id, tenant_id),
      CONSTRAINT agent_credentials_token_hash_key UNIQUE (token_hash),
      CONSTRAINT agent_credentials_status_revoked_check CHECK ((status = 'active') = (revoked_at IS NULL)),
      CONSTRAINT agent_credentials_principal_fk FOREIGN KEY (principal_id, tenant_id) REFERENCES principals (id, tenant_id)
    )`,
    `CREATE INDEX IF NOT EXISTS agent_credentials_principal_idx ON agent_credentials (principal_id, status)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS agent_credentials_active_principal_key ON agent_credentials (principal_id) WHERE status = 'active'`,
    `CREATE INDEX IF NOT EXISTS principals_owner_idx ON principals (tenant_id, owner_principal_id) WHERE owner_principal_id IS NOT NULL`,
  ]),
});
