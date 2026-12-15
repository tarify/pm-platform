/**
 * I024 migration 006 — in-place hardening for already-applied migrations 4/5.
 *
 * Two deployed shapes must converge on the same final schema without dropping
 * business data or requiring a rebuild:
 *
 * 1. `github_change_sync`
 *    - Old (migration 4 legacy): Project-scoped row, no `pull_request_number`.
 *      It is de-duplicated by the Repository/Change identity (newest provider
 *      snapshot wins), gets `pull_request_number = 0` as an explicit "legacy
 *      unknown" sentinel, loses the Project column/FK and keeps the Change FK.
 *      Every legacy `next_reconcile_at` is cleared so a worker that cannot
 *      supply a real PR number never receives the row.
 *    - New (current migration 4): already Repository/Change scoped. The only
 *      possible repair is relaxing an older `pull_request_number > 0` CHECK to
 *      `>= 0`; the candidate query still requires `> 0`.
 *    - Rows with `pull_request_number = 0` are never candidates. A later real
 *      webhook/reconciliation writes the true positive number and may schedule
 *      reconciliation again.
 *
 * 2. `release_bindings` and its Outbox
 *    - Old migration 5 lacked the `bound` provider, `incomplete` error and
 *      timestamp-order CHECKs. They are added only when absent, without
 *      rewriting any row. Constraints are added `NOT VALID` and then validated
 *      only when the existing data permits it, so a legacy anomaly cannot abort
 *      the upgrade.
 *    - Legacy `release.prepare` Outbox rows whose payload references a binding
 *      are moved to the dedicated `release.binding.execute` type and normalized
 *      against the binding state: bound => completed; a matching in-progress
 *      lease => in_progress (worker/lease preserved); an incomplete binding with
 *      no retry deadline => failed; every other combination => pending with a
 *      retry-aware available_at. All non-in_progress results clear worker/lease.
 *      Attempts are aligned with the binding so the dedicated claim/retry paths
 *      can make progress instead of inheriting an impossible legacy state.
 *
 * All statements are idempotent: a fresh database that already has the final
 * shape is a no-op. This migration is static and deeply frozen; the lead
 * registers it as version 6.
 */
import type { Migration } from "./schema.js";

const HARDEN_GITHUB_CHANGE_SYNC = `
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'github_change_sync'
      AND column_name = 'project_id'
  ) THEN
    EXECUTE $sql$ALTER TABLE github_change_sync
      ADD COLUMN IF NOT EXISTS pull_request_number BIGINT$sql$;
    EXECUTE $sql$UPDATE github_change_sync
      SET pull_request_number = 0
      WHERE pull_request_number IS NULL$sql$;
    EXECUTE $sql$ALTER TABLE github_change_sync
      ALTER COLUMN pull_request_number SET NOT NULL$sql$;
    -- providerChangeId is the provider PR *id*, not the repository-scoped PR
    -- *number*; casting it would backfill a wrong number. Legacy rows therefore
    -- keep number 0 (unknown) and are silenced, while a mixed row that already
    -- carries a real positive number keeps its schedule.
    EXECUTE $sql$UPDATE github_change_sync
      SET next_reconcile_at = NULL
      WHERE pull_request_number = 0$sql$;
    EXECUTE $sql$ALTER TABLE github_change_sync
      DROP CONSTRAINT IF EXISTS github_change_sync_project_fk$sql$;
    EXECUTE $sql$ALTER TABLE github_change_sync
      DROP CONSTRAINT IF EXISTS github_change_sync_binding_fk$sql$;
    EXECUTE $sql$ALTER TABLE github_change_sync
      DROP CONSTRAINT IF EXISTS github_change_sync_pkey$sql$;
    EXECUTE $sql$DROP INDEX IF EXISTS github_change_sync_due_idx$sql$;
    EXECUTE $sql$DROP INDEX IF EXISTS github_change_sync_project_idx$sql$;
    EXECUTE $sql$ALTER TABLE github_change_sync
      DROP COLUMN project_id$sql$;
    EXECUTE $sql$WITH ranked AS (
      SELECT ctid,
             row_number() OVER (
               PARTITION BY tenant_id, repository_id, change_id
               ORDER BY provider_updated_at DESC,
                        updated_at DESC,
                        delivery_id DESC NULLS LAST,
                        ctid DESC
             ) AS rn
      FROM github_change_sync
    )
    DELETE FROM github_change_sync
    WHERE ctid IN (SELECT ctid FROM ranked WHERE rn > 1)$sql$;
    EXECUTE $sql$ALTER TABLE github_change_sync
      ADD CONSTRAINT github_change_sync_pkey
      PRIMARY KEY (tenant_id, repository_id, change_id)$sql$;
    EXECUTE $sql$CREATE INDEX IF NOT EXISTS github_change_sync_due_idx
      ON github_change_sync (next_reconcile_at, change_id)$sql$;
    EXECUTE $sql$CREATE INDEX IF NOT EXISTS github_change_sync_repository_due_idx
      ON github_change_sync (tenant_id, repository_id, next_reconcile_at)$sql$;
  END IF;
END $$`;

