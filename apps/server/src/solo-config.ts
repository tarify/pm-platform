/**
 * Solo deployment profile configuration (Solo).
 *
 * The solo profile is the same product deployed for one person on one
 * machine. It keeps every domain rule of the shared PM Platform and changes
 * only deployment facts: an embedded database instead of a PostgreSQL server,
 * a loopback-only listener, one tenant, one owner and one default project.
 *
 * Nothing in this module is a secret. The owner token is generated per
 * process and is never written to disk, printed or returned; the local host
 * reaches the solo server through the loopback identity of the local process.
 */
import { createHash, randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { createPrincipal } from "@pm-platform/core";
import type { Principal } from "@pm-platform/core";

/** The single tenant of the solo profile. */
export const SOLO_TENANT_ID = "local-solo";

/** The single human principal of the solo profile. */
export const SOLO_OWNER_ID = "user-solo-owner";

/** Stable auth subject of the owner; identity is derived from it, never from a request. */
export const SOLO_OWNER_AUTH_SUBJECT = "solo|owner";

/** Display name of the solo owner. */
export const SOLO_OWNER_DISPLAY_NAME = "Solo Owner";

/** The solo profile never listens on a non-loopback address. */
export const SOLO_HOST = "127.0.0.1";

/** Default port of the solo profile; the team profile keeps 3000. */
export const SOLO_DEFAULT_PORT = 3100;

/** Directory name under the platform data root. */
export const SOLO_STATE_DIR_NAME = "PM Solo";

/** Name of the default project created on first start. */
export const SOLO_DEFAULT_PROJECT_NAME = "Solo";

/** Objective of the default project created on first start. */
export const SOLO_DEFAULT_PROJECT_OBJECTIVE =
  "单人模式默认项目：一个人的 PM 工作台。";

/** State file written into the solo state directory. */
export const SOLO_STATE_FILE_NAME = "solo-state.json";

/** The solo profile's own credential file; the team credential file is untouched. */
export const SOLO_CREDENTIAL_FILE_NAME = "credentials.json";

/** File that asks a running solo server to stop. */
export const SOLO_STOP_FILE_NAME = "stop.request";

export class SoloConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SoloConfigurationError";
  }
}

/** Deployment facts of one solo instance. */
export interface SoloConfig {
  /** Root of everything this profile owns on the machine. */
  readonly stateDir: string;
  /** Embedded PostgreSQL data directory. */
  readonly dataDir: string;
  /** Directory that holds database snapshots. */
  readonly snapshotDir: string;
  /** The profile's own credential file (never the team credential file). */
  readonly credentialFile: string;
  /** File the CLI asks the server to stop. */
  readonly stopFile: string;
  /** The profile's own state file (pid, port, project id). */
  readonly stateFile: string;
  /** Always loopback; the solo profile has no remote listener. */
  readonly host: typeof SOLO_HOST;
  readonly port: number;
  /** Root of the built Console that this profile serves. */
  readonly consoleRoot: string;
  readonly tenantId: string;
  readonly ownerId: string;
  /** The server-derived owner principal. */
  readonly owner: Principal;
  /**
   * Per-process owner credential. It is generated in memory, never persisted
   * and never disclosed; the local host authenticates through the loopback
   * identity instead.
   */
  readonly ownerToken: string;
  /** Deterministic id of the default project. */
  readonly projectId: string;
}

/**
 * Deterministic default project id.
 *
 * The same tenant and owner always map to the same project, so a repeated
 * start reuses the existing project instead of creating a second one.
 */
export function soloProjectId(tenantId: string, ownerId: string): string {
  const digest = createHash("sha256")
    .update(`${tenantId}\n${ownerId}`, "utf8")
    .digest("hex");
  return `prj_${digest.slice(0, 32)}`;
}

function readDirectory(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: string,
): string {
  const raw = env[name];
  if (raw === undefined) {
    return fallback;
  }
  if (raw.length === 0 || raw !== raw.trim()) {
    throw new SoloConfigurationError(
      `${name} must be non-empty without surrounding whitespace.`,
    );
  }
  return resolve(raw);
}

function readPort(env: NodeJS.ProcessEnv): number {
  const raw = env["PM_SOLO_PORT"] ?? String(SOLO_DEFAULT_PORT);
  if (!/^\d{1,5}$/u.test(raw)) {
    throw new SoloConfigurationError(
      "PM_SOLO_PORT must be an integer between 1 and 65535.",
    );
  }
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new SoloConfigurationError(
      "PM_SOLO_PORT must be an integer between 1 and 65535.",
    );
  }
  return port;
}

/**
 * Reads the solo configuration from the environment.
 *
 * Every value is a deployment fact of this machine. No credential, project id
 * or tenant id is taken from a request, a query string or a file that another
 * profile owns.
 */
export function readSoloConfig(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
  now = new Date(),
): SoloConfig {
  // The CLI owns the solo home directory and passes it explicitly, so the
  // server never guesses a path that the host would not use.
  const configuredStateDir = env["PM_SOLO_STATE_DIR"];
  if (
    configuredStateDir === undefined ||
    configuredStateDir.length === 0 ||
    configuredStateDir !== configuredStateDir.trim()
  ) {
    throw new SoloConfigurationError(
      "PM_SOLO_STATE_DIR is required and must be non-empty without surrounding whitespace.",
    );
  }
  const stateDir = resolve(configuredStateDir);
  const tenantId = SOLO_TENANT_ID;
  const ownerId = SOLO_OWNER_ID;
  return {
    stateDir,
    dataDir: readDirectory(env, "PM_SOLO_DATA_DIR", join(stateDir, "data")),
    snapshotDir: readDirectory(
      env,
      "PM_SOLO_SNAPSHOT_DIR",
      join(stateDir, "snapshots"),
    ),
    credentialFile: readDirectory(
      env,
      "PM_SOLO_CREDENTIAL_FILE",
      join(stateDir, SOLO_CREDENTIAL_FILE_NAME),
    ),
    stopFile: readDirectory(
      env,
      "PM_SOLO_STOP_FILE",
      join(stateDir, SOLO_STOP_FILE_NAME),
    ),
    stateFile: join(stateDir, SOLO_STATE_FILE_NAME),
    host: SOLO_HOST,
    port: readPort(env),
    consoleRoot: resolve(
      cwd,
      env["PM_SOLO_CONSOLE_ROOT"] ?? "apps/console/dist/web",
    ),
    tenantId,
    ownerId,
    owner: createPrincipal({
      id: ownerId,
      kind: "user",
      tenantId,
      displayName: SOLO_OWNER_DISPLAY_NAME,
      authSubject: SOLO_OWNER_AUTH_SUBJECT,
      createdAt: now.toISOString(),
    }),
    ownerToken: randomBytes(32).toString("base64url"),
    projectId: soloProjectId(tenantId, ownerId),
  };
}
