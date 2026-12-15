/**
 * Embedded PostgreSQL transaction runner (embedded storage).
 *
 * The runner implements the same minimal `SqlRunner`/`SqlTransaction` port
 * that `packages/storage` consumes for production PostgreSQL, so the same
 * SQL, migrations and domain behaviour run unchanged. `packages/storage`
 * itself stays driver agnostic and does not depend on PGlite.
 *
 * PGlite is a single-connection engine: concurrent transactions would
 * interleave BEGIN/COMMIT on one connection. Every transaction is therefore
 * queued, which serializes writers and keeps revision, idempotency and audit
 * semantics identical to the pooled production runner.
 */
import type {
  SqlQueryResult,
  SqlRow,
  SqlRunner,
  SqlTransaction,
} from "@pm-platform/storage";

/**
 * The minimal engine surface the runner needs. It keeps the public API free
 * of driver types.
 */
export interface EmbeddedEngine {
  exec(query: string): Promise<unknown>;
  query(
    query: string,
    params?: unknown[],
  ): Promise<{
    readonly rows: readonly Record<string, unknown>[];
    readonly affectedRows: number | undefined;
  }>;
}

export class EmbeddedPgRunner implements SqlRunner {
  readonly #engine: EmbeddedEngine;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(engine: EmbeddedEngine) {
    this.#engine = engine;
  }

  /**
   * Runs `work` inside one logical transaction on the single connection.
   *
   * A failing work item rolls the transaction back and rethrows the original
   * error; a failing ROLLBACK never masks the original cause.
   */
  transaction<T>(work: (tx: SqlTransaction) => Promise<T>): Promise<T> {
    const run = this.#queue.then(
      () => this.#runTransaction(work),
      () => this.#runTransaction(work),
    );
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #runTransaction<T>(
    work: (tx: SqlTransaction) => Promise<T>,
  ): Promise<T> {
    await this.#engine.exec("BEGIN");
    try {
      const tx: SqlTransaction = {
        query: (text, values) => this.#query(text, values),
      };
      const result = await work(tx);
      await this.#engine.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        await this.#engine.exec("ROLLBACK");
      } catch {
        // Preserve the original error.
      }
      throw error;
    }
  }

  async #query(
    text: string,
    values?: readonly unknown[],
  ): Promise<SqlQueryResult> {
    const result = await this.#engine.query(
      text,
      values === undefined ? undefined : [...values],
    );
    const rows: readonly SqlRow[] = result.rows.map((row) => ({ ...row }));
    // The pooled driver reports the number of returned rows for a query and
    // the number of affected rows for a write. The embedded engine reports
    // affected rows only, so a returned row count must win when the statement
    // produced rows: a SELECT must not look like it changed nothing.
    const rowCount =
      rows.length > 0 ? rows.length : (result.affectedRows ?? 0);
    return {
      rows,
      rowCount,
    };
  }
}
