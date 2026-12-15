/**
 * Minimal SQL port.
 *
 * The port exists so Storage can run against the production PostgreSQL pool and
 * against a test adapter without depending on a specific driver. It is not
 * exposed through HTTP/MCP/tool surfaces: Storage itself never accepts SQL text,
 * table names or identifiers from a caller, and all values are parameterized.
 */
export type SqlRow = Readonly<Record<string, unknown>>;

export interface SqlQueryResult {
  readonly rows: readonly SqlRow[];
  readonly rowCount: number;
}

export interface SqlQueryable {
  query(
    text: string,
    values?: readonly unknown[],
  ): Promise<SqlQueryResult>;
}

export type SqlTransaction = SqlQueryable;

export interface SqlRunner {
  /**
   * Runs `work` inside one logical transaction. Implementations must use one
   * connection/client for BEGIN, every query, COMMIT and ROLLBACK, and must
   * release it afterwards. Errors roll the transaction back and are rethrown.
   */
  transaction<T>(work: (tx: SqlTransaction) => Promise<T>): Promise<T>;
}