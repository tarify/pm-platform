import { describe, expect, it } from "vitest";
import type { IncomingMessage } from "node:http";
import { createPrincipal } from "@pm-platform/core";
import type {
  AgentCredentialStorage,
  AgentGovernanceStorage,
  UserCredentialStorage,
} from "@pm-platform/storage";
import type { ConsoleAccessStorage } from "./http.js";
import {
  isLoopbackHost,
  LOCAL_OWNER_ID,
  LOCAL_TENANT_ID,
  LocalTokenAuthenticator,
  readLocalProductionConfig,
} from "./local-config.js";

const TOKEN = "a".repeat(43);
const NOW = new Date("2026-12-03T08:00:00.000Z");

function environment(
  overrides: Readonly<Record<string, string | undefined>> = {},
): NodeJS.ProcessEnv {
  return {
    LOCALAPPDATA: "C:\\Users\\test\\AppData\\Local",
    PM_DATABASE_URL: "postgresql://pm:password@127.0.0.1:5432/pm_platform",
    PM_LOCAL_OWNER_TOKEN: TOKEN,
    ...overrides,
  };
}

function request(
  authorization: string | string[] | undefined,
  remoteAddress = "127.0.0.1",
  extraHeaders: Readonly<Record<string, string>> = {},
): IncomingMessage {
  return {
    headers: {
      ...(authorization === undefined ? {} : { authorization }),
      ...extraHeaders,
    },
    socket: { remoteAddress },
  } as unknown as IncomingMessage;
}

describe("I025 local production configuration", () => {
  it("loads a loopback-only configuration with a stable server-owned actor", () => {
    const config = readLocalProductionConfig(environment(), "D:\\pm", NOW);
    expect(config.host).toBe("127.0.0.1");
    expect(config.port).toBe(3000);
    expect(config.owner.id).toBe(LOCAL_OWNER_ID);
    expect(config.owner.tenantId).toBe(LOCAL_TENANT_ID);
    expect(config.owner.authSubject).toBe("local-token|owner");
    expect(config.stateDir).toContain("PM Platform");
    expect(config.consoleSessionTtlSeconds).toBe(12 * 60 * 60);
    expect(config.consoleSessionRememberTtlSeconds).toBe(30 * 24 * 60 * 60);
    expect(config.consoleCookieSecure).toBe(false);
    expect(config.tls).toBeNull();
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
    expect(isLoopbackHost("192.168.1.2")).toBe(false);
    expect(readLocalProductionConfig(environment(), "D:\\pm", NOW).owner).toEqual(
      config.owner,
    );
    expect(
      readLocalProductionConfig(
        environment({
          PM_CONSOLE_SESSION_TTL_SECONDS: "3600",
          PM_CONSOLE_SESSION_REMEMBER_TTL_SECONDS: "86400",
          PM_CONSOLE_COOKIE_SECURE: "1",
        }),
        "D:\\pm",
        NOW,
      ),
    ).toMatchObject({
      consoleSessionTtlSeconds: 3600,
      consoleSessionRememberTtlSeconds: 86400,
      consoleCookieSecure: true,
    });
  });

  it("allows an explicit remote host only together with TLS material", () => {
    const config = readLocalProductionConfig(
      environment({
        PM_HOST: "0.0.0.0",
        PM_TLS_CERT_FILE: "C:\\tls\\cert.pem",
        PM_TLS_KEY_FILE: "C:\\tls\\key.pem",
      }),
      "D:\\pm",
      NOW,
    );
    expect(config.host).toBe("0.0.0.0");
    expect(config.tls).not.toBeNull();
    expect(config.tls?.certFile.toLowerCase()).toContain("cert.pem");
    expect(config.tls?.keyFile.toLowerCase()).toContain("key.pem");
  });

  it.each([
    { PM_HOST: "0.0.0.0" },
    { PM_HOST: "0.0.0.0", PM_TLS_CERT_FILE: "cert.pem" },
    { PM_HOST: "0.0.0.0", PM_TLS_KEY_FILE: "key.pem" },
    { PM_TLS_CERT_FILE: "cert.pem" },
    { PM_HOST: "http://0.0.0.0" },
    { PM_HOST: " 127.0.0.1" },
  ])("rejects unsafe remote transport configuration %#", (overrides) => {
    expect(() =>
      readLocalProductionConfig(environment(overrides), "D:\\pm", NOW),
    ).toThrow();
  });

  it.each([
    { PM_HOST: "0.0.0.0" },
    { PM_DATABASE_URL: "postgresql://pm:password@192.168.1.2/pm" },
    { PM_DATABASE_URL: "postgresql://pm@127.0.0.1/pm" },
    { PM_DATABASE_URL: "http://pm:password@127.0.0.1/pm" },
    { PM_DATABASE_URL: "postgresql://pm:password@127.0.0.1:5432/pm_platform?host=evil.example&port=6543" },
    { PM_DATABASE_URL: "postgresql://pm:password@127.0.0.1:5432/pm_platform?sslcert=C%3A%5Csecret" },
    { PM_DATABASE_URL: "postgresql://pm_platform:REPLACE_WITH_GENERATED_URLSAFE_PASSWORD@127.0.0.1:5432/pm_platform" },
    { PM_LOCAL_OWNER_TOKEN: "short" },
    { PM_LOCAL_OWNER_TOKEN: "REPLACE_WITH_GENERATED_URLSAFE_TOKEN" },
    { PM_LOCAL_OWNER_TOKEN: "replace_with_generated_urlsafe_token" },
    { PM_PORT: "0" },
    { PM_PORT: "65536" },
    { PM_CONSOLE_SESSION_TTL_SECONDS: "59" },
    { PM_CONSOLE_SESSION_TTL_SECONDS: "2592001" },
    { PM_CONSOLE_SESSION_TTL_SECONDS: "soon" },
    { PM_CONSOLE_SESSION_REMEMBER_TTL_SECONDS: "2592001" },
    { PM_CONSOLE_COOKIE_SECURE: "yes" },
    { LOCALAPPDATA: undefined, PM_STATE_DIR: undefined },
    { LOCALAPPDATA: "", PM_STATE_DIR: undefined },
  ])("rejects unsafe or invalid configuration %#", (overrides) => {
    expect(() =>
      readLocalProductionConfig(environment(overrides), "D:\\pm", NOW),
    ).toThrow();
  });
});

