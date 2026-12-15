// @vitest-environment happy-dom
/**
 * I144 AC01/AC06: shared workspace port contracts and the Web adapter.
 *
 * The Console ships only the Web host (local access retired the Electron shell),
 * so these tests pin the origin validation every host shares and prove the Web
 * adapter keeps today's behaviour.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_WORKSPACE_ENTRIES,
  containsSecretShape,
  isWorkspacePortError,
  normalizeDesktopOrigin,
  normalizeLoopbackOrigin,
  normalizeRemoteHttpsOrigin,
  workspacePortError,
} from "./workspace-ports.js";
import {
  createWebCatalogPort,
  createWebNavigationPort,
  readWebSnapshot,
} from "./web-workspace-ports.js";
const WORKSPACES_KEY = "pm-platform.console.workspaces";
const ACTIVE_KEY = "pm-platform.console.active-workspace";

beforeEach(() => {
  window.localStorage.clear();
});

function seedWebWorkspaces(value: unknown): void {
  window.localStorage.setItem(WORKSPACES_KEY, JSON.stringify(value));
}

describe("normalizeLoopbackOrigin", () => {
  it("accepts exactly the two loopback HTTP spellings", () => {
    expect(normalizeLoopbackOrigin("http://127.0.0.1:3000")).toBe(
      "http://127.0.0.1:3000",
    );
    expect(normalizeLoopbackOrigin("http://localhost:8080")).toBe(
      "http://localhost:8080",
    );
    expect(normalizeLoopbackOrigin("  http://LOCALHOST:3000  ")).toBe(
      "http://localhost:3000",
    );
  });

  it.each([
    ["https scheme", "https://127.0.0.1:3000"],
    ["ipv6 literal", "http://[::1]:3000"],
    ["other loopback", "http://127.0.0.2:3000"],
    ["path", "http://127.0.0.1:3000/path"],
    ["query", "http://127.0.0.1:3000?x=1"],
    ["hash", "http://127.0.0.1:3000#frag"],
    ["userinfo", "http://user:pass@127.0.0.1:3000"],
    ["remote host", "http://evil.example:3000"],
    ["missing port", "http://127.0.0.1"],
    ["file scheme", "file:///c:/tmp"],
    ["empty", ""],
  ])("rejects %s", (_label, value) => {
    expect(normalizeLoopbackOrigin(value)).toBeNull();
  });
});

describe("normalizeRemoteHttpsOrigin", () => {
  it("accepts bare HTTPS origins and normalizes default ports", () => {
    expect(normalizeRemoteHttpsOrigin("https://pm.example.com")).toBe(
      "https://pm.example.com",
    );
    expect(normalizeRemoteHttpsOrigin("https://pm.example.com:8443/")).toBe(
      "https://pm.example.com:8443",
    );
    expect(normalizeRemoteHttpsOrigin("https://pm.example.com:443")).toBe(
      "https://pm.example.com",
    );
    expect(normalizeRemoteHttpsOrigin("  https://PM.example.com:9443  ")).toBe(
      "https://pm.example.com:9443",
    );
  });

  it.each([
    ["bare http", "http://pm.example.com"],
    ["userinfo", "https://user:pass@pm.example.com"],
    ["path", "https://pm.example.com/app"],
    ["query", "https://pm.example.com?x=1"],
    ["hash", "https://pm.example.com#frag"],
    ["wildcard", "https://*.example.com"],
    ["underscore host", "https://pm_example.com"],
    ["port 0", "https://pm.example.com:0"],
    ["port overflow", "https://pm.example.com:70000"],
    ["uppercase scheme", "HTTPS://pm.example.com"],
    ["over-long", `https://${"a".repeat(500)}.example.com`],
    ["empty", ""],
  ])("rejects %s", (_label, value) => {
    expect(normalizeRemoteHttpsOrigin(value)).toBeNull();
  });

  it("combines loopback and remote HTTPS rules in normalizeDesktopOrigin", () => {
    expect(normalizeDesktopOrigin("http://127.0.0.1:3000")).toBe(
      "http://127.0.0.1:3000",
    );
    expect(normalizeDesktopOrigin("https://pm.example.com:8443")).toBe(
      "https://pm.example.com:8443",
    );
    expect(normalizeDesktopOrigin("http://pm.example.com:8443")).toBeNull();
    expect(normalizeDesktopOrigin("https://pm.example.com/app")).toBeNull();
  });
});

describe("containsSecretShape", () => {
  it("flags every credential shape the catalog must never hold", () => {
    for (const value of [
      "uat-profile_0123456789abcdef0123456789abcdef",
      "agt-agent_0123456789abcdef0123456789abcdef",
      "Bearer abcdefghijklmnop",
      "postgresql://pm:secret@127.0.0.1:5432/pm_platform",
      "password: hunter2hunter2",
      "pm_session=abcdefghijkl",
    ]) {
      expect(containsSecretShape(value)).toBe(true);
    }
    expect(containsSecretShape("http://127.0.0.1:3000")).toBe(false);
    expect(containsSecretShape({ label: "本机服务", origin: "http://127.0.0.1:3000" }))
      .toBe(false);
    expect(containsSecretShape({ token: "uat-x_0123456789abcdef0123456789abcdef" }))
      .toBe(true);
  });
});

describe("web catalog adapter", () => {
  it("stays fully manageable because the browser owns its own catalog", async () => {
    const port = createWebCatalogPort();
    expect(port.canManage).toBe(true);
    await expect(port.read()).resolves.toMatchObject({ entries: [] });
  });

  it("reads what the browser already stored and reports no config version", async () => {
    seedWebWorkspaces([
      {
        id: "ws_local",
        label: "本地开发",
        baseUrl: "http://127.0.0.1:3000",
        recentProjectIds: ["prj_one"],
        lastUsedAt: "2026-12-08T16:00:00.000Z",
      },
    ]);
    window.localStorage.setItem(ACTIVE_KEY, "ws_local");
    const port = createWebCatalogPort();
    const snapshot = await port.read();
    expect(snapshot.configVersion).toBeNull();
    expect(snapshot.activeId).toBe("ws_local");
    expect(snapshot.entries).toEqual([
      {
        id: "ws_local",
        label: "本地开发",
        origin: "http://127.0.0.1:3000",
        kind: "loopback",
        recentProjectIds: ["prj_one"],
        lastUsedAt: "2026-12-08T16:00:00.000Z",
      },
    ]);
  });

  it("classifies a saved address as loopback, remote HTTPS or plain web", () => {
    seedWebWorkspaces([
      {
        id: "ws_team",
        label: "团队环境",
        baseUrl: "https://pm.example.com:8443",
        recentProjectIds: [],
        lastUsedAt: "",
      },
      {
        id: "ws_lan",
        label: "泳道环境",
        baseUrl: "http://192.168.1.10:3000",
        recentProjectIds: [],
        lastUsedAt: "",
      },
    ]);
    const entries = readWebSnapshot().entries;
    expect(entries.find((entry) => entry.id === "ws_team")?.kind).toBe("remote-https");
    expect(entries.find((entry) => entry.id === "ws_lan")?.kind).toBe("web");
  });

  it("adds a normalized address once and refuses a duplicate", async () => {
    const port = createWebCatalogPort();
    const added = await port.add({ label: " 本地 ", origin: " http://127.0.0.1:3100/ " });
    expect(added.entries).toHaveLength(1);
    expect(added.entries[0]?.origin).toBe("http://127.0.0.1:3100");
    const again = await port.add({ label: "dup", origin: "http://127.0.0.1:3100" });
    expect(again.entries).toHaveLength(1);
  });

  it("rejects a relative or credential-bearing address", async () => {
    const port = createWebCatalogPort();
    for (const origin of ["/relative", "http://user:pass@127.0.0.1:3000", "javascript:alert(1)"]) {
      await expect(port.add({ label: "", origin })).rejects.toSatisfy(
        (error: unknown) =>
          isWorkspacePortError(error) && error.kind === "ORIGIN_REJECTED",
      );
    }
  });

  it("caps the list at the shared maximum", async () => {
    const port = createWebCatalogPort();
    for (let index = 0; index < MAX_WORKSPACE_ENTRIES + 3; index += 1) {
      await port.add({ label: `w${String(index)}`, origin: `http://127.0.0.1:${String(3000 + index)}` });
    }
    expect((await port.read()).entries).toHaveLength(MAX_WORKSPACE_ENTRIES);
  });

  it("records a project against the page's own origin and creates the entry", async () => {
    const port = createWebCatalogPort();
    const snapshot = await port.recordUse({
      id: "ws_http1270013000",
      origin: "http://127.0.0.1:3000",
      projectId: "prj_new",
      now: "2026-12-10T00:00:00.000Z",
    });
    expect(snapshot.entries).toHaveLength(1);
    expect(snapshot.entries[0]?.origin).toBe("http://127.0.0.1:3000");
    expect(snapshot.entries[0]?.recentProjectIds).toEqual(["prj_new"]);
  });

  it("removes an entry and clears the active id with it", async () => {
    const port = createWebCatalogPort();
    const added = await port.add({ label: "本地", origin: "http://127.0.0.1:3000" });
    const id = added.entries[0]?.id ?? "";
    window.localStorage.setItem(ACTIVE_KEY, id);
    const removed = await port.remove(id);
    expect(removed.entries).toHaveLength(0);
    expect(window.localStorage.getItem(ACTIVE_KEY)).toBeNull();
  });
});

describe("web navigation adapter", () => {
  it("states that a browser cannot perform a whole-page switch", async () => {
    const port = createWebNavigationPort();
    expect(port.canNavigate).toBe(false);
    await expect(port.prepare("ws_local")).rejects.toSatisfy(
      (error: unknown) =>
        isWorkspacePortError(error) && error.kind === "BRIDGE_UNAVAILABLE",
    );
    await expect(
      port.commit({
        preparationId: "prep",
        workspaceId: "ws_local",
        origin: "http://127.0.0.1:3000",
        expiresAt: "2026-12-10T00:00:00.000Z",
      }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        isWorkspacePortError(error) && error.kind === "BRIDGE_UNAVAILABLE",
    );
  });
});

describe("workspacePortError", () => {
  it("uses the stable Chinese sentence per kind", () => {
    expect(workspacePortError("CONFLICT").message).toContain("其他窗口");
    expect(workspacePortError("INCOMPATIBLE").message).toContain("不兼容");
    expect(vi.isMockFunction(vi.fn())).toBe(true);
  });
});
