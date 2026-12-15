// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import {
  MAX_WORKSPACES,
  describeLastUse,
  loadActiveWorkspaceId,
  loadWorkspaces,
  normalizeBaseUrl,
  parseWorkspaces,
  rememberWorkspaceUse,
  removeWorkspace,
  saveActiveWorkspaceId,
  saveWorkspaces,
  workspaceForBaseUrl,
  type SavedWorkspace,
} from "./workspaces.js";
import { MemoryStorage } from "./test-support.js";

const NOW = "2026-12-04T09:00:00.000Z";

function workspace(overrides: Partial<SavedWorkspace> = {}): SavedWorkspace {
  return {
    id: "ws_local",
    label: "本地开发",
    baseUrl: "http://127.0.0.1:3000",
    recentProjectIds: [],
    lastUsedAt: NOW,
    ...overrides,
  };
}

describe("normalizeBaseUrl", () => {
  it("accepts absolute http(s) origins", () => {
    expect(normalizeBaseUrl("http://127.0.0.1:3000")).toBe("http://127.0.0.1:3000");
    expect(normalizeBaseUrl(" https://pm.example.com ")).toBe("https://pm.example.com");
  });

  it("rejects relative, unsupported and credential-bearing values", () => {
    expect(normalizeBaseUrl("/v1")).toBeNull();
    expect(normalizeBaseUrl("ftp://example.com")).toBeNull();
    expect(normalizeBaseUrl("https://user:secret@example.com")).toBeNull();
    expect(normalizeBaseUrl("")).toBeNull();
    expect(normalizeBaseUrl(42)).toBeNull();
  });
});

describe("parseWorkspaces", () => {
  it("tolerates malformed payloads", () => {
    expect(parseWorkspaces(null)).toEqual([]);
    expect(parseWorkspaces("not json")).toEqual([]);
    expect(parseWorkspaces('{"id":"ws"}')).toEqual([]);
  });

  it("keeps valid entries, drops duplicates and enforces the bound", () => {
    const entries = Array.from({ length: MAX_WORKSPACES + 3 }, (_, index) => ({
      id: `ws_${String(index)}`,
      label: `工作区 ${String(index)}`,
      baseUrl: `https://pm-${String(index)}.example.com`,
      recentProjectIds: ["prj_a", "prj_a", "  ", 7],
      lastUsedAt: NOW,
    }));
    const parsed = parseWorkspaces(
      JSON.stringify([...entries, entries[0], { id: "bad", baseUrl: "nope" }]),
    );
    expect(parsed).toHaveLength(MAX_WORKSPACES);
    expect(parsed[0]?.recentProjectIds).toEqual(["prj_a"]);
    expect(parsed.every((entry) => entry.baseUrl.startsWith("https://"))).toBe(true);
  });
});

describe("rememberWorkspaceUse", () => {
  it("creates an entry and reuses it by base URL", () => {
    const first = rememberWorkspaceUse([], {
      baseUrl: "http://127.0.0.1:3000",
      projectId: "prj_one",
      now: NOW,
    });
    expect(first).toHaveLength(1);
    expect(first[0]?.recentProjectIds).toEqual(["prj_one"]);

    const second = rememberWorkspaceUse(first, {
      baseUrl: "http://127.0.0.1:3000/",
      projectId: "prj_two",
      now: NOW,
    });
    expect(second).toHaveLength(1);
    expect(second[0]?.id).toBe(first[0]?.id);
    expect(second[0]?.recentProjectIds).toEqual(["prj_two", "prj_one"]);
  });

  it("keeps the list unchanged for invalid input", () => {
    const current = [workspace()];
    expect(
      rememberWorkspaceUse(current, {
        baseUrl: "not-a-url",
        projectId: "prj_one",
        now: NOW,
      }),
    ).toEqual(current);
    expect(
      rememberWorkspaceUse(current, {
        baseUrl: "http://127.0.0.1:3000",
        projectId: "   ",
        now: NOW,
      }),
    ).toEqual(current);
  });

  it("bounds the number of remembered project IDs", () => {
    let list: SavedWorkspace[] = [];
    for (let index = 0; index < 14; index += 1) {
      list = rememberWorkspaceUse(list, {
        baseUrl: "http://127.0.0.1:3000",
        projectId: `prj_${String(index)}`,
        now: NOW,
      });
    }
    expect(list[0]?.recentProjectIds).toHaveLength(10);
    expect(list[0]?.recentProjectIds[0]).toBe("prj_13");
  });
});

describe("describeLastUse", () => {
  it("describes a saved timestamp relative to now", () => {
    const now = Date.parse("2026-12-09T00:00:00.000Z");
    expect(describeLastUse("2026-12-08T23:59:40.000Z", now)).toBe("刚刚使用");
    expect(describeLastUse("2026-12-08T23:30:00.000Z", now)).toBe("30 分钟前使用");
    expect(describeLastUse("2026-12-08T20:00:00.000Z", now)).toBe("4 小时前使用");
    expect(describeLastUse("2026-12-06T00:00:00.000Z", now)).toBe("3 天前使用");
  });

  it("has no relative form for empty, invalid or future timestamps", () => {
    expect(describeLastUse("", 0)).toBeNull();
    expect(describeLastUse("not-a-date", 0)).toBeNull();
    // A clock that runs behind must not produce a negative duration.
    expect(describeLastUse(NOW, Date.parse(NOW) - 60_000)).toBe("刚刚使用");
  });
});

describe("workspace list operations", () => {
  it("removes by id and finds by base URL", () => {
    const list = [workspace(), workspace({ id: "ws_other", baseUrl: "https://pm.example.com" })];
    expect(removeWorkspace(list, "ws_local")).toHaveLength(1);
    expect(workspaceForBaseUrl(list, "https://pm.example.com")?.id).toBe("ws_other");
    expect(workspaceForBaseUrl(list, "https://unknown.example.com")).toBeNull();
    expect(workspaceForBaseUrl(list, "nope")).toBeNull();
  });

  it("round-trips through storage and survives a failing storage", () => {
    const storage = new MemoryStorage();
    saveWorkspaces([workspace()], storage);
    saveActiveWorkspaceId("ws_local", storage);
    expect(loadWorkspaces(storage)).toHaveLength(1);
    expect(loadActiveWorkspaceId(storage)).toBe("ws_local");

    storage.failing = true;
    expect(() => {
      saveWorkspaces([workspace()], storage);
    }).not.toThrow();
    expect(loadWorkspaces(storage)).toEqual([]);
    expect(() => {
      saveActiveWorkspaceId(null, storage);
    }).not.toThrow();
  });
});
