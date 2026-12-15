/**
 * I017 migration 005 — durable ReleaseBinding + recovery state.
 *
 * This migration is deliberately static, deeply frozen and *not* applied by
 * `ReleaseBindingStorage` itself. The lead composes it into the ordered registry
 * as version 5 after migrations 1–4.
 *
 * The table stores the full Core snapshot in `data` JSONB plus typed columns for
 * the identity, immutable commit/tag intent, workflow status and worker
 * projection. Composite foreign keys bind every row to the Project, the
 * `release` entity (not a guessed id in another project) and the Repository
 * Binding, so a cross-tenant/project/release/repository reference is rejected by
 * the database even if an application check regresses.
 *
 * Only a stable reference to the binding is stored by the Outbox; no provider
 * response, token, secret or raw error is stored in this table. `last_error` is
 * the bounded, already-redacted safe summary.
 *
 * `commit_sha`/`tag` (and every identity column) are additionally protected by a
 * trigger: the Storage code never updates them, and a direct SQL update is
 * rejected too. They remain immutable for the life of the row.
 */
import type { Migration } from "./schema.js";

const RELEASE_BINDINGS = [
  `CREATE TABLE IF NOT EXISTS release_bindings (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    release_entity_type TEXT NOT NULL DEFAULT 'release'
      CHECK (release_entity_type = 'release'),
    release_id TEXT NOT NULL,
    repository_id TEXT NOT NULL,
    commit_sha TEXT NOT NULL
      CHECK (commit_sha ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
    tag TEXT NOT NULL
      CHECK (char_length(tag) BETWEEN 1 AND 255)
      CHECK (tag !~ '[[:cntrl:]]' AND tag !~ '[[:space:]]'),
    status TEXT NOT NULL
      CHECK (status IN ('pending', 'in_progress', 'incomplete', 'bound')),
    attempts INTEGER NOT NULL CHECK (attempts >= 0),
    max_attempts INTEGER NOT NULL CHECK (max_attempts BETWEEN 1 AND 20),
    provider_release_id TEXT,
    last_error TEXT,
    worker_id TEXT,
    lease_expires_at TEXT,
    next_retry_at TEXT,
    data JSONB NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CONSTRAINT release_bindings_attempt_budget_check
      CHECK (attempts <= max_attempts),
    CONSTRAINT release_bindings_bound_provider_check
      CHECK ((status = 'bound') = (provider_release_id IS NOT NULL)),
    CONSTRAINT release_bindings_incomplete_error_check
      CHECK (
        status <> 'incomplete'
        OR (last_error IS NOT NULL AND char_length(btrim(last_error)) > 0)
      ),
    CONSTRAINT release_bindings_timestamp_order_check
      CHECK (updated_at >= created_at),
    CONSTRAINT release_bindings_lease_check CHECK (
      (status = 'in_progress'
        AND worker_id IS NOT NULL
        AND lease_expires_at IS NOT NULL)
      OR (status <> 'in_progress'
        AND worker_id IS NULL
        AND lease_expires_at IS NULL)
    ),
    CONSTRAINT release_bindings_project_fk
      FOREIGN KEY (project_id, tenant_id)
      REFERENCES projects (id, tenant_id),
    CONSTRAINT release_bindings_release_fk
      FOREIGN KEY (project_id, release_entity_type, release_id)
      REFERENCES entities (project_id, entity_type, entity_id),
    CONSTRAINT release_bindings_repository_binding_fk
      FOREIGN KEY (project_id, repository_id, tenant_id)
      REFERENCES repository_bindings (project_id, repository_id, tenant_id),
    CONSTRAINT release_bindings_release_repository_key
      UNIQUE (project_id, release_id, repository_id)
  )`,
  `CREATE INDEX IF NOT EXISTS release_bindings_project_status_idx
   ON release_bindings (
     project_id, status, next_retry_at, lease_expires_at, id
   )`,
  `CREATE INDEX IF NOT EXISTS release_bindings_project_release_idx
   ON release_bindings (project_id, release_id, id)`,
  `CREATE OR REPLACE FUNCTION pm_release_bindings_identity_immutable()
   RETURNS trigger AS $$
   BEGIN
     IF NEW.id IS DISTINCT FROM OLD.id
        OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
        OR NEW.project_id IS DISTINCT FROM OLD.project_id
        OR NEW.release_id IS DISTINCT FROM OLD.release_id
        OR NEW.repository_id IS DISTINCT FROM OLD.repository_id
        OR NEW.commit_sha IS DISTINCT FROM OLD.commit_sha
        OR NEW.tag IS DISTINCT FROM OLD.tag
        OR NEW.created_at IS DISTINCT FROM OLD.created_at
     THEN
       RAISE EXCEPTION 'release_bindings identity is immutable';
     END IF;
     RETURN NEW;
   END;
   $$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS release_bindings_identity_immutable_trigger
   ON release_bindings`,
  `CREATE TRIGGER release_bindings_identity_immutable_trigger
   BEFORE UPDATE ON release_bindings
   FOR EACH ROW EXECUTE FUNCTION pm_release_bindings_identity_immutable()`,
];

export const RELEASE_BINDING_MIGRATION: Migration = Object.freeze({
  version: 5,
  name: "release-binding-recovery",
  statements: Object.freeze([...RELEASE_BINDINGS]),
});

export const RELEASE_BINDING_SCHEMA_VERSION = 5;