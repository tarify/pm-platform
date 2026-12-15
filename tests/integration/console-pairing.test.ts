/**
 * Console session console pairing integration: real PGlite storage, real node:http and
 * the shared SDK. PGlite is a single-connection test adapter; loopback and
 * rate-limit behavior is asserted through the injected limiter and the real
 * server socket address.
 */
import { createPrincipal } from "@pm-platform/core";
import type { Principal } from "@pm-platform/core";
import { createPmClient, PmApiError } from "@pm-platform/sdk";
import type { PmClient, SdkFetch, SdkResponse } from "@pm-platform/sdk";
import { createPmHttpServer } from "@pm-platform/server";
import type { HttpAuthenticator } from "@pm-platform/server";
import { ConsoleSessionStorage } from "@pm-platform/storage";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StorageFixture } from "./helpers/pglite-runner.js";
import { createStorageFixture } from "./helpers/pglite-runner.js";

const OWNER_TOKEN = "owner-token-console-pairing-test-0123456789";
const CODE_PATTERN = /^[A-HJ-KM-NP-Z2-9]{4}-[A-HJ-KM-NP-Z2-9]{4}$/u;

let fixture: StorageFixture | undefined;
let server: Server | undefined;
let baseUrl = "";
let ownerClient: PmClient;
let anonymousClient: PmClient;
let consoleSessions: ConsoleSessionStorage;
// The session store reads the real clock when authenticating a cookie; a fixed
// past date would make every issued session look expired once its TTL passes.
let clockMs = Date.now();
let allowExchange = true;
const principal: Principal = createPrincipal({
  id: "user-console-pairing",
  kind: "user",
  tenantId: "tenant-console-pairing",
  displayName: "Pairing Owner",
  authSubject: "local|console-pairing",
  createdAt: "2026-12-05T07:00:00.000Z",
});

function cookieToken(request: {
  readonly headers: Readonly<Record<string, unknown>>;
}): string | null {
  const header = request.headers["cookie"];
  if (typeof header !== "string") {
    return null;
  }
  const match = /(?:^|;\s*)pm_console_session=(cs_[A-Za-z0-9_-]{43})/u.exec(header);
  return match?.[1] ?? null;
}

function authenticator(): HttpAuthenticator {
  return {
    async authenticate(request) {
      const header = request.headers["authorization"];
      if (typeof header === "string" && header.startsWith("Bearer ")) {
        const token = header.slice("Bearer ".length);
        if (token === OWNER_TOKEN) {
          return { actor: principal, clientId: "owner-token", credential: "bearer" };
        }
        if (token.startsWith("cs_") && consoleSessions !== undefined) {
          const authentication = await consoleSessions.authenticate(token);
          if (authentication !== null) {
            return {
              actor: authentication.actor,
              clientId: authentication.clientId,
              credential: "bearer",
              consoleSession: authentication.session,
            };
          }
        }
        return null;
      }
      const token = cookieToken(request);
      if (token === null) {
        return null;
      }
      const authentication = await consoleSessions.authenticate(token);
      if (authentication === null) {
        return null;
      }
      return {
        actor: authentication.actor,
        clientId: authentication.clientId,
        credential: "cookie",
        consoleSession: authentication.session,
      };
    },
  };
}

interface CookieJar {
  value: string | null;
  header: string | null;
}

/**
 * Minimal browser-like cookie jar for the Node transport: captures the single
 * Set-Cookie and replays its name=value on later requests.
 */
function cookieFetch(jar: CookieJar): SdkFetch {
  return async (request) => {
    const headers: Record<string, string> = { ...request.headers };
    if (jar.value !== null && headers["Authorization"] === undefined) {
      headers["Cookie"] = jar.value;
    }
    const response = await fetch(request.url, {
      method: request.method,
      headers,
      ...(request.body === undefined ? {} : { body: request.body }),
      redirect: "error",
    });
    const setCookie = response.headers.get("set-cookie");
    if (setCookie !== null) {
      jar.header = setCookie;
      const match = /^pm_console_session=([^;]*)/u.exec(setCookie);
      jar.value = match?.[1] ? `pm_console_session=${match[1]}` : null;
    }
    const text = await response.text();
    return {
      status: response.status,
      ok: response.status >= 200 && response.status < 300,
      headers: {
        get: (name: string): string | null => response.headers.get(name),
      },
      text: () => Promise.resolve(text),
    } satisfies SdkResponse;
  };
}

