/**
 * I025 local-production configuration and single-owner Bearer authentication.
 *
 * This module is a composition-root concern. It never accepts identity fields
 * from a request, never writes credentials to the PM database and only permits
 * loopback HTTP peers. The token itself remains in the process environment and
 * is compared by digest; logs must never print the loaded configuration.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import { resolve } from "node:path";
import { createPrincipal } from "@pm-platform/core";
import type { Principal } from "@pm-platform/core";
import {
  CONSOLE_SESSION_ABSOLUTE_MAX_SECONDS,
  CONSOLE_SESSION_REMEMBER_TTL_SECONDS,
  CONSOLE_SESSION_TTL_SECONDS,
} from "@pm-platform/storage";
import type {
  AgentCredentialStorage,
  AgentGovernanceStorage,
  UserCredentialStorage,
} from "@pm-platform/storage";
import type {
  HttpAuthenticationResult,
  HttpAuthenticator,
  ConsoleAccessStorage,
} from "./http.js";
import { readConsoleSessionCookie } from "./http.js";
import { isLoopbackRequest } from "./loopback.js";
import {
  RemoteConsoleConfigurationError,
  createRemoteConsoleAccess,
  parseRemoteConsoleOrigins,
} from "./remote-console.js";
import type { RemoteConsoleAccess } from "./remote-console.js";

export { isLoopbackRequest } from "./loopback.js";

export const LOCAL_PRODUCTION_HOST = "127.0.0.1";
export const LOCAL_OWNER_ID = "user-local-owner";
export const LOCAL_TENANT_ID = "local";
export const LOCAL_AUTH_SUBJECT = "local-token|owner";

/**
 * Interactive `uat-` requests must declare the agent they act as. The header is
 * set by the host plugin from local configuration; it is not an MCP tool
 * argument, so the model cannot switch agents on its own (agent credentials).
 */
export const AGENT_DECLARATION_HEADER = "x-pm-agent-id";

const AGENT_ID_HEADER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/u;

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,200}$/u;

export interface LocalProductionTlsConfig {
  readonly certFile: string;
  readonly keyFile: string;
}

export interface LocalProductionConfig {
  readonly databaseUrl: string;
  readonly host: string;
  readonly port: number;
  readonly consoleRoot: string;
  readonly stateDir: string;
  readonly ownerToken: string;
  readonly owner: Principal;
  readonly consoleSessionTtlSeconds: number;
  readonly consoleSessionRememberTtlSeconds: number;
  readonly consoleCookieSecure: boolean;
  /** TLS material paths; required when PM_HOST is not loopback. */
  readonly tls: LocalProductionTlsConfig | null;
  /**
   * Explicit remote human-console allowlist (local service). Disabled unless
   * `PM_REMOTE_CONSOLE_ORIGINS` lists HTTPS origins; enabling it forces
   * `PM_CONSOLE_COOKIE_SECURE=true` at startup.
   */
  readonly remoteConsole: RemoteConsoleAccess;
}

const HOST_PATTERN = /^[A-Za-z0-9.:[\]_-]+$/u;

