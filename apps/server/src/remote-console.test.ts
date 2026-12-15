import { describe, expect, it } from "vitest";
import type { IncomingMessage } from "node:http";
import {
  DISABLED_REMOTE_CONSOLE,
  MAX_REMOTE_CONSOLE_ORIGINS,
  RemoteConsoleConfigurationError,
  consoleUrlScheme,
  createRemoteConsoleAccess,
  parseRemoteConsoleOrigins,
} from "./remote-console.js";

function request(
  host: string | undefined,
  origin?: string,
  remoteAddress = "203.0.113.7",
  encrypted?: boolean,
): IncomingMessage {
  return {
    headers: {
      ...(host === undefined ? {} : { host }),
      ...(origin === undefined ? {} : { origin }),
    },
    socket: {
      remoteAddress,
      ...(encrypted === undefined ? {} : { encrypted }),
    },
  } as unknown as IncomingMessage;
}

describe("PM_REMOTE_CONSOLE_ORIGINS parsing (local service, I150)", () => {
  it("is disabled when unset or blank", () => {
    expect(parseRemoteConsoleOrigins(undefined)).toEqual([]);
    expect(parseRemoteConsoleOrigins("")).toEqual([]);
    expect(parseRemoteConsoleOrigins("   ")).toEqual([]);
    expect(DISABLED_REMOTE_CONSOLE.enabled).toBe(false);
  });

  it("accepts bare HTTPS origins, keeps explicit ports and normalizes 443", () => {
    expect(parseRemoteConsoleOrigins("https://pm.example.com")).toEqual([
      { origin: "https://pm.example.com", hostname: "pm.example.com", port: 443 },
    ]);
    expect(
      parseRemoteConsoleOrigins(
        " https://pm.example.com:8443 , https://ops.example.com:443/ ",
      ),
    ).toEqual([
      { origin: "https://pm.example.com:8443", hostname: "pm.example.com", port: 8443 },
      { origin: "https://ops.example.com", hostname: "ops.example.com", port: 443 },
    ]);
    expect(parseRemoteConsoleOrigins("https://[2001:db8::1]:9443")).toEqual([
      { origin: "https://[2001:db8::1]:9443", hostname: "[2001:db8::1]", port: 9443 },
    ]);
    expect(parseRemoteConsoleOrigins("https://192.168.1.10")).toEqual([
      { origin: "https://192.168.1.10", hostname: "192.168.1.10", port: 443 },
    ]);
  });

  it.each([
    ["bare http", "http://pm.example.com"],
    ["userinfo", "https://user:pass@pm.example.com"],
    ["path", "https://pm.example.com/app"],
    ["query", "https://pm.example.com?x=1"],
    ["hash", "https://pm.example.com#frag"],
    ["wildcard", "https://*.example.com"],
    ["ipv6 wildcard", "https://[::1]*"],
    ["uppercase scheme", "HTTPS://pm.example.com"],
    ["underscore host", "https://pm_example.com"],
    ["empty segment", "https://pm.example.com,,https://ops.example.com"],
    ["trailing comma", "https://pm.example.com,"],
    ["duplicate", "https://pm.example.com,https://pm.example.com"],
    ["over-long", `https://${"a".repeat(500)}.example.com`],
    ["port zero", "https://pm.example.com:0"],
    ["port overflow", "https://pm.example.com:70000"],
  ])("rejects %s", (_label, raw) => {
    expect(() => parseRemoteConsoleOrigins(raw)).toThrow(
      RemoteConsoleConfigurationError,
    );
  });

  it("rejects more origins than the cap", () => {
    const tooMany = Array.from(
      { length: MAX_REMOTE_CONSOLE_ORIGINS + 1 },
      (_value, index) => `https://s${String(index)}.example.com`,
    ).join(",");
    expect(() => parseRemoteConsoleOrigins(tooMany)).toThrow(
      RemoteConsoleConfigurationError,
    );
  });

  it("never echoes a secret-looking value in the error message", () => {
    try {
      parseRemoteConsoleOrigins("https://user:secret-token@pm.example.com");
      throw new Error("expected a configuration error");
    } catch (error) {
      expect(error).toBeInstanceOf(RemoteConsoleConfigurationError);
      expect(String((error as Error).message)).not.toContain("secret-token");
    }
  });
});

