/**
 * Migration 15: append-only entity history and Brief entries (B069/B070).
 *
 * `entity_history` records one row per status/field/link change so Brief, Item
 * and Decision pages can show a member-visible timeline without the admin-only
 * audit surface. `brief_entries` carries the problem statement plus appended
 * discussion entries. Both tables are append-only: a trigger rejects UPDATE,
 * DELETE and TRUNCATE so history can never be rewritten after the fact.
 */
export const ENTITY_HISTORY_MIGRATION = Object.freeze({
  version: 15,
  name: "entity-history-and-brief-entries",
  statements: Object.freeze([
    `CREATE TABLE IF NOT EXISTS entity_history (
      history_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      entity_type TEXT NOT NULL CHECK (entity_type IN ('brief', 'item', 'milestone', 'release', 'decision')),
      entity_id TEXT NOT NULL,
      change_kind TEXT NOT NULL CHECK (change_kind IN ('created', 'status', 'field', 'link', 'entry')),
      command_type TEXT NOT NULL,
      from_value TEXT,
      to_value TEXT,
      fields JSONB,
      actor JSONB NOT NULL,
      occurred_at TEXT NOT NULL,
      sequence BIGSERIAL NOT NULL,
      CONSTRAINT entity_history_sequence_key UNIQUE (sequence),
      CONSTRAINT entity_history_project_fk FOREIGN KEY (project_id) REFERENCES projects (id)
    )`,
    `CREATE INDEX IF NOT EXISTS entity_history_entity_idx
     ON entity_history (project_id, entity_type, entity_id, sequence)`,
    `CREATE OR REPLACE FUNCTION pm_entity_history_append_only() RETURNS trigger AS $$
     BEGIN
       RAISE EXCEPTION 'entity_history is append-only';
     END;
     $$ LANGUAGE plpgsql`,
    `DROP TRIGGER IF EXISTS entity_history_append_only_trigger ON entity_history`,
    `CREATE TRIGGER entity_history_append_only_trigger
     BEFORE UPDATE OR DELETE ON entity_history
     FOR EACH ROW EXECUTE FUNCTION pm_entity_history_append_only()`,
    `DROP TRIGGER IF EXISTS entity_history_truncate_trigger ON entity_history`,
    `CREATE TRIGGER entity_history_truncate_trigger
     BEFORE TRUNCATE ON entity_history
     FOR EACH STATEMENT EXECUTE FUNCTION pm_entity_history_append_only()`,
    `CREATE TABLE IF NOT EXISTS brief_entries (
      entry_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      brief_id TEXT NOT NULL,
      entry_kind TEXT NOT NULL CHECK (entry_kind IN ('statement', 'discussion')),
      body TEXT NOT NULL,
      actor JSONB NOT NULL,
      occurred_at TEXT NOT NULL,
      sequence BIGSERIAL NOT NULL,
      CONSTRAINT brief_entries_sequence_key UNIQUE (sequence),
      CONSTRAINT brief_entries_project_fk FOREIGN KEY (project_id) REFERENCES projects (id)
    )`,
    `CREATE INDEX IF NOT EXISTS brief_entries_brief_idx
     ON brief_entries (project_id, brief_id, sequence)`,
    `CREATE OR REPLACE FUNCTION pm_brief_entries_append_only() RETURNS trigger AS $$
     BEGIN
       RAISE EXCEPTION 'brief_entries is append-only';
     END;
     $$ LANGUAGE plpgsql`,
    `DROP TRIGGER IF EXISTS brief_entries_append_only_trigger ON brief_entries`,
    `CREATE TRIGGER brief_entries_append_only_trigger
     BEFORE UPDATE OR DELETE ON brief_entries
     FOR EACH ROW EXECUTE FUNCTION pm_brief_entries_append_only()`,
    `DROP TRIGGER IF EXISTS brief_entries_truncate_trigger ON brief_entries`,
    `CREATE TRIGGER brief_entries_truncate_trigger
     BEFORE TRUNCATE ON brief_entries
     FOR EACH STATEMENT EXECUTE FUNCTION pm_brief_entries_append_only()`,
    // Provenance for "default agent follows its user" (B071). A row means the
    // membership was created automatically for this owner's default agent, so
    // the member page can show the source and a revocation is not undone by the
    // next membership write. The unique key also keeps one auto grant per
    // project/agent, even after the owner revokes it.
    `CREATE TABLE IF NOT EXISTS membership_auto_grants (
      membership_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      agent_principal_id TEXT NOT NULL,
      owner_principal_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      CONSTRAINT membership_auto_grants_project_agent_key UNIQUE (project_id, agent_principal_id),
      CONSTRAINT membership_auto_grants_project_fk FOREIGN KEY (project_id) REFERENCES projects (id)
    )`,
    `CREATE INDEX IF NOT EXISTS membership_auto_grants_owner_idx
     ON membership_auto_grants (project_id, owner_principal_id)`,
    // Backfill: every existing Brief keeps its immutable statement as the first
    // timeline entry. The capture audit event, when present, supplies the
    // original two-dimensional author; legacy imports fall back to a neutral
    // service actor instead of inventing a user.
    `INSERT INTO brief_entries (entry_id, project_id, brief_id, entry_kind, body, actor, occurred_at)
     SELECT
       'stmt-' || e.project_id || '-' || e.entity_id,
       e.project_id,
       e.entity_id,
       'statement',
       e.data->>'statement',
       COALESCE(
         a.actor,
         '{"actorId":"legacy-import","actorKind":"service"}'::jsonb
       ),
       e.data->>'createdAt'
     FROM entities e
     LEFT JOIN LATERAL (
       SELECT actor
       FROM audit_events
       WHERE project_id = e.project_id
         AND entity_type = 'brief'
         AND entity_id = e.entity_id
         AND action = 'brief.capture'
       ORDER BY sequence ASC
       LIMIT 1
     ) a ON true
     WHERE e.entity_type = 'brief'
       AND e.data->>'statement' IS NOT NULL`,
    // Backfill: the current status of every Brief, Item and Decision becomes a
    // "created" history row so timelines start from the persisted state instead
    // of an empty list. occurredAt is the entity creation time.
    `INSERT INTO entity_history (
       history_id, project_id, entity_type, entity_id, change_kind, command_type,
       from_value, to_value, fields, actor, occurred_at
     )
     SELECT
       'h-created-' || e.project_id || '-' || e.entity_type || '-' || e.entity_id,
       e.project_id,
       e.entity_type,
       e.entity_id,
       'created',
       e.entity_type || '.created',
       NULL,
       e.data->>'status',
       NULL,
       COALESCE(
         a.actor,
         '{"actorId":"legacy-import","actorKind":"service"}'::jsonb
       ),
       e.data->>'createdAt'
     FROM entities e
     LEFT JOIN LATERAL (
       SELECT actor
       FROM audit_events
       WHERE project_id = e.project_id
         AND entity_type = e.entity_type
         AND entity_id = e.entity_id
       ORDER BY sequence ASC
       LIMIT 1
     ) a ON true
     WHERE e.entity_type IN ('brief', 'item', 'decision')
       AND e.data->>'status' IS NOT NULL
       AND e.data->>'createdAt' IS NOT NULL`,
  ]),
}) as Readonly<{
  version: number;
  name: string;
  statements: readonly string[];
}>;

export const ENTITY_HISTORY_SCHEMA_VERSION = 15;