export function isLoopbackHost(host: string): boolean {
  const normalized = host.toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

function readHost(env: NodeJS.ProcessEnv): string {
  const host = env["PM_HOST"] ?? LOCAL_PRODUCTION_HOST;
  if (
    host.length === 0 ||
    host !== host.trim() ||
    !HOST_PATTERN.test(host)
  ) {
    throw new LocalConfigurationError(
      "PM_HOST must be an IP address or hostname without a scheme or whitespace.",
    );
  }
  return host;
}

function readTls(
  env: NodeJS.ProcessEnv,
  cwd: string,
  host: string,
): LocalProductionTlsConfig | null {
  const certFile = env["PM_TLS_CERT_FILE"];
  const keyFile = env["PM_TLS_KEY_FILE"];
  if ((certFile === undefined) !== (keyFile === undefined)) {
    throw new LocalConfigurationError(
      "PM_TLS_CERT_FILE and PM_TLS_KEY_FILE must be set together.",
    );
  }
  if (certFile === undefined || keyFile === undefined) {
    if (!isLoopbackHost(host)) {
      throw new LocalConfigurationError(
        "PM_TLS_CERT_FILE and PM_TLS_KEY_FILE are required when PM_HOST is not loopback.",
      );
    }
    return null;
  }
  for (const [name, value] of [
    ["PM_TLS_CERT_FILE", certFile],
    ["PM_TLS_KEY_FILE", keyFile],
  ] as const) {
    if (value.length === 0 || value !== value.trim()) {
      throw new LocalConfigurationError(
        `${name} must be non-empty without surrounding whitespace.`,
      );
    }
  }
  return {
    certFile: resolve(cwd, certFile),
    keyFile: resolve(cwd, keyFile),
  };
}

export class LocalConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocalConfigurationError";
  }
}

function requiredValue(
  env: NodeJS.ProcessEnv,
  name: string,
): string {
  const value = env[name];
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value !== value.trim()
  ) {
    throw new LocalConfigurationError(
      `${name} must be non-empty without surrounding whitespace.`,
    );
  }
  return value;
}

function readPort(env: NodeJS.ProcessEnv): number {
  const raw = env["PM_PORT"] ?? "3000";
  if (!/^\d{1,5}$/u.test(raw)) {
    throw new LocalConfigurationError(
      "PM_PORT must be an integer between 1 and 65535.",
    );
  }
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new LocalConfigurationError(
      "PM_PORT must be an integer between 1 and 65535.",
    );
  }
  return port;
}

function assertLoopbackDatabase(raw: string): void {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new LocalConfigurationError(
      "PM_DATABASE_URL must be a valid PostgreSQL URL.",
    );
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    throw new LocalConfigurationError(
      "PM_DATABASE_URL must use postgresql:// or postgres://.",
    );
  }
  const hostname = url.hostname.toLowerCase();
  if (
    hostname !== "127.0.0.1" &&
    hostname !== "localhost" &&
    hostname !== "::1" &&
    hostname !== "[::1]"
  ) {
    throw new LocalConfigurationError(
      "PM_DATABASE_URL must point to a loopback PostgreSQL server.",
    );
  }
  if (url.search.length > 0 || url.hash.length > 0) {
    throw new LocalConfigurationError(
      "PM_DATABASE_URL must not contain query parameters or a fragment.",
    );
  }
  if (raw.toLowerCase().includes("replace_with_")) {
    throw new LocalConfigurationError(
      "PM_DATABASE_URL still contains an example placeholder.",
    );
  }
  if (url.username.length === 0 || url.password.length === 0) {
    throw new LocalConfigurationError(
      "PM_DATABASE_URL must include a database user and password.",
    );
  }
  if (url.pathname.length <= 1) {
    throw new LocalConfigurationError(
      "PM_DATABASE_URL must include a database name.",
    );
  }
}

function readBoundedSeconds(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
): number {
  const raw = env[name];
  if (raw === undefined) {
    return fallback;
  }
  if (!/^\d+$/u.test(raw)) {
    throw new LocalConfigurationError(
      `${name} must be an integer number of seconds.`,
    );
  }
  const seconds = Number(raw);
  if (
    !Number.isSafeInteger(seconds) ||
    seconds < 60 ||
    seconds > CONSOLE_SESSION_ABSOLUTE_MAX_SECONDS
  ) {
    throw new LocalConfigurationError(
      `${name} must be between 60 and ${String(CONSOLE_SESSION_ABSOLUTE_MAX_SECONDS)} seconds.`,
    );
  }
  return seconds;
}

