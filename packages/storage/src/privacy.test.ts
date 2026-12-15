import { describe, expect, it } from "vitest";
import { PostgresStorage } from "./postgres-storage.js";
import { PgRunner } from "./pg-runner.js";
import type {
  PgQueryResultLike,
  PgRunnerClient,
  PgRunnerPool,
} from "./pg-runner.js";
import type { SqlTransaction } from "./sql.js";

class PrivateFakeClient implements PgRunnerClient {
  query(): Promise<PgQueryResultLike> {
    return Promise.resolve({ rows: [], rowCount: 0 });
  }

  release(): void {
    // no-op
  }
}

class PrivateFakePool implements PgRunnerPool {
  readonly options = { password: "must-not-be-readable" };
  readonly #client = new PrivateFakeClient();

  connect(): Promise<PgRunnerClient> {
    return Promise.resolve(this.#client);
  }
}

describe("runtime privacy", () => {
  it("does not expose Pool/runner internals or credentials on instances", async () => {
    const pool = new PrivateFakePool();
    const runner = new PgRunner(pool);
    const storage = new PostgresStorage(runner);

    expect(Object.keys(runner)).toEqual([]);
    expect(Object.keys(storage)).toEqual([]);
    expect(Reflect.ownKeys(runner)).toEqual([]);
    expect(Reflect.ownKeys(storage)).toEqual([]);

    const runnerProbe = runner as unknown as {
      readonly pool?: { readonly options?: { readonly password?: string } };
    };
    expect(runnerProbe.pool).toBeUndefined();

    const storageProbe = storage as unknown as {
      readonly runner?: unknown;
      readonly runAtomic?: unknown;
      readonly rawQuery?: unknown;
      readonly query?: unknown;
      readonly transaction?: unknown;
      readonly sql?: unknown;
    };
    expect(storageProbe.runner).toBeUndefined();
    expect(storageProbe.runAtomic).toBeUndefined();
    expect(storageProbe.rawQuery).toBeUndefined();
    expect(storageProbe.query).toBeUndefined();
    expect(storageProbe.transaction).toBeUndefined();
    expect(storageProbe.sql).toBeUndefined();

    let captured: SqlTransaction | undefined;
    await runner.transaction((tx) => {
      captured = tx;
      return Promise.resolve();
    });
    expect(captured).toBeDefined();
    expect(Object.keys(captured ?? {})).toEqual([]);
    const txProbe = captured as unknown as {
      readonly client?: unknown;
    };
    expect(txProbe.client).toBeUndefined();
  });
});