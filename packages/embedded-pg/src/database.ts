/**
 * Embedded PostgreSQL database handle (Solo).
 *
 * Opening an embedded database always takes the data directory lock first, so
 * two processes can never own the same PM data directory. The returned
 * `runner` is the storage port implementation; `close()` closes the engine
 * and releases the lock.
 */
import { PGlite } from "@electric-sql/pglite";
import { EmbeddedPgError } from "./errors.js";
import { acquireDataDirectoryLock } from "./lock.js";
import type { DataDirectoryLock } from "./lock.js";
import { EmbeddedPgRunner } from "./runner.js";

export interface OpenEmbeddedDatabaseOptions {
  /** Absolute path of the data directory that holds the PM database. */
  readonly dataDir: string;
  /**
   * Set to false only when the caller already owns the directory lock. The
   * default keeps the single-owner guarantee.
   */
  readonly acquireLock?: boolean;
  /** Overrides the lock file path; defaults to `<dataDir>.lock`. */
  readonly lockPath?: string;
}

export interface EmbeddedDatabase {
  readonly dataDir: string;
  readonly runner: EmbeddedPgRunner;
  close(): Promise<void>;
}

export async function openEmbeddedDatabase(
  options: OpenEmbeddedDatabaseOptions,
): Promise<EmbeddedDatabase> {
  const lock: DataDirectoryLock | null =
    options.acquireLock === false
      ? null
      : await acquireDataDirectoryLock(
          options.dataDir,
          options.lockPath === undefined ? {} : { lockPath: options.lockPath },
        );

  let engine: PGlite;
  try {
    engine = new PGlite(options.dataDir);
    await engine.waitReady;
  } catch (error) {
    await lock?.release();
    throw new EmbeddedPgError("EMBEDDED_OPEN_FAILED", { cause: error });
  }

  const runner = new EmbeddedPgRunner({
    exec: (query: string) => engine.exec(query),
    query: async (
      query: string,
      params?: unknown[],
    ): Promise<{
      readonly rows: readonly Record<string, unknown>[];
      readonly affectedRows: number | undefined;
    }> => {
      const result = await engine.query<Record<string, unknown>>(
        query,
        params,
      );
      return {
        rows: result.rows,
        affectedRows: result.affectedRows,
      };
    },
  });

  return {
    dataDir: options.dataDir,
    runner,
    async close(): Promise<void> {
      try {
        await engine.close();
      } finally {
        await lock?.release();
      }
    },
  };
}
