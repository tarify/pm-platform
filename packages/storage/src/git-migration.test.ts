import { describe, expect, it } from "vitest";
import { GIT_MIGRATION, GIT_SCHEMA_VERSION } from "./git-migration.js";
import { MIGRATIONS, SCHEMA_VERSION } from "./schema.js";

const DDL = GIT_MIGRATION.statements.join("\n");
const COMPACT_DDL = DDL.replace(/\s+/gu, " ");
const KEY_DDL = COMPACT_DDL
  .replace(/UNIQUE \(\s+/gu, "UNIQUE (")
  .replace(/\s+\)/gu, ")");

describe("GIT_MIGRATION", () => {
  it("is migration 002 in the merged M1 registry", () => {
    expect(GIT_SCHEMA_VERSION).toBe(2);
    expect(GIT_MIGRATION.version).toBe(2);
    expect(GIT_MIGRATION.name).toBe("repository-change-links");
    expect(SCHEMA_VERSION).toBe(15);
    expect(MIGRATIONS.map((migration) => migration.version)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
    ]);
    expect(GIT_MIGRATION.statements.length).toBeGreaterThan(0);
    for (const statement of GIT_MIGRATION.statements) {
      expect(statement).toMatch(/^(?:CREATE TABLE IF NOT EXISTS|CREATE INDEX IF NOT EXISTS)/u);
    }
  });

  it("creates the four dedicated association tables", () => {
    for (const table of [
      "repositories",
      "repository_bindings",
      "changes",
      "change_links",
    ]) {
      expect(COMPACT_DDL).toContain(`CREATE TABLE IF NOT EXISTS ${table} (`);
    }
  });

  it("declares the frozen natural and tenant-composite keys", () => {
    expect(KEY_DDL).toContain(
      "UNIQUE (tenant_id, provider, provider_repository_id)",
    );
    expect(KEY_DDL).toContain("UNIQUE (project_id, repository_id)");
    expect(KEY_DDL).toContain(
      "UNIQUE (repository_id, kind, provider_change_id)",
    );
    expect(KEY_DDL).toContain("UNIQUE (project_id, item_id, change_id)");
    expect(KEY_DDL).not.toContain("UNIQUE (item_id, change_id)");
    expect(KEY_DDL).toContain("UNIQUE (id, tenant_id)");
    expect(KEY_DDL).toContain("UNIQUE (id, repository_id, tenant_id)");
    expect(KEY_DDL).toContain("UNIQUE (repository_id, id, tenant_id)");
    expect(KEY_DDL).toContain(
      "UNIQUE (project_id, repository_id, tenant_id)",
    );
  });

  it("declares composite tenant foreign keys and binding/change integrity", () => {
    expect(COMPACT_DDL).toContain(
      "REFERENCES projects (id, tenant_id)",
    );
    expect(COMPACT_DDL).toContain(
      "REFERENCES repositories (id, tenant_id)",
    );
    expect(COMPACT_DDL).toContain(
      "REFERENCES changes (repository_id, id, tenant_id)",
    );
    expect(COMPACT_DDL).toContain(
      "REFERENCES repository_bindings (project_id, repository_id, tenant_id)",
    );
    expect(COMPACT_DDL).toContain(
      "FOREIGN KEY (repository_id, change_id, tenant_id)",
    );
    expect(COMPACT_DDL).toContain(
      "item_entity_type TEXT NOT NULL DEFAULT 'item' CHECK (item_entity_type = 'item')",
    );
    expect(COMPACT_DDL).toContain(
      "FOREIGN KEY (project_id, item_entity_type, item_id)",
    );
    expect(COMPACT_DDL).toContain(
      "REFERENCES entities (project_id, entity_type, entity_id)",
    );
  });

  it("freezes the migration object and statement array against root mutation", () => {
    expect(Object.isFrozen(GIT_MIGRATION)).toBe(true);
    expect(Object.isFrozen(GIT_MIGRATION.statements)).toBe(true);
    expect(() =>
      (GIT_MIGRATION.statements as string[]).push("SELECT 1"),
    ).toThrow(TypeError);
    expect(GIT_MIGRATION.statements).toHaveLength(11);
  });

  it("does not put local path or default branch into any unique key", () => {
    const uniqueLines = DDL.split("\n").filter((line) =>
      line.includes("UNIQUE"),
    );
    for (const line of uniqueLines) {
      expect(line).not.toContain("local_path");
      expect(line).not.toContain("default_branch");
    }
    expect(DDL).not.toContain("local_path");
    expect(DDL).not.toContain("default_branch");
  });

  it("uses JSONB data and text timestamps without leaking SQL parameters", () => {
    expect(COMPACT_DDL).toContain("data JSONB NOT NULL");
    expect(COMPACT_DDL).toContain("created_at TEXT NOT NULL");
    expect(COMPACT_DDL).toContain("updated_at TEXT NOT NULL");
    expect(DDL).not.toContain("$1");
    expect(DDL).not.toContain("${");
  });
});