describe("local service remote human-console configuration (I150)", () => {
  it("keeps the remote console disabled by default", () => {
    const config = readLocalProductionConfig(environment(), "D:\\pm", NOW);
    expect(config.remoteConsole.enabled).toBe(false);
    expect(config.remoteConsole.origins).toEqual([]);
  });

  it("parses the allowlist only together with a Secure cookie", () => {
    const config = readLocalProductionConfig(
      environment({
        PM_REMOTE_CONSOLE_ORIGINS: "https://pm.example.com,https://ops.example.com:8443",
        PM_CONSOLE_COOKIE_SECURE: "true",
      }),
      "D:\\pm",
      NOW,
    );
    expect(config.remoteConsole.enabled).toBe(true);
    expect(config.remoteConsole.origins.map((origin) => origin.origin)).toEqual([
      "https://pm.example.com",
      "https://ops.example.com:8443",
    ]);
    expect(config.consoleCookieSecure).toBe(true);
  });

  it.each([
    // Remote console without the Secure cookie is a startup failure.
    { PM_REMOTE_CONSOLE_ORIGINS: "https://pm.example.com" },
    { PM_REMOTE_CONSOLE_ORIGINS: "https://pm.example.com", PM_CONSOLE_COOKIE_SECURE: "false" },
    { PM_REMOTE_CONSOLE_ORIGINS: "http://pm.example.com", PM_CONSOLE_COOKIE_SECURE: "true" },
    { PM_REMOTE_CONSOLE_ORIGINS: "https://user:pass@pm.example.com", PM_CONSOLE_COOKIE_SECURE: "true" },
    { PM_REMOTE_CONSOLE_ORIGINS: "https://*.example.com", PM_CONSOLE_COOKIE_SECURE: "true" },
    { PM_REMOTE_CONSOLE_ORIGINS: "https://pm.example.com/app", PM_CONSOLE_COOKIE_SECURE: "true" },
  ])("rejects an unsafe remote console configuration %#", (overrides) => {
    expect(() =>
      readLocalProductionConfig(environment(overrides), "D:\\pm", NOW),
    ).toThrow();
  });
});

