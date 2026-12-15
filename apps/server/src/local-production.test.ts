import { describe, expect, it } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import {
  consoleSurfaceAccess,
  validLocalHost,
  validLocalOrigin,
  validRequestHost,
  validRequestOrigin,
} from "./local-production.js";
import { isLoopbackRequest } from "./loopback.js";
import { createConsoleStaticHandler } from "./local-static.js";
import {
  createRemoteConsoleAccess,
  parseRemoteConsoleOrigins,
} from "./remote-console.js";
import {
  DEVELOPMENT_METADATA,
  productMetadataFields,
  readProductMetadata,
} from "./product-metadata.js";

function request(
  host: string | undefined,
  origin?: string,
): IncomingMessage {
  return {
    method: "GET",
    url: "/",
    headers: {
      ...(host === undefined ? {} : { host }),
      ...(origin === undefined ? {} : { origin }),
    },
  } as unknown as IncomingMessage;
}

/** Minimal writable capture for the static handler in composition tests. */
function createCaptureResponse(): Writable & {
  writeHead(status: number, headers?: Record<string, string | number>): unknown;
  result(): { status: number; body: string; headers: Record<string, string> };
} {
  let status = 0;
  let headers: Record<string, string | number> = {};
  const chunks: Buffer[] = [];
  const stream = new Writable({
    write(chunk: unknown, _encoding, callback) {
      const bytes =
        chunk instanceof Uint8Array
          ? Buffer.from(chunk)
          : typeof chunk === "string"
            ? Buffer.from(chunk)
            : Buffer.alloc(0);
      chunks.push(bytes);
      callback();
    },
  }) as Writable & {
    writeHead(status: number, headers?: Record<string, string | number>): unknown;
    result(): { status: number; body: string; headers: Record<string, string> };
  };
  stream.writeHead = (nextStatus, nextHeaders = {}) => {
    status = nextStatus;
    headers = nextHeaders;
    return stream;
  };
  stream.result = () => ({
    status,
    body: Buffer.concat(chunks).toString("utf8"),
    headers: Object.fromEntries(
      Object.entries(headers).map(([key, value]) => [key, String(value)]),
    ),
  });
  return stream;
}

describe("I025 loopback gateway request validation", () => {
  it.each([
    "127.0.0.1:3000",
    "localhost:3000",
    "LOCALHOST:3000",
  ])("accepts the actual local host %s", (host) => {
    expect(validLocalHost(request(host), 3000)).toBe(true);
  });

  it.each([
    "evil.example",
    "127.0.0.1:3001",
    "localhost:3001",
    "0.0.0.0:3000",
    "127.0.0.1.evil.example:3000",
    undefined,
  ])("rejects an untrusted or incorrect host %s", (host) => {
    expect(validLocalHost(request(host), 3000)).toBe(false);
  });

  it("accepts requests without an Origin or with an exact same-origin Origin", () => {
    expect(validLocalOrigin(request("127.0.0.1:3000"))).toBe(true);
    expect(
      validLocalOrigin(request("127.0.0.1:3000", "http://127.0.0.1:3000")),
    ).toBe(true);
    expect(
      validLocalOrigin(request("localhost:3000", "http://localhost:3000")),
    ).toBe(true);
  });

  it.each([
    "http://evil.example",
    "http://localhost:3001",
    "https://localhost:3000",
    "http://localhost:3000/path",
    "http://localhost:3000/?query=1",
    "null",
  ])("rejects cross-origin or malformed Origin %s", (origin) => {
    expect(validLocalOrigin(request("localhost:3000", origin))).toBe(false);
  });
});

describe("agent credentials remote transport request validation", () => {
  const remote = {
    host: "0.0.0.0",
    port: 3443,
    tls: { certFile: "cert.pem", keyFile: "key.pem" },
  } as const;

  it.each([
    "192.168.1.10:3443",
    "127.0.0.1:3443",
    "localhost:3443",
    "[::1]:3443",
    "0.0.0.0:3443",
  ])("accepts a remote host header %s", (host) => {
    expect(validRequestHost(request(host), remote)).toBe(true);
  });

  it.each([
    "evil.example:3443",
    "192.168.1.10:3000",
    "192.168.1.10",
    undefined,
  ])("rejects an untrusted remote host %s", (host) => {
    expect(validRequestHost(request(host), remote)).toBe(false);
  });

  it("requires https Origin when TLS is enabled and allows absent Origin", () => {
    expect(validRequestOrigin(request("192.168.1.10:3443"), remote)).toBe(true);
    expect(
      validRequestOrigin(
        request("192.168.1.10:3443", "https://192.168.1.10:3443"),
        remote,
      ),
    ).toBe(true);
    expect(
      validRequestOrigin(
        request("192.168.1.10:3443", "http://192.168.1.10:3443"),
        remote,
      ),
    ).toBe(false);
    expect(
      validRequestOrigin(
        request("192.168.1.10:3443", "https://evil.example:3443"),
        remote,
      ),
    ).toBe(false);
  });

  it("keeps loopback rules for a loopback configuration", () => {
    const local = { host: "127.0.0.1", port: 3000, tls: null } as const;
    expect(validRequestHost(request("127.0.0.1:3000"), local)).toBe(true);
    expect(validRequestHost(request("192.168.1.10:3000"), local)).toBe(false);
    expect(
      validRequestOrigin(request("127.0.0.1:3000", "http://127.0.0.1:3000"), local),
    ).toBe(true);
    expect(
      validRequestOrigin(request("127.0.0.1:3000", "https://127.0.0.1:3000"), local),
    ).toBe(false);
  });
});

