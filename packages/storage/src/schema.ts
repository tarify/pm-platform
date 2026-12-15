/**
 * M1 schema migrations and the re-entrant migration runner.
 *
 * All DDL is static SQL embedded in the compiled package, so production does not
 * read schema files from the source tree at runtime. Values are parameterized;
 * identifiers are fixed in this file. Migrations take a PostgreSQL advisory
 * transaction lock and record applied versions in `schema_migrations`.
 */
import { StorageError } from "./errors.js";
import { CONSOLE_SESSION_MIGRATION } from "./console-session-migration.js";
import { AGENT_AUTHORIZATION_MIGRATION } from "./agent-authorization-migration.js";
import { AGENT_CREDENTIAL_MIGRATION } from "./agent-credential-migration.js";
import { ENTITY_HISTORY_MIGRATION } from "./entity-history-migration.js";
import { ENTITY_VERSION_MIGRATION } from "./entity-version-migration.js";
import { GIT_MIGRATION } from "./git-migration.js";
import { GITHUB_SYNC_MIGRATION } from "./github-sync-migration.js";
import { HARDENING_MIGRATION } from "./hardening-migration.js";
import { IDENTITY_MIGRATION } from "./identity-migration.js";
import { LEGACY_MIGRATION } from "./legacy-migration.js";
import { RELEASE_BINDING_MIGRATION } from "./release-binding-migration.js";
import { REMOVE_GIT_ASSOCIATION_MIGRATION } from "./remove-git-association-migration.js";
import type { SqlRunner } from "./sql.js";
import { USER_LEVEL_AUTH_MIGRATION } from "./user-level-auth-migration.js";
import { toSafeInteger } from "./validation.js";
import { WORKSPACE_MIGRATION } from "./workspace-migration.js";

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly statements: readonly string[];
}

export interface MigrationResult {
  readonly appliedVersions: readonly number[];
  readonly currentVersion: number;
}