describe("remote console host/origin boundary", () => {
  const access = createRemoteConsoleAccess(
    parseRemoteConsoleOrigins("https://pm.example.com,https://ops.example.com:8443"),
  );

  it("matches the configured Host header, with 443 optional", () => {
    expect(access.allowsHost("pm.example.com")).toBe(true);
    expect(access.allowsHost("PM.EXAMPLE.COM")).toBe(true);
    expect(access.allowsHost("pm.example.com:443")).toBe(true);
    expect(access.allowsHost("pm.example.com:8443")).toBe(false);
    expect(access.allowsHost("ops.example.com:8443")).toBe(true);
    expect(access.allowsHost("ops.example.com")).toBe(false);
    expect(access.allowsHost("evil.example.com")).toBe(false);
    expect(access.allowsHost(undefined)).toBe(false);
    expect(access.allowsHost("")).toBe(false);
  });

  it("accepts an absent Origin or one exact configured origin", () => {
    expect(access.allowsOrigin(undefined)).toBe(true);
    expect(access.allowsOrigin("https://pm.example.com")).toBe(true);
    expect(access.allowsOrigin("https://ops.example.com:8443")).toBe(true);
    // Cross-origin, wrong scheme, null and path-bearing values are refused.
    expect(access.allowsOrigin("https://evil.example.com")).toBe(false);
    expect(access.allowsOrigin("http://pm.example.com")).toBe(false);
    expect(access.allowsOrigin("https://pm.example.com:8443")).toBe(false);
    expect(access.allowsOrigin("null")).toBe(false);
    expect(access.allowsOrigin("https://pm.example.com/app")).toBe(false);
    expect(access.allowsOrigin("")).toBe(false);
  });

  it("requires both Host and Origin to match for a request", () => {
    expect(
      access.allowsRequest(request("pm.example.com", "https://pm.example.com")),
    ).toBe(true);
    expect(access.allowsRequest(request("pm.example.com"))).toBe(true);
    expect(
      access.allowsRequest(request("pm.example.com", "https://evil.example.com")),
    ).toBe(false);
    expect(
      access.allowsRequest(request("evil.example.com", "https://evil.example.com")),
    ).toBe(false);
  });

  it("denies everything when disabled", () => {
    for (const disabled of [
      DISABLED_REMOTE_CONSOLE,
      createRemoteConsoleAccess([]),
    ]) {
      expect(disabled.enabled).toBe(false);
      expect(disabled.allowsHost("pm.example.com")).toBe(false);
      expect(disabled.allowsOrigin(undefined)).toBe(false);
      expect(
        disabled.allowsRequest(request("pm.example.com", "https://pm.example.com")),
      ).toBe(false);
    }
  });
});

describe("pairing URL scheme derivation", () => {
  const access = createRemoteConsoleAccess(
    parseRemoteConsoleOrigins("https://pm.example.com"),
  );

  it("is https on an encrypted socket", () => {
    expect(
      consoleUrlScheme(request("127.0.0.1:3000", undefined, "127.0.0.1", true), access),
    ).toBe("https");
  });

  it("is https for an allowlisted remote host (proxy-terminated TLS)", () => {
    expect(consoleUrlScheme(request("pm.example.com"), access)).toBe("https");
  });

  it("stays http for loopback requests and when disabled", () => {
    expect(
      consoleUrlScheme(request("127.0.0.1:3000", undefined, "127.0.0.1", false), access),
    ).toBe("http");
    expect(
      consoleUrlScheme(request("127.0.0.1:3000", undefined, "127.0.0.1", false), DISABLED_REMOTE_CONSOLE),
    ).toBe("http");
  });
});
