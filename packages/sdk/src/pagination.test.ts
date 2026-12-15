import { describe, expect, it } from "vitest";
import { paginate } from "./index.js";
import type { ApiEntityList, ApiEntityRecord } from "./index.js";

type TestEntity = { readonly id: string };

function record(id: string): ApiEntityRecord<TestEntity> {
  return {
    projectId: "P1",
    entityType: "item",
    entityId: id,
    data: { id },
    createdAt: "2026-12-03T00:00:00.000Z",
    updatedAt: "2026-12-03T00:00:00.000Z",
    version: 1,
  };
}

function page(
  ids: readonly string[],
  nextCursor: string | null,
): ApiEntityList<TestEntity> {
  return { items: ids.map(record), nextCursor };
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const collected: T[] = [];
  for await (const item of iterable) {
    collected.push(item);
  }
  return collected;
}

describe("paginate", () => {
  it("returns an async iterable iterator", () => {
    const iterator = paginate(() => Promise.resolve(page([], null)));
    expect(iterator[Symbol.asyncIterator]()).toBe(iterator);
  });

  it("supports zero pages", async () => {
    const cursors: Array<string | undefined> = [];

    const collected = await collect(
      paginate((cursor) => {
        cursors.push(cursor);
        return Promise.resolve(page([], null));
      }),
    );

    expect(collected).toEqual([]);
    expect(cursors).toEqual([undefined]);
  });

  it("supports a single page", async () => {
    const cursors: Array<string | undefined> = [];

    const collected = await collect(
      paginate((cursor) => {
        cursors.push(cursor);
        return Promise.resolve(page(["I1", "I2"], null));
      }),
    );

    expect(collected.map((item) => item.entityId)).toEqual(["I1", "I2"]);
    expect(cursors).toEqual([undefined]);
  });

  it("walks multiple pages in order and stops at a null cursor", async () => {
    const cursors: Array<string | undefined> = [];
    const pages = [
      page(["I1", "I2"], "c1"),
      page(["I3"], "c2"),
      page(["I4"], null),
    ];

    const collected = await collect(
      paginate((cursor) => {
        const next = pages[cursors.length];
        cursors.push(cursor);
        if (next === undefined) {
          return Promise.reject(new Error("unexpected extra page"));
        }
        return Promise.resolve(next);
      }),
    );

    expect(cursors).toEqual([undefined, "c1", "c2"]);
    expect(collected.map((item) => item.entityId)).toEqual([
      "I1",
      "I2",
      "I3",
      "I4",
    ]);
  });

  it("forwards opaque cursors verbatim", async () => {
    const cursors: Array<string | undefined> = [];
    const pages = [page([], "opaque/cursor=="), page([], null)];

    await collect(
      paginate((cursor) => {
        const next = pages[cursors.length];
        cursors.push(cursor);
        if (next === undefined) {
          return Promise.reject(new Error("unexpected extra page"));
        }
        return Promise.resolve(next);
      }),
    );

    expect(cursors).toEqual([undefined, "opaque/cursor=="]);
  });

  it("handles an empty intermediate page", async () => {
    const pages = [page([], "c1"), page(["I1"], null)];

    const collected = await collect(
      paginate((cursor) => {
        const next = pages[cursor === undefined ? 0 : 1];
        if (next === undefined) {
          return Promise.reject(new Error("unexpected extra page"));
        }
        return Promise.resolve(next);
      }),
    );

    expect(collected.map((item) => item.entityId)).toEqual(["I1"]);
  });

  it("rejects a repeated nextCursor instead of looping forever", async () => {
    const cursors: Array<string | undefined> = [];
    const seen: string[] = [];

    const iterate = async (): Promise<void> => {
      for await (const item of paginate((cursor) => {
        cursors.push(cursor);
        return Promise.resolve(page([`I${cursors.length}`], "same-cursor"));
      })) {
        seen.push(item.entityId);
      }
    };

    await expect(iterate()).rejects.toThrow(/repeated cursor/u);
    expect(seen).toEqual(["I1", "I2"]);
    expect(cursors).toEqual([undefined, "same-cursor"]);
  });

  it("rejects a cursor repeated after intermediate pages", async () => {
    const cursors: Array<string | undefined> = [];
    const seen: string[] = [];
    const pages = [
      page(["I1"], "c1"),
      page(["I2"], "c2"),
      page(["I3"], "c1"),
    ];

    const iterate = async (): Promise<void> => {
      for await (const item of paginate((cursor) => {
        const next = pages[cursors.length];
        cursors.push(cursor);
        if (next === undefined) {
          return Promise.reject(new Error("unexpected extra page"));
        }
        return Promise.resolve(next);
      })) {
        seen.push(item.entityId);
      }
    };

    await expect(iterate()).rejects.toThrow(/repeated cursor/u);
    expect(seen).toEqual(["I1", "I2", "I3"]);
    expect(cursors).toEqual([undefined, "c1", "c2"]);
  });

  it("does not call the page loader after the terminal page", async () => {
    let calls = 0;

    await collect(
      paginate(() => {
        calls += 1;
        return Promise.resolve(page([], null));
      }),
    );

    expect(calls).toBe(1);
  });

  it("propagates a page error after yielding earlier pages", async () => {
    const failure = new Error("page 2 failed");
    const seen: string[] = [];

    const iterator = paginate((cursor) => {
      if (cursor === undefined) {
        return Promise.resolve(page(["I1"], "c1"));
      }
      return Promise.reject(failure);
    });

    await expect(
      (async () => {
        for await (const item of iterator) {
          seen.push(item.entityId);
        }
      })(),
    ).rejects.toBe(failure);
    expect(seen).toEqual(["I1"]);
  });
});