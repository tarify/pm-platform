/**
 * account authentication P2 integration: real PGlite, real node:http, the shared SDK and the
 * real local authenticator. Covers invitation-only account creation, scrypt
 * login, lockout, disable/enable, password reset/change, tenant-admin gates and
 * access audit without secret leakage.
 */
import { createPrincipal } from "@pm-platform/core";
import type { Principal } from "@pm-platform/core";
import { createPmClient, PmApiError } from "@pm-platform/sdk";
import type { PmClient, SdkFetch, SdkResponse } from "@pm-platform/sdk";
import { createPmHttpServer, createLocalTenantAccess, LocalTokenAuthenticator } from "@pm-platform/server";
import { ConsoleSessionStorage, IdentityStorage } from "@pm-platform/storage";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StorageFixture } from "./helpers/pglite-runner.js";
import { createStorageFixture } from "./helpers/pglite-runner.js";

const OWNER_TOKEN = "owner-token-identity-test-012345678901";
const STRONG_PASSWORD = "correct-horse-battery-staple";
const INVITE_PASSWORD = "invitation-passphrase-1";
const RESET_PASSWORD = "reset-passphrase-0001";

let fixture: StorageFixture | undefined;
let server: Server | undefined;
let baseUrl = "";
let ownerClient: PmClient;
let consoleSessions: ConsoleSessionStorage;
let identity: IdentityStorage;
// The session store reads the real clock when authenticating a cookie; a fixed
// past date would make every issued session look expired once its TTL passes.
let clockMs = Date.now();

const ownerPrincipal: Principal = createPrincipal({
  id: "user-identity-owner",
  kind: "user",
  tenantId: "tenant-identity",
  displayName: "Identity Owner",
  authSubject: "local-token|owner",
  createdAt: "2026-12-05T07:00:00.000Z",
});

interface CookieJar {
  value: string | null;
}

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
      const match = /^pm_console_session=([^;]*)/u.exec(setCookie);
      jar.value = match?.[1] ? `pm_console_session=${match[1]}` : null;
    }
    const text = await response.text();
    return {
      status: response.status,
      ok: response.status >= 200 && response.status < 300,
      headers: { get: (name: string) => response.headers.get(name) },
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

async function expectForbidden(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
    throw new Error("Expected an AUTHORIZATION_DENIED error.");
  } catch (error) {
    expect(error).toBeInstanceOf(PmApiError);
    expect((error as PmApiError).status).toBe(403);
  }
}

