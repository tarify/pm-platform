import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SettingsConfigError,
  mutateSettingsConfig,
  normalizeAgentIdInput,
  normalizeLabelInput,
  readSettingsConfig,
} from "@pm-platform/plugin-settings";

let directory: string | undefined;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "pm-settings-"));
});

afterEach(async () => {
  await rm(directory ?? "", { recursive: true, force: true, maxRetries: 5 });
  directory = undefined;
});

function rootConfig(): string {
  if (directory === undefined) {
    throw new Error("Test directory is not initialized.");
  }
  return join(directory, "agent-config.json");
}

function nestedConfig(): string {
  if (directory === undefined) {
    throw new Error("Test directory is not initialized.");
  }
  return join(directory, "nested", "agent-config.json");
}

describe("readSettingsConfig", () => {
  it("reports a missing file without creating it", async () => {
    expect(await readSettingsConfig(rootConfig())).toEqual({ kind: "missing" });
  });

  it("parses agentId and roster and drops duplicate or invalid entries", async () => {
    await writeFile(
      rootConfig(),
      JSON.stringify({
        agentId: "agent-one",
        agents: [
          { id: "agent-one", label: "一号" },
          { id: "agent-one", label: "重复" },
          { id: "bad id", label: "非法" },
        ],
      }),
      "utf8",
    );
    const read = await readSettingsConfig(rootConfig());
    if (read.kind !== "parsed") {
      throw new Error("Expected parsed config.");
    }
    expect(read.agentId).toBe("agent-one");
    expect(read.agents).toEqual([{ id: "agent-one", label: "一号" }]);
    expect(read.rosterProblem).toContain("2 条");
    expect(read.agentIdProblem).toBeNull();
  });

  it("flags an invalid agentId and unparsable JSON", async () => {
    await writeFile(rootConfig(), JSON.stringify({ agentId: "bad id" }), "utf8");
    const invalidAgent = await readSettingsConfig(rootConfig());
    if (invalidAgent.kind !== "parsed") {
      throw new Error("Expected parsed config.");
    }
    expect(invalidAgent.agentId).toBeNull();
    expect(invalidAgent.agentIdProblem).not.toBeNull();

    await writeFile(rootConfig(), "{not-json", "utf8");
    const broken = await readSettingsConfig(rootConfig());
    expect(broken.kind).toBe("unparsable");
  });
});

describe("mutateSettingsConfig", () => {
  it("creates nested directories and writes the roster atomically", async () => {
    const state = await mutateSettingsConfig(nestedConfig(), (draft) => {
      draft.agents.push({ id: "agent-one", label: "一号" });
    });
    expect(state.agentId).toBeNull();
    const written = JSON.parse(await readFile(nestedConfig(), "utf8")) as {
      agentId?: string;
      agents: { id: string; label: string }[];
    };
    expect(written.agentId).toBeUndefined();
    expect(written.agents).toEqual([{ id: "agent-one", label: "一号" }]);
  });

  it("keeps unknown top-level keys and switches the active agent", async () => {
    await writeFile(
      rootConfig(),
      JSON.stringify({
        agentId: "agent-one",
        agents: [{ id: "agent-one", label: "一号" }],
        futureField: { keep: true },
      }),
      "utf8",
    );
    await mutateSettingsConfig(rootConfig(), (draft) => {
      draft.agentId = "agent-one";
    });
    const written = JSON.parse(await readFile(rootConfig(), "utf8")) as {
      agentId: string;
      futureField: { keep: boolean };
    };
    expect(written.agentId).toBe("agent-one");
    expect(written.futureField).toEqual({ keep: true });
  });

  it("refuses to overwrite an unparsable file", async () => {
    await writeFile(rootConfig(), "{broken", "utf8");
    await expect(
      mutateSettingsConfig(rootConfig(), (draft) => {
        draft.agentId = "agent-one";
      }),
    ).rejects.toBeInstanceOf(SettingsConfigError);
    expect(await readFile(rootConfig(), "utf8")).toBe("{broken");
  });

  it("preserves nested and scalar unknown fields across a mutation", async () => {
    await writeFile(
      rootConfig(),
      JSON.stringify({
        agentId: "agent-one",
        agents: [{ id: "agent-one", label: "一号" }],
        futureField: { keep: true, nested: { deep: [1, 2, 3] } },
        note: "do-not-touch",
        count: 42,
      }),
      "utf8",
    );
    await mutateSettingsConfig(rootConfig(), (draft) => {
      draft.agentId = "agent-two";
    });
    const written = JSON.parse(await readFile(rootConfig(), "utf8")) as {
      agentId: string;
      agents: { id: string; label: string }[];
      futureField: { keep: boolean; nested: { deep: number[] } };
      note: string;
      count: number;
    };
    expect(written.agentId).toBe("agent-two");
    expect(written.agents).toEqual([{ id: "agent-one", label: "一号" }]);
    expect(written.futureField).toEqual({
      keep: true,
      nested: { deep: [1, 2, 3] },
    });
    expect(written.note).toBe("do-not-touch");
    expect(written.count).toBe(42);
  });

  it("does not lose a concurrent writer's roster entry", async () => {
    // Two mutations started at the same time must both land: the local-config
    // lock serializes the read-modify-write window so the second mutation sees
    // the first one's committed roster instead of overwriting it.
    const [first, second] = await Promise.all([
      mutateSettingsConfig(rootConfig(), (draft) => {
        draft.agents.push({ id: "agent-one", label: "一号" });
      }),
      mutateSettingsConfig(rootConfig(), (draft) => {
        draft.agents.push({ id: "agent-two", label: "二号" });
      }),
    ]);
    // Lock acquisition order is not deterministic; the two returned states
    // must be one-entry then two-entry in whichever order they committed.
    const lengths = [first.agents.length, second.agents.length].sort();
    expect(lengths).toEqual([1, 2]);
    const written = JSON.parse(await readFile(rootConfig(), "utf8")) as {
      agents: { id: string; label: string }[];
    };
    expect(written.agents).toEqual(
      expect.arrayContaining([
        { id: "agent-one", label: "一号" },
        { id: "agent-two", label: "二号" },
      ]),
    );
    expect(written.agents).toHaveLength(2);
  });
});

describe("normalize inputs", () => {
  it("trims and validates agent ids", () => {
    expect(normalizeAgentIdInput("  agent-one  ")).toBe("agent-one");
    expect(() => normalizeAgentIdInput("-bad")).toThrow(SettingsConfigError);
    expect(() => normalizeAgentIdInput("")).toThrow(SettingsConfigError);
  });

  it("trims and bounds labels", () => {
    expect(normalizeLabelInput("  审查代理  ")).toBe("审查代理");
    expect(() => normalizeLabelInput("   ")).toThrow(SettingsConfigError);
    expect(() => normalizeLabelInput("x".repeat(81))).toThrow(SettingsConfigError);
  });
});
