/**
 * `pm mcp-config` — the minimal MCP configuration generator (CLI, B054).
 *
 * A host without a plugin mechanism declares the shared stdio runtime itself.
 * The installer already resolved the product CLI launcher and wrote its
 * absolute path to `pm-cli-path.txt`; this module reads that file and produces
 * (or merges) the single `mcpServers.pm-platform` entry such a host needs, so
 * nobody has to hand-copy a path.
 *
 * Nothing here parses, reads or writes a credential. The generated entry is
 * only `command` + `args`; credentials keep coming from the host environment or
 * the local credential file at call time, exactly as before. There is no
 * per-host preset, no installation lifecycle and no config ownership: the
 * merge touches `mcpServers.pm-platform` and preserves everything else.
 */
import { readFileSync } from "node:fs";
import { basename, isAbsolute, join, resolve, win32 } from "node:path";
import {
  atomicWriteJson,
  isRecord,
  readConfigSnapshot,
} from "@pm-platform/local-config";

/** File the Windows installer writes next to `local.env`. */
export const PM_CLI_PATH_FILE_NAME = "pm-cli-path.txt";

/** Environment override for the state directory that holds the file. */
export const STATE_DIR_ENV = "PM_STATE_DIR";

/** Environment override for the `pm-cli-path.txt` file itself (tests, portable installs). */
export const CLI_PATH_FILE_ENV = "PM_CLI_PATH_FILE";

/** Directory name the installer uses under `%LOCALAPPDATA%`. */
export const STATE_DIRECTORY_NAME = "PM Platform";

/** The MCP server name every host and plugin uses. */
export const MCP_SERVER_NAME = "pm-platform";

/** The only argument shape the product CLI accepts for stdio MCP. */
export const MCP_SERVER_ARGS = ["mcp"] as const;

const MAX_CLI_PATH_LENGTH = 1024;

/** A launcher name this generator is willing to point a host at. */
const PM_LAUNCHER_PATTERN = /^pm(?:\.cmd|\.bat|\.exe)?$/iu;

/** Why a configuration could not be produced. */
export const MCP_CONFIG_ERROR_REASONS = [
  "CLI_PATH_FILE_MISSING",
  "CLI_PATH_INVALID",
  "CONFIG_INVALID",
] as const;

export type McpConfigErrorReason = (typeof MCP_CONFIG_ERROR_REASONS)[number];

const MCP_CONFIG_ERROR_MESSAGES: Readonly<Record<McpConfigErrorReason, string>> = {
  CLI_PATH_FILE_MISSING:
    "找不到 pm-cli-path.txt；请先安装 PM Platform 桌面/CLI，或用 PM_CLI_PATH_FILE 指定该文件。",
  CLI_PATH_INVALID:
    "pm-cli-path.txt 的内容不是受支持的 pm 启动器绝对路径；请重新安装或修正该文件。",
  CONFIG_INVALID:
    "目标 MCP 配置文件不是合法 JSON 对象；为避免覆盖现有内容，本次生成已取消。",
};

/** A generator failure with a safe, actionable reason. */
export class McpConfigError extends Error {
  readonly reason: McpConfigErrorReason;

  constructor(reason: McpConfigErrorReason) {
    super(MCP_CONFIG_ERROR_MESSAGES[reason]);
    this.name = "McpConfigError";
    this.reason = reason;
  }
}

export interface McpConfigDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly readFile?: (path: string) => string;
  readonly writeFile?:
    | ((path: string, text: string, mode: number) => Promise<void>)
    | undefined;
}

/**
 * Resolves the `pm-cli-path.txt` location.
 *
 * `PM_CLI_PATH_FILE` wins (tests and portable layouts), then `PM_STATE_DIR`,
 * then the installer default `%LOCALAPPDATA%\PM Platform`. Returns null when no
 * state directory can be derived at all.
 */
export function resolveCliPathFile(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const override = env[CLI_PATH_FILE_ENV];
  if (override !== undefined && override.trim().length > 0) {
    return resolve(override);
  }
  const configuredStateDir = env[STATE_DIR_ENV];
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
    return null;
  }
  return join(stateDir, PM_CLI_PATH_FILE_NAME);
}

/** True when the value is an absolute path to a supported `pm` launcher. */
export function isPmLauncherPath(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  if (
    value.length === 0 ||
    value.length > MAX_CLI_PATH_LENGTH ||
    value.trim() !== value ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    return false;
  }
  if (!isAbsolute(value) && !win32.isAbsolute(value)) {
    return false;
  }
  return PM_LAUNCHER_PATTERN.test(basename(value.replace(/\\/gu, "/")));
}

