import { describe, expect, it } from "vitest";
import type { IncomingMessage } from "node:http";
import { createPrincipal } from "@pm-platform/core";
import {
  SOLO_OWNER_AUTH_SUBJECT,
  SOLO_TENANT_ID,
  readSoloConfig,
  soloProjectId,
} from "./solo-config.js";
import {
  SOLO_LOOPBACK_CLIENT_ID,
  SoloLoopbackAuthenticator,
} from "./solo-auth.js";

const NOW = new Date("2026-12-12T00:00:00.000Z");

function environment(
  overrides: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  return {
    PM_SOLO_STATE_DIR: "C:\\Users\\test\\AppData\\Local\\PM Solo",
    ...overrides,
  };
}

describe("solo configuration", () => {
  it("derives a stable default project id from the tenant and owner", () => {
    const first = soloProjectId(SOLO_TENANT_ID, "user-solo-owner");
    const second = soloProjectId(SOLO_TENANT_ID, "user-solo-owner");
    expect(first).toBe(second);
    expect(first).toMatch(/^prj_[0-9a-f]{32}$/u);
    expect(soloProjectId(SOLO_TENANT_ID, "user-other")).not.toBe(first);
  });

  it("keeps every path inside the solo state directory", () => {
    const config = readSoloConfig(environment(), "D:\\repo", NOW);
    expect(config.stateDir).toBe(
      "C:\\Users\\test\\AppData\\Local\\PM Solo",
    );
    expect(config.ownerToken).not.toBe("");
    expect(config.dataDir.startsWith(config.stateDir)).toBe(true);
    expect(config.snapshotDir.startsWith(config.stateDir)).toBe(true);
    expect(config.credentialFile.startsWith(config.stateDir)).toBe(true);
    expect(config.stopFile.startsWith(config.stateDir)).toBe(true);
    expect(config.host).toBe("127.0.0.1");
    expect(config.port).toBe(3100);
  });

  it("requires the state directory the host owns", () => {
    expect(() =>
      readSoloConfig({}, "D:\\repo", NOW),
    ).toThrow(/PM_SOLO_STATE_DIR/u);
    expect(() =>
      readSoloConfig({ PM_SOLO_STATE_DIR: " " }, "D:\\repo", NOW),
    ).toThrow(/PM_SOLO_STATE_DIR/u);
  });

  it("never publishes the owner token and keeps the owner server derived", () => {
    const config = readSoloConfig(environment(), "D:\\repo", NOW);
    expect(config.ownerToken.length).toBeGreaterThanOrEqual(32);
    expect(config.owner).toMatchObject({
      id: "user-solo-owner",
      kind: "user",
      tenantId: SOLO_TENANT_ID,
      authSubject: SOLO_OWNER_AUTH_SUBJECT,
    });
    expect(
      JSON.stringify({ ...config, ownerToken: "" }),
    ).not.toContain(config.ownerToken);
  });
});

function request(
  url: string,
  options: {
    readonly loopback?: boolean;
    readonly headers?: Record<string, string>;
  } = {},
): IncomingMessage {
  const headers: Record<string, string> = { ...options.headers };
  return {
    url,
    headers,
    socket: {
      remoteAddress: options.loopback === false ? "192.168.1.20" : "127.0.0.1",
    },
  } as unknown as IncomingMessage;
}

describe("solo loopback authenticator", () => {
  const owner = createPrincipal({
    id: "user-solo-owner",
    kind: "user",
    tenantId: SOLO_TENANT_ID,
    displayName: "Solo Owner",
    authSubject: SOLO_OWNER_AUTH_SUBJECT,
    createdAt: NOW.toISOString(),
  });

  function authenticator(): SoloLoopbackAuthenticator {
    return new SoloLoopbackAuthenticator(
      { authenticate: () => Promise.resolve(null) },
      owner,
    );
  }

  it("resolves a console API request from loopback to the owner", async () => {
    const result = await authenticator().authenticate(
      request("/v1/console-session", { headers: { "x-pm-console": "1" } }),
    );
    expect(result).toMatchObject({
      actor: { id: "user-solo-owner" },
      clientId: SOLO_LOOPBACK_CLIENT_ID,
    });
  });

  it("never covers the MCP surface", async () => {
    const result = await authenticator().authenticate(
      request("/mcp", { headers: { "x-pm-console": "1" } }),
    );
    expect(result).toBeNull();
  });

  it("never covers a remote peer", async () => {
    const result = await authenticator().authenticate(
      request("/v1/console-session", {
        loopback: false,
        headers: { "x-pm-console": "1" },
      }),
    );
    expect(result).toBeNull();
  });

  it("never masks an explicit credential", async () => {
    const result = await authenticator().authenticate(
      request("/v1/console-session", {
        headers: { "x-pm-console": "1", authorization: "Bearer wrong" },
      }),
    );
    expect(result).toBeNull();
  });

  it("requires the console marker header", async () => {
    const result = await authenticator().authenticate(
      request("/v1/console-session"),
    );
    expect(result).toBeNull();
  });
});
