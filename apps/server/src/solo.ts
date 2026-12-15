/**
 * Solo composition root (Solo).
 *
 * One loopback listener serves the built Console, the existing HTTP API and
 * the MCP transport over the same origin, backed by an embedded PostgreSQL
 * database instead of a PostgreSQL server. No domain rule and no SQL is
 * duplicated here: the same Core factories, the same Storage adapters and the
 * same Console build are used as in the team profile.
 *
 * Startup order is fixed: migrate first, then listen. A failed listen
 * releases the data directory lock and leaves no half-started process.
 */
import { existsSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import {
  AgentAuthorizationStorage,
  AgentCredentialStorage,
  AgentGovernanceStorage,
  CONSOLE_SESSION_ABSOLUTE_MAX_SECONDS,
  CONSOLE_SESSION_REMEMBER_TTL_SECONDS,
  CONSOLE_SESSION_TTL_SECONDS,
  ConsoleSessionStorage,
  IdentityStorage,
  PostgresStorage,
  SCHEMA_VERSION,
  UserCredentialStorage,
} from "@pm-platform/storage";
import type { MigrationResult } from "@pm-platform/storage";
import { openEmbeddedDatabase } from "@pm-platform/embedded-pg";
import type { EmbeddedDatabase } from "@pm-platform/embedded-pg";
import { PmApplication } from "./application.js";
import {
  consoleSessionCookie,
  createPmHttpServer,
  readConsoleSessionCookie,
} from "./http.js";
import { LocalTokenAuthenticator } from "./local-config.js";
import { isLoopbackRequest } from "./loopback.js";
import {
  assertConsoleBuild,
  createConsoleStaticHandler,
} from "./local-static.js";
import { createPmMcpHttpServer } from "./mcp.js";
import { SoloLoopbackAuthenticator } from "./solo-auth.js";
import { ensureSoloIdentity } from "./solo-identity.js";
import type { SoloConfig } from "./solo-config.js";
import { createLocalTenantAccess } from "./tenant-access.js";

const READY_QUERY_TIMEOUT_MS = 2_000;
const CLOSE_GRACE_MS = 10_000;

/** The state file the solo profile writes for the host and the CLI. */
export interface SoloState {
  readonly version: 1;
  readonly profile: "solo";
  readonly projectId: string;
  readonly tenantId: string;
  readonly ownerId: string;
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly pid: number;
  readonly startedAt: string;
  readonly stateDir: string;
  readonly dataDir: string;
  readonly snapshotDir: string;
  readonly credentialFile: string;
  readonly consoleRoot: string;
}

/** The running solo instance. */
export interface SoloRuntime {
  readonly application: PmApplication;
  readonly authenticator: SoloLoopbackAuthenticator;
  readonly projectId: string;
  readonly revision: number;
  readonly migration: MigrationResult;
  readonly server: Server;
  readonly url: string;
  listen(): Promise<void>;
  close(): Promise<void>;
}

function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(payload);
}

function requestPath(request: IncomingMessage): string | null {
  try {
    return new URL(request.url ?? "/", "http://127.0.0.1").pathname;
  } catch {
    return null;
  }
}

function isConsoleDocument(pathname: string): boolean {
  return pathname === "/" || pathname.endsWith(".html");
}

