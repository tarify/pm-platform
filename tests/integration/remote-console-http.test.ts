/**
 * local service / I150 HTTP integration: real PGlite storage, the real HTTP
 * transport, the real local authenticator and a real node:http listener bound
 * to 0.0.0.0. The "remote" browser requests connect through a non-loopback
 * interface address, so peer-based gates (`isLoopbackRequest`) run exactly as
 * they do in a LAN/TLS deployment.
 *
 * The suite is skipped on hosts without a non-loopback IPv4 interface. TLS
 * termination itself is an I145 deployment concern; here the Transport-level
 * rules (Host/Origin allowlist, login gate, Cookie gate, CSRF, loopback-only
 * pairing/invitation/owner-token paths) are the target.
 */
import { request as httpRequest } from "node:http";
import type { IncomingHttpHeaders, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { createPrincipal } from "@pm-platform/core";
import type { Principal } from "@pm-platform/core";
import { createPmClient } from "@pm-platform/sdk";
import {
  CONSOLE_SESSION_ABSOLUTE_MAX_SECONDS,
  CONSOLE_SESSION_REMEMBER_TTL_SECONDS,
  CONSOLE_SESSION_TTL_SECONDS,
  ConsoleSessionStorage,
  IdentityStorage,
} from "@pm-platform/storage";
import {
  LocalTokenAuthenticator,
  createLocalTenantAccess,
  createPmHttpServer,
  createRemoteConsoleAccess,
  parseRemoteConsoleOrigins,
} from "@pm-platform/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StorageFixture } from "./helpers/pglite-runner.js";
import { createStorageFixture } from "./helpers/pglite-runner.js";

const OWNER_TOKEN = "owner-token-remote-console-test-0123456789";
const LOGIN_NAME = "remote@example.test";
const PASSWORD = "remote-horse-battery-staple";
const REMOTE_HOST = "pm.example.test";
const REMOTE_ORIGIN = `https://${REMOTE_HOST}`;

/** The first non-internal IPv4 address, or null when the host has none. */
function nonLoopbackAddress(): string | null {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal) {
        return entry.address;
      }
    }
  }
  return null;
}

const laneAddress = nonLoopbackAddress();

let fixture: StorageFixture | undefined;
let server: Server | undefined;
let loopbackBaseUrl = "";
let listenPort = 0;

const ownerPrincipal: Principal = createPrincipal({
  id: "user-remote-owner",
  kind: "user",
  tenantId: "tenant-remote",
  displayName: "Remote Owner",
  authSubject: "local-token|owner",
  createdAt: "2026-12-10T07:00:00.000Z",
});

interface RawResponse {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly text: string;
}

interface RawRequest {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly host?: string | undefined;
  readonly origin?: string | undefined;
  readonly cookie?: string | undefined;
  readonly authorization?: string | undefined;
  readonly json?: unknown;
  readonly extraHeaders?: Readonly<Record<string, string>> | undefined;
  readonly address?: string | undefined;
}

function send(input: RawRequest): Promise<RawResponse> {
  const headers: Record<string, string> = {
    connection: "close",
    ...(input.host === undefined ? {} : { host: input.host }),
    ...(input.origin === undefined ? {} : { origin: input.origin }),
    ...(input.cookie === undefined ? {} : { cookie: input.cookie }),
    ...(input.authorization === undefined
      ? {}
      : { authorization: input.authorization }),
    ...(input.extraHeaders ?? {}),
  };
  let body: string | undefined;
  if (input.json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(input.json);
  }
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: input.address ?? laneAddress ?? "127.0.0.1",
        port: listenPort,
        path: input.path,
        method: input.method,
        headers,
        timeout: 5_000,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    request.on("timeout", () => {
      request.destroy(new Error("request timed out"));
    });
    request.on("error", reject);
    if (body !== undefined) {
      request.write(body);
    }
    request.end();
  });
}

/** Extracts the pm_console_session cookie value from a Set-Cookie header. */
function sessionCookie(headers: IncomingHttpHeaders): string | null {
  const raw = headers["set-cookie"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string") {
    return null;
  }
  const match = /^pm_console_session=(cs_[A-Za-z0-9_-]{43})/u.exec(value);
  return match?.[1] === undefined ? null : `pm_console_session=${match[1]}`;
}

