import type { Migration } from "./schema.js";

export const IDENTITY_MIGRATION: Migration = Object.freeze({
  version: 9,
  name: "identity-and-sessions",
  statements: Object.freeze([
    // Access-layer login state. The core `principals` row stays the identity
    // snapshot; this table only adds a password verifier and lock counters.
    `CREATE TABLE IF NOT EXISTS principal_credentials (
      principal_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      algorithm TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      failed_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
      locked_until TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS principal_credentials_tenant_idx
     ON principal_credentials (tenant_id)`,
    // Disabled is access state, not part of the core Principal snapshot: it
    // can exist before any credential is issued and must be distinguishable
    // from a temporary failure lock.
    `ALTER TABLE principals ADD COLUMN IF NOT EXISTS disabled_at TEXT`,
    // Single-use invitation/reset codes reuse the pairing-code alphabet and
    // store only a sha256 digest.
    `CREATE TABLE IF NOT EXISTS auth_invitations (
      id TEXT PRIMARY KEY,
      code_hash TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      principal_kind TEXT NOT NULL,
      principal_data JSONB NOT NULL,
      purpose TEXT NOT NULL CHECK (purpose IN ('invite', 'reset')),
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      consumed_at TEXT,
      failed_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
      CONSTRAINT auth_invitations_code_hash_key UNIQUE (code_hash),
      CONSTRAINT auth_invitations_consumed_check CHECK (
        consumed_at IS NULL OR consumed_at >= created_at
      )
    )`,
    `CREATE INDEX IF NOT EXISTS auth_invitations_expiry_idx
     ON auth_invitations (expires_at)`,
    `CREATE INDEX IF NOT EXISTS auth_invitations_principal_idx
     ON auth_invitations (principal_id, id)`,
    // Tenant-level access audit. It deliberately does not reference a project:
    // login, invitation and session events are not project revisions.
    `CREATE TABLE IF NOT EXISTS tenant_audit_events (
      sequence BIGSERIAL PRIMARY KEY,
      event_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      action TEXT NOT NULL,
      actor JSONB NOT NULL,
      target_principal_id TEXT,
      details JSONB,
      occurred_at TEXT NOT NULL,
      CONSTRAINT tenant_audit_events_event_id_key UNIQUE (event_id)
    )`,
    `CREATE INDEX IF NOT EXISTS tenant_audit_events_sequence_idx
     ON tenant_audit_events (tenant_id, sequence DESC)`,
    `DROP TRIGGER IF EXISTS tenant_audit_events_append_only_trigger ON tenant_audit_events`,
    `CREATE TRIGGER tenant_audit_events_append_only_trigger
     BEFORE UPDATE OR DELETE ON tenant_audit_events
     FOR EACH ROW EXECUTE FUNCTION pm_audit_events_append_only()`,
    `DROP TRIGGER IF EXISTS tenant_audit_events_truncate_trigger ON tenant_audit_events`,
    `CREATE TRIGGER tenant_audit_events_truncate_trigger
     BEFORE TRUNCATE ON tenant_audit_events
     FOR EACH STATEMENT EXECUTE FUNCTION pm_audit_events_append_only()`,
    // Cookie sessions persist only the token digest; device trust and the
    // absolute 30-day ceiling are access-layer policy.
    `ALTER TABLE console_sessions ADD COLUMN IF NOT EXISTS last_seen_at TEXT`,
    `ALTER TABLE console_sessions ADD COLUMN IF NOT EXISTS remember_device BOOLEAN NOT NULL DEFAULT false`,
    `ALTER TABLE console_sessions ADD COLUMN IF NOT EXISTS absolute_expires_at TEXT`,
    `CREATE INDEX IF NOT EXISTS console_sessions_tenant_idx
     ON console_sessions (tenant_id, id)`,
  ]),
});