/**
 * Reads and validates the installer-written launcher path.
 *
 * A missing file and a malformed file are distinct failures: the first means
 * "install or point at the file", the second means "the file is not ours".
 */
export function readPmCliPath(deps: McpConfigDeps = {}): {
  readonly filePath: string;
  readonly command: string;
} {
  const env = deps.env ?? process.env;
  const filePath = resolveCliPathFile(env);
  if (filePath === null) {
    throw new McpConfigError("CLI_PATH_FILE_MISSING");
  }
  const readFile =
    deps.readFile ?? ((path: string) => readFileSync(path, "utf8"));
  let text: string;
  try {
    text = readFile(filePath);
  } catch {
    throw new McpConfigError("CLI_PATH_FILE_MISSING");
  }
  const command = text.replace(/\r\n/gu, "\n").trim();
  if (!isPmLauncherPath(command)) {
    throw new McpConfigError("CLI_PATH_INVALID");
  }
  return { filePath, command };
}

/** The one MCP server entry a host declares for PM. */
export function pmServerEntry(command: string): {
  readonly command: string;
  readonly args: readonly string[];
} {
  return { command, args: [...MCP_SERVER_ARGS] };
}

/**
 * Merges `mcpServers.pm-platform` into a host configuration object.
 *
 * Every other top-level key and every other MCP server entry is preserved.
 * An `mcpServers` value that is not an object fails closed instead of being
 * silently replaced.
 */
export function mergeMcpConfig(
  current: Record<string, unknown> | null,
  entry: { readonly command: string; readonly args: readonly string[] },
): Record<string, unknown> {
  const base: Record<string, unknown> =
    current === null ? {} : structuredClone(current);
  const existingServers = base["mcpServers"];
  if (existingServers !== undefined && !isRecord(existingServers)) {
    throw new McpConfigError("CONFIG_INVALID");
  }
  return {
    ...base,
    mcpServers: {
      ...(isRecord(existingServers) ? existingServers : {}),
      [MCP_SERVER_NAME]: { command: entry.command, args: [...entry.args] },
    },
  };
}

export interface GenerateMcpConfigOptions extends McpConfigDeps {
  /** Host configuration file to merge into; omit to only generate. */
  readonly writePath?: string | null;
}

export interface McpConfigResult {
  /** The `pm-cli-path.txt` that was read. */
  readonly cliPathFile: string;
  /** Absolute launcher path the host should spawn. */
  readonly cliPath: string;
  /** The single MCP server entry, ready to nest under `mcpServers`. */
  readonly server: { readonly command: string; readonly args: readonly string[] };
  /** The snippet a host can copy verbatim. */
  readonly config: {
    readonly mcpServers: Record<string, unknown>;
  };
  /** Where the merge was written, or null when nothing was written. */
  readonly written: string | null;
}

/**
 * Generates the PM MCP entry and optionally merges it into a host config.
 *
 * The merge re-reads the target under the shared atomic-write primitive, so the
 * host file keeps its own shape (no bookkeeping key is injected) and a failed
 * write leaves the original file untouched.
 */
export async function generateMcpConfig(
  options: GenerateMcpConfigOptions = {},
): Promise<McpConfigResult> {
  const { filePath, command } = readPmCliPath(options);
  const server = pmServerEntry(command);
  const writePath =
    options.writePath === undefined || options.writePath === null
      ? null
      : resolve(options.writePath);

  if (writePath === null) {
    return {
      cliPathFile: filePath,
      cliPath: command,
      server,
      config: { mcpServers: { [MCP_SERVER_NAME]: server } },
      written: null,
    };
  }

  let current: Record<string, unknown> | null;
  try {
    current = readConfigSnapshot(writePath, options.readFile).value;
  } catch {
    // A host config that is unreadable or not a JSON object is never replaced.
    throw new McpConfigError("CONFIG_INVALID");
  }
  const merged = mergeMcpConfig(current, server);
  await atomicWriteJson(
    writePath,
    merged,
    options.writeFile === undefined ? undefined : options.writeFile,
  );
  return {
    cliPathFile: filePath,
    cliPath: command,
    server,
    config: { mcpServers: { [MCP_SERVER_NAME]: server } },
    written: writePath,
  };
}
