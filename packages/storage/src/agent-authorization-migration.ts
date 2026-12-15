import type { Migration } from "./schema.js";

/**
 * Browser one-click agent authorization (Solo), schema 13.
 *
 * `agent_authorization_codes` is an access-layer table: it belongs to the HTTP
 * edge, never to `packages/core`, and it does not change the package contract dependency
 * matrix. Only the SHA-256 digest of the authorization code is stored; the
 * plaintext code and the PKCE `code_verifier` are never persisted. The row is
 * consumed exactly once (`consumed_at`) and expires after a short TTL.
 */
export const AGENT_AUTHORIZATION_MIGRATION: Migration = Object.freeze({
  version: 13,
  name: "agent-browser-authorization-codes",
  statements: Object.freeze([
    `CREATE TABLE IF NOT EXISTS agent_authorization_codes (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_principal_id TEXT NOT NULL,
      agent_principal_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      code_challenge TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      client_id TEXT NOT NULL,
      label TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      consumed_at TEXT,
      CONSTRAINT agent_authorization_codes_code_hash_key UNIQUE (code_hash),
      CONSTRAINT agent_authorization_codes_consumed_check CHECK (
        consumed_at IS NULL OR consumed_at >= created_at
      ),
      CONSTRAINT agent_authorization_codes_expiry_check CHECK (expires_at > created_at),
      CONSTRAINT agent_authorization_codes_user_fk
        FOREIGN KEY (user_principal_id, tenant_id) REFERENCES principals (id, tenant_id),
      CONSTRAINT agent_authorization_codes_agent_fk
        FOREIGN KEY (agent_principal_id, tenant_id) REFERENCES principals (id, tenant_id),
      CONSTRAINT agent_authorization_codes_project_fk
        FOREIGN KEY (project_id, tenant_id) REFERENCES projects (id, tenant_id)
    )`,
    // The token endpoint looks a row up by digest only; the unique constraint
    // above already backs that read. This index serves the "discard expired
    // pending codes" maintenance sweep without scanning consumed history.
    `CREATE INDEX IF NOT EXISTS agent_authorization_codes_expires_idx
       ON agent_authorization_codes (expires_at) WHERE consumed_at IS NULL`,
    // Candidate agent listings are scoped to one user and one project.
    `CREATE INDEX IF NOT EXISTS agent_authorization_codes_user_project_idx
       ON agent_authorization_codes (user_principal_id, project_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS agent_authorization_codes_tenant_idx
       ON agent_authorization_codes (tenant_id, created_at DESC)`,
  ]),
});
