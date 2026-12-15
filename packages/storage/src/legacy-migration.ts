/**
 * I008 migration 003 — legacy import batches and raw legacy events.
 *
 * After lead integration this migration is part of the default ordered M1
 * registry. `LegacyImportExportStorage.migrate()` applies that shared list, so
 * fresh and reopened databases converge on versions 1, 2 and 3.
 *
 * Project scope is enforced by composite foreign keys. Both tables are
 * append-only at the database layer (UPDATE/DELETE and TRUNCATE triggers), so a
 * persisted import report or raw event can never be rewritten by a later
 * command.
 *
 * `legacy_events.tenant_id` is copied from the target Project at insert time and
 * the mapped-principal reference is `(mapped_principal_id, tenant_id) ->
 * principals(id, tenant_id)`, so a historical event can never point at a
 * Principal from another tenant even if an application check regresses.
 */
import type { Migration } from "./schema.js";
import { LEGACY_MIGRATION_VERSION } from "./legacy-types.js";

const LEGACY_IMPORTS = [
  `CREATE TABLE IF NOT EXISTS legacy_imports (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    source_project_id TEXT NOT NULL,
    source_revision BIGINT NOT NULL CHECK (source_revision >= 0),
    source_fingerprint TEXT NOT NULL CHECK (char_length(source_fingerprint) = 64),
    raw_snapshot TEXT NOT NULL CHECK (
      char_length(raw_snapshot) >= 1 AND char_length(raw_snapshot) <= 1048576
    ),
    import_report JSONB NOT NULL,
    imported_by JSONB NOT NULL,
    imported_at TEXT NOT NULL,
    CONSTRAINT legacy_imports_project_fk FOREIGN KEY (project_id)
      REFERENCES projects (id),
    CONSTRAINT legacy_imports_project_id_key UNIQUE (project_id, id),
    CONSTRAINT legacy_imports_project_fingerprint_key
      UNIQUE (project_id, source_fingerprint)
  )`,
  `CREATE INDEX IF NOT EXISTS legacy_imports_project_time_idx
    ON legacy_imports (project_id, imported_at DESC, id DESC)`,
];

const LEGACY_EVENTS = [
  `CREATE TABLE IF NOT EXISTS legacy_events (
    project_id TEXT NOT NULL,
    tenant_id TEXT NOT NULL,
    import_id TEXT NOT NULL,
    legacy_event_id TEXT NOT NULL,
    legacy_seq BIGINT NOT NULL CHECK (legacy_seq >= 1),
    occurred_at TEXT NOT NULL,
    legacy_actor TEXT NOT NULL CHECK (
      char_length(legacy_actor) >= 1 AND char_length(legacy_actor) <= 200
    ),
    legacy_actor_id TEXT NOT NULL CHECK (
      char_length(legacy_actor_id) >= 1 AND char_length(legacy_actor_id) <= 200
    ),
    actor_kind TEXT NOT NULL CHECK (actor_kind IN ('legacy', 'mapped')),
    mapped_principal_id TEXT,
    action TEXT NOT NULL CHECK (
      char_length(action) >= 1 AND char_length(action) <= 120
    ),
    entity_type TEXT NOT NULL CHECK (
      entity_type IN ('project', 'brief', 'item', 'milestone', 'release', 'decision')
    ),
    entity_id TEXT NOT NULL,
    details JSONB,
    imported_at TEXT NOT NULL,
    CONSTRAINT legacy_events_pkey PRIMARY KEY (project_id, legacy_event_id),
    CONSTRAINT legacy_events_project_seq_key UNIQUE (project_id, legacy_seq),
    CONSTRAINT legacy_events_import_fk FOREIGN KEY (project_id, import_id)
      REFERENCES legacy_imports (project_id, id),
    CONSTRAINT legacy_events_mapped_principal_fk FOREIGN KEY (mapped_principal_id, tenant_id)
      REFERENCES principals (id, tenant_id),
    CONSTRAINT legacy_events_actor_mapping_check CHECK (
      (actor_kind = 'mapped' AND mapped_principal_id IS NOT NULL)
      OR (actor_kind = 'legacy' AND mapped_principal_id IS NULL)
    )
  )`,
  `CREATE INDEX IF NOT EXISTS legacy_events_project_seq_idx
    ON legacy_events (project_id, legacy_seq ASC)`,
  `CREATE INDEX IF NOT EXISTS legacy_events_project_import_seq_idx
    ON legacy_events (project_id, import_id, legacy_seq ASC)`,
];

const LEGACY_APPEND_ONLY = [
  `CREATE OR REPLACE FUNCTION pm_legacy_append_only() RETURNS trigger AS $$
   BEGIN
     RAISE EXCEPTION 'legacy import rows are append-only';
   END;
   $$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS legacy_imports_append_only_trigger ON legacy_imports`,
  `CREATE TRIGGER legacy_imports_append_only_trigger
   BEFORE UPDATE OR DELETE ON legacy_imports
   FOR EACH ROW EXECUTE FUNCTION pm_legacy_append_only()`,
  `DROP TRIGGER IF EXISTS legacy_imports_truncate_trigger ON legacy_imports`,
  `CREATE TRIGGER legacy_imports_truncate_trigger
   BEFORE TRUNCATE ON legacy_imports
   FOR EACH STATEMENT EXECUTE FUNCTION pm_legacy_append_only()`,
  `DROP TRIGGER IF EXISTS legacy_events_append_only_trigger ON legacy_events`,
  `CREATE TRIGGER legacy_events_append_only_trigger
   BEFORE UPDATE OR DELETE ON legacy_events
   FOR EACH ROW EXECUTE FUNCTION pm_legacy_append_only()`,
  `DROP TRIGGER IF EXISTS legacy_events_truncate_trigger ON legacy_events`,
  `CREATE TRIGGER legacy_events_truncate_trigger
   BEFORE TRUNCATE ON legacy_events
   FOR EACH STATEMENT EXECUTE FUNCTION pm_legacy_append_only()`,
];

export const LEGACY_MIGRATION: Migration = Object.freeze({
  version: LEGACY_MIGRATION_VERSION,
  name: "legacy-import-export",
  statements: Object.freeze([
    ...LEGACY_IMPORTS,
    ...LEGACY_EVENTS,
    ...LEGACY_APPEND_ONLY,
  ]),
});