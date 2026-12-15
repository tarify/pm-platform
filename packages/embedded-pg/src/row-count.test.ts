import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openEmbeddedDatabase } from "./database.js";

vi.setConfig({ testTimeout: 60_000 });

const temporaryDirectories: string[] = [];

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

describe("EmbeddedPgRunner row counts", () => {
  it("reports returned rows for a read and affected rows for a write", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "pm-embedded-rowcount-"));
    temporaryDirectories.push(dataDir);
    const database = await openEmbeddedDatabase({ dataDir });

    await database.runner.transaction(async (tx) => {
      await tx.query("CREATE TABLE t (id int primary key)");
      await tx.query("INSERT INTO t VALUES (1)");
      await tx.query("INSERT INTO t VALUES (2)");
    });

    const read = await database.runner.transaction((tx) =>
      tx.query("SELECT id FROM t"),
    );
    expect(read.rows).toHaveLength(2);
    expect(read.rowCount).toBe(2);

    const empty = await database.runner.transaction((tx) =>
      tx.query("SELECT id FROM t WHERE id = 99"),
    );
    expect(empty.rowCount).toBe(0);

    const written = await database.runner.transaction((tx) =>
      tx.query("INSERT INTO t VALUES (3)"),
    );
    expect(written.rowCount).toBe(1);

    // A write that changes no row reports zero, like the pooled driver.
    const unchanged = await database.runner.transaction((tx) =>
      tx.query("UPDATE t SET id = 99 WHERE id = 12345"),
    );
    expect(unchanged.rowCount).toBe(0);

    // A write that returns rows reports the returned rows, like the pooled
    // driver, and never the engine's affected-row count alone.
    const returning = await database.runner.transaction((tx) =>
      tx.query("UPDATE t SET id = 4 WHERE id = 1 RETURNING id"),
    );
    expect(returning.rows).toHaveLength(1);
    expect(returning.rowCount).toBe(1);

    await database.close();
  });
});
