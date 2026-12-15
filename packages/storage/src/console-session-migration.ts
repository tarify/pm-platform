import type { Migration } from "./schema.js";

export const CONSOLE_SESSION_MIGRATION: Migration = Object.freeze({
  version: 8,
  name: "console-pairings-and-sessions",
  statements: Object.freeze([
    `CREATE TABLE IF NOT EXISTS console_pairings (
      id TEXT PRIMARY KEY,
      code_hash TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      principal_kind TEXT NOT NULL,
      principal_data JSONB NOT NULL,
      client_id TEXT NOT NULL,
      label TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      consumed_at TEXT,
      failed_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
      CONSTRAINT console_pairings_code_hash_key UNIQUE (code_hash),
      CONSTRAINT console_pairings_consumed_check CHECK (consumed_at IS NULL OR consumed_at >= created_at)
    )`,
    `CREATE INDEX IF NOT EXISTS console_pairings_expiry_idx ON console_pairings (expires_at)`,
    `CREATE TABLE IF NOT EXISTS console_sessions (
      id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      principal_kind TEXT NOT NULL,
      principal_data JSONB NOT NULL,
      client_id TEXT NOT NULL,
      pairing_id TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT,
      CONSTRAINT console_sessions_token_hash_key UNIQUE (token_hash),
      CONSTRAINT console_sessions_status_revoked_check CHECK (revoked_at IS NULL OR revoked_at >= created_at),
      CONSTRAINT console_sessions_pairing_fk FOREIGN KEY (pairing_id) REFERENCES console_pairings (id)
    )`,
    `CREATE INDEX IF NOT EXISTS console_sessions_principal_idx ON console_sessions (principal_id, id)`,
  ]),
});