beforeEach(async () => {
  clockMs = Date.now();
  fixture = await createStorageFixture();
  consoleSessions = new ConsoleSessionStorage(fixture.runner);
  identity = new IdentityStorage(fixture.runner);
  const created = createPmHttpServer({
    storage: fixture.storage,
    authenticator: new LocalTokenAuthenticator(
      { ownerToken: OWNER_TOKEN, owner: ownerPrincipal },
      consoleSessions,
    ),
    consoleSessions,
    identity,
    identityTenantId: ownerPrincipal.tenantId,
    tenantAccess: createLocalTenantAccess(ownerPrincipal.id),
    clock: () => new Date(clockMs),
    consoleExchangeLimiter: () => true,
  });
  server = created;
  baseUrl = await listen(created);
  ownerClient = createPmClient({
    baseUrl,
    tokenProvider: () => OWNER_TOKEN,
  });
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

async function createInvitedAccount(
  loginName = "Alice@Example.com ",
): Promise<{ principalId: string; jar: CookieJar; client: PmClient }> {
  const principal = await ownerClient.createPrincipal({
    displayName: "Alice",
    loginName,
  });
  expect(principal.loginName).toBe("alice@example.com");
  const invitation = await ownerClient.createInvitation({
    principalId: principal.principalId,
    purpose: "invite",
  });
  const jar: CookieJar = { value: null };
  const client = createPmClient({ baseUrl, fetchImpl: cookieFetch(jar) });
  await client.exchangeInvitation({
    code: invitation.code,
    password: INVITE_PASSWORD,
    rememberDevice: false,
  });
  return { principalId: principal.principalId, jar, client };
}

describe("account authentication identity login and administration", () => {
  it("creates invitation-only accounts and consumes each code once", async () => {
    const { principalId, jar } = await createInvitedAccount();
    const cookieClient = createPmClient({ baseUrl, fetchImpl: cookieFetch(jar) });
    const session = await cookieClient.getConsoleSession();
    expect(session.session.kind).toBe("console-session");
    expect(session.principal.displayName).toBe("Alice");

    const listed = await ownerClient.listPrincipals();
    expect(listed.principals.map((entry) => entry.principalId)).toContain(
      principalId,
    );
    const alice = listed.principals.find((entry) => entry.principalId === principalId);
    expect(alice?.hasCredential).toBe(true);
    expect(alice?.disabled).toBe(false);

    await expect(
      ownerClient.createPrincipal({ displayName: "Alice 2", loginName: "ALICE@example.COM" }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("logs in by normalized name, locks after five failures and resets after 15 minutes", async () => {
    await createInvitedAccount("  alice@example.com  ");
    const jar: CookieJar = { value: null };
    const client = createPmClient({ baseUrl, fetchImpl: cookieFetch(jar) });

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expectUnauthenticated(
        client.login({ loginName: "ALICE@EXAMPLE.COM", password: "wrong-password" }),
      );
    }
    await expectUnauthenticated(
      client.login({ loginName: "alice@example.com", password: INVITE_PASSWORD }),
    );

    clockMs += 15 * 60 * 1_000 + 1_000;
    const session = await client.login({
      loginName: "Alice@Example.com",
      password: INVITE_PASSWORD,
      rememberDevice: true,
    });
    expect(session.sessionToken).toMatch(/^cs_/u);
    expect(session.principal.displayName).toBe("Alice");

    // Unknown accounts answer with the same status as a real account.
    await expectUnauthenticated(
      client.login({ loginName: "nobody@example.com", password: INVITE_PASSWORD }),
    );
  });

  it("disables login and revokes sessions, then re-enables cleanly", async () => {
    const { principalId, client } = await createInvitedAccount();
    const before = await client.getConsoleSession();
    expect(before.session.kind).toBe("console-session");

    const disabled = await ownerClient.disablePrincipal(principalId);
    expect(disabled.principalId).toBe(principalId);
    expect(disabled.revokedSessions).toBeGreaterThanOrEqual(1);
    await expectUnauthenticated(client.getConsoleSession());
    const jar: CookieJar = { value: null };
    const loginClient = createPmClient({ baseUrl, fetchImpl: cookieFetch(jar) });
    await expectUnauthenticated(
      loginClient.login({ loginName: "alice@example.com", password: INVITE_PASSWORD }),
    );

    const listed = await ownerClient.listPrincipals();
    expect(
      listed.principals.find((entry) => entry.principalId === principalId)?.disabled,
    ).toBe(true);

    await ownerClient.enablePrincipal(principalId);
    const session = await loginClient.login({
      loginName: "alice@example.com",
      password: INVITE_PASSWORD,
    });
    expect(session.sessionToken).toMatch(/^cs_/u);
  });

  it("resets a password through a single-use code and changes it with re-authentication", async () => {
    const { principalId, jar } = await createInvitedAccount();
    const reset = await ownerClient.createInvitation({
      principalId,
      purpose: "reset",
    });
    const jar2: CookieJar = { value: null };
    const resetClient = createPmClient({ baseUrl, fetchImpl: cookieFetch(jar2) });
    await resetClient.exchangeInvitation({
      code: reset.code,
      password: RESET_PASSWORD,
    });
    await expectUnauthenticated(
      resetClient.exchangeInvitation({ code: reset.code, password: RESET_PASSWORD }),
    );

    const jar3: CookieJar = { value: null };
    const loginClient = createPmClient({ baseUrl, fetchImpl: cookieFetch(jar3) });
    await expectUnauthenticated(
      loginClient.login({ loginName: "alice@example.com", password: INVITE_PASSWORD }),
    );
    await loginClient.login({
      loginName: "alice@example.com",
      password: RESET_PASSWORD,
    });

    // The original invitation session is still valid until the password changes.
    const sessionClient = createPmClient({ baseUrl, fetchImpl: cookieFetch(jar) });
    const changed = await sessionClient.changePassword({
      currentPassword: RESET_PASSWORD,
      newPassword: STRONG_PASSWORD,
    });
    expect(changed.changed).toBe(true);
    expect(changed.revokedSessions).toBeGreaterThanOrEqual(1);

    const jar4: CookieJar = { value: null };
    const finalClient = createPmClient({ baseUrl, fetchImpl: cookieFetch(jar4) });
    await expectUnauthenticated(
      finalClient.login({ loginName: "alice@example.com", password: RESET_PASSWORD }),
    );
    await finalClient.login({
      loginName: "alice@example.com",
      password: STRONG_PASSWORD,
    });
  });

  it("restricts tenant endpoints to the owner and audits without secrets", async () => {
    const { jar, principalId } = await createInvitedAccount();
    const memberClient = createPmClient({ baseUrl, fetchImpl: cookieFetch(jar) });
    await expectForbidden(memberClient.listPrincipals());
    await expectForbidden(
      memberClient.createPrincipal({ displayName: "Eve", loginName: "eve@example.com" }),
    );

    const loginJar: CookieJar = { value: null };
    const loginClient = createPmClient({ baseUrl, fetchImpl: cookieFetch(loginJar) });
    await expectUnauthenticated(
      loginClient.login({ loginName: "alice@example.com", password: "wrong-password" }),
    );
    await loginClient.login({
      loginName: "alice@example.com",
      password: INVITE_PASSWORD,
    });

    const audit = await ownerClient.listTenantAuditEvents();
    const actions = audit.events.map((event) => event.action);
    expect(actions).toContain("principal.created");
    expect(actions).toContain("invitation.issued");
    expect(actions).toContain("invitation.consumed");
    expect(actions).toContain("auth.login.succeeded");
    expect(actions).toContain("auth.login.failed");
    expect(audit.events.some((event) => event.targetPrincipalId === principalId)).toBe(
      true,
    );

    const serialized = JSON.stringify(audit);
    for (const secret of [STRONG_PASSWORD, INVITE_PASSWORD]) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).not.toContain("pm_console_session=");
    expect(serialized).not.toContain("cs_");

    const filtered = await ownerClient.listTenantAuditEvents({
      action: "invitation.consumed",
    });
    expect(filtered.events.length).toBeGreaterThan(0);
    expect(
      filtered.events.every((event) => event.action === "invitation.consumed"),
    ).toBe(true);

    const sessions = await ownerClient.listConsoleSessions({ limit: 10 });
    expect(sessions.sessions.length).toBeGreaterThan(0);
    expect(sessions.sessions.every((entry) => typeof entry.displayName === "string")).toBe(
      true,
    );
  });
});