const HARDEN_GITHUB_PR_NUMBER = `
DO $$
DECLARE
  constraint_row RECORD;
  has_relaxed_check BOOLEAN := FALSE;
BEGIN
  IF to_regclass('public.github_change_sync') IS NOT NULL
     AND EXISTS (
       SELECT 1
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'github_change_sync'
         AND column_name = 'pull_request_number'
     )
  THEN
    FOR constraint_row IN
      SELECT c.conname, pg_get_constraintdef(c.oid) AS definition
      FROM pg_constraint AS c
      JOIN pg_class AS t ON t.oid = c.conrelid
      JOIN pg_namespace AS n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public'
        AND t.relname = 'github_change_sync'
        AND c.contype = 'c'
        AND pg_get_constraintdef(c.oid) LIKE '%pull_request_number%'
    LOOP
      IF constraint_row.definition ~ '>= *0' THEN
        has_relaxed_check := TRUE;
      ELSE
        EXECUTE format(
          'ALTER TABLE github_change_sync DROP CONSTRAINT %I',
          constraint_row.conname
        );
      END IF;
    END LOOP;

    IF NOT has_relaxed_check THEN
      EXECUTE $sql$ALTER TABLE github_change_sync
        ADD CONSTRAINT github_change_sync_pull_request_number_check
        CHECK (pull_request_number >= 0)$sql$;
    END IF;

    EXECUTE $sql$UPDATE github_change_sync
      SET next_reconcile_at = NULL
      WHERE pull_request_number = 0$sql$;
  END IF;
END $$`;

const MIGRATE_LEGACY_RELEASE_BINDING_OUTBOX = `
DO $$
BEGIN
  IF to_regclass('public.outbox_events') IS NOT NULL
     AND to_regclass('public.release_bindings') IS NOT NULL
     AND EXISTS (
       SELECT 1
       FROM outbox_events
       WHERE event_type = 'release.prepare'
         AND payload->>'releaseBindingId' IS NOT NULL
     )
  THEN
    UPDATE outbox_events AS oe
    SET event_type = 'release.binding.execute',
        attempts = LEAST(oe.max_attempts, rb.attempts),
        status = CASE
          WHEN rb.status = 'bound' THEN 'completed'
          WHEN rb.status = 'in_progress'
            AND oe.status = 'in_progress'
            AND oe.worker_id = rb.worker_id
            THEN 'in_progress'
          WHEN rb.status = 'incomplete'
            AND rb.next_retry_at IS NULL
            THEN 'failed'
          ELSE 'pending'
        END,
        worker_id = CASE
          WHEN rb.status = 'in_progress'
            AND oe.status = 'in_progress'
            AND oe.worker_id = rb.worker_id
            THEN oe.worker_id
          ELSE NULL
        END,
        lease_expires_at = CASE
          WHEN rb.status = 'in_progress'
            AND oe.status = 'in_progress'
            AND oe.worker_id = rb.worker_id
            THEN oe.lease_expires_at
          ELSE NULL
        END,
        last_error = CASE
          WHEN rb.status = 'bound' THEN NULL
          WHEN rb.status = 'incomplete'
            AND rb.next_retry_at IS NULL
            THEN rb.last_error
          ELSE oe.last_error
        END,
        available_at = CASE
          WHEN rb.status = 'bound' THEN oe.available_at
          WHEN rb.status = 'in_progress'
            AND oe.status = 'in_progress'
            AND oe.worker_id = rb.worker_id
            THEN oe.available_at
          WHEN rb.status = 'incomplete'
            AND rb.next_retry_at IS NULL
            THEN oe.available_at
          ELSE COALESCE(rb.next_retry_at, oe.available_at)
        END
    FROM release_bindings AS rb
    WHERE oe.event_type = 'release.prepare'
      AND oe.project_id = rb.project_id
      AND oe.payload->>'releaseBindingId' = rb.id;
  END IF;
END $$`;

const HARDEN_RELEASE_BINDINGS = `
DO $$
BEGIN
  IF to_regclass('public.release_bindings') IS NULL THEN
    RETURN;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = to_regclass('public.release_bindings')
      AND conname = 'release_bindings_bound_provider_check'
  ) THEN
    EXECUTE $sql$ALTER TABLE release_bindings
      ADD CONSTRAINT release_bindings_bound_provider_check
      CHECK ((status = 'bound') = (provider_release_id IS NOT NULL))
      NOT VALID$sql$;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = to_regclass('public.release_bindings')
      AND conname = 'release_bindings_incomplete_error_check'
  ) THEN
    EXECUTE $sql$ALTER TABLE release_bindings
      ADD CONSTRAINT release_bindings_incomplete_error_check
      CHECK (
        status <> 'incomplete'
        OR (last_error IS NOT NULL AND char_length(btrim(last_error)) > 0)
      )
      NOT VALID$sql$;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = to_regclass('public.release_bindings')
      AND conname = 'release_bindings_timestamp_order_check'
  ) THEN
    EXECUTE $sql$ALTER TABLE release_bindings
      ADD CONSTRAINT release_bindings_timestamp_order_check
      CHECK (updated_at >= created_at)
      NOT VALID$sql$;
  END IF;

  BEGIN
    EXECUTE $sql$ALTER TABLE release_bindings
      VALIDATE CONSTRAINT release_bindings_bound_provider_check$sql$;
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    EXECUTE $sql$ALTER TABLE release_bindings
      VALIDATE CONSTRAINT release_bindings_incomplete_error_check$sql$;
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    EXECUTE $sql$ALTER TABLE release_bindings
      VALIDATE CONSTRAINT release_bindings_timestamp_order_check$sql$;
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END $$`;

export const HARDENING_MIGRATION: Migration = Object.freeze({
  version: 6,
  name: "github-release-hardening",
  statements: Object.freeze([
    HARDEN_GITHUB_CHANGE_SYNC,
    HARDEN_GITHUB_PR_NUMBER,
    HARDEN_RELEASE_BINDINGS,
    MIGRATE_LEGACY_RELEASE_BINDING_OUTBOX,
  ]),
});

export const HARDENING_SCHEMA_VERSION = 6;