async function ready(
  database: EmbeddedDatabase,
  response: ServerResponse,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      database.runner.transaction(async (tx) => {
        await tx.query("SELECT 1");
      }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error("Database readiness timed out."));
        }, READY_QUERY_TIMEOUT_MS);
      }),
    ]);
    sendJson(response, 200, { status: "ready", schemaVersion: SCHEMA_VERSION });
  } catch {
    sendJson(response, 503, { status: "unavailable" });
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function closeListener(server: Server): Promise<void> {
  if (!server.listening) {
    return Promise.resolve();
  }
  return new Promise<void>((resolveClose, rejectClose) => {
    const timer = setTimeout(() => {
      server.closeAllConnections();
    }, CLOSE_GRACE_MS);
    server.close((error) => {
      clearTimeout(timer);
      if (error === undefined) {
        resolveClose();
      } else {
        rejectClose(error);
      }
    });
  });
}

/**
 * Creates the solo runtime without listening.
 *
 * The caller decides when to listen; a failed listen releases every resource
 * this function acquired.
 */
export async function createSoloRuntime(
  config: SoloConfig,
): Promise<SoloRuntime> {
  // Phase timings are only recorded when the operator asks for them:
  // `PM_SOLO_STARTUP_LOG=1` prints one line with the startup breakdown.
  const timings: { phase: string; ms: number }[] = [];
  let lastMark = Date.now();
  const mark = (phase: string): void => {
    const now = Date.now();
    timings.push({ phase, ms: now - lastMark });
    lastMark = now;
  };
  mark("begin");
  await assertConsoleBuild(config.consoleRoot);
  mark("console-build");
  await mkdir(config.stateDir, { recursive: true });
  const database = await openEmbeddedDatabase({ dataDir: config.dataDir });
  mark("open-database");

  let closed = false;
  try {
    const storage = new PostgresStorage(database.runner);
    const migration = await storage.migrate();
    mark("migrate");
    const consoleSessions = new ConsoleSessionStorage(database.runner);
    const identity = new IdentityStorage(database.runner);
    const agentCredentials = new AgentCredentialStorage(database.runner);
    const userCredentials = new UserCredentialStorage(database.runner);
    const agentGovernance = new AgentGovernanceStorage(database.runner);
    const agentAuthorizations = new AgentAuthorizationStorage(
      database.runner,
      userCredentials,
    );
    const base = new LocalTokenAuthenticator(
      { ownerToken: config.ownerToken, owner: config.owner },
      consoleSessions,
      agentCredentials,
      userCredentials,
      agentGovernance,
    );
    const authenticator = new SoloLoopbackAuthenticator(base, config.owner);
    const application = new PmApplication({ storage });
    const identityResult = await ensureSoloIdentity(storage, config);
    mark("identity");

    const api = createPmHttpServer({
      storage,
      authenticator,
      consoleSessions,
      agentCredentials,
      userCredentials,
      agentGovernance,
      agentAuthorizations,
      consoleSessionPolicy: {
        sessionTtlSeconds: CONSOLE_SESSION_TTL_SECONDS,
        rememberTtlSeconds: CONSOLE_SESSION_REMEMBER_TTL_SECONDS,
        absoluteMaxSeconds: CONSOLE_SESSION_ABSOLUTE_MAX_SECONDS,
        cookieSecure: false,
      },
      identity,
      identityTenantId: config.tenantId,
      tenantAccess: createLocalTenantAccess(config.ownerId),
    });
    const mcp = createPmMcpHttpServer({
      application,
      authenticator,
      agentCredentials,
    });
    const staticHandler = createConsoleStaticHandler(config.consoleRoot);

    /**
     * Issues the Console session for a loopback browser that has no cookie
     * yet. The session is created by the existing session issuance path and
     * delivered as an HttpOnly cookie; the read-only session endpoint then
     * reports it unchanged.
     */
    const issueConsoleSession = async (
      request: IncomingMessage,
      response: ServerResponse,
    ): Promise<void> => {
      const token = readConsoleSessionCookie(request);
      if (token !== null) {
        const existing = await consoleSessions.authenticate(token);
        if (existing !== null) {
          return;
        }
      }
      const issued = await consoleSessions.issueSession({
        principal: config.owner,
        clientId: "solo-console",
        rememberDevice: false,
        now: new Date(),
        sessionTtlSeconds: CONSOLE_SESSION_TTL_SECONDS,
        sessionRememberTtlSeconds: CONSOLE_SESSION_REMEMBER_TTL_SECONDS,
        absoluteMaxSeconds: CONSOLE_SESSION_ABSOLUTE_MAX_SECONDS,
      });
      response.setHeader(
        "Set-Cookie",
        consoleSessionCookie(issued.sessionToken, CONSOLE_SESSION_TTL_SECONDS, false),
      );
    };

    const handleRequest = async (
      request: IncomingMessage,
      response: ServerResponse,
    ): Promise<void> => {
      if (!isLoopbackRequest(request)) {
        sendJson(response, 403, { error: "LOOPBACK_ONLY" });
        return;
      }
      const pathname = requestPath(request);
      if (pathname === null) {
        sendJson(response, 400, { error: "INVALID_REQUEST_PATH" });
        return;
      }
      if (pathname === "/healthz") {
        if (request.method !== "GET") {
          sendJson(response, 405, { error: "METHOD_NOT_ALLOWED" });
          return;
        }
        sendJson(response, 200, { status: "ok", profile: "solo" });
        return;
      }
      if (pathname === "/readyz") {
        if (request.method !== "GET") {
          sendJson(response, 405, { error: "METHOD_NOT_ALLOWED" });
          return;
        }
        await ready(database, response);
        return;
      }
      if (pathname === "/v1" || pathname.startsWith("/v1/")) {
        api.emit("request", request, response);
        return;
      }
      if (pathname === "/mcp") {
        mcp.emit("request", request, response);
        return;
      }
      if (isConsoleDocument(pathname)) {
        try {
          await issueConsoleSession(request, response);
        } catch {
          // The Console still works through the loopback identity when the
          // session could not be issued.
        }
      }
      await staticHandler(request, response);
    };

    const server = createServer((request, response) => {
      void handleRequest(request, response);
    });

    const url = `http://${config.host}:${String(config.port)}`;
    let stopWatcher: NodeJS.Timeout | null = null;
    const close = async (): Promise<void> => {
      if (closed) {
        return;
      }
      closed = true;
      if (stopWatcher !== null) {
        clearInterval(stopWatcher);
        stopWatcher = null;
      }
      try {
        await closeListener(server);
      } finally {
        try {
          await database.close();
        } finally {
          // The stop request is consumed here: a leftover file would make the
          // next start close itself immediately.
          await rm(config.stopFile, { force: true }).catch(() => undefined);
          await rm(config.stateFile, { force: true }).catch(() => undefined);
        }
      }
    };
    // The CLI asks for a bounded shutdown by creating the stop file; the
    // server then closes the listener, the lock and the database in order.
    stopWatcher = setInterval(() => {
      if (existsSync(config.stopFile)) {
        void rm(config.stopFile, { force: true }).catch(() => undefined);
        void close();
      }
    }, 500);
    const listen = async (): Promise<void> => {
      if (closed) {
        throw new Error("The solo runtime is closed.");
      }
      try {
        await new Promise<void>((resolveListen, rejectListen) => {
          const onError = (error: Error): void => {
            server.removeListener("listening", onListening);
            rejectListen(error);
          };
          const onListening = (): void => {
            server.removeListener("error", onError);
            resolveListen();
          };
          server.once("error", onError);
          server.once("listening", onListening);
          server.listen(config.port, config.host);
        });
      } catch (error) {
        await close();
        throw error;
      }
      const state: SoloState = {
        version: 1,
        profile: "solo",
        projectId: identityResult.projectId,
        tenantId: config.tenantId,
        ownerId: config.ownerId,
        host: config.host,
        port: config.port,
        url,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        stateDir: config.stateDir,
        dataDir: config.dataDir,
        snapshotDir: config.snapshotDir,
        credentialFile: config.credentialFile,
        consoleRoot: config.consoleRoot,
      };
      // The CLI reads this file while the server is starting, so it is
      // written atomically: a reader never observes a half-written file.
      const temporaryStateFile = `${config.stateFile}.tmp`;
      await writeFile(temporaryStateFile, `${JSON.stringify(state, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      await rename(temporaryStateFile, config.stateFile);
      mark("state-file");
      if (process.env["PM_SOLO_STARTUP_LOG"] === "1") {
        const total = timings.reduce((sum, entry) => sum + entry.ms, 0);
        process.stderr.write(
          `[pm-solo] startup total=${String(total)}ms ${timings
            .map((entry) => `${entry.phase}=${String(entry.ms)}ms`)
            .join(" ")}\n`,
        );
      }
    };

    return {
      application,
      authenticator,
      projectId: identityResult.projectId,
      revision: identityResult.revision,
      migration,
      server,
      url,
      listen,
      close,
    };
  } catch (error) {
    await database.close().catch(() => undefined);
    throw error;
  }
}
