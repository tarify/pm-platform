import { describe, expect, it } from "vitest";
import { StorageError } from "./errors.js";
import { MIGRATIONS, SCHEMA_VERSION, runMigrations } from "./schema.js";
import type { SqlRunner, SqlTransaction } from "./sql.js";

const ALL_SQL = MIGRATIONS.flatMap((migration) => migration.statements).join(
  "\n",
);

describe("schema v1", () => {
  it("declares ordered, unique, non-empty migrations matching SCHEMA_VERSION", () => {
    expect(MIGRATIONS.length).toBeGreaterThan(0);
    expect(SCHEMA_VERSION).toBe(
      MIGRATIONS[MIGRATIONS.length - 1]?.version,
    );
    const versions = MIGRATIONS.map((migration) => migration.version);
    expect(versions).toEqual([...versions].sort((a, b) => a - b));
    expect(new Set(versions).size).toBe(versions.length);
    expect(Object.isFrozen(MIGRATIONS)).toBe(true);
    for (const migration of MIGRATIONS) {
      expect(Object.isFrozen(migration)).toBe(true);
      expect(Object.isFrozen(migration.statements)).toBe(true);
      expect(migration.name.length).toBeGreaterThan(0);
      expect(migration.statements.length).toBeGreaterThan(0);
    }
  });

  it("includes every required table and constraint", () => {
    for (const table of [
      "projects",
      "principals",
      "memberships",
      "entities",
      "audit_events",
      "idempotency_records",
      "outbox_events",
    ]) {
      expect(ALL_SQL).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
    }
    expect(ALL_SQL).toContain("UNIQUE (id, tenant_id)");
    expect(ALL_SQL).toContain("FOREIGN KEY (project_id, tenant_id)");
    expect(ALL_SQL).toContain("FOREIGN KEY (principal_id, tenant_id)");
    expect(ALL_SQL).toContain("CHECK (revision >= 1)");
    expect(ALL_SQL).toContain("UNIQUE (project_id, principal_id)");
    expect(ALL_SQL).toContain(
      "CONSTRAINT idempotency_records_pkey PRIMARY KEY (project_id, key)",
    );
  });

  it("enforces audit append-only and uses static schema identifiers", () => {
    expect(ALL_SQL).toContain("BEFORE UPDATE OR DELETE ON audit_events");
    expect(ALL_SQL).toContain("BEFORE TRUNCATE ON audit_events");
    expect(ALL_SQL).toContain("RAISE EXCEPTION 'audit_events is append-only'");
    expect(ALL_SQL).toContain("principals_tenant_auth_subject_key");
    for (const migration of MIGRATIONS.filter((entry) => entry.version !== 14)) {
      expect(migration.statements.join("\n")).not.toMatch(/drop table/iu);
    }
  });

  it("removes the Git association tables in child-before-parent order (D095)", () => {
    const migration = MIGRATIONS.find((entry) => entry.version === 14);
    expect(migration?.name).toBe("remove-git-association");
    const sql = (migration?.statements ?? []).join("\n");
    for (const table of [
      "change_links",
      "github_change_sync",
      "github_webhook_receipts",
      "release_bindings",
      "workspace_credentials",
      "changes",
      "repository_bindings",
      "repositories",
    ]) {
      expect(sql).toContain(`DROP TABLE IF EXISTS ${table}`);
    }
    expect(sql.indexOf("change_links")).toBeLessThan(sql.indexOf("repositories"));
  });

  it("adds migration 13 for browser agent authorization codes (Solo)", () => {
    const migration = MIGRATIONS.find((entry) => entry.version === 13);
    expect(migration).toBeDefined();
    expect(migration?.name).toBe("agent-browser-authorization-codes");
    const sql = (migration?.statements ?? []).join("\n");
    expect(sql).toContain(
      "CREATE TABLE IF NOT EXISTS agent_authorization_codes",
    );
    for (const column of [
      "id TEXT PRIMARY KEY",
      "tenant_id TEXT NOT NULL",
      "user_principal_id TEXT NOT NULL",
      "agent_principal_id TEXT NOT NULL",
      "project_id TEXT NOT NULL",
      "code_hash TEXT NOT NULL",
      "code_challenge TEXT NOT NULL",
      "redirect_uri TEXT NOT NULL",
      "client_id TEXT NOT NULL",
      "label TEXT",
      "created_at TEXT NOT NULL",
      "expires_at TEXT NOT NULL",
      "consumed_at TEXT",
    ]) {
      expect(sql).toContain(column);
    }
    expect(sql).toContain(
      "CONSTRAINT agent_authorization_codes_code_hash_key UNIQUE (code_hash)",
    );
    expect(sql).toContain("FOREIGN KEY (user_principal_id, tenant_id)");
    expect(sql).toContain("FOREIGN KEY (agent_principal_id, tenant_id)");
    expect(sql).toContain("FOREIGN KEY (project_id, tenant_id)");
    expect(sql).toContain("agent_authorization_codes_expires_idx");
    expect(sql).toContain("agent_authorization_codes_user_project_idx");
    // Only a digest is stored: no plaintext code or verifier column exists.
    expect(sql).not.toMatch(/\bcode TEXT/);
    expect(sql).not.toMatch(/code_verifier/);
    // Every statement is idempotent, so a re-run after a partial deploy is safe.
    for (const statement of migration?.statements ?? []) {
      expect(statement).toMatch(/IF NOT EXISTS/u);
    }
  });

  it("wraps migration-state read failures without echoing the database error", async () => {
    let transactionCount = 0;
    const runner: SqlRunner = {
      transaction<T>(work: (tx: SqlTransaction) => Promise<T>): Promise<T> {
        transactionCount += 1;
        const tx: SqlTransaction = {
          query(text: string) {
            if (text.includes("MAX(version)")) {
              return Promise.reject(new Error("raw database detail"));
            }
            return Promise.resolve({ rows: [], rowCount: 0 });
          },
        };
        return work(tx);
      },
    };

    try {
      await runMigrations(runner);
    } catch (error) {
      expect(error).toBeInstanceOf(StorageError);
      expect((error as StorageError).code).toBe("MIGRATION_FAILED");
      expect((error as StorageError).message).toBe(
        "Migration state could not be read.",
      );
      expect((error as StorageError).message).not.toContain(
        "raw database detail",
      );
      expect(transactionCount).toBeGreaterThan(0);
      return;
    }
    throw new Error("Expected MIGRATION_FAILED.");
  });

  it("rejects a newer database schema before applying migrations", async () => {
    const statements: string[] = [];
    const runner: SqlRunner = {
      transaction<T>(work: (tx: SqlTransaction) => Promise<T>): Promise<T> {
        const tx: SqlTransaction = {
          query(text: string) {
            statements.push(text);
            if (text.includes("MAX(version)")) {
              return Promise.resolve({
                rows: [{ version: SCHEMA_VERSION + 1 }],
                rowCount: 1,
              });
            }
            return Promise.resolve({ rows: [], rowCount: 0 });
          },
        };
        return work(tx);
      },
    };

    await expect(runMigrations(runner)).rejects.toMatchObject({
      code: "MIGRATION_FAILED",
      message: "The database schema is newer than this application.",
    });
    expect(statements.some((sql) => sql.includes("INSERT INTO"))).toBe(false);
    expect(
      statements.filter((sql) => sql.includes("MAX(version)")),
    ).toHaveLength(1);
  });
});