beforeEach(async () => {
  fixture = await createStorageFixture();
  const consoleSessions = new ConsoleSessionStorage(fixture.runner);
  const identity = new IdentityStorage(fixture.runner);
  const remoteConsole = createRemoteConsoleAccess(
    parseRemoteConsoleOrigins(REMOTE_ORIGIN),
  );
  const created = createPmHttpServer({
    storage: fixture.storage,
    authenticator: new LocalTokenAuthenticator(
      { ownerToken: OWNER_TOKEN, owner: ownerPrincipal, remoteConsole },
      consoleSessions,
    ),
    consoleSessions,
    identity,
    identityTenantId: ownerPrincipal.tenantId,
    tenantAccess: createLocalTenantAccess(ownerPrincipal.id),
    consoleSessionPolicy: {
      sessionTtlSeconds: CONSOLE_SESSION_TTL_SECONDS,
      rememberTtlSeconds: CONSOLE_SESSION_REMEMBER_TTL_SECONDS,
      absoluteMaxSeconds: CONSOLE_SESSION_ABSOLUTE_MAX_SECONDS,
      cookieSecure: true,
    },
    remoteConsole,
    consoleExchangeLimiter: () => true,
  });
  server = created;
  await new Promise<void>((resolve, reject) => {
    created.once("error", reject);
    created.listen(0, "0.0.0.0", () => {
      created.removeListener("error", reject);
      resolve();
    });
  });
  listenPort = (created.address() as AddressInfo).port;
  loopbackBaseUrl = `http://127.0.0.1:${String(listenPort)}`;

  // The account is created over loopback on purpose: invitation exchange is a
  // loopback-only surface (account authentication as amended by local service).
  const ownerClient = createPmClient({
    baseUrl: loopbackBaseUrl,
    tokenProvider: () => OWNER_TOKEN,
  });
  const principal = await ownerClient.createPrincipal({
    displayName: "Remote Member",
    loginName: LOGIN_NAME,
  });
  const invitation = await ownerClient.createInvitation({
    principalId: principal.principalId,
    purpose: "invite",
  });
  const exchanged = await send({
    method: "POST",
    path: "/v1/auth/invitations/exchange",
    address: "127.0.0.1",
    host: `127.0.0.1:${String(listenPort)}`,
    json: { code: invitation.code, password: PASSWORD, rememberDevice: false },
  });
  expect(exchanged.status).toBe(200);
});

afterEach(async () => {
  const current = server;
  server = undefined;
  if (current !== undefined) {
    await new Promise<void>((resolve) => {
      current.close(() => resolve());
    });
  }
  await fixture?.cleanup();
  fixture = undefined;
});