const CREATE_SCHEMA_MIGRATIONS_TABLE = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
)`;

const MIGRATION_LOCK_SQL =
  "SELECT pg_advisory_xact_lock(76007001, 1) AS migration_lock";

const INSERT_MIGRATION_SQL = `
INSERT INTO schema_migrations (version, applied_at)
VALUES ($1, to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))`;

const PROJECTS = [
  `CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    data JSONB NOT NULL,
    revision BIGINT NOT NULL CHECK (revision >= 1),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CONSTRAINT projects_id_tenant_key UNIQUE (id, tenant_id)
  )`,
  `CREATE INDEX IF NOT EXISTS projects_tenant_id_idx ON projects (tenant_id)`,
];

const PRINCIPALS = [
  `CREATE TABLE IF NOT EXISTS principals (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    data JSONB NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CONSTRAINT principals_id_tenant_key UNIQUE (id, tenant_id)
  )`,
  `CREATE INDEX IF NOT EXISTS principals_tenant_id_idx ON principals (tenant_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS principals_tenant_auth_subject_key
   ON principals (tenant_id, ((data->>'authSubject')))`,
];

const MEMBERSHIPS = [
  `CREATE TABLE IF NOT EXISTS memberships (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    principal_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('owner', 'maintainer', 'contributor', 'viewer', 'agent')),
    status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
    data JSONB NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    revoked_at TEXT,
    CONSTRAINT memberships_status_revoked_check CHECK ((status = 'active') = (revoked_at IS NULL)),
    CONSTRAINT memberships_project_fk FOREIGN KEY (project_id, tenant_id) REFERENCES projects (id, tenant_id),
    CONSTRAINT memberships_principal_fk FOREIGN KEY (principal_id, tenant_id) REFERENCES principals (id, tenant_id),
    CONSTRAINT memberships_project_principal_key UNIQUE (project_id, principal_id)
  )`,
  `CREATE INDEX IF NOT EXISTS memberships_principal_id_idx ON memberships (principal_id)`,
];

const ENTITIES = [
  `CREATE TABLE IF NOT EXISTS entities (
    project_id TEXT NOT NULL,
    entity_type TEXT NOT NULL CHECK (entity_type IN ('brief', 'item', 'milestone', 'release', 'decision')),
    entity_id TEXT NOT NULL,
    data JSONB NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CONSTRAINT entities_pkey PRIMARY KEY (project_id, entity_type, entity_id),
    CONSTRAINT entities_project_fk FOREIGN KEY (project_id) REFERENCES projects (id)
  )`,
];

const AUDIT_EVENTS = [
  `CREATE TABLE IF NOT EXISTS audit_events (
    sequence BIGSERIAL PRIMARY KEY,
    event_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    revision BIGINT NOT NULL CHECK (revision >= 1),
    action TEXT NOT NULL,
    actor JSONB NOT NULL,
    entity_type TEXT,
    entity_id TEXT,
    details JSONB,
    occurred_at TEXT NOT NULL,
    CONSTRAINT audit_events_event_id_key UNIQUE (event_id),
    CONSTRAINT audit_events_entity_pair_check CHECK ((entity_type IS NULL) = (entity_id IS NULL)),
    CONSTRAINT audit_events_project_fk FOREIGN KEY (project_id) REFERENCES projects (id)
  )`,
  `CREATE INDEX IF NOT EXISTS audit_events_project_sequence_idx ON audit_events (project_id, sequence DESC)`,
  `CREATE OR REPLACE FUNCTION pm_audit_events_append_only() RETURNS trigger AS $$
   BEGIN
     RAISE EXCEPTION 'audit_events is append-only';
   END;
   $$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS audit_events_append_only_trigger ON audit_events`,
  `CREATE TRIGGER audit_events_append_only_trigger
   BEFORE UPDATE OR DELETE ON audit_events
   FOR EACH ROW EXECUTE FUNCTION pm_audit_events_append_only()`,
  `DROP TRIGGER IF EXISTS audit_events_truncate_trigger ON audit_events`,
  `CREATE TRIGGER audit_events_truncate_trigger
   BEFORE TRUNCATE ON audit_events
   FOR EACH STATEMENT EXECUTE FUNCTION pm_audit_events_append_only()`,
];

const IDEMPOTENCY_RECORDS = [
  `CREATE TABLE IF NOT EXISTS idempotency_records (
    project_id TEXT NOT NULL,
    key TEXT NOT NULL,
    command_type TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    response JSONB NOT NULL,
    revision BIGINT NOT NULL CHECK (revision >= 1),
    created_at TEXT NOT NULL,
    CONSTRAINT idempotency_records_pkey PRIMARY KEY (project_id, key),
    CONSTRAINT idempotency_records_project_fk FOREIGN KEY (project_id) REFERENCES projects (id)
  )`,
];

const OUTBOX_EVENTS = [
  `CREATE TABLE IF NOT EXISTS outbox_events (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    payload JSONB NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'in_progress', 'completed', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL,
    available_at TEXT NOT NULL,
    lease_expires_at TEXT,
    worker_id TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CONSTRAINT outbox_events_attempts_check CHECK (attempts >= 0 AND attempts <= max_attempts),
    CONSTRAINT outbox_events_lease_check CHECK (
      (status = 'in_progress' AND lease_expires_at IS NOT NULL AND worker_id IS NOT NULL)
      OR (status <> 'in_progress' AND lease_expires_at IS NULL)
    ),
    CONSTRAINT outbox_events_project_fk FOREIGN KEY (project_id) REFERENCES projects (id)
  )`,
  `CREATE INDEX IF NOT EXISTS outbox_events_claim_idx ON outbox_events (status, available_at)`,
  `CREATE INDEX IF NOT EXISTS outbox_events_project_idx ON outbox_events (project_id, id)`,
];

export const MIGRATIONS: readonly Migration[] = Object.freeze([
  Object.freeze({
    version: 1,
    name: "core-transaction-storage",
    statements: Object.freeze([
      ...PROJECTS,
      ...PRINCIPALS,
      ...MEMBERSHIPS,
      ...ENTITIES,
      ...AUDIT_EVENTS,
      ...IDEMPOTENCY_RECORDS,
      ...OUTBOX_EVENTS,
    ]),
  }),
  GIT_MIGRATION,
  LEGACY_MIGRATION,
  GITHUB_SYNC_MIGRATION,
  RELEASE_BINDING_MIGRATION,
  HARDENING_MIGRATION,
  WORKSPACE_MIGRATION,
  CONSOLE_SESSION_MIGRATION,
  IDENTITY_MIGRATION,
  AGENT_CREDENTIAL_MIGRATION,
  ENTITY_VERSION_MIGRATION,
  USER_LEVEL_AUTH_MIGRATION,
  AGENT_AUTHORIZATION_MIGRATION,
  REMOVE_GIT_ASSOCIATION_MIGRATION,
  ENTITY_HISTORY_MIGRATION,
]);

export const SCHEMA_VERSION = 15;

/**
 * Applies every unapplied migration in version order. Each migration runs in its
 * own transaction under an advisory lock; rerunning is a no-op for versions that
 * are already recorded. A migration failure rolls back that migration only and
 * surfaces `MIGRATION_FAILED`.
 */
export async function runMigrations(
  runner: SqlRunner,
): Promise<MigrationResult> {
  const appliedVersions: number[] = [];

  // Refuse to run an older binary against a newer database before applying any
  // pending migration. Without this preflight, a future schema could look like
  // a successful no-op even though this binary no longer understands it.
  try {
    await runner.transaction(async (tx) => {
      await tx.query(MIGRATION_LOCK_SQL);
      await tx.query(CREATE_SCHEMA_MIGRATIONS_TABLE);
      const result = await tx.query(
        "SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations",
      );
      const currentVersion = toSafeInteger(
        result.rows[0]?.["version"] ?? 0,
        "schema_migrations.version",
      );
      if (currentVersion > SCHEMA_VERSION) {
        throw new StorageError(
          "MIGRATION_FAILED",
          "The database schema is newer than this application.",
        );
      }
    });
  } catch (error) {
    if (error instanceof StorageError) {
      throw error;
    }
    throw new StorageError(
      "MIGRATION_FAILED",
      "Migration state could not be read.",
    );
  }

  for (const migration of MIGRATIONS) {
    let applied = false;
    try {
      applied = await runner.transaction(async (tx) => {
        await tx.query(MIGRATION_LOCK_SQL);
        await tx.query(CREATE_SCHEMA_MIGRATIONS_TABLE);
        const existing = await tx.query(
          "SELECT version FROM schema_migrations WHERE version = $1",
          [migration.version],
        );
        if (existing.rowCount > 0) {
          return false;
        }
        for (const statement of migration.statements) {
          await tx.query(statement);
        }
        await tx.query(INSERT_MIGRATION_SQL, [migration.version]);
        return true;
      });
    } catch (error) {
      if (error instanceof StorageError) {
        throw error;
      }
      throw new StorageError(
        "MIGRATION_FAILED",
        `Migration ${String(migration.version)} failed.`,
      );
    }
    if (applied) {
      appliedVersions.push(migration.version);
    }
  }

  const currentVersion = await (async (): Promise<number> => {
    try {
      return await runner.transaction(async (tx) => {
        const result = await tx.query(
          "SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations",
        );
        const row = result.rows[0];
        return row === undefined
          ? 0
          : toSafeInteger(row["version"], "schema_migrations.version");
      });
    } catch {
      // Never expose the raw database error or SQL detail for migration state.
      throw new StorageError(
        "MIGRATION_FAILED",
        "Migration state could not be read.",
      );
    }
  })();

  return { appliedVersions, currentVersion };
}
