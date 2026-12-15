import { describe, expect, it } from "vitest";
import { PgRunner } from "./pg-runner.js";
import type {
  PgQueryResultLike,
  PgRunnerClient,
  PgRunnerPool,
} from "./pg-runner.js";

interface RecordedQuery {
  readonly text: string;
  readonly values?: readonly unknown[];
}

class FakeClient implements PgRunnerClient {
  readonly calls: RecordedQuery[] = [];
  readonly releaseArgs: Array<Error | undefined> = [];
  releaseCount = 0;
  private readonly failOn: ReadonlySet<string>;

  constructor(failOn: ReadonlySet<string> = new Set<string>()) {
    this.failOn = failOn;
  }

  query(
    text: string,
    values?: readonly unknown[],
  ): Promise<PgQueryResultLike> {
    this.calls.push(
      values === undefined ? { text } : { text, values },
    );
    if (this.failOn.has(text)) {
      return Promise.reject(new Error(`forced failure: ${text}`));
    }
    if (text.startsWith("SELECT")) {
      return Promise.resolve({ rows: [{ value: "ok" }], rowCount: 1 });
    }
    return Promise.resolve({ rows: [], rowCount: null });
  }

  release(error?: Error): void {
    this.releaseCount += 1;
    this.releaseArgs.push(error);
  }
}

class FakePool implements PgRunnerPool {
  readonly clients: readonly FakeClient[];
  poolQueryCalls = 0;
  endCalls = 0;
  private nextClient = 0;

  constructor(clients: readonly FakeClient[]) {
    this.clients = clients;
  }

  connect(): Promise<PgRunnerClient> {
    const client = this.clients[this.nextClient];
    if (client === undefined) {
      return Promise.reject(new Error("no fake client left"));
    }
    this.nextClient += 1;
    return Promise.resolve(client);
  }

  query(): Promise<PgQueryResultLike> {
    this.poolQueryCalls += 1;
    return Promise.reject(
      new Error("pool.query must not be used for a transaction"),
    );
  }

  end(): Promise<void> {
    this.endCalls += 1;
    return Promise.resolve();
  }
}

describe("PgRunner", () => {
  it("uses one client for BEGIN/query/COMMIT and releases it", async () => {
    const client = new FakeClient();
    const pool = new FakePool([client]);
    const runner = new PgRunner(pool);

    const result = await runner.transaction(async (tx) => {
      const queryResult = await tx.query("SELECT $1", ["value"]);
      expect(queryResult.rows).toEqual([{ value: "ok" }]);
      return "result";
    });

    expect(result).toBe("result");
    expect(client.calls.map((call) => call.text)).toEqual([
      "BEGIN",
      "SELECT $1",
      "COMMIT",
    ]);
    expect(client.calls[1]?.values).toEqual(["value"]);
    expect(client.releaseCount).toBe(1);
    expect(client.releaseArgs).toEqual([undefined]);
    expect(pool.poolQueryCalls).toBe(0);
  });

  it("rolls back and rethrows the original error from the transaction body", async () => {
    const client = new FakeClient();
    const runner = new PgRunner(new FakePool([client]));
    const failure = new Error("business failure");

    await expect(
      runner.transaction(async (tx) => {
        await tx.query("SELECT 1");
        throw failure;
      }),
    ).rejects.toBe(failure);

    expect(client.calls.map((call) => call.text)).toEqual([
      "BEGIN",
      "SELECT 1",
      "ROLLBACK",
    ]);
    expect(client.releaseCount).toBe(1);
    expect(client.releaseArgs).toEqual([undefined]);
  });

  it("attempts ROLLBACK when COMMIT fails and still releases", async () => {
    const client = new FakeClient(new Set(["COMMIT"]));
    const runner = new PgRunner(new FakePool([client]));

    await expect(
      runner.transaction(() => Promise.resolve("ignored")),
    ).rejects.toThrow("forced failure: COMMIT");

    expect(client.calls.map((call) => call.text)).toEqual([
      "BEGIN",
      "COMMIT",
      "ROLLBACK",
    ]);
    expect(client.releaseCount).toBe(1);
  });

  it("releases with the rollback error when ROLLBACK itself fails", async () => {
    const client = new FakeClient(new Set(["ROLLBACK"]));
    const runner = new PgRunner(new FakePool([client]));
    const original = new Error("business failure");

    await expect(
      runner.transaction(async (tx) => {
        await tx.query("SELECT 1");
        throw original;
      }),
    ).rejects.toBe(original);

    expect(client.calls.map((call) => call.text)).toEqual([
      "BEGIN",
      "SELECT 1",
      "ROLLBACK",
    ]);
    expect(client.releaseCount).toBe(1);
    expect(client.releaseArgs[0]).toBeInstanceOf(Error);
    expect(client.releaseArgs[0]?.message).toContain(
      "forced failure: ROLLBACK",
    );
  });

  it("releases without ROLLBACK when BEGIN itself fails", async () => {
    const client = new FakeClient(new Set(["BEGIN"]));
    const runner = new PgRunner(new FakePool([client]));
    let workRan = false;

    await expect(
      runner.transaction(() => {
        workRan = true;
        return Promise.resolve();
      }),
    ).rejects.toThrow("forced failure: BEGIN");

    expect(workRan).toBe(false);
    expect(client.calls.map((call) => call.text)).toEqual(["BEGIN"]);
    expect(client.releaseCount).toBe(1);
  });

  it("normalizes a null rowCount to the number of returned rows", async () => {
    const client = new FakeClient();
    const runner = new PgRunner(new FakePool([client]));

    const result = await runner.transaction(async (tx) =>
      tx.query("SELECT 1"),
    );

    expect(result.rowCount).toBe(1);
    expect(result.rows).toHaveLength(1);
  });

  it("uses a separate client per transaction and closes the pool", async () => {
    const first = new FakeClient();
    const second = new FakeClient();
    const pool = new FakePool([first, second]);
    const runner = new PgRunner(pool);

    await runner.transaction(async (tx) => {
      await tx.query("SELECT 1");
    });
    await runner.transaction(async (tx) => {
      await tx.query("SELECT 2");
    });
    await runner.close();

    expect(first.calls.map((call) => call.text)).toEqual([
      "BEGIN",
      "SELECT 1",
      "COMMIT",
    ]);
    expect(second.calls.map((call) => call.text)).toEqual([
      "BEGIN",
      "SELECT 2",
      "COMMIT",
    ]);
    expect(first.releaseCount).toBe(1);
    expect(second.releaseCount).toBe(1);
    expect(pool.endCalls).toBe(1);
  });
});