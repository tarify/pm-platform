import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { PostgresStorage } from "@pm-platform/storage";
import type {
  MigrationResult,
  SqlQueryResult,
  SqlRunner,
  SqlTransaction,
} from "@pm-platform/storage";

/**
 * Test adapter over PGlite. PGlite has a single connection, so transactions are
 * queued to avoid interleaving BEGIN/COMMIT on the same connection. This makes
 * "concurrent" Storage calls deterministic sequential ones; it does not claim to
 * verify real multi-connection PostgreSQL isolation. Production PgRunner uses a
 * separate pooled client per transaction.
 */
export class PgliteRunner implements SqlRunner {
  private readonly db: PGlite;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(db: PGlite) {
    this.db = db;
  }

  transaction<T>(work: (tx: SqlTransaction) => Promise<T>): Promise<T> {
    const run = this.queue.then(
      () => this.runTransaction(work),
      () => this.runTransaction(work),
    );
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async runTransaction<T>(
    work: (tx: SqlTransaction) => Promise<T>,
  ): Promise<T> {
    await this.db.exec("BEGIN");
    try {
      const tx: SqlTransaction = {
        query: (text, values) => this.query(text, values),
      };
      const result = await work(tx);
      await this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        await this.db.exec("ROLLBACK");
      } catch {
        // Preserve the original error.
      }
      throw error;
    }
  }

  private async query(
    text: string,
    values?: readonly unknown[],
  ): Promise<SqlQueryResult> {
    const result =
      values === undefined
        ? await this.db.query<Record<string, unknown>>(text)
        : await this.db.query<Record<string, unknown>>(text, [...values]);
    return {
      rows: result.rows,
      rowCount: result.rowCount ?? result.affectedRows ?? result.rows.length,
    };
  }
}

export interface StorageFixture {
  readonly dataDir: string;
  readonly db: PGlite;
  readonly runner: PgliteRunner;
  readonly storage: PostgresStorage;
  readonly migrations: MigrationResult;
  close(): Promise<void>;
  cleanup(): Promise<void>;
}

export interface StorageFixtureOptions {
  /**
   * Reopen an existing file-backed data directory (restart scenarios).
   */
  readonly dataDir?: string;
  /**
   * Create a fresh file-backed data directory instead of the shared
   * in-memory migration template. Restart scenarios need real files to reopen.
   */
  readonly fileBacked?: boolean;
}

function dataDirRoot(): string {
  return tmpdir();
}

async function closeDatabase(
  db: PGlite,
  state: { closed: boolean },
): Promise<void> {
  if (state.closed) {
    return;
  }
  state.closed = true;
  await db.close();
}

interface StorageTemplate {
  readonly dump: Blob;
  readonly migrations: MigrationResult;
}

let templatePromise: Promise<StorageTemplate> | undefined;

/**
 * Migrating every fixture costs seconds on PGlite. The fast fixtures therefore
 * load one migrated data-directory dump per worker process instead of running
 * the migration registry again; restart scenarios opt into `fileBacked`.
 */
function storageTemplate(): Promise<StorageTemplate> {
  templatePromise ??= createStorageTemplate().catch((error: unknown) => {
    templatePromise = undefined;
    throw error;
  });
  return templatePromise;
}

async function createStorageTemplate(): Promise<StorageTemplate> {
  const db = new PGlite();
  try {
    const storage = new PostgresStorage(new PgliteRunner(db));
    const migrations = await storage.migrate();
    const dump = await db.dumpDataDir();
    return { dump, migrations };
  } finally {
    await db.close();
  }
}

async function openFileBacked(
  dataDir: string,
): Promise<StorageFixture> {
  const db = new PGlite(dataDir);
  const runner = new PgliteRunner(db);
  const storage = new PostgresStorage(runner);
  const migrations = await storage.migrate();
  return buildFixture(dataDir, db, runner, storage, migrations);
}

function buildFixture(
  dataDir: string,
  db: PGlite,
  runner: PgliteRunner,
  storage: PostgresStorage,
  migrations: MigrationResult,
): StorageFixture {
  const state = { closed: false };
  return {
    dataDir,
    db,
    runner,
    storage,
    migrations,
    async close() {
      await closeDatabase(db, state);
    },
    async cleanup() {
      await closeDatabase(db, state);
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

export async function createStorageFixture(
  options: StorageFixtureOptions = {},
): Promise<StorageFixture> {
  if (options.dataDir !== undefined) {
    return openFileBacked(options.dataDir);
  }
  if (options.fileBacked === true) {
    const dataDir = await mkdtemp(join(dataDirRoot(), "pm-platform-storage-"));
    return openFileBacked(dataDir);
  }
  const template = await storageTemplate();
  const db = await PGlite.create({ loadDataDir: template.dump });
  const runner = new PgliteRunner(db);
  const storage = new PostgresStorage(runner);
  // The in-memory database has no files to persist; the directory only keeps
  // the fixture contract for cleanup and accidental reopen detection.
  const dataDir = await mkdtemp(join(dataDirRoot(), "pm-platform-storage-"));
  return buildFixture(dataDir, db, runner, storage, template.migrations);
}
