import type { Migration } from "./schema.js";

export const WORKSPACE_MIGRATION: Migration = Object.freeze({
  version: 7,
  name: "project-workspace-credentials",
  statements: Object.freeze([
    `CREATE TABLE IF NOT EXISTS workspace_credentials (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      binding_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      token_hash TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT,
      last_used_at TEXT,
      CONSTRAINT workspace_credentials_id_tenant_key UNIQUE (id, tenant_id),
      CONSTRAINT workspace_credentials_token_hash_key UNIQUE (token_hash),
      CONSTRAINT workspace_credentials_status_revoked_check CHECK ((status = 'active') = (revoked_at IS NULL)),
      CONSTRAINT workspace_credentials_project_fk FOREIGN KEY (project_id, tenant_id) REFERENCES projects (id, tenant_id),
      CONSTRAINT workspace_credentials_binding_fk FOREIGN KEY (binding_id, tenant_id) REFERENCES repository_bindings (id, tenant_id),
      CONSTRAINT workspace_credentials_principal_fk FOREIGN KEY (principal_id, tenant_id) REFERENCES principals (id, tenant_id)
    )`,
    `CREATE INDEX IF NOT EXISTS workspace_credentials_project_idx ON workspace_credentials (project_id, id)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS workspace_credentials_active_binding_key ON workspace_credentials (binding_id) WHERE status = 'active'`,
  ]),
});