async function listen(target: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    target.once("error", reject);
    target.listen(0, "127.0.0.1", () => {
      target.removeListener("error", reject);
      resolve();
    });
  });
  const address = target.address() as AddressInfo;
  return `http://127.0.0.1:${String(address.port)}`;
}

async function expectUnauthenticated(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
    throw new Error("Expected an UNAUTHENTICATED error.");
  } catch (error) {
    expect(error).toBeInstanceOf(PmApiError);
    expect((error as PmApiError).status).toBe(401);
  }
}

beforeEach(async () => {
  clockMs = Date.now();
  allowExchange = true;
  fixture = await createStorageFixture();
  consoleSessions = new ConsoleSessionStorage(fixture.runner);
  const created = createPmHttpServer({
    storage: fixture.storage,
    authenticator: authenticator(),
    consoleSessions,
    clock: () => new Date(clockMs),
    consoleExchangeLimiter: () => allowExchange,
  });
  server = created;
  baseUrl = await listen(created);
  ownerClient = createPmClient({
    baseUrl,
    tokenProvider: () => OWNER_TOKEN,
  });
  anonymousClient = createPmClient({ baseUrl });
});

afterEach(async () => {
  const current = server;
  server = undefined;
  if (current !== undefined) {
    await new Promise<void>((resolve) => {
      current.close(() => {
        resolve();
      });
    });
  }
  await fixture?.cleanup();
  fixture = undefined;
});

