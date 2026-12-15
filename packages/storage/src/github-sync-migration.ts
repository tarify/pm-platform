/**
 * I016 migration 004 — GitHub PR webhook receipts and change synchronization.
 *
 * Two dedicated tables keep the durable evidence required by GitHub webhook migration:
 *
 * - `github_webhook_receipts` claims a `(project, repository, delivery_id)` once
 *   and stores only the canonical projection hash, the normalized provider time,
 *   the applied/stale outcome and the affected Change. It never stores the raw
 *   request body, headers, signature or secret.
 * - `github_change_sync` stores the last applied provider snapshot per
 *   `(tenant, repository, change)` plus reconciliation scheduling state. The
 *   state is deliberately Repository/Change scoped, not Project scoped: one
 *   Change can be bound to several Projects and they all observe the same
 *   provider ordering. The primary key therefore has no `project_id` and the
 *   only foreign key is the composite Change reference.
 *
 * Every table repeats `tenant_id` and uses composite foreign keys against the
 * Project, the repository Binding and the Change (`repository_id, change_id,
 * tenant_id`). A guessed id therefore cannot cross a tenant, project or
 * repository boundary even if an application check regresses.
 *
 * The migration is static SQL and deeply frozen like the other Storage
 * migrations; it is not applied by `GithubSyncStorage` itself. The lead composes
 * it into the ordered registry as version 4 (after migrations 1-3).
 */
import type { Migration } from "./schema.js";

const GITHUB_WEBHOOK_RECEIPTS = [
  `CREATE TABLE IF NOT EXISTS github_webhook_receipts (
    tenant_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    repository_id TEXT NOT NULL,
    delivery_id TEXT NOT NULL,
    provider_repository_id TEXT NOT NULL,
    provider_change_id TEXT NOT NULL,
    change_id TEXT NOT NULL,
    projection_hash TEXT NOT NULL CHECK (char_length(projection_hash) = 64),
    provider_updated_at TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('applied', 'stale')),
    idempotency_key TEXT NOT NULL,
    created_at TEXT NOT NULL,
    CONSTRAINT github_webhook_receipts_pkey
      PRIMARY KEY (project_id, repository_id, delivery_id),
    CONSTRAINT github_webhook_receipts_project_fk
      FOREIGN KEY (project_id, tenant_id)
      REFERENCES projects (id, tenant_id),
    CONSTRAINT github_webhook_receipts_binding_fk
      FOREIGN KEY (project_id, repository_id, tenant_id)
      REFERENCES repository_bindings (project_id, repository_id, tenant_id),
    CONSTRAINT github_webhook_receipts_change_fk
      FOREIGN KEY (repository_id, change_id, tenant_id)
      REFERENCES changes (repository_id, id, tenant_id)
  )`,
  `CREATE INDEX IF NOT EXISTS github_webhook_receipts_project_idx
   ON github_webhook_receipts (project_id, created_at, repository_id)`,
];

const GITHUB_CHANGE_SYNC = [
  `CREATE TABLE IF NOT EXISTS github_change_sync (
    tenant_id TEXT NOT NULL,
    repository_id TEXT NOT NULL,
    change_id TEXT NOT NULL,
    -- 0 is reserved for pre-hardening legacy rows; application writes and the
    -- candidate query require a real positive PR number.
    pull_request_number BIGINT NOT NULL CHECK (pull_request_number >= 0),
    provider_updated_at TEXT NOT NULL,
    delivery_id TEXT,
    source TEXT NOT NULL CHECK (source IN ('webhook', 'reconciliation')),
    last_reconciled_at TEXT,
    next_reconcile_at TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CONSTRAINT github_change_sync_pkey
      PRIMARY KEY (tenant_id, repository_id, change_id),
    CONSTRAINT github_change_sync_change_fk
      FOREIGN KEY (repository_id, change_id, tenant_id)
      REFERENCES changes (repository_id, id, tenant_id)
  )`,
  `CREATE INDEX IF NOT EXISTS github_change_sync_due_idx
   ON github_change_sync (next_reconcile_at, change_id)`,
  `CREATE INDEX IF NOT EXISTS github_change_sync_repository_due_idx
   ON github_change_sync (tenant_id, repository_id, next_reconcile_at)`,
];

export const GITHUB_SYNC_MIGRATION: Migration = Object.freeze({
  version: 4,
  name: "github-pr-sync",
  statements: Object.freeze([
    ...GITHUB_WEBHOOK_RECEIPTS,
    ...GITHUB_CHANGE_SYNC,
  ]),
});

export const GITHUB_SYNC_SCHEMA_VERSION = 4;