/**
 * I025 local-production composition root.
 *
 * One loopback listener serves the built Console, existing HTTP API and MCP
 * transport over the same origin. No domain rules or authorization decisions
 * are implemented here; those remain in Core/Storage and the shared adapters.
 */
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type {
  IncomingMessage,
  Server,
  ServerResponse,
} from "node:http";
import { join } from "node:path";
import { createAuditContext } from "@pm-platform/core";
import {
  CONSOLE_SESSION_ABSOLUTE_MAX_SECONDS,
  ConsoleSessionStorage,
  AgentAuthorizationStorage,
  AgentCredentialStorage,
  AgentGovernanceStorage,
  IdentityStorage,
  LegacyImportExportStorage,
  PgRunner,
  PostgresStorage,
  SCHEMA_VERSION,
  UserCredentialStorage,
} from "@pm-platform/storage";
import type {
  LegacyImportReport,
  LegacyImportSnapshotInput,
  MigrationResult,
} from "@pm-platform/storage";
import type { McpStdioServer } from "@pm-platform/mcp";
import type { McpRequestContext } from "@pm-platform/mcp";
import { PmApplication } from "./application.js";
import { createPmHttpServer } from "./http.js";
import { isLoopbackHost, isLoopbackRequest, LocalTokenAuthenticator } from "./local-config.js";
import type { RemoteConsoleAccess } from "./remote-console.js";
import { createLocalTenantAccess } from "./tenant-access.js";
import type { LocalProductionConfig } from "./local-config.js";
import {
  assertConsoleBuild,
  createConsoleStaticHandler,
} from "./local-static.js";
import {
  createPmMcpHttpServer,
  createPmMcpStdioServer,
} from "./mcp.js";
import {
  productMetadataFields,
  readProductMetadata,
} from "./product-metadata.js";
import type { ProductMetadata } from "./product-metadata.js";

const READY_QUERY_TIMEOUT_MS = 2_000;
const CLOSE_GRACE_MS = 10_000;

interface ProcessLock {
  readonly path: string;
  release(): Promise<void>;
}

function processIsRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "EPERM"
    );
  }
}

async function acquireProcessLock(stateDir: string): Promise<ProcessLock> {
  await mkdir(stateDir, { recursive: true });
  const path = join(stateDir, "server.lock");
  let handle: FileHandle;
  try {
    handle = await open(path, "wx");
  } catch (error) {
    if (
      typeof error !== "object" ||
      error === null ||
      !("code" in error) ||
      error.code !== "EEXIST"
    ) {
      throw error;
    }
    let existingPid = 0;
    try {
      const existing = JSON.parse(await readFile(path, "utf8")) as unknown;
      if (typeof existing === "object" && existing !== null && "pid" in existing) {
        existingPid = typeof existing.pid === "number" ? existing.pid : 0;
      }
    } catch {
      throw new Error(
        "The local PM server lock is unreadable; inspect it before restarting.",
      );
    }
    if (!Number.isSafeInteger(existingPid) || existingPid <= 0) {
      throw new Error(
        "The local PM server lock is invalid; inspect it before restarting.",
      );
    }
    if (processIsRunning(existingPid)) {
      throw new Error("Another local PM server is already running.");
    }
    await unlink(path);
    handle = await open(path, "wx");
  }
  try {
    await handle.writeFile(
      JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
      "utf8",
    );
  } catch (error) {
    await handle.close();
    await unlink(path).catch(() => undefined);
    throw error;
  }
  return {
    path,
    async release(): Promise<void> {
      await handle.close();
      try {
        await unlink(path);
      } catch (error) {
        if (
          typeof error !== "object" ||
          error === null ||
          !("code" in error) ||
          error.code !== "ENOENT"
        ) {
          throw error;
        }
      }
    },
  };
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

export function validLocalHost(request: IncomingMessage, port: number): boolean {
  const host = request.headers.host;
  if (typeof host !== "string" || host.length === 0 || host !== host.trim()) {
    return false;
  }
  const lower = host.toLowerCase();
  const suffix = port === 80 ? "" : `:${String(port)}`;
  return (
    lower === `127.0.0.1${suffix}` || lower === `localhost${suffix}`
  );
}

export function validLocalOrigin(request: IncomingMessage): boolean {
  const origin = request.headers.origin;
  if (origin === undefined) {
    return true;
  }
  if (typeof origin !== "string") {
    return false;
  }
  try {
    const parsed = new URL(origin);
    return (
      parsed.protocol === "http:" &&
      parsed.host.toLowerCase() === request.headers.host?.toLowerCase() &&
      (parsed.pathname === "/" || parsed.pathname === "") &&
      parsed.search.length === 0 &&
      parsed.hash.length === 0
    );
  } catch {
    return false;
  }
}

function splitHostHeader(
  raw: string,
): { readonly hostname: string; readonly port: number | null } | null {
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    if (end < 0) {
      return null;
    }
    const hostname = raw.slice(0, end + 1);
    const rest = raw.slice(end + 1);
    if (rest.length === 0) {
      return { hostname, port: null };
    }
    if (!rest.startsWith(":") || !/^\d{1,5}$/u.test(rest.slice(1))) {
      return null;
    }
    return { hostname, port: Number(rest.slice(1)) };
  }
  const firstColon = raw.indexOf(":");
  const lastColon = raw.lastIndexOf(":");
  if (firstColon >= 0 && firstColon === lastColon) {
    const portText = raw.slice(lastColon + 1);
    if (!/^\d{1,5}$/u.test(portText)) {
      return null;
    }
    return { hostname: raw.slice(0, lastColon), port: Number(portText) };
  }
  if (firstColon >= 0) {
    // Bare IPv6 literal in the Host header (unusual but parseable).
    return { hostname: raw, port: null };
  }
  return { hostname: raw, port: null };
}

function isIpLiteral(hostname: string): boolean {
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(hostname)) {
    return true;
  }
  return hostname.startsWith("[") && hostname.endsWith("]");
}

/**
 * Host-header rule for an explicitly remote deployment. Remote API/MCP clients
 * are not browsers, so we require an IP literal, the configured host name, or
 * loopback. This blocks arbitrary DNS-rebinding hostnames while allowing the
 * owner to use a LAN address or a name matching PM_HOST. An explicitly
 * configured remote human-console origin (local service) is accepted as well, so
 * a TLS-terminating reverse proxy may forward its fixed public Host.
 */
export function validRequestHost(
  request: IncomingMessage,
  config: Pick<LocalProductionConfig, "host" | "port"> & {
    readonly remoteConsole?: RemoteConsoleAccess;
  },
): boolean {
  if (config.remoteConsole?.allowsHost(request.headers.host) === true) {
    return true;
  }
  if (isLoopbackHost(config.host)) {
    return validLocalHost(request, config.port);
  }
  const raw = request.headers.host;
  if (typeof raw !== "string" || raw.length === 0 || raw !== raw.trim()) {
    return false;
  }
  const split = splitHostHeader(raw);
  if (split === null) {
    return false;
  }
  const defaultPort = config.port === 80 || config.port === 443;
  if (
    split.port === null
      ? !defaultPort
      : split.port !== config.port
  ) {
    return false;
  }
  const lower = split.hostname.toLowerCase();
  if (lower === config.host.toLowerCase()) {
    return true;
  }
  if (
    lower === "localhost" ||
    lower === "127.0.0.1" ||
    lower === "[::1]" ||
    lower === "::1"
  ) {
    return true;
  }
  return isIpLiteral(split.hostname);
}

export function validRequestOrigin(
  request: IncomingMessage,
  config: Pick<LocalProductionConfig, "host" | "tls"> & {
    readonly remoteConsole?: RemoteConsoleAccess;
  },
): boolean {
  if (
    config.remoteConsole !== undefined &&
    config.remoteConsole.enabled &&
    request.headers.origin !== undefined &&
    config.remoteConsole.allowsOrigin(request.headers.origin)
  ) {
    return true;
  }
  if (isLoopbackHost(config.host)) {
    return validLocalOrigin(request);
  }
  const origin = request.headers.origin;
  if (origin === undefined) {
    return true;
  }
  if (typeof origin !== "string") {
    return false;
  }
  if (config.tls === null) {
    return false;
  }
  try {
    const parsed = new URL(origin);
    return (
      parsed.protocol === "https:" &&
      parsed.host.toLowerCase() === request.headers.host?.toLowerCase() &&
      (parsed.pathname === "/" || parsed.pathname === "") &&
      parsed.search.length === 0 &&
      parsed.hash.length === 0
    );
  } catch {
    return false;
  }
}

