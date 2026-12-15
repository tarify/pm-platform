/**
 * Production PostgreSQL runner.
 *
 * One transaction always uses one pooled client:
 * `pool.connect()` -> BEGIN -> queries -> COMMIT, or ROLLBACK on any error, and
 * always `client.release()` in `finally`. `pool.query` is never used to run a
 * transaction, because each `pool.query` may use a different connection.
 *
 * The pool and client references are ECMAScript `#private` fields: they are not
 * own enumerable properties, so `Object.keys()` and ordinary property access
 * cannot reach the pool, its options/password or the raw client. If ROLLBACK
 * itself fails, the connection is released with the rollback error so
 * node-postgres destroys it instead of returning a potentially broken session
 * to the pool.
 */
import { Pool } from "pg";
import type { PoolConfig } from "pg";
import type {
  SqlQueryResult,
  SqlRunner,
  SqlTransaction,
} from "./sql.js";

export interface PgQueryResultLike {
  readonly rows: readonly Readonly<Record<string, unknown>>[];
  readonly rowCount?: number | null;
}

/**
 * Structural client surface used by PgRunner. It is exported mainly so tests and
 * embedding hosts can provide a fake or wrapped client; it is not a Storage
 * query surface and is never accepted from an HTTP/MCP/tool request.
 */
export interface PgRunnerClient {
  query(
    text: string,
    values?: readonly unknown[],
  ): Promise<PgQueryResultLike>;
  release(error?: Error): void;
}

export interface PgRunnerPool {
  connect(): Promise<PgRunnerClient>;
  end?(): Promise<void>;
}

export interface PgRunnerConfig {
  readonly connectionString?: string;
  readonly host?: string;
  readonly port?: number;
  readonly user?: string;
  readonly password?: string;
  readonly database?: string;
  readonly ssl?: boolean;
  readonly max?: number;
  readonly idleTimeoutMillis?: number;
  readonly connectionTimeoutMillis?: number;
  readonly applicationName?: string;
}

function toSqlQueryResult(result: PgQueryResultLike): SqlQueryResult {
  const rowCount =
    typeof result.rowCount === "number" ? result.rowCount : result.rows.length;
  return { rows: result.rows, rowCount };
}

class PgTransaction implements SqlTransaction {
  readonly #client: PgRunnerClient;

  constructor(client: PgRunnerClient) {
    this.#client = client;
  }

  async query(
    text: string,
    values?: readonly unknown[],
  ): Promise<SqlQueryResult> {
    const result =
      values === undefined
        ? await this.#client.query(text)
        : await this.#client.query(text, values);
    return toSqlQueryResult(result);
  }
}

export class PgRunner implements SqlRunner {
  readonly #pool: PgRunnerPool;

  /**
   * Creates a runner over an existing pool-like object. Prefer `fromConfig` for
   * production use; the constructor is exported for hosts that manage the pool
   * themselves and for focused transaction unit tests.
   */
  constructor(pool: PgRunnerPool) {
    this.#pool = pool;
  }

  static fromConfig(config: PgRunnerConfig): PgRunner {
    const poolConfig: PoolConfig = {
      connectionString: config.connectionString,
      host: config.host,
      port: config.port,
      user: config.user,
      password: config.password,
      database: config.database,
      ssl: config.ssl,
      max: config.max,
      idleTimeoutMillis: config.idleTimeoutMillis,
      connectionTimeoutMillis: config.connectionTimeoutMillis,
      application_name: config.applicationName,
    };
    const pool = new Pool(poolConfig);
    return new PgRunner(pool);
  }

  async transaction<T>(work: (tx: SqlTransaction) => Promise<T>): Promise<T> {
    const client = await this.#pool.connect();
    let transactionOpen = false;
    let released = false;

    const release = (error?: Error): void => {
      if (released) {
        return;
      }
      released = true;
      if (error === undefined) {
        client.release();
      } else {
        client.release(error);
      }
    };

    try {
      await client.query("BEGIN");
      transactionOpen = true;
      const result = await work(new PgTransaction(client));
      await client.query("COMMIT");
      transactionOpen = false;
      return result;
    } catch (error) {
      if (transactionOpen) {
        try {
          await client.query("ROLLBACK");
        } catch (rollbackError) {
          // A failed ROLLBACK means the session state is not trustworthy.
          // Pass the error to release so node-postgres destroys the connection.
          try {
            release(
              rollbackError instanceof Error
                ? rollbackError
                : new Error("ROLLBACK failed."),
            );
          } catch {
            // Preserve the original transaction error.
          }
          throw error;
        }
      }
      throw error;
    } finally {
      release();
    }
  }

  async close(): Promise<void> {
    if (this.#pool.end !== undefined) {
      await this.#pool.end();
    }
  }
}