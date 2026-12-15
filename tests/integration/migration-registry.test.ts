import { expect, it } from "vitest";
import {
  GIT_MIGRATION,
  LEGACY_MIGRATION,
  MIGRATIONS,
  RELEASE_BINDING_MIGRATION,
  REMOVE_GIT_ASSOCIATION_MIGRATION,
  SCHEMA_VERSION,
} from "@pm-platform/storage";
import { createStorageFixture } from "./helpers/pglite-runner.js";

const SCHEMA_MIGRATIONS = [
  1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
];

// The PM/Git separation dropped the association layer: PM no longer integrates
// with an external Git provider, so its tables must not survive migrations.
it("applies the merged registry once, stays re-entrant and keeps the frozen migrations", async () => {
  const fixture = await createStorageFixture();
  try {
    const { storage, db, runner, migrations } = fixture;
    expect(migrations.appliedVersions).toEqual(SCHEMA_MIGRATIONS);
    expect(migrations.currentVersion).toBe(SCHEMA_VERSION);

    const second = await storage.migrate();
    expect(second.appliedVersions).toEqual([]);
    expect(second.currentVersion).toBe(SCHEMA_VERSION);

    const rows = await db.query<{ version: number }>(
      "SELECT version FROM schema_migrations ORDER BY version",
    );
    expect(rows.rows.map((row) => row.version)).toEqual(SCHEMA_MIGRATIONS);

    for (const migration of [
      GIT_MIGRATION,
      LEGACY_MIGRATION,
      RELEASE_BINDING_MIGRATION,
      REMOVE_GIT_ASSOCIATION_MIGRATION,
    ]) {
      expect(Object.isFrozen(migration)).toBe(true);
      expect(Object.isFrozen(migration.statements)).toBe(true);
      expect(MIGRATIONS.map((entry) => entry.version)).toContain(
        migration.version,
      );
    }

    // The migration is `IF EXISTS` throughout, so replaying it directly is a
    // no-op even though the runner already applied it.
    await runner.transaction(async (tx) => {
      for (const statement of REMOVE_GIT_ASSOCIATION_MIGRATION.statements) {
        await tx.query(statement);
      }
    });

    const removed = await db.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_name IN (
         'change_links', 'changes', 'github_change_sync',
         'github_webhook_receipts', 'release_bindings',
         'repository_bindings', 'repositories', 'workspace_credentials'
       )
       ORDER BY table_name`,
    );
    expect(removed.rows.map((row) => row.table_name)).toEqual([]);

    const kept = await db.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_name IN (
         'legacy_events', 'legacy_imports', 'schema_migrations'
       )
       ORDER BY table_name`,
    );
    expect(kept.rows.map((row) => row.table_name)).toEqual([
      "legacy_events",
      "legacy_imports",
      "schema_migrations",
    ]);

    const trigger = await db.query<{ present: boolean }>(
      `SELECT COUNT(*)::integer > 0 AS present
       FROM pg_trigger WHERE tgname = 'release_bindings_identity_immutable_trigger'`,
    );
    expect(trigger.rows[0]?.present).toBe(false);

    const legacyColumns = await db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_name = 'legacy_events'`,
    );
    expect(
      legacyColumns.rows.map((row) => row.column_name),
    ).toContain("tenant_id");
  } finally {
    await fixture.cleanup();
  }
});