describe("I025 local token authenticator", () => {
  it("accepts only the exact bearer token from a loopback peer", async () => {
    const config = readLocalProductionConfig(environment(), "D:\\pm", NOW);
    const authenticator = new LocalTokenAuthenticator(config);
    expect(await authenticator.authenticate(request(`Bearer ${TOKEN}`))).toEqual({
      actor: config.owner,
      clientId: "local-owner-token",
      credential: "bearer",
    });
    expect(await authenticator.authenticate(request(`Bearer ${"b".repeat(43)}`))).toBeNull();
    expect(await authenticator.authenticate(request(`Bearer ${TOKEN}`, "192.168.1.2"))).toBeNull();
    expect(await authenticator.authenticate(request(undefined))).toBeNull();
    expect(await authenticator.authenticate(request([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`]))).toBeNull();
    expect(await authenticator.authenticate(request(TOKEN))).toBeNull();
    expect(Reflect.ownKeys(authenticator)).toEqual([]);
  });

  it("accepts only agt- credentials from a remote peer", async () => {
    const config = readLocalProductionConfig(environment(), "D:\\pm", NOW);
    const agent = createPrincipal({
      id: "agent-remote",
      kind: "agent",
      tenantId: LOCAL_TENANT_ID,
      displayName: "Remote Agent",
      authSubject: "agent|remote",
      ownerPrincipalId: LOCAL_OWNER_ID,
      createdAt: NOW.toISOString(),
    });
    const agentToken = `agt-11111111-1111-1111-1111-111111111111_${"b".repeat(43)}`;
    const consoleToken = `cs_${"c".repeat(43)}`;
    const workspaceToken = `wst-22222222-2222-2222-2222-222222222222_${"d".repeat(64)}`;
    const agentCredentials = {
      authenticate(token: string) {
        if (token !== agentToken) {
          return Promise.resolve(null);
        }
        return Promise.resolve({
          actor: agent,
          onBehalfOf: {
            id: LOCAL_OWNER_ID,
            kind: "user" as const,
            tenantId: LOCAL_TENANT_ID,
          },
          credentialId: "agt-11111111-1111-1111-1111-111111111111",
          expiresAt: "2027-01-01T00:00:00.000Z",
          clientId: "agent-credential:agt-11111111-1111-1111-1111-111111111111",
        });
      },
    } as unknown as AgentCredentialStorage;
    const consoleSessions = {
      authenticate() {
        return Promise.resolve(null);
      },
    } as unknown as ConsoleAccessStorage;
    const authenticator = new LocalTokenAuthenticator(
      config,
      consoleSessions,
      agentCredentials,
    );

    const accepted = await authenticator.authenticate(
      request(`Bearer ${agentToken}`, "192.168.1.50"),
    );
    expect(accepted).toMatchObject({
      actor: { id: "agent-remote", kind: "agent" },
      onBehalfOf: { id: LOCAL_OWNER_ID, kind: "user" },
      credential: "bearer",
    });
    expect(
      await authenticator.authenticate(
        request(`Bearer ${TOKEN}`, "192.168.1.50"),
      ),
    ).toBeNull();
    expect(
      await authenticator.authenticate(
        request(`Bearer ${consoleToken}`, "192.168.1.50"),
      ),
    ).toBeNull();
    expect(
      await authenticator.authenticate(
        request(`Bearer ${workspaceToken}`, "192.168.1.50"),
      ),
    ).toBeNull();
    expect(
      await authenticator.authenticate(request(`Bearer ${workspaceToken}`)),
    ).toBeNull();
    expect(
      await authenticator.authenticate({
        headers: { cookie: `pm_console_session=${consoleToken}` },
        socket: { remoteAddress: "192.168.1.50" },
      } as unknown as IncomingMessage),
    ).toBeNull();
  });

  it("accepts a console cookie only from loopback or a whitelisted remote origin", async () => {
    const config = readLocalProductionConfig(
      environment({
        PM_REMOTE_CONSOLE_ORIGINS: "https://pm.example.com",
        PM_CONSOLE_COOKIE_SECURE: "true",
      }),
      "D:\\pm",
      NOW,
    );
    const cookieToken = `cs_${"c".repeat(43)}`;
    const sessions = {
      authenticate(token: string) {
        return Promise.resolve(
          token === cookieToken
            ? {
                actor: config.owner,
                clientId: "console-session",
                session: {
                  id: "session-1",
                  expiresAt: new Date(NOW.getTime() + 3_600_000).toISOString(),
                },
              }
            : null,
        );
      },
    } as unknown as ConsoleAccessStorage;
    const authenticator = new LocalTokenAuthenticator(config, sessions);
    const cookieRequest = (
      remoteAddress: string,
      headers: Readonly<Record<string, string>>,
    ) =>
      authenticator.authenticate({
        headers: { cookie: `pm_console_session=${cookieToken}`, ...headers },
        socket: { remoteAddress },
      } as unknown as IncomingMessage);

    // The whitelisted Host/Origin pair is the only remote shape accepted.
    await expect(
      cookieRequest("203.0.113.7", {
        host: "pm.example.com",
        origin: "https://pm.example.com",
      }),
    ).resolves.toMatchObject({ credential: "cookie", clientId: "console-session" });
    // A same-origin GET carries no Origin; Host alone is enough.
    await expect(
      cookieRequest("203.0.113.7", { host: "pm.example.com" }),
    ).resolves.toMatchObject({ credential: "cookie" });
    // Wrong host or a cross-origin Origin is rejected.
    await expect(
      cookieRequest("203.0.113.7", {
        host: "evil.example.com",
        origin: "https://pm.example.com",
      }),
    ).resolves.toBeNull();
    await expect(
      cookieRequest("203.0.113.7", {
        host: "pm.example.com",
        origin: "https://evil.example.com",
      }),
    ).resolves.toBeNull();
    // Loopback keeps working (and an unknown cookie stays rejected).
    await expect(
      cookieRequest("127.0.0.1", { host: "127.0.0.1:3000" }),
    ).resolves.toMatchObject({ credential: "cookie" });
    await expect(
      authenticator.authenticate({
        headers: { cookie: `pm_console_session=cs_${"d".repeat(43)}` },
        socket: { remoteAddress: "127.0.0.1" },
      } as unknown as IncomingMessage),
    ).resolves.toBeNull();
    // The owner token remains loopback-only even with the allowlist enabled.
    await expect(
      authenticator.authenticate(
        request(`Bearer ${TOKEN}`, "203.0.113.7", {
          host: "pm.example.com",
          origin: "https://pm.example.com",
        }),
      ),
    ).resolves.toBeNull();
  });

  it("requires and resolves the agent declaration for uat- credentials", async () => {
    const config = readLocalProductionConfig(environment(), "D:\\pm", NOW);
    const user = createPrincipal({
      id: "user-member",
      kind: "user",
      tenantId: LOCAL_TENANT_ID,
      displayName: "Member",
      authSubject: "account|member",
      createdAt: NOW.toISOString(),
    });
    const agent = createPrincipal({
      id: "agent-declared",
      kind: "agent",
      tenantId: LOCAL_TENANT_ID,
      displayName: "Declared Agent",
      authSubject: "agent|declared",
      ownerPrincipalId: "user-member",
      createdAt: NOW.toISOString(),
    });
    const userToken = `uat-33333333-3333-3333-3333-333333333333_${"e".repeat(43)}`;
    const credentialId = "uat-33333333-3333-3333-3333-333333333333";
    const denied: string[] = [];
    const userCredentials = {
      authenticate(token: string) {
        if (token !== userToken) {
          return Promise.resolve(null);
        }
        return Promise.resolve({
          actor: user,
          credentialId,
          expiresAt: "2027-03-07T00:00:00.000Z",
          clientId: `user-credential:${credentialId}`,
        });
      },
    } as unknown as UserCredentialStorage;
    const governance = {
      resolveAgentForUser(input: { agentId: string }) {
        return Promise.resolve(
          input.agentId === agent.id ? agent : null,
        );
      },
      recordDeclarationDenied(input: { reason: string }) {
        denied.push(input.reason);
        return Promise.resolve();
      },
    } as unknown as AgentGovernanceStorage;
    const authenticator = new LocalTokenAuthenticator(
      config,
      undefined,
      undefined,
      userCredentials,
      governance,
    );

    const accepted = await authenticator.authenticate(
      request(`Bearer ${userToken}`, "192.168.1.60", {
        "x-pm-agent-id": agent.id,
      }),
    );
    expect(accepted).toMatchObject({
      actor: { id: agent.id, kind: "agent" },
      onBehalfOf: { id: user.id, kind: "user", tenantId: LOCAL_TENANT_ID },
      clientId: `user-credential:${credentialId}@agent:${agent.id}`,
      credential: "bearer",
    });
    expect(
      await authenticator.authenticate(
        request(`Bearer ${userToken}`, "192.168.1.60"),
      ),
    ).toBeNull();
    expect(
      await authenticator.authenticate(
        request(`Bearer ${userToken}`, "192.168.1.60", {
          "x-pm-agent-id": "agent-unknown",
        }),
      ),
    ).toBeNull();
    expect(
      await authenticator.authenticate(
        request(`Bearer ${userToken}`, "192.168.1.60", {
          "x-pm-agent-id": "bad agent id",
        }),
      ),
    ).toBeNull();
    expect(denied).toEqual([
      "invalid-agent-id",
      "agent-unavailable",
      "invalid-agent-id",
    ]);
  });
});
