/**
 * Path and `local.env` resolution for the managed local service (local service).
 *
 * Only the non-secret deployment keys are ever parsed. `PM_POSTGRES_PASSWORD`,
 * `PM_LOCAL_OWNER_TOKEN` and `PM_DATABASE_URL` are deliberately not in the
 * allowlist: they are dropped before any caller can see them, so no diagnostic,
 * log line or DTO built here can leak a secret.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

/** Deployment keys this package may read from `local.env`. */
export const LOCAL_ENV_KEYS = [
  "PM_HOST",
  "PM_PORT",
  "PM_STATE_DIR",
  "PM_CONSOLE_ROOT",
  "PM_POSTGRES_PORT",
  "PM_POSTGRES_DB",
  "PM_POSTGRES_USER",
] as const;

export type LocalEnvKey = (typeof LOCAL_ENV_KEYS)[number];

export type LocalEnvValues = Readonly<Partial<Record<LocalEnvKey, string>>>;

/** Directory name used by the Windows installer under `%LOCALAPPDATA%`. */
export const STATE_DIRECTORY_NAME = "PM Platform";

export interface LocalServicePaths {
  readonly stateDir: string;
  readonly configFile: string;
  readonly appRoot: string;
  readonly scriptPath: string;
  readonly logsDir: string;
  readonly productFile: string;
  readonly lockFile: string;
}

export type LocalServicePathRead =
  | { readonly kind: "ok"; readonly paths: LocalServicePaths }
  | { readonly kind: "unresolved" };

/**
 * Parses `local.env` text, keeping only allowlisted, non-empty keys.
 *
 * Unknown keys — including every secret — are dropped rather than ignored, so
 * a later refactor cannot accidentally forward them.
 */
export function parseLocalEnv(text: string): LocalEnvValues {
  const values: Partial<Record<LocalEnvKey, string>> = {};
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }
    const separator = line.indexOf("=");
    if (separator <= 0) {
      continue;
    }
    const key = line.slice(0, separator);
    const value = line.slice(separator + 1);
    if (value.length === 0) {
      continue;
    }
    if (!(LOCAL_ENV_KEYS as readonly string[]).includes(key)) {
      continue;
    }
    values[key as LocalEnvKey] = value;
  }
  return values;
}

/** Reads the allowlisted keys; a missing file is reported, never invented. */
export async function readLocalEnv(
  filePath: string,
): Promise<
  | { readonly kind: "ok"; readonly values: LocalEnvValues }
  | { readonly kind: "missing" }
  | { readonly kind: "unreadable" }
> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? error.code
        : undefined;
    return code === "ENOENT" ? { kind: "missing" } : { kind: "unreadable" };
  }
  return { kind: "ok", values: parseLocalEnv(text) };
}

/**
 * Resolves every fixed path this package touches.
 *
 * `PM_STATE_DIR` wins (host/test injection), otherwise
 * `%LOCALAPPDATA%\PM Platform`. `PM_LOCAL_SCRIPT` is a host/test injection for
 * the deployment script; the production default is `<AppRoot>/scripts`.
 */
export function resolveLocalServicePaths(
  env: NodeJS.ProcessEnv,
): LocalServicePathRead {
  const configuredStateDir = env["PM_STATE_DIR"];
  const localAppData = env["LOCALAPPDATA"];
  let stateDir: string;
  if (
    configuredStateDir !== undefined &&
    configuredStateDir.trim().length > 0
  ) {
    stateDir = resolve(configuredStateDir);
  } else if (localAppData !== undefined && localAppData.trim().length > 0) {
    stateDir = resolve(localAppData, STATE_DIRECTORY_NAME);
  } else {
    return { kind: "unresolved" };
  }
  const appRoot = join(stateDir, "app");
  const injectedScript = env["PM_LOCAL_SCRIPT"];
  const scriptPath =
    injectedScript !== undefined && injectedScript.trim().length > 0
      ? resolve(injectedScript)
      : join(appRoot, "scripts", "pm-local.ps1");
  return {
    kind: "ok",
    paths: {
      stateDir,
      configFile: join(stateDir, "local.env"),
      appRoot,
      scriptPath,
      logsDir: join(stateDir, "logs"),
      productFile: join(appRoot, "product.json"),
      lockFile: join(stateDir, "server.lock"),
    },
  };
}

/** True when the deployment script exists; a missing script fails closed. */
export function scriptExists(paths: LocalServicePaths): boolean {
  return existsSync(paths.scriptPath);
}