describe.runIf(laneAddress !== null)("local service remote human console over HTTP (I150)", () => {
  it("logs in from the whitelisted remote origin and mints a Secure cookie", async () => {
    const response = await send({
      method: "POST",
      path: "/v1/auth/login",
      host: REMOTE_HOST,
      origin: REMOTE_ORIGIN,
      json: { loginName: LOGIN_NAME, password: PASSWORD, rememberDevice: false },
    });
    expect(response.status).toBe(200);
    const setCookie = String(response.headers["set-cookie"]);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toMatch(/^pm_console_session=cs_/u);
    const body = JSON.parse(response.text) as {
      principal: { displayName: string };
    };
    expect(body.principal.displayName).toBe("Remote Member");
  });

  it("restores the Cookie session from Host alone and from Host+Origin", async () => {
    const login = await send({
      method: "POST",
      path: "/v1/auth/login",
      host: REMOTE_HOST,
      origin: REMOTE_ORIGIN,
      json: { loginName: LOGIN_NAME, password: PASSWORD, rememberDevice: false },
    });
    const cookie = sessionCookie(login.headers);
    expect(cookie).not.toBeNull();

    // A same-origin navigation GET carries no Origin header.
    const plain = await send({
      method: "GET",
      path: "/v1/console-session",
      host: REMOTE_HOST,
      cookie: cookie ?? undefined,
    });
    expect(plain.status).toBe(200);

    const withOrigin = await send({
      method: "GET",
      path: "/v1/console-session",
      host: REMOTE_HOST,
      origin: REMOTE_ORIGIN,
      cookie: cookie ?? undefined,
    });
    expect(withOrigin.status).toBe(200);
  });

  it("rejects the Cookie session from an unlisted host or cross origin", async () => {
    const login = await send({
      method: "POST",
      path: "/v1/auth/login",
      host: REMOTE_HOST,
      origin: REMOTE_ORIGIN,
      json: { loginName: LOGIN_NAME, password: PASSWORD, rememberDevice: false },
    });
    const cookie = sessionCookie(login.headers);

    const wrongHost = await send({
      method: "GET",
      path: "/v1/console-session",
      host: "evil.example.test",
      cookie: cookie ?? undefined,
    });
    expect(wrongHost.status).toBe(401);

    const crossOrigin = await send({
      method: "GET",
      path: "/v1/console-session",
      host: REMOTE_HOST,
      origin: "https://evil.example.test",
      cookie: cookie ?? undefined,
    });
    expect(crossOrigin.status).toBe(401);
  });

  it("rejects remote login from an unlisted host or cross origin", async () => {
    const wrongHost = await send({
      method: "POST",
      path: "/v1/auth/login",
      host: "evil.example.test",
      origin: "https://evil.example.test",
      json: { loginName: LOGIN_NAME, password: PASSWORD, rememberDevice: false },
    });
    expect(wrongHost.status).toBe(401);

    const crossOrigin = await send({
      method: "POST",
      path: "/v1/auth/login",
      host: REMOTE_HOST,
      origin: "https://evil.example.test",
      json: { loginName: LOGIN_NAME, password: PASSWORD, rememberDevice: false },
    });
    expect(crossOrigin.status).toBe(401);
  });

  it("enforces the same-origin + X-PM-Console CSRF rule on cookie writes", async () => {
    const login = await send({
      method: "POST",
      path: "/v1/auth/login",
      host: REMOTE_HOST,
      origin: REMOTE_ORIGIN,
      json: { loginName: LOGIN_NAME, password: PASSWORD, rememberDevice: false },
    });
    const cookie = sessionCookie(login.headers);

    const noHeader = await send({
      method: "POST",
      path: "/v1/console-session/logout",
      host: REMOTE_HOST,
      origin: REMOTE_ORIGIN,
      cookie: cookie ?? undefined,
      json: {},
    });
    expect(noHeader.status).toBe(401);

    const wrongOrigin = await send({
      method: "POST",
      path: "/v1/console-session/logout",
      host: REMOTE_HOST,
      origin: "https://evil.example.test",
      cookie: cookie ?? undefined,
      json: {},
      extraHeaders: { "x-pm-console": "1" },
    });
    expect(wrongOrigin.status).toBe(401);

    const accepted = await send({
      method: "POST",
      path: "/v1/console-session/logout",
      host: REMOTE_HOST,
      origin: REMOTE_ORIGIN,
      cookie: cookie ?? undefined,
      json: {},
      extraHeaders: { "x-pm-console": "1" },
    });
    expect(accepted.status).toBe(200);
  });

  it("keeps owner tokens, pairing exchange and invitation exchange loopback-only", async () => {
    const ownerToken = await send({
      method: "GET",
      path: "/v1/console-sessions?limit=10",
      host: REMOTE_HOST,
      origin: REMOTE_ORIGIN,
      authorization: `Bearer ${OWNER_TOKEN}`,
    });
    expect(ownerToken.status).toBe(401);

    const pairing = await send({
      method: "POST",
      path: "/v1/console-pairings/exchange",
      host: REMOTE_HOST,
      origin: REMOTE_ORIGIN,
      json: { code: "AAAA-BBBB", rememberDevice: false },
    });
    expect(pairing.status).toBe(401);

    const invitation = await send({
      method: "POST",
      path: "/v1/auth/invitations/exchange",
      host: REMOTE_HOST,
      origin: REMOTE_ORIGIN,
      json: { code: "AAAA-BBBB", password: "another-password-123", rememberDevice: false },
    });
    expect(invitation.status).toBe(401);
  });

  it("keeps the pre-I150 loopback behaviour for owner token and login", async () => {
    const loopbackHost = `127.0.0.1:${String(listenPort)}`;
    const ownerToken = await send({
      method: "GET",
      path: "/v1/console-sessions?limit=10",
      address: "127.0.0.1",
      host: loopbackHost,
      authorization: `Bearer ${OWNER_TOKEN}`,
    });
    expect(ownerToken.status).toBe(200);

    const login = await send({
      method: "POST",
      path: "/v1/auth/login",
      address: "127.0.0.1",
      host: loopbackHost,
      json: { loginName: LOGIN_NAME, password: PASSWORD, rememberDevice: false },
    });
    expect(login.status).toBe(200);
  });

  it("keeps pairing URLs on the actual scheme (http without TLS)", async () => {
    const loopbackHost = `127.0.0.1:${String(listenPort)}`;
    const pairing = await send({
      method: "POST",
      path: "/v1/console-pairings",
      address: "127.0.0.1",
      host: loopbackHost,
      authorization: `Bearer ${OWNER_TOKEN}`,
      json: { label: "I150 scheme" },
    });
    expect(pairing.status).toBe(200);
    const body = JSON.parse(pairing.text) as { consoleUrl: string };
    expect(body.consoleUrl.startsWith(`http://${loopbackHost}/#/welcome?pair=`)).toBe(
      true,
    );
  });
});