function readCookieSecure(env: NodeJS.ProcessEnv): boolean {
  const raw = env["PM_CONSOLE_COOKIE_SECURE"];
  if (raw === undefined || raw === "0" || raw === "false") {
    return false;
  }
  if (raw === "1" || raw === "true") {
    return true;
  }
  throw new LocalConfigurationError(
    "PM_CONSOLE_COOKIE_SECURE must be 0, 1, false or true.",
  );
}

/**
 * Reads the remote human-console allowlist and enforces the Secure cookie.
 *
 * A remote human console only exists over TLS; a `Secure` cookie is therefore
 * a startup requirement, not a warning. The loopback-only deployment is
 * unaffected: without the allowlist the previous behaviour (plain-http cookie
 * on loopback) stays available.
 */
function readRemoteConsole(
  env: NodeJS.ProcessEnv,
  consoleCookieSecure: boolean,
): RemoteConsoleAccess {
  let origins;
  try {
    origins = parseRemoteConsoleOrigins(env["PM_REMOTE_CONSOLE_ORIGINS"]);
  } catch (error) {
    if (error instanceof RemoteConsoleConfigurationError) {
      throw new LocalConfigurationError(error.message);
    }
    throw error;
  }
  const access = createRemoteConsoleAccess(origins);
  if (access.enabled && !consoleCookieSecure) {
    throw new LocalConfigurationError(
      "PM_CONSOLE_COOKIE_SECURE must be true when PM_REMOTE_CONSOLE_ORIGINS is set.",
    );
  }
  return access;
}

export function createLocalOwnerPrincipal(now = new Date()): Principal {
  if (Number.isNaN(now.getTime())) {
    throw new LocalConfigurationError("The local owner clock is invalid.");
  }
  const createdAt = now.toISOString();
  return createPrincipal({
    id: LOCAL_OWNER_ID,
    kind: "user",
    tenantId: LOCAL_TENANT_ID,
    displayName: "Local Owner",
    authSubject: LOCAL_AUTH_SUBJECT,
    createdAt,
  });
}

export function readLocalProductionConfig(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
  now = new Date(),
): LocalProductionConfig {
  const host = readHost(env);
  const tls = readTls(env, cwd, host);
  const ownerToken = requiredValue(env, "PM_LOCAL_OWNER_TOKEN");
  if (!TOKEN_PATTERN.test(ownerToken)) {
    throw new LocalConfigurationError(
      "PM_LOCAL_OWNER_TOKEN must be 32-200 URL-safe characters.",
    );
  }
  if (ownerToken.toLowerCase().startsWith("replace_with_")) {
    throw new LocalConfigurationError(
      "PM_LOCAL_OWNER_TOKEN still contains the example placeholder.",
    );
  }
  const databaseUrl = requiredValue(env, "PM_DATABASE_URL");
  assertLoopbackDatabase(databaseUrl);
  const configuredRoot = env["PM_CONSOLE_ROOT"];
  if (
    configuredRoot !== undefined &&
    (configuredRoot.length === 0 || configuredRoot !== configuredRoot.trim())
  ) {
    throw new LocalConfigurationError(
      "PM_CONSOLE_ROOT must be non-empty without surrounding whitespace.",
    );
  }
  const configuredStateDir = env["PM_STATE_DIR"];
  if (
    configuredStateDir !== undefined &&
    (configuredStateDir.length === 0 ||
      configuredStateDir !== configuredStateDir.trim())
  ) {
    throw new LocalConfigurationError(
      "PM_STATE_DIR must be non-empty without surrounding whitespace.",
    );
  }
  const localAppData = env["LOCALAPPDATA"];
  if (
    configuredStateDir === undefined &&
    (localAppData === undefined || localAppData.trim().length === 0)
  ) {
    throw new LocalConfigurationError(
      "PM_STATE_DIR is required when LOCALAPPDATA is unavailable.",
    );
  }
  const consoleCookieSecure = readCookieSecure(env);
  return {
    databaseUrl,
    host,
    port: readPort(env),
    consoleRoot: resolve(
      cwd,
      configuredRoot ?? "apps/console/dist/web",
    ),
    stateDir: resolve(
      configuredStateDir ?? resolve(localAppData ?? "", "PM Platform"),
    ),
    ownerToken,
    owner: createLocalOwnerPrincipal(now),
    consoleSessionTtlSeconds: readBoundedSeconds(
      env,
      "PM_CONSOLE_SESSION_TTL_SECONDS",
      CONSOLE_SESSION_TTL_SECONDS,
    ),
    consoleSessionRememberTtlSeconds: readBoundedSeconds(
      env,
      "PM_CONSOLE_SESSION_REMEMBER_TTL_SECONDS",
      CONSOLE_SESSION_REMEMBER_TTL_SECONDS,
    ),
    consoleCookieSecure,
    tls,
    remoteConsole: readRemoteConsole(env, consoleCookieSecure),
  };
}

function tokenDigest(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

export class LocalTokenAuthenticator implements HttpAuthenticator {
  readonly #expectedDigest: Buffer;
  readonly #owner: Principal;
  readonly #remoteConsole: RemoteConsoleAccess | undefined;

  readonly #consoleSessions: ConsoleAccessStorage | undefined;
  readonly #agentCredentials: AgentCredentialStorage | undefined;
  readonly #userCredentials: UserCredentialStorage | undefined;
  readonly #agentGovernance: AgentGovernanceStorage | undefined;

  constructor(
    config: Pick<LocalProductionConfig, "ownerToken" | "owner"> & {
      readonly remoteConsole?: RemoteConsoleAccess;
    },
    consoleSessions?: ConsoleAccessStorage,
    agentCredentials?: AgentCredentialStorage,
    userCredentials?: UserCredentialStorage,
    agentGovernance?: AgentGovernanceStorage,
  ) {
    if (
      !TOKEN_PATTERN.test(config.ownerToken) ||
      config.ownerToken.toLowerCase().startsWith("replace_with_")
    ) {
      throw new LocalConfigurationError(
        "The local owner token does not satisfy the credential policy.",
      );
    }
    this.#expectedDigest = tokenDigest(config.ownerToken);
    this.#owner = config.owner;
    this.#remoteConsole = config.remoteConsole;
    this.#consoleSessions = consoleSessions;
    this.#agentCredentials = agentCredentials;
    this.#userCredentials = userCredentials;
    this.#agentGovernance = agentGovernance;
  }

  get owner(): Principal {
    return this.#owner;
  }

  async authenticate(request: IncomingMessage): Promise<HttpAuthenticationResult | null> {
    const loopback = isLoopbackRequest(request);
    const authorization = request.headers["authorization"];
    if (typeof authorization === "string") {
      // Authorization always wins; an invalid Bearer never falls back to a
      // cookie, so a stale header cannot silently change the credential.
      return this.authenticateToken(authorization, loopback, request.headers);
    }
    // Owner tokens, pairing/invitation exchange and console cookies remain
    // loopback-only unless the request matches an explicit remote human
    // console origin (local service). `allowsRequest` derives Host/Origin from
    // server configuration; nothing the client reports widens it.
    const consoleSurface =
      loopback ||
      (this.#remoteConsole !== undefined &&
        this.#remoteConsole.allowsRequest(request));
    if (!consoleSurface || this.#consoleSessions === undefined) {
      return null;
    }
    const cookieToken = readConsoleSessionCookie(request);
    if (cookieToken === null) {
      return null;
    }
    const authentication = await this.#consoleSessions.authenticate(cookieToken);
    if (authentication === null) {
      return null;
    }
    return {
      actor: authentication.actor,
      clientId: authentication.clientId,
      credential: "cookie",
      consoleSession: authentication.session,
    };
  }

  async authenticateToken(
    authorization: string,
    loopback = true,
    headers?: IncomingHttpHeaders,
  ): Promise<HttpAuthenticationResult | null> {
    if (typeof authorization !== "string") {
      return null;
    }
    const match = /^Bearer ([A-Za-z0-9_-]{32,200})$/iu.exec(authorization);
    const suppliedToken = match?.[1];
    if (suppliedToken === undefined) {
      return null;
    }
    if (timingSafeEqual(this.#expectedDigest, tokenDigest(suppliedToken))) {
      if (!loopback) {
        return null;
      }
      return {
        actor: this.#owner,
        clientId: "local-owner-token",
        credential: "bearer",
      };
    }
    // Agent credentials are the only bearer type allowed from a remote peer.
    if (
      this.#agentCredentials !== undefined &&
      suppliedToken.startsWith("agt-")
    ) {
      const authentication =
        await this.#agentCredentials.authenticate(suppliedToken);
      if (authentication !== null) {
        return {
          actor: authentication.actor,
          clientId: authentication.clientId,
          credential: "bearer",
          onBehalfOf: authentication.onBehalfOf,
        };
      }
    }
    // User-level credentials (agent credentials) authenticate a human and require an
    // agent declaration header resolved by this server, never by a tool
    // argument.
    if (
      this.#userCredentials !== undefined &&
      suppliedToken.startsWith("uat-")
    ) {
      return this.#authenticateUserCredential(suppliedToken, headers);
    }
    if (!loopback) {
      return null;
    }
    if (this.#consoleSessions !== undefined && suppliedToken.startsWith("cs_")) {
      const authentication = await this.#consoleSessions.authenticate(suppliedToken);
      if (authentication !== null) {
        return {
          actor: authentication.actor,
          clientId: authentication.clientId,
          credential: "bearer",
          consoleSession: authentication.session,
        };
      }
      return null;
    }
    // Legacy workspace tokens were retired in I065 after every client moved to
    // user-owned `agt-` credentials.
    return null;
  }

  async #authenticateUserCredential(
    suppliedToken: string,
    headers: IncomingHttpHeaders | undefined,
  ): Promise<HttpAuthenticationResult | null> {
    const userCredentials = this.#userCredentials;
    if (userCredentials === undefined) {
      return null;
    }
    const authentication = await userCredentials.authenticate(suppliedToken);
    if (authentication === null) {
      return null;
    }
    const rawAgentId = headers?.[AGENT_DECLARATION_HEADER];
    const agentId = typeof rawAgentId === "string" ? rawAgentId.trim() : null;
    if (
      agentId === null ||
      !AGENT_ID_HEADER_PATTERN.test(agentId)
    ) {
      await this.#recordDeclarationDenied(
        authentication.actor,
        authentication.credentialId,
        agentId,
        "invalid-agent-id",
      );
      return null;
    }
    const governance = this.#agentGovernance;
    if (governance === undefined) {
      return null;
    }
    const agent = await governance.resolveAgentForUser({
      tenantId: authentication.actor.tenantId,
      user: authentication.actor,
      agentId,
    });
    if (agent === null) {
      await this.#recordDeclarationDenied(
        authentication.actor,
        authentication.credentialId,
        agentId,
        "agent-unavailable",
      );
      return null;
    }
    return {
      actor: agent,
      clientId: `user-credential:${authentication.credentialId}@agent:${agent.id}`,
      credential: "bearer",
      onBehalfOf: {
        id: authentication.actor.id,
        kind: "user",
        tenantId: authentication.actor.tenantId,
      },
    };
  }

  async #recordDeclarationDenied(
    userActor: Principal,
    credentialId: string,
    agentId: string | null,
    reason: string,
  ): Promise<void> {
    const governance = this.#agentGovernance;
    if (governance === undefined) {
      return;
    }
    try {
      await governance.recordDeclarationDenied({
        tenantId: userActor.tenantId,
        userActor,
        credentialId,
        agentId,
        reason,
        now: new Date(),
      });
    } catch {
      // Best effort: the caller still receives a generic authentication denial.
    }
  }
}
