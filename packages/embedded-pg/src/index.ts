/**
 * @pm-platform/embedded-pg — the embedded PostgreSQL adapter for the solo
 * deployment profile (Solo).
 *
 * The package implements the same minimal `SqlRunner` port that
 * `packages/storage` consumes for production PostgreSQL, so migrations, domain
 * behaviour, revision, idempotency, audit and Outbox semantics are unchanged.
 * `packages/storage` stays driver agnostic and does not depend on PGlite.
 *
 * The package owns two guarantees the engine itself does not provide: one
 * process per data directory, and snapshots that do not need `pg_dump`.
 */
export {
  EMBEDDED_PG_ERROR_MESSAGES,
  EMBEDDED_PG_ERROR_REASONS,
  EmbeddedPgError,
  type EmbeddedPgErrorReason,
} from "./errors.js";
export {
  acquireDataDirectoryLock,
  createProcessLivenessProbe,
  readDataDirectoryLock,
  type AcquireDataDirectoryLockOptions,
  type DataDirectoryLock,
  type ProcessKill,
  type ProcessLivenessProbe,
} from "./lock.js";
export {
  EmbeddedPgRunner,
  type EmbeddedEngine,
} from "./runner.js";
export {
  openEmbeddedDatabase,
  type EmbeddedDatabase,
  type OpenEmbeddedDatabaseOptions,
} from "./database.js";
export {
  backupEmbeddedDatabase,
  defaultSnapshotDir,
  restoreEmbeddedDatabase,
  type EmbeddedBackupOptions,
  type EmbeddedRestoreOptions,
} from "./backup.js";
