import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// An embedded PostgreSQL start/stop costs seconds; under a parallel test run
// it can exceed the default per-test budget.
vi.setConfig({ testTimeout: 60_000 });
import { openEmbeddedDatabase } from "./database.js";
import type { EmbeddedDatabase } from "./database.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

async function openDatabase(): Promise<EmbeddedDatabase> {
  const dataDir = await mkdtemp(join(tmpdir(), "pm-embedded-runner-"));
  temporaryDirectories.push(dataDir);
  return openEmbeddedDatabase({ dataDir });
}

describe("EmbeddedPgRunner", () => {
  it("commits a transaction and reads the rows back", async () => {
    const database = await openDatabase();
    await database.runner.transaction(async (tx) => {
      await tx.query("CREATE TABLE t (id int primary key)");
      await tx.query("INSERT INTO t VALUES ($1)", [1]);
    });
    const rows = await database.runner.transaction((tx) =>
      tx.query("SELECT id FROM t"),
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]?.["id"]).toBe(1);
    await database.close();
  });

  it("rolls back a failing transaction and keeps the original error", async () => {
    const database = await openDatabase();
    await database.runner.transaction((tx) =>
      tx.query("CREATE TABLE t (id int)"),
    );
    const failure = new Error("work failed");
    await expect(
      database.runner.transaction(async (tx) => {
        await tx.query("INSERT INTO t VALUES (1)");
        throw failure;
      }),
    ).rejects.toBe(failure);
    const rows = await database.runner.transaction((tx) =>
      tx.query("SELECT id FROM t"),
    );
    expect(rows.rows).toHaveLength(0);
    await database.close();
  });

  it("serializes concurrent transactions on the single connection", async () => {
    const database = await openDatabase();
    await database.runner.transaction((tx) =>
      tx.query("CREATE TABLE t (id int)"),
    );
    await Promise.all(
      Array.from({ length: 10 }, () =>
        database.runner.transaction((tx) =>
          tx.query("INSERT INTO t VALUES (1)"),
        ),
      ),
    );
    const rows = await database.runner.transaction((tx) =>
      tx.query("SELECT count(*)::int AS total FROM t"),
    );
    expect(Number(rows.rows[0]?.["total"])).toBe(10);
    await database.close();
  });

  it("releases the data directory lock when the database closes", async () => {
    const database = await openDatabase();
    await database.close();
    const reopened = await openEmbeddedDatabase({
      dataDir: database.dataDir,
    });
    await reopened.close();
  });
});
