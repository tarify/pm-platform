/**
 * Data directory snapshots for the embedded PostgreSQL adapter (Solo).
 *
 * `pg_dump` only exists for a PostgreSQL daemon, so the embedded data
 * directory is snapshotted as a directory copy. A snapshot is staged next to
 * its target and swapped in afterwards, so a failed copy never leaves a
 * half-written snapshot behind.
 *
 * Windows releases directory handles lazily: a remove or a copy that follows a
 * delete can fail with EPERM/EBUSY for a moment. Both operations therefore
 * retry a bounded number of times before the snapshot is declared failed.
 */
import { cp, mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { EmbeddedPgError } from "./errors.js";
import {
  createProcessLivenessProbe,
  readDataDirectoryLock,
} from "./lock.js";

export interface EmbeddedBackupOptions {
  /** The live data directory that is snapshotted. */
  readonly dataDir: string;
  /** Directory that receives the snapshot. */
  readonly snapshotDir: string;
}

export interface EmbeddedRestoreOptions {
  /** A previously created snapshot directory. */
  readonly snapshotDir: string;
  /** The data directory the snapshot is restored into. */
  readonly dataDir: string;
}

const BUSY_CODES: readonly string[] = ["EPERM", "EBUSY", "ENOTEMPTY"];
const RETRY_ATTEMPTS = 5;

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined;
}

async function retryOnBusy(operation: () => Promise<void>): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < RETRY_ATTEMPTS; attempt += 1) {
    try {
      await operation();
      return;
    } catch (error) {
      const code = errorCode(error);
      if (code === undefined || !BUSY_CODES.includes(code)) {
        throw error;
      }
      lastError = error;
      await new Promise((resolve) => {
        setTimeout(resolve, 50 * (attempt + 1));
      });
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("The embedded data directory stayed busy.");
}

/**
 * Refuses to copy a directory that a live process still owns.
 *
 * A snapshot of a running database is not a consistent copy, so the data
 * directory lock is checked before anything is read.
 */
async function assertDirectoryIsIdle(
  dataDir: string,
  failureReason: "EMBEDDED_BACKUP_FAILED" | "EMBEDDED_RESTORE_FAILED",
): Promise<void> {
  const lock = await readDataDirectoryLock(`${dataDir}.lock`);
  if (lock.kind === "absent") {
    return;
  }
  if (lock.kind === "invalid") {
    throw new EmbeddedPgError(failureReason);
  }
  if (createProcessLivenessProbe()(lock.pid)) {
    throw new EmbeddedPgError(failureReason, { holderPid: lock.pid });
  }
}

async function swapIn(
  source: string,
  target: string,
  failureReason: "EMBEDDED_BACKUP_FAILED" | "EMBEDDED_RESTORE_FAILED",
): Promise<void> {
  const staging = `${target}.staging-${randomUUID().slice(0, 8)}`;
  try {
    await mkdir(dirname(target), { recursive: true });
    await rm(staging, { recursive: true, force: true });
    await cp(source, staging, { recursive: true, force: true });
    await retryOnBusy(async () => {
      await rm(target, { recursive: true, force: true });
    });
    await retryOnBusy(async () => {
      await cp(staging, target, { recursive: true, force: true });
    });
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw new EmbeddedPgError(failureReason, { cause: error });
  }
}

/**
 * Snapshots a data directory. The service must be stopped first: the copy is
 * only consistent while no other process owns the directory.
 */
export async function backupEmbeddedDatabase(
  options: EmbeddedBackupOptions,
): Promise<void> {
  await assertDirectoryIsIdle(options.dataDir, "EMBEDDED_BACKUP_FAILED");
  await swapIn(
    options.dataDir,
    options.snapshotDir,
    "EMBEDDED_BACKUP_FAILED",
  );
}

/** Restores a snapshot into a data directory, replacing its current content. */
export async function restoreEmbeddedDatabase(
  options: EmbeddedRestoreOptions,
): Promise<void> {
  await assertDirectoryIsIdle(options.dataDir, "EMBEDDED_RESTORE_FAILED");
  await swapIn(
    options.snapshotDir,
    options.dataDir,
    "EMBEDDED_RESTORE_FAILED",
  );
}

/** Default snapshot location for a data directory. */
export function defaultSnapshotDir(dataDir: string): string {
  const name = dataDir.split(/[\\/]/u).pop() ?? "data";
  return join(dirname(dataDir), `${name}.snapshot`);
}
