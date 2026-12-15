/**
 * Data directory exclusivity for the embedded PostgreSQL adapter
 * (Solo).
 *
 * PGlite provides no cross-process exclusion: two independent processes can
 * open the same data directory and both write, which silently diverges their
 * state. The exclusive lock is therefore a correctness requirement, not an
 * optimization.
 *
 * The lock is a sibling file next to the data directory. It is created
 * exclusively, records the owning pid, and is removed only by its owner. A
 * lock whose owner is gone is stale and may be reclaimed; a lock that cannot
 * be parsed is never deleted automatically, because deleting it could let a
 * second process start while the first one is still running.
 */
import { link, readFile, mkdir, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { EmbeddedPgError } from "./errors.js";

/** A held data directory lock. */
export interface DataDirectoryLock {
  /** Absolute path of the lock file. */
  readonly path: string;
  /** Pid of the process that owns the lock. */
  readonly pid: number;
  release(): Promise<void>;
}

export interface AcquireDataDirectoryLockOptions {
  /** Overrides the lock file path; defaults to `<dataDir>.lock`. */
  readonly lockPath?: string;
  /** Overrides the liveness probe; defaults to a `process.kill(pid, 0)` check. */
  readonly isProcessAlive?: (pid: number) => boolean;
}

interface LockRecord {
  readonly pid: number;
  readonly startedAt: string;
}

/** The signal probe used to test whether a pid is still alive. */
export type ProcessLivenessProbe = (pid: number) => boolean;

/** The kill call the liveness probe uses; replaceable for tests. */
export type ProcessKill = (pid: number, signal: number) => void;

/**
 * Builds a liveness probe.
 *
 * A process that exists but belongs to another user answers with EPERM, which
 * still means the process is alive and the directory stays locked. Only
 * ESRCH proves that the owner is gone.
 */
export function createProcessLivenessProbe(
  kill: ProcessKill = (pid, signal) => {
    process.kill(pid, signal);
  },
): ProcessLivenessProbe {
  return (pid: number): boolean => {
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      return false;
    }
    try {
      kill(pid, 0);
      return true;
    } catch (error) {
      const code =
        typeof error === "object" &&
        error !== null &&
        "code" in error
          ? error.code
          : undefined;
      // EPERM means the process exists but belongs to another user.
      return code === "EPERM";
    }
  };
}

/**
 * Reads a lock file without deciding what it means.
 *
 * A lock file that cannot be parsed is reported as `invalid` and never
 * removed: deleting it could let a second process open a data directory that
 * a running process still owns.
 */
export async function readDataDirectoryLock(
  path: string,
): Promise<
  | { readonly kind: "absent" }
  | { readonly kind: "invalid" }
  | { readonly kind: "held"; readonly pid: number }
> {
  try {
    const record = await readLockRecord(path);
    if (record === null) {
      return { kind: "absent" };
    }
    return { kind: "held", pid: record.pid };
  } catch (error) {
    if (
      error instanceof EmbeddedPgError &&
      error.reason === "DATA_DIRECTORY_INVALID"
    ) {
      return { kind: "invalid" };
    }
    throw error;
  }
}

function isLockRecord(value: unknown): value is LockRecord {
  return (
    typeof value === "object" &&
    value !== null &&
    "pid" in value &&
    typeof value.pid === "number" &&
    Number.isSafeInteger(value.pid) &&
    value.pid > 0 &&
    "startedAt" in value &&
    typeof value.startedAt === "string"
  );
}

async function readLockRecord(path: string): Promise<LockRecord | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new EmbeddedPgError("DATA_DIRECTORY_INVALID");
  }
  if (!isLockRecord(parsed)) {
    throw new EmbeddedPgError("DATA_DIRECTORY_INVALID");
  }
  return parsed;
}

/**
 * Acquires the exclusive lock for one data directory.
 *
 * Throws `DATA_DIRECTORY_IN_USE` when a live process owns the directory and
 * `DATA_DIRECTORY_INVALID` when the lock file cannot be parsed.
 */
export async function acquireDataDirectoryLock(
  dataDir: string,
  options: AcquireDataDirectoryLockOptions = {},
): Promise<DataDirectoryLock> {
  const path = options.lockPath ?? `${dataDir}.lock`;
  const isProcessAlive = options.isProcessAlive ?? createProcessLivenessProbe();
  await mkdir(dirname(path), { recursive: true });

  const pid = process.pid;
  // The record is written to a temporary file and linked into place: a reader
  // never observes a half-written lock, and a crash in that window cannot
  // leave an empty lock that no process could reclaim.
  const temporaryPath = `${path}.${String(pid)}.tmp`;
  await writeFile(
    temporaryPath,
    JSON.stringify({ pid, startedAt: new Date().toISOString() }),
    "utf8",
  );
  const claim = async (): Promise<boolean> => {
    try {
      await link(temporaryPath, path);
      return true;
    } catch (error) {
      const code =
        typeof error === "object" &&
        error !== null &&
        "code" in error
          ? error.code
          : undefined;
      if (code === "EEXIST") {
        return false;
      }
      throw new EmbeddedPgError("EMBEDDED_OPEN_FAILED", { cause: error });
    }
  };

  try {
    if (!(await claim())) {
      const record = await readLockRecord(path);
      if (record !== null && isProcessAlive(record.pid)) {
        throw new EmbeddedPgError("DATA_DIRECTORY_IN_USE", {
          holderPid: record.pid,
        });
      }
      // The owner is gone: the lock is stale and may be reclaimed once.
      await unlink(path).catch(() => undefined);
      if (!(await claim())) {
        // Another process won the reclaim; it owns the directory now.
        const winner = await readLockRecord(path);
        if (winner === null) {
          throw new EmbeddedPgError("DATA_DIRECTORY_INVALID");
        }
        throw new EmbeddedPgError("DATA_DIRECTORY_IN_USE", {
          holderPid: winner.pid,
        });
      }
    }
  } finally {
    await unlink(temporaryPath).catch(() => undefined);
  }

  return {
    path,
    pid,
    async release(): Promise<void> {
      await unlink(path).catch(() => undefined);
    },
  };
}
