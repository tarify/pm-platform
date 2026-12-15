import { describe, expect, it } from "vitest";
import * as server from "@pm-platform/server";
import type {
  HttpAuthenticator,
  PmApplicationOptions,
  PmStorage,
} from "@pm-platform/server";
import { PgRunner, PostgresStorage } from "@pm-platform/storage";

const RUNTIME_EXPORTS = [
  "API_VERSION",
  "HttpApiError",
  "MAX_REQUEST_BODY_BYTES",
  "PmApplication",
  "MembershipApplication",
  "AuditApplication",
  "createMembershipApplication",
  "deriveMembershipId",
  "createPmApplication",
  "createPmHttpServer",
  "createPmMcpHttpServer",
  "createPmMcpStdioServer",
  "isEntityType",
  "mapPmMcpError",
  "LOCAL_OWNER_ID",
  "LOCAL_TENANT_ID",
  "LocalTokenAuthenticator",
  "createLocalOwnerPrincipal",
  "createLocalTenantAccess",
  "isLoopbackRequest",
  "readLocalProductionConfig",
  "DISABLED_REMOTE_CONSOLE",
  "MAX_REMOTE_CONSOLE_ORIGINS",
  "MAX_REMOTE_CONSOLE_ORIGIN_LENGTH",
  "RemoteConsoleConfigurationError",
  "consoleUrlScheme",
  "createRemoteConsoleAccess",
  "parseRemoteConsoleOrigins",
  "AGENT_AUTHORIZATION_TOKEN_MAX_ATTEMPTS",
  "AGENT_AUTHORIZATION_TOKEN_WINDOW_MS",
  "allowAgentAuthorizationTokenAttempt",
  "codeChallengeMatches",
  "resetAgentAuthorizationTokenAttempts",
] as const;

describe("I010 built Server public root", () => {
  it("exposes the composable application, HTTP transport and MCP composition ports", () => {
    expect(Object.keys(server).sort()).toEqual([...RUNTIME_EXPORTS].sort());
    expect(server.API_VERSION).toBe("1");
    expect(server.MAX_REQUEST_BODY_BYTES).toBe(256 * 1024);
    expect(server.isEntityType("item")).toBe(true);
    expect(server.isEntityType("membership")).toBe(false);
    expect(typeof server.mapPmMcpError).toBe("function");
    expect(typeof server.createPmMcpHttpServer).toBe("function");
    expect(typeof server.createPmMcpStdioServer).toBe("function");
    expect("HmacSessionVerifier" in server).toBe(false);
    expect("rawQuery" in server).toBe(false);
  });

  it("keeps PostgresStorage structurally compatible with the application port", () => {
    const runner = new PgRunner({
      connect: () => Promise.reject(new Error("contract test must not connect")),
    });
    const storage: PmStorage = new PostgresStorage(runner);
    const options: PmApplicationOptions = { storage };
    const application = server.createPmApplication(options);
    expect(application).toBeInstanceOf(server.PmApplication);
    expect(Reflect.ownKeys(application)).toEqual([]);
    expect(Reflect.ownKeys(storage)).toEqual([]);
  });

  it("creates an unlistened HTTP server with an injected authenticator", () => {
    const runner = new PgRunner({
      connect: () => Promise.reject(new Error("contract test must not connect")),
    });
    const storage: PmStorage = new PostgresStorage(runner);
    const authenticator: HttpAuthenticator = { authenticate: () => null };
    const httpServer = server.createPmHttpServer({ storage, authenticator });
    expect(httpServer.listening).toBe(false);
    httpServer.close();
  });
});