/**
 * local service (I150): the three pre-existing loopback limits gain one explicit
 * remote exception. The gateway rules are the static-console half; the login
 * and Cookie halves are covered in local-config.test.ts and the HTTP
 * integration suite.
 */
describe("local service remote human-console gateway (I150)", () => {
  const remoteConsole = createRemoteConsoleAccess(
    parseRemoteConsoleOrigins("https://pm.example.com:8443"),
  );
  interface GatewayConfig {
    readonly host: string;
    readonly port: number;
    readonly tls: { readonly certFile: string; readonly keyFile: string } | null;
    readonly remoteConsole: typeof remoteConsole;
  }
  const proxyLocal: GatewayConfig = {
    host: "127.0.0.1",
    port: 3000,
    tls: null,
    remoteConsole,
  };
  const directRemote: GatewayConfig = {
    host: "0.0.0.0",
    port: 3443,
    tls: { certFile: "cert.pem", keyFile: "key.pem" },
    remoteConsole,
  };

  it("accepts the configured Host/Origin boundary on a loopback or remote listener", () => {
    for (const config of [proxyLocal, directRemote]) {
      expect(
        validRequestHost(request("pm.example.com:8443"), config),
        `host on ${config.host}`,
      ).toBe(true);
      expect(
        validRequestOrigin(
          request("pm.example.com:8443", "https://pm.example.com:8443"),
          config,
        ),
      ).toBe(true);
    }
  });

  it("rejects unlisted hosts and cross-origin values even with TLS", () => {
    expect(validRequestHost(request("evil.example.com:8443"), directRemote)).toBe(false);
    expect(
      validRequestOrigin(
        request("pm.example.com:8443", "https://evil.example.com:8443"),
        directRemote,
      ),
    ).toBe(false);
    expect(
      validRequestOrigin(
        request("pm.example.com:8443", "http://pm.example.com:8443"),
        directRemote,
      ),
    ).toBe(false);
  });

  it("keeps the whitelist inert when the remote console is disabled", () => {
    const disabled = { ...proxyLocal, remoteConsole: createRemoteConsoleAccess([]) };
    expect(validRequestHost(request("pm.example.com:8443"), disabled)).toBe(false);
    expect(
      consoleSurfaceAccess({
        request: request("pm.example.com:8443", "https://pm.example.com:8443"),
        loopback: false,
        remoteEnabled: true,
        remoteConsole: disabled.remoteConsole,
      }),
    ).toBe("loopback_only");
  });

  it("decides the console static surface per peer and allowlist", () => {
    expect(
      consoleSurfaceAccess({
        request: request("127.0.0.1:3000"),
        loopback: true,
        remoteEnabled: false,
        remoteConsole,
      }),
    ).toBe("allow");
    expect(
      consoleSurfaceAccess({
        request: request("pm.example.com:8443", "https://pm.example.com:8443"),
        loopback: false,
        remoteEnabled: true,
        remoteConsole,
      }),
    ).toBe("allow");
    expect(
      consoleSurfaceAccess({
        request: request("pm.example.com:8443", "https://evil.example.com"),
        loopback: false,
        remoteEnabled: true,
        remoteConsole,
      }),
    ).toBe("loopback_only");
    expect(
      consoleSurfaceAccess({
        request: request("pm.example.com:8443", "https://pm.example.com:8443"),
        loopback: false,
        remoteEnabled: false,
        remoteConsole,
      }),
    ).toBe("loopback_only");
  });

  it("serves the built Console through the gateway for a whitelisted remote request", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pm-remote-console-static-"));
    await writeFile(join(directory, "index.html"), "<html>console</html>", "utf8");
    try {
      const staticHandler = createConsoleStaticHandler(directory);
      // Mirror of the handleRequest order for the console branch: peer gate,
      // Host/Origin gateway, then the static handler. Each step above has its
      // own unit test; this proves the composition serves the page.
      const serve = async (
        raw: IncomingMessage,
        config: typeof directRemote,
        peerAddress: string,
      ): Promise<{ status: number; body: string; headers: Record<string, string> }> => {
        const withSocket = Object.assign(raw, {
          socket: { remoteAddress: peerAddress },
        });
        const loopback = isLoopbackRequest(withSocket);
        const remoteEnabled = config.host !== "127.0.0.1";
        const response = createCaptureResponse();
        if (!loopback && !remoteEnabled) {
          return { status: 403, body: "", headers: {} };
        }
        if (
          !validRequestHost(withSocket, config) ||
          !validRequestOrigin(withSocket, config)
        ) {
          return { status: 400, body: "", headers: {} };
        }
        if (
          consoleSurfaceAccess({
            request: withSocket,
            loopback,
            remoteEnabled,
            remoteConsole: config.remoteConsole,
          }) !== "allow"
        ) {
          return { status: 403, body: "", headers: {} };
        }
        await staticHandler(withSocket, response as unknown as ServerResponse);
        return response.result();
      };

      const whitelisted = await serve(
        request("pm.example.com:8443", "https://pm.example.com:8443"),
        directRemote,
        "203.0.113.7",
      );
      expect(whitelisted.status).toBe(200);
      expect(whitelisted.body).toContain("console");
      expect(whitelisted.headers["content-type"]).toContain("text/html");

      const crossOrigin = await serve(
        request("pm.example.com:8443", "https://evil.example.com:8443"),
        directRemote,
        "203.0.113.7",
      );
      expect(crossOrigin.status).toBe(400);

      const unlistedHost = await serve(
        request("evil.example.com:8443", "https://evil.example.com:8443"),
        directRemote,
        "203.0.113.7",
      );
      expect(unlistedHost.status).toBe(400);

      const loopbackOnlyListener = await serve(
        request("pm.example.com:8443", "https://pm.example.com:8443"),
        { ...directRemote, host: "127.0.0.1" },
        "203.0.113.7",
      );
      expect(loopbackOnlyListener.status).toBe(403);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

/**
 * The anonymous health/ready projection (local service, I142).
 *
 * These assertions pin the exact DTO shape the composition root emits: same
 * anonymous metadata on both endpoints, `schemaVersion` only on `/readyz`, and
 * never a tenant, project, actor, credential or DSN field.
 */
describe("I142 anonymous health and readiness metadata", () => {
  it("projects exactly the shared anonymous fields onto health", () => {
    const health = {
      status: "ok" as const,
      ...productMetadataFields(DEVELOPMENT_METADATA),
    };
    expect(Object.keys(health).sort()).toEqual([
      "apiContractVersion",
      "product",
      "productVersion",
      "sourceCommit",
      "status",
    ]);
    expect(health.status).toBe("ok");
    expect(health.product).toBe("development");
    expect(health.apiContractVersion).toBe(1);
  });

  it("adds only schemaVersion on readiness", () => {
    const ready = {
      status: "ready" as const,
      schemaVersion: 12,
      ...productMetadataFields(DEVELOPMENT_METADATA),
    };
    expect(Object.keys(ready).sort()).toEqual([
      "apiContractVersion",
      "product",
      "productVersion",
      "schemaVersion",
      "sourceCommit",
      "status",
    ]);
    // A not-ready answer keeps the same anonymous identity.
    const unavailable = {
      status: "unavailable" as const,
      ...productMetadataFields(DEVELOPMENT_METADATA),
    };
    expect(unavailable.product).toBe("development");
    expect(unavailable).not.toHaveProperty("schemaVersion");
  });

  it("never emits a tenant, project, actor, credential or DSN field", () => {
    const dto = JSON.stringify({
      status: "ready",
      schemaVersion: 12,
      ...productMetadataFields(DEVELOPMENT_METADATA),
    });
    expect(dto).not.toMatch(
      /tenant|projectId|actor|credential|cookie|postgresql:|uat-|agt-/iu,
    );
  });

  it("reflects a deployed release manifest in both DTOs", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pm-health-metadata-"));
    const file = join(directory, "product.json");
    await writeFile(
      file,
      JSON.stringify({
        product: "pm-platform",
        productVersion: "0.12.0",
        sourceCommit: "fedcba9876543210",
        apiContractVersion: 1,
      }),
      "utf8",
    );
    try {
      const metadata = readProductMetadata({ PM_PRODUCT_FILE: file });
      const health = productMetadataFields(metadata);
      expect(health.product).toBe("pm-platform");
      expect(health.productVersion).toBe("0.12.0");
      expect(health.sourceCommit).toBe("fedcba9876543210");
      expect(health.apiContractVersion).toBe(1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("falls back to development values rather than inventing a release", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pm-health-bad-"));
    const file = join(directory, "product.json");
    await writeFile(file, JSON.stringify({ product: "pm-platform" }), "utf8");
    try {
      expect(readProductMetadata({ PM_PRODUCT_FILE: file })).toEqual(
        DEVELOPMENT_METADATA,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
