/**
 * I009 migration 002 — dedicated tables for Repository, RepositoryBinding,
 * Change and ChangeLink.
 *
 * The tables keep the stable identity columns next to a JSONB snapshot and use
 * composite tenant foreign keys so a guessed id cannot cross tenant or project
 * boundaries. `local_path` and `default_branch` intentionally never appear in a
 * unique key: a path belongs to one user environment and a branch is mutable.
 *
 * This module is part of the default M1 registry after lead integration.
 * `GitAssociationStorage.migrate()` applies the shared ordered migration list,
 * including the independent I008 migration 3.
 */
import type { Migration } from "./schema.js";

const REPOSITORIES = [
  `CREATE TABLE IF NOT EXISTS repositories (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    provider TEXT NOT NULL CHECK (provider IN ('github', 'gitlab', 'git')),
    provider_repository_id TEXT NOT NULL,
    data JSONB NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CONSTRAINT repositories_id_tenant_key UNIQUE (id, tenant_id),
    CONSTRAINT repositories_provider_key UNIQUE (
      tenant_id, provider, provider_repository_id
    )
  )`,
  `CREATE INDEX IF NOT EXISTS repositories_tenant_idx ON repositories (tenant_id)`,
];

const REPOSITORY_BINDINGS = [
  `CREATE TABLE IF NOT EXISTS repository_bindings (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    repository_id TEXT NOT NULL,
    data JSONB NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CONSTRAINT repository_bindings_project_repository_key
      UNIQUE (project_id, repository_id),
    CONSTRAINT repository_bindings_id_tenant_key UNIQUE (id, tenant_id),
    CONSTRAINT repository_bindings_project_repository_tenant_key
      UNIQUE (project_id, repository_id, tenant_id),
    CONSTRAINT repository_bindings_project_fk
      FOREIGN KEY (project_id, tenant_id)
      REFERENCES projects (id, tenant_id),
    CONSTRAINT repository_bindings_repository_fk
      FOREIGN KEY (repository_id, tenant_id)
      REFERENCES repositories (id, tenant_id)
  )`,
  `CREATE INDEX IF NOT EXISTS repository_bindings_project_id_idx
   ON repository_bindings (project_id, id)`,
  `CREATE INDEX IF NOT EXISTS repository_bindings_repository_id_idx
   ON repository_bindings (repository_id, project_id)`,
];

const CHANGES = [
  `CREATE TABLE IF NOT EXISTS changes (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    repository_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('pull_request', 'commit')),
    provider_change_id TEXT NOT NULL,
    data JSONB NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CONSTRAINT changes_repository_kind_provider_key
      UNIQUE (repository_id, kind, provider_change_id),
    CONSTRAINT changes_id_tenant_key UNIQUE (id, tenant_id),
    CONSTRAINT changes_id_repository_tenant_key
      UNIQUE (id, repository_id, tenant_id),
    CONSTRAINT changes_repository_id_tenant_key
      UNIQUE (repository_id, id, tenant_id),
    CONSTRAINT changes_repository_fk
      FOREIGN KEY (repository_id, tenant_id)
      REFERENCES repositories (id, tenant_id)
  )`,
  `CREATE INDEX IF NOT EXISTS changes_repository_id_idx
   ON changes (repository_id, id)`,
];

const CHANGE_LINKS = [
  `CREATE TABLE IF NOT EXISTS change_links (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    repository_id TEXT NOT NULL,
    item_entity_type TEXT NOT NULL DEFAULT 'item'
      CHECK (item_entity_type = 'item'),
    item_id TEXT NOT NULL,
    change_id TEXT NOT NULL,
    data JSONB NOT NULL,
    created_at TEXT NOT NULL,
    CONSTRAINT change_links_item_change_key
      UNIQUE (project_id, item_id, change_id),
    CONSTRAINT change_links_project_fk
      FOREIGN KEY (project_id, tenant_id)
      REFERENCES projects (id, tenant_id),
    CONSTRAINT change_links_item_fk
      FOREIGN KEY (project_id, item_entity_type, item_id)
      REFERENCES entities (project_id, entity_type, entity_id),
    CONSTRAINT change_links_change_fk
      FOREIGN KEY (repository_id, change_id, tenant_id)
      REFERENCES changes (repository_id, id, tenant_id),
    CONSTRAINT change_links_binding_fk
      FOREIGN KEY (project_id, repository_id, tenant_id)
      REFERENCES repository_bindings (project_id, repository_id, tenant_id)
  )`,
  `CREATE INDEX IF NOT EXISTS change_links_project_item_idx
   ON change_links (project_id, item_id, id)`,
  `CREATE INDEX IF NOT EXISTS change_links_project_repository_idx
   ON change_links (project_id, repository_id, id)`,
  `CREATE INDEX IF NOT EXISTS change_links_repository_change_idx
   ON change_links (repository_id, change_id)`,
];

const GIT_MIGRATION_STATEMENTS: readonly string[] = Object.freeze([
  ...REPOSITORIES,
  ...REPOSITORY_BINDINGS,
  ...CHANGES,
  ...CHANGE_LINKS,
]);

export const GIT_MIGRATION: Migration = Object.freeze({
  version: 2,
  name: "repository-change-links",
  statements: GIT_MIGRATION_STATEMENTS,
});

export const GIT_SCHEMA_VERSION = 2;