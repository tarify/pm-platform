import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// An embedded PostgreSQL start/stop costs seconds; under a parallel test run
// it can exceed the default per-test budget.
vi.setConfig({ testTimeout: 60_000 });
import {
  backupEmbeddedDatabase,
  defaultSnapshotDir,
  restoreEmbeddedDatabase,
} from "./backup.js";
import { openEmbeddedDatabase } from "./database.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
    await rm(`${directory}.lock`, { force: true });
  }
});

async function makeDir(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

describe("embedded data directory snapshots", () => {
  it("restores a snapshot over a changed data directory", async () => {
    const dataDir = await makeDir("pm-embedded-backup-");
    const snapshotDir = await makeDir("pm-embedded-snapshot-");

    const database = await openEmbeddedDatabase({ dataDir });
    await database.runner.transaction(async (tx) => {
      await tx.query("CREATE TABLE t (id int primary key)");
      await tx.query("INSERT INTO t VALUES (1)");
    });
    await database.close();

    await backupEmbeddedDatabase({ dataDir, snapshotDir });

    const changed = await openEmbeddedDatabase({ dataDir });
    await changed.runner.transaction((tx) => tx.query("DELETE FROM t"));
    await changed.close();

    await restoreEmbeddedDatabase({ snapshotDir, dataDir });

    const restored = await openEmbeddedDatabase({ dataDir });
    const rows = await restored.runner.transaction((tx) =>
      tx.query("SELECT id FROM t"),
    );
    expect(rows.rows).toHaveLength(1);
    await restored.close();
  }, 60_000);

  it("refuses to snapshot a directory a live process owns", async () => {
    const dataDir = await makeDir("pm-embedded-backup-locked-");
    const snapshotDir = await makeDir("pm-embedded-snapshot-locked-");
    await writeFile(
      `${dataDir}.lock`,
      JSON.stringify({ pid: process.pid, startedAt: "2026-12-12T00:00:00.000Z" }),
      "utf8",
    );
    await expect(
      backupEmbeddedDatabase({ dataDir, snapshotDir }),
    ).rejects.toMatchObject({ reason: "EMBEDDED_BACKUP_FAILED" });
  }, 60_000);

  it("derives the snapshot directory next to the data directory", () => {
    expect(defaultSnapshotDir(join("C:", "pm", "data"))).toBe(
      join("C:", "pm", "data.snapshot"),
    );
  });

  it("keeps the previous snapshot when a backup fails", async () => {
    const dataDir = await makeDir("pm-embedded-backup-missing-");
    const snapshotDir = await makeDir("pm-embedded-snapshot-keep-");
    await expect(
      backupEmbeddedDatabase({ dataDir, snapshotDir }),
    ).resolves.toBeUndefined();
    await expect(
      backupEmbeddedDatabase({
        dataDir: join(dataDir, "missing"),
        snapshotDir,
      }),
    ).rejects.toMatchObject({ reason: "EMBEDDED_BACKUP_FAILED" });
  }, 60_000);
});
