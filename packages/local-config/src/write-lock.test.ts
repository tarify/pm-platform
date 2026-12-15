import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LocalConfigError,
  atomicWriteJson,
  mutateConfigFile,
  readConfigSnapshot,
} from "./index.js";

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "pm-local-config-"));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true, maxRetries: 5 });
});

function configPath(): string {
  return join(directory, "config.json");
}

describe("atomicWriteJson / readConfigSnapshot", () => {
  it("writes and re-reads a versioned snapshot, leaving no tmp files", async () => {
    const path = configPath();
    await atomicWriteJson(path, { a: 1, configVersion: 3 });
    const snapshot = readConfigSnapshot(path);
    expect(snapshot.value?.["a"]).toBe(1);
    expect(snapshot.version).toBe(3);
    expect(snapshot.hash).not.toBeNull();
  });

  it("reports a missing file as an empty snapshot", () => {
    expect(readConfigSnapshot(configPath())).toEqual({
      value: null,
      text: null,
      hash: null,
      version: 0,
    });
  });

  it("cleans up its temp file when the write fails", async () => {
    const path = configPath();
    await expect(
      atomicWriteJson(path, { a: 1 }, () =>
        Promise.reject(new Error("disk full")),
      ),
    ).rejects.toThrow("disk full");
    const { readdir } = await import("node:fs/promises");
    const leftovers = (await readdir(directory)).filter((name) => name.endsWith(".tmp"));
    expect(leftovers).toEqual([]);
    expect(await readFile(path, "utf8").catch(() => null)).toBeNull();
  });
});

describe("mutateConfigFile", () => {
  it("increments configVersion and preserves unknown fields", async () => {
    const path = configPath();
    await writeFile(path, JSON.stringify({ a: 1, custom: "keep", configVersion: 1 }));
    const result = await mutateConfigFile(path, (draft) => {
      draft["a"] = 2;
    });
    expect(result.version).toBe(2);
    const persisted = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    expect(persisted["a"]).toBe(2);
    expect(persisted["custom"]).toBe("keep");
    expect(persisted["configVersion"]).toBe(2);
  });

  it("rejects a stale expected version without writing", async () => {
    const path = configPath();
    await writeFile(path, JSON.stringify({ a: 1, configVersion: 5 }));
    await expect(
      mutateConfigFile(path, (draft) => { draft["a"] = 2; }, {
        expected: { kind: "version", value: 4 },
      }),
    ).rejects.toMatchObject({ reason: "CONFIG_CONFLICT" });
    const persisted = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    expect(persisted["a"]).toBe(1);
  });

  it("rejects a stale expected hash without writing", async () => {
    const path = configPath();
    await writeFile(path, JSON.stringify({ a: 1, configVersion: 1 }));
    await expect(
      mutateConfigFile(path, (draft) => { draft["a"] = 2; }, {
        expected: { kind: "hash", value: "deadbeef" },
      }),
    ).rejects.toMatchObject({ reason: "CONFIG_CONFLICT" });
    const persisted = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    expect(persisted["a"]).toBe(1);
  });

  it("does not overwrite an existing invalid file", async () => {
    const path = configPath();
    await writeFile(path, "{broken");
    await expect(
      mutateConfigFile(path, (draft) => { draft["a"] = 1; }),
    ).rejects.toBeInstanceOf(LocalConfigError);
    expect(await readFile(path, "utf8")).toBe("{broken");
  });

  it("serializes two concurrent writers so neither loses an update", async () => {
    const path = configPath();
    await writeFile(path, JSON.stringify({ list: [], configVersion: 0 }));
    const options = {
      staleMs: 60_000,
      pollMs: 10,
      timeoutMs: 5000,
    };
    const first = mutateConfigFile(path, (draft) => {
      const list = draft["list"] as string[];
      list.push("a");
    }, options);
    const second = mutateConfigFile(path, (draft) => {
      const list = draft["list"] as string[];
      list.push("b");
    }, options);
    await Promise.all([first, second]);
    const persisted = JSON.parse(await readFile(path, "utf8")) as { list: string[]; configVersion: number };
    expect(persisted.list.sort()).toEqual(["a", "b"]);
    expect(persisted.configVersion).toBe(2);
  });

  it("times out when a lock is held by another writer", async () => {
    const path = configPath();
    await writeFile(`${path}.lock`, String(Date.now()));
    await expect(
      mutateConfigFile(path, (draft) => { draft["a"] = 1; }, {
        timeoutMs: 60,
        pollMs: 10,
        staleMs: 600_000,
      }),
    ).rejects.toMatchObject({ reason: "CONFIG_LOCKED" });
  });

  it("reclaims a stale lock", async () => {
    const path = configPath();
    await writeFile(`${path}.lock`, "0");
    const result = await mutateConfigFile(path, (draft) => { draft["a"] = 1; }, {
      now: () => 1_000_000,
      staleMs: 1000,
    });
    expect(result.version).toBe(1);
  });
});