function requestPath(request: IncomingMessage): string | null {
  try {
    return new URL(request.url ?? "/", "http://127.0.0.1").pathname;
  } catch {
    return null;
  }
}

/**
 * Whether this request may receive the Console static pages (local service).
 *
 * Loopback peers always may (preserving the local management surface); other
 * peers only when the listener is explicitly remote and the request matches a
 * configured remote human-console origin. Every other remote path keeps the
 * pre-I150 `403 LOOPBACK_ONLY` behaviour.
 */
export function consoleSurfaceAccess(input: {
  readonly request: IncomingMessage;
  readonly loopback: boolean;
  readonly remoteEnabled: boolean;
  readonly remoteConsole: RemoteConsoleAccess;
}): "allow" | "loopback_only" {
  if (input.loopback) {
    return "allow";
  }
  if (!input.remoteEnabled) {
    return "loopback_only";
  }
  return input.remoteConsole.allowsRequest(input.request)
    ? "allow"
    : "loopback_only";
}

async function ready(
  runner: PgRunner,
  response: ServerResponse,
  metadata: ProductMetadata,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const anonymous = productMetadataFields(metadata);
  try {
    await Promise.race([
      runner.transaction(async (tx) => {
        await tx.query("SELECT 1");
      }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error("Database readiness timed out."));
        }, READY_QUERY_TIMEOUT_MS);
      }),
    ]);
    sendJson(response, 200, {
      status: "ready",
      schemaVersion: SCHEMA_VERSION,
      ...anonymous,
    });
  } catch {
    // A not-ready answer still carries the same anonymous identity, so the
    // caller can tell which release is failing before it authenticates.
    sendJson(response, 503, { status: "unavailable", ...anonymous });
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

export interface LocalProductionRuntime {
  readonly application: PmApplication;
  readonly authenticator: LocalTokenAuthenticator;
  readonly migration: MigrationResult;
  readonly server: Server;
  listen(): Promise<void>;
  createStdioServer(context?: McpRequestContext | (() => McpRequestContext | null | Promise<McpRequestContext | null>)): McpStdioServer;
  importLegacySnapshot(
    input: Omit<LegacyImportSnapshotInput, "audit" | "eventId" | "occurredAt">,
  ): Promise<LegacyImportReport>;
  close(): Promise<void>;
}

export async function createLocalProductionRuntime(
  config: LocalProductionConfig,
  options: { readonly processLock?: boolean } = {},
): Promise<LocalProductionRuntime> {
  await assertConsoleBuild(config.consoleRoot);
  // Read once at composition time: the identity is a property of this process,
  // not something a request can change.
  const productMetadata = readProductMetadata();
  const lock = options.processLock === false
    ? null
    : await acquireProcessLock(config.stateDir);
  const runner = PgRunner.fromConfig({
    connectionString: config.databaseUrl,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    applicationName: "pm-platform-local-production",
  });
  let migration: MigrationResult;
  try {
    const storage = new PostgresStorage(runner);
    migration = await storage.migrate();
    const consoleSessions = new ConsoleSessionStorage(runner);
    const identity = new IdentityStorage(runner);
    const agentCredentials = new AgentCredentialStorage(runner);
    const userCredentials = new UserCredentialStorage(runner);
    const agentGovernance = new AgentGovernanceStorage(runner);
    // local access: browser authorization codes share the user-credential storage so
    // the token exchange can issue the device credential in one transaction.
    const agentAuthorizations = new AgentAuthorizationStorage(
      runner,
      userCredentials,
    );
    const authenticator = new LocalTokenAuthenticator(
      config,
      consoleSessions,
      agentCredentials,
      userCredentials,
      agentGovernance,
    );
    const application = new PmApplication({ storage });
    const api = createPmHttpServer({
      storage,
      authenticator,
      consoleSessions,
      agentCredentials,
      userCredentials,
      agentGovernance,
      agentAuthorizations,
      consoleSessionPolicy: {
        sessionTtlSeconds: config.consoleSessionTtlSeconds,
        rememberTtlSeconds: config.consoleSessionRememberTtlSeconds,
        absoluteMaxSeconds: CONSOLE_SESSION_ABSOLUTE_MAX_SECONDS,
        cookieSecure: config.consoleCookieSecure,
      },
      identity,
      identityTenantId: config.owner.tenantId,
      tenantAccess: createLocalTenantAccess(config.owner.id),
      remoteConsole: config.remoteConsole,
    });
    const mcp = createPmMcpHttpServer({ application, authenticator, agentCredentials });
    const staticHandler = createConsoleStaticHandler(config.consoleRoot);
    const remoteEnabled = !isLoopbackHost(config.host);
    const tlsOptions =
      config.tls === null
        ? null
        : {
            cert: readFileSync(config.tls.certFile),
            key: readFileSync(config.tls.keyFile),
          };

    const handleRequest = (
      request: IncomingMessage,
      response: ServerResponse,
    ): void => {
      const loopback = isLoopbackRequest(request);
      if (!loopback && !remoteEnabled) {
        sendJson(response, 403, { error: "LOOPBACK_ONLY" });
        return;
      }
      if (
        !validRequestHost(request, config) ||
        !validRequestOrigin(request, config)
      ) {
        sendJson(response, 400, { error: "INVALID_LOCAL_ORIGIN" });
        return;
      }
      const pathname = requestPath(request);
      if (pathname === null) {
        sendJson(response, 400, { error: "INVALID_REQUEST_PATH" });
        return;
      }
      if (pathname === "/healthz" || pathname === "/readyz") {
        if (request.method !== "GET") {
          sendJson(response, 405, { error: "METHOD_NOT_ALLOWED" });
          return;
        }
        if (pathname === "/healthz") {
          sendJson(response, 200, {
            status: "ok",
            ...productMetadataFields(productMetadata),
          });
        } else {
          void ready(runner, response, productMetadata);
        }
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
      // The console UI stays a loopback surface unless the request matches an
      // explicitly configured remote human-console origin (local service).
      // Remote clients without that configuration use /v1 and /mcp with agent
      // credentials only.
      if (
        consoleSurfaceAccess({
          request,
          loopback,
          remoteEnabled,
          remoteConsole: config.remoteConsole,
        }) !== "allow"
      ) {
        sendJson(response, 403, { error: "LOOPBACK_ONLY" });
        return;
      }
      void staticHandler(request, response);
    };

    const server =
      tlsOptions === null
        ? createServer(handleRequest)
        : createHttpsServer(tlsOptions, handleRequest);

    let closed = false;
    const close = async (): Promise<void> => {
      if (closed) {
        return;
      }
      closed = true;
      try {
        await closeListener(server);
      } finally {
        try {
          await runner.close();
        } finally {
          if (lock !== null) {
            await lock.release();
          }
        }
      }
    };
    const listen = async (): Promise<void> => {
      if (closed) {
        throw new Error("The local PM runtime is closed.");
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
        // A bind failure is part of startup ownership: do not leave a live PID
        // lock or idle pool behind while the process is deciding how to exit.
        await close();
        throw error;
      }
    };
    return {
      application,
      authenticator,
      migration,
      server,
      listen,
      createStdioServer(context?: McpRequestContext | (() => McpRequestContext | null | Promise<McpRequestContext | null>)): McpStdioServer {
        return createPmMcpStdioServer({
          application,
          context: context ?? {
            actor: authenticator.owner,
            clientId: "local-mcp-stdio",
            requestId: randomUUID(),
            correlationId: randomUUID(),
          },
        });
      },
      importLegacySnapshot(
        input: Omit<LegacyImportSnapshotInput, "audit" | "eventId" | "occurredAt">,
      ): Promise<LegacyImportReport> {
        const legacy = new LegacyImportExportStorage(runner);
        return legacy.importLegacySnapshot({
          ...input,
          audit: createAuditContext({
            actor: authenticator.owner,
            clientId: "local-legacy-import",
            requestId: randomUUID(),
            correlationId: randomUUID(),
          }),
          eventId: randomUUID(),
          occurredAt: new Date().toISOString(),
        });
      },
      close,
    };
  } catch (error) {
    try {
      await runner.close();
    } finally {
      if (lock !== null) {
        await lock.release();
      }
    }
    throw error;
  }
}
