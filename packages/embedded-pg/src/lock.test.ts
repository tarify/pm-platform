import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// An embedded PostgreSQL start/stop costs seconds; under a parallel test run
// it can exceed the default per-test budget.
vi.setConfig({ testTimeout: 60_000 });
import { acquireDataDirectoryLock, createProcessLivenessProbe } from "./lock.js";
import { EmbeddedPgError } from "./errors.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
    await rm(`${directory}.lock`, { force: true });
  }
});

async function makeDataDir(): Promise<string> {
  const dataDir = await mkdtemp(join(tmpdir(), "pm-embedded-lock-"));
  temporaryDirectories.push(dataDir);
  return dataDir;
}

describe("acquireDataDirectoryLock", () => {
  it("refuses a second owner while the first one is alive", async () => {
    const dataDir = await makeDataDir();
    const lock = await acquireDataDirectoryLock(dataDir);
    const error = await acquireDataDirectoryLock(dataDir).then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(EmbeddedPgError);
    expect((error as EmbeddedPgError).reason).toBe("DATA_DIRECTORY_IN_USE");
    expect((error as EmbeddedPgError).holderPid).toBe(process.pid);
    await lock.release();
  });

  it("reclaims a stale lock whose owner is gone", async () => {
    const dataDir = await makeDataDir();
    await writeFile(
      `${dataDir}.lock`,
      JSON.stringify({ pid: 2147483646, startedAt: "2026-01-01T00:00:00.000Z" }),
      "utf8",
    );
    const lock = await acquireDataDirectoryLock(dataDir, {
      isProcessAlive: () => false,
    });
    expect(lock.pid).toBe(process.pid);
    await lock.release();
  });

  it("never deletes a lock file it cannot parse", async () => {
    const dataDir = await makeDataDir();
    const lockPath = `${dataDir}.lock`;
    await writeFile(lockPath, "not-json", "utf8");
    await expect(acquireDataDirectoryLock(dataDir)).rejects.toMatchObject({
      reason: "DATA_DIRECTORY_INVALID",
    });
    expect(existsSync(lockPath)).toBe(true);
  });

  it("treats a foreign-owned process as alive", () => {
    const probe = createProcessLivenessProbe(() => {
      const error = new Error("operation not permitted") as NodeJS.ErrnoException;
      error.code = "EPERM";
      throw error;
    });
    expect(probe(4242)).toBe(true);
  });

  it("treats a missing process as gone", () => {
    const probe = createProcessLivenessProbe(() => {
      const error = new Error("no such process") as NodeJS.ErrnoException;
      error.code = "ESRCH";
      throw error;
    });
    expect(probe(4242)).toBe(false);
  });

  it("never deletes a lock record it cannot accept", async () => {
    const dataDir = await makeDataDir();
    const lockPath = `${dataDir}.lock`;
    await writeFile(
      lockPath,
      JSON.stringify({ pid: 0, startedAt: "2026-01-01T00:00:00.000Z" }),
      "utf8",
    );
    await expect(acquireDataDirectoryLock(dataDir)).rejects.toMatchObject({
      reason: "DATA_DIRECTORY_INVALID",
    });
    expect(existsSync(lockPath)).toBe(true);
  });

  it("frees the lock on release", async () => {
    const dataDir = await makeDataDir();
    const lock = await acquireDataDirectoryLock(dataDir);
    await lock.release();
    expect(existsSync(`${dataDir}.lock`)).toBe(false);
    const second = await acquireDataDirectoryLock(dataDir);
    await second.release();
  });
});