describe("console pairing (Console session)", () => {
  it("issues a display code, exchanges it once and scopes projects to the principal", async () => {
    const bootstrap = await ownerClient.bootstrapProject({
      name: "Pairing project",
      idempotencyKey: "bootstrap-console-pairing",
    });

    const pairing = await ownerClient.createPairing({ ttlSeconds: 300 });
    expect(pairing.code).toMatch(CODE_PATTERN);
    expect(pairing.consoleUrl).toContain(`/#/welcome?pair=${pairing.code}`);
    expect(pairing.expiresAt).toBe(
      new Date(clockMs + 5 * 60 * 1_000).toISOString(),
    );

    const exchanged = await anonymousClient.exchangePairing({
      code: pairing.code.replace("-", "").toLowerCase(),
    });
    expect(exchanged.sessionToken).toMatch(/^cs_[A-Za-z0-9_-]{43}$/u);
    expect(exchanged.principal.displayName).toBe("Pairing Owner");
    expect(exchanged.projects.map((project) => project.id)).toContain(
      bootstrap.projectId,
    );

    await expectUnauthenticated(
      anonymousClient.exchangePairing({ code: pairing.code }),
    );

    const sessionClient = createPmClient({
      baseUrl,
      tokenProvider: () => exchanged.sessionToken,
    });
    const session = await sessionClient.getConsoleSession();
    expect(session.session.kind).toBe("console-session");
    expect(session.session.expiresAt).toBe(exchanged.expiresAt);
    expect(session.principal.displayName).toBe("Pairing Owner");
    expect(session.projects.map((project) => project.id)).toContain(
      bootstrap.projectId,
    );

    const revoked = await sessionClient.revokeConsoleSession(exchanged.sessionId);
    expect(revoked.sessionId).toBe(exchanged.sessionId);
    await expectUnauthenticated(sessionClient.getConsoleSession());
  });

  it("rejects expired codes, malformed codes and rate-limited exchanges uniformly", async () => {
    const pairing = await ownerClient.createPairing({ ttlSeconds: 60 });
    clockMs += 61_000;
    await expectUnauthenticated(
      anonymousClient.exchangePairing({ code: pairing.code }),
    );
    await expectUnauthenticated(
      anonymousClient.exchangePairing({ code: "AAAA-AAAA" }),
    );

    allowExchange = false;
    try {
      await anonymousClient.exchangePairing({ code: "BBBB-BBBB" });
      throw new Error("Expected a rate limit error.");
    } catch (error) {
      expect(error).toBeInstanceOf(PmApiError);
      expect((error as PmApiError).status).toBe(429);
    }
  });

  it("returns the owner token session without a console-session expiry", async () => {
    await ownerClient.bootstrapProject({
      name: "Owner session project",
      idempotencyKey: "bootstrap-owner-session",
    });
    const session = await ownerClient.getConsoleSession();
    expect(session.session).toEqual({ kind: "token", expiresAt: null });
    expect(session.projects.length).toBeGreaterThan(0);
  });

  it("sets an HttpOnly session cookie and authenticates later reads from it", async () => {
    await ownerClient.bootstrapProject({
      name: "Cookie project",
      idempotencyKey: "bootstrap-cookie-project",
    });
    const pairing = await ownerClient.createPairing({ ttlSeconds: 300 });
    const jar: CookieJar = { value: null, header: null };
    const cookieExchange = createPmClient({
      baseUrl,
      fetchImpl: cookieFetch(jar),
    });
    const exchanged = await cookieExchange.exchangePairing({
      code: pairing.code,
      rememberDevice: false,
    });
    expect(jar.header).toContain(`pm_console_session=${exchanged.sessionToken}`);
    expect(jar.header).toContain("HttpOnly");
    expect(jar.header).toContain("SameSite=Strict");
    expect(jar.header).toContain("Path=/");
    expect(jar.header).toContain("Max-Age=43200");

    const cookieClient = createPmClient({ baseUrl, fetchImpl: cookieFetch(jar) });
    const session = await cookieClient.getConsoleSession();
    expect(session.session.kind).toBe("console-session");
    expect(session.principal.displayName).toBe("Pairing Owner");

    // Authorization always wins: an invalid Bearer is not rescued by a cookie.
    const invalidBearer = createPmClient({
      baseUrl,
      tokenProvider: () => "b".repeat(43),
      fetchImpl: cookieFetch(jar),
    });
    await expectUnauthenticated(invalidBearer.getConsoleSession());

    // rememberDevice only changes the lifetime, never a client-supplied TTL.
    const rememberedPairing = await ownerClient.createPairing({ ttlSeconds: 300 });
    const rememberedJar: CookieJar = { value: null, header: null };
    const rememberedExchange = createPmClient({
      baseUrl,
      fetchImpl: cookieFetch(rememberedJar),
    });
    await rememberedExchange.exchangePairing({
      code: rememberedPairing.code,
      rememberDevice: true,
    });
    expect(rememberedJar.header).toContain("Max-Age=2592000");

    const listed = await consoleSessions.listSessions({
      tenantId: principal.tenantId,
      principalId: principal.id,
      limit: 50,
      cursor: null,
    });
    expect(listed.sessions.length).toBeGreaterThanOrEqual(2);
    expect(listed.sessions.some((entry) => entry.rememberDevice)).toBe(true);
    expect(listed.nextCursor).toBeNull();

    const revoked = await consoleSessions.revokeAllForPrincipal({
      tenantId: principal.tenantId,
      principalId: principal.id,
      now: new Date(clockMs),
    });
    expect(revoked).toBeGreaterThanOrEqual(2);
    await expectUnauthenticated(cookieClient.getConsoleSession());
  });

  it("exchanges a Bearer for a cookie session, enforces CSRF and logs out", async () => {
    await ownerClient.bootstrapProject({
      name: "Bearer exchange project",
      idempotencyKey: "bootstrap-bearer-exchange",
    });
    const jar: CookieJar = { value: null, header: null };
    const jarFetch = cookieFetch(jar);
    const ownerWithJar = createPmClient({
      baseUrl,
      tokenProvider: () => OWNER_TOKEN,
      fetchImpl: jarFetch,
    });
    const issued = await ownerWithJar.createConsoleSession({
      rememberDevice: false,
    });
    expect(issued.sessionId).toMatch(/^cses_/u);
    expect(jar.header).toContain("Max-Age=43200");

    const cookieClient = createPmClient({ baseUrl, fetchImpl: jarFetch });
    const session = await cookieClient.getConsoleSession();
    expect(session.session.kind).toBe("console-session");

    const sameOrigin = new URL(baseUrl).origin;
    const logoutUrl = `${baseUrl}/v1/console-session/logout`;

    // Missing the custom header is a CSRF failure even from a same-origin page.
    const missingHeader = await fetch(logoutUrl, {
      method: "POST",
      headers: { cookie: jar.value ?? "", origin: sameOrigin },
      redirect: "error",
    });
    expect(missingHeader.status).toBe(401);
    await missingHeader.text();

    // A foreign Origin is rejected even with the custom header.
    const foreignOrigin = await fetch(logoutUrl, {
      method: "POST",
      headers: {
        cookie: jar.value ?? "",
        origin: "http://evil.example",
        "x-pm-console": "1",
      },
      redirect: "error",
    });
    expect(foreignOrigin.status).toBe(401);
    await foreignOrigin.text();

    const logout = await fetch(logoutUrl, {
      method: "POST",
      headers: {
        cookie: jar.value ?? "",
        origin: sameOrigin,
        "x-pm-console": "1",
      },
      redirect: "error",
    });
    expect(logout.status).toBe(200);
    expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
    const logoutBody = (await logout.json()) as {
      readonly sessionId: string | null;
      readonly revokedAt: string | null;
    };
    expect(logoutBody.sessionId).toBe(issued.sessionId);
    expect(logoutBody.revokedAt).not.toBeNull();

    await expectUnauthenticated(cookieClient.getConsoleSession());

    // A cookie alone cannot mint a new session.
    const cookieOnlyCreate = await fetch(`${baseUrl}/v1/console-sessions`, {
      method: "POST",
      headers: {
        cookie: jar.value ?? "",
        origin: sameOrigin,
        "x-pm-console": "1",
        "content-type": "application/json",
      },
      body: "{}",
      redirect: "error",
    });
    expect(cookieOnlyCreate.status).toBe(401);
    await cookieOnlyCreate.text();
  });

  it("lists and revokes tenant sessions through the access-layer port", async () => {
    const first = await consoleSessions.issueSession({
      principal,
      clientId: "client-one",
      rememberDevice: false,
      now: new Date(clockMs),
      sessionTtlSeconds: 43_200,
      sessionRememberTtlSeconds: 2_592_000,
      absoluteMaxSeconds: 2_592_000,
    });
    clockMs += 1_000;
    const second = await consoleSessions.issueSession({
      principal,
      clientId: "client-two",
      rememberDevice: true,
      now: new Date(clockMs),
      sessionTtlSeconds: 43_200,
      sessionRememberTtlSeconds: 2_592_000,
      absoluteMaxSeconds: 2_592_000,
    });
    expect(second.absoluteExpiresAt > second.expiresAt).toBe(false);

    const listed = await consoleSessions.listSessions({
      tenantId: principal.tenantId,
      principalId: null,
      limit: 1,
      cursor: null,
    });
    expect(listed.sessions).toHaveLength(1);
    expect(listed.nextCursor).not.toBeNull();
    const next = await consoleSessions.listSessions({
      tenantId: principal.tenantId,
      principalId: null,
      limit: 1,
      cursor: listed.nextCursor,
    });
    expect(next.sessions).toHaveLength(1);
    expect(next.sessions[0]?.sessionId).not.toBe(listed.sessions[0]?.sessionId);

    const revoked = await consoleSessions.revokeSessionForTenant({
      sessionId: second.sessionId,
      tenantId: principal.tenantId,
      now: new Date(clockMs),
    });
    expect(revoked?.sessionId).toBe(second.sessionId);
    expect(
      await consoleSessions.authenticate(second.sessionToken, new Date(clockMs)),
    ).toBeNull();
    expect(
      await consoleSessions.authenticate(first.sessionToken, new Date(clockMs)),
    ).not.toBeNull();
  });
});
