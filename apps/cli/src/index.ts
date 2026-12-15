/**
 * @pm-platform/cli — independent `pm` command surface (CLI, I130).
 *
 * The executable is a plain Node process, not the Electron GUI. It composes
 * existing shared settings and mcp-host capabilities; it never re-implements
 * credential parsing, project rules, or PM business logic.
 */
import { LocalConfigError } from "@pm-platform/local-config";
import { SettingsConfigError } from "@pm-platform/plugin-settings";
import {
  HEADLESS_PROGRESS_PREFIX,
  LoginError,
  formatLoginResult,
  loginDto,
  runAuthLogin,
  type LoginDeps,
} from "./auth.js";
import {
  CONNECTION_ACTIONS,
  connectionRunDto,
  formatConnectionResult,
  runConnectionAction,
  type ConnectionAction,
  type ConnectionDeps,
} from "./connection.js";
import { capabilityDto, CLI_EXIT, fail, ok, usageText, type CliOutput } from "./contract.js";
import { exitCodeOf, formatConnectionList } from "./format.js";
import { readDoctor, readStatus, startMcp, type McpDeps, type StatusDeps } from "./commands.js";
import {
  MCP_CONFIG_ERROR_REASONS,
  McpConfigError,
  generateMcpConfig,
  type McpConfigDeps,
} from "./mcp-config.js";
import {
  PROJECT_ACTIONS,
  ProjectProfileMissingError,
  formatProjectDocument,
  runProjectAction,
  type ProjectAction,
  type ProjectDeps,
} from "./project.js";
import {
  ProjectPointerError,
  clearProjectPointer,
  initProjectPointer,
  projectPointerPath,
  readProjectPointer,
  resolveProjectForDirectory,
  type InitProjectPointerResult,
} from "./project-pointer.js";
import {
  SOLO_ACTIONS,
  runSoloAction,
  type SoloAction,
  type SoloDeps,
} from "./solo.js";
import {
  SERVICE_ACTIONS,
  exitCodeForServiceError,
  formatServiceStatus,
  runServiceAction,
  serviceDto,
  type ServiceAction,
  type ServiceDeps,
} from "./service.js";

export {
  API_CONTRACT_VERSION,
  CLI_EXIT,
  PRODUCT_VERSION,
  capabilityDto,
  usageText,
} from "./contract.js";
export type { CapabilityDto, CliExitCode, CliOutput } from "./contract.js";
export { readDoctor, readStatus, startMcp } from "./commands.js";
export type { DoctorReport, McpDeps, ServiceProbe, StatusDeps } from "./commands.js";
export {
  MCP_CONFIG_ERROR_REASONS,
  MCP_SERVER_ARGS,
  MCP_SERVER_NAME,
  McpConfigError,
  PM_CLI_PATH_FILE_NAME,
  STATE_DIRECTORY_NAME,
  STATE_DIR_ENV,
  CLI_PATH_FILE_ENV,
  generateMcpConfig,
  isPmLauncherPath,
  mergeMcpConfig,
  pmServerEntry,
  readPmCliPath,
  resolveCliPathFile,
} from "./mcp-config.js";
export type {
  GenerateMcpConfigOptions,
  McpConfigDeps,
  McpConfigErrorReason,
  McpConfigResult,
} from "./mcp-config.js";
export {
  PROJECT_ACTIONS,
  ProjectProfileMissingError,
  formatProjectDocument,
  readProjectDocument,
  runProjectAction,
} from "./project.js";
export type {
  ProjectAction,
  ProjectBindingView,
  ProjectDeps,
  ProjectDocument,
} from "./project.js";
export {
  AGENT_AUTHORIZATION_CLIENT_ID,
  LOGIN_REDIRECT_PATTERN,
  LOGIN_TIMEOUT_SECONDS,
  LoginError,
  buildAuthorizeUrl,
  createLoginPkce,
  exchangeAuthorizationCode,
  formatLoginResult,
  loginDto,
  openBrowserUrl,
  pkceChallenge,
  randomBase64Url,
  runAuthLogin,
  startLoginListener,
} from "./auth.js";
export type {
  LoginCallback,
  LoginDeps,
  LoginListener,
  LoginOptions,
  LoginPkce,
  LoginResult,
  LoginTokenResponse,
} from "./auth.js";
export {
  CONNECTION_ACTIONS,
  connectionRunDto,
  formatConnectionResult,
  runConnectionAction,
  testConnection,
} from "./connection.js";
export type {
  ConnectionAction,
  ConnectionDeps,
  ConnectionDocument,
  ConnectionRunResult,
  ConnectionTestResult,
} from "./connection.js";
export { formatConnectionList } from "./format.js";
export {
  PROJECT_POINTER_DIR,
  PROJECT_POINTER_FILE,
  PROJECT_POINTER_VERSION,
  ProjectPointerError,
  clearProjectPointer,
  initProjectPointer,
  parseProjectPointer,
  projectPointerPath,
  readProjectPointer,
  resolveProjectForDirectory,
  resolveProjectRoot,
  serializeProjectPointer,
} from "./project-pointer.js";
export type {
  ClearProjectPointerResult,
  InitProjectPointerOptions,
  InitProjectPointerResult,
  ProjectPointerDocument,
  ProjectPointerRead,
  ResolvedProjectPointer,
} from "./project-pointer.js";
export {
  SOLO_ACTIONS,
  SOLO_AGENT_DISPLAY_NAME,
  SOLO_CREDENTIAL_LABEL,
  SOLO_PROFILE_ID,
  SOLO_USER_CREDENTIAL_TTL_SECONDS,
  ensureSoloHostReady,
  ensureSoloProjectPointer,
  isProcessAlive,
  openDefaultBrowser,
  readSoloState,
  resolveSoloPaths,
  resolveServerEntry,
  runSoloAction,
  soloChildEnv,
} from "./solo.js";
export type {
  SoloAction,
  SoloActionResult,
  SoloDeps,
  SoloProjectPointerReport,
  SoloPaths,
  SoloState,
} from "./solo.js";
export {
  SERVICE_ACTIONS,
  exitCodeForOutcome,
  exitCodeForServiceError,
  exitCodeForStatus,
  formatServiceStatus,
  isLoopbackServerUrl,
  readProfileVerdict,
  runServiceAction,
  serviceDto,
} from "./service.js";
export type { ServiceAction, ServiceDeps, ServiceResult } from "./service.js";

/** Rejects a `--json` flag anywhere except immediately after a command. */
function parseJsonFlag(
  args: readonly string[],
  commandIndex: number,
): { json: boolean; error: boolean } {
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== "--json") {
      continue;
    }
    if (index !== commandIndex + 1 || json) {
      return { json: false, error: true };
    }
    json = true;
  }
  return { json, error: false };
}

/**
 * Splits a trailing `--json` off a command's arguments.
 *
 * `pm project` and `pm mcp-config` take positional values, so `--json` must be
 * the final argument: anywhere else it would be ambiguous with a value.
 */
function splitTrailingJson(args: readonly string[]): {
  json: boolean;
  rest: readonly string[];
} {
  if (args.length > 1 && args[args.length - 1] === "--json") {
    return { json: true, rest: args.slice(0, -1) };
  }
  return { json: false, rest: args };
}

/**
 * Reads a trailing `--json` for commands whose options take values.
 *
 * Only the final argument may be `--json`: anywhere else it would be
 * ambiguous with a value, so it is reported as a placement error.
 */
function parseTrailingJsonFlag(args: readonly string[]): { json: boolean; error: boolean } {
  const { json } = splitTrailingJson(args);
  return { json, error: !json && args.includes("--json") };
}

export interface ExecuteDeps {
  readonly status?: StatusDeps;
  readonly solo?: SoloDeps;
  readonly mcp?: McpDeps;
  readonly service?: ServiceDeps;
  readonly project?: ProjectDeps;
  readonly auth?: LoginDeps;
  readonly connection?: ConnectionDeps;
  readonly mcpConfig?: McpConfigDeps;
  /** Invoked for `pm mcp`; the bin adapter wires stdin/end and signals. */
  readonly onMcp?: (session: { close: () => Promise<void> }) => void;
}

/**
 * Executes one CLI invocation. Pure with respect to process streams: the
 * caller writes `stdout`/`stderr` and applies `exitCode`.
 */
export async function execute(
  argv: readonly string[],
  deps: ExecuteDeps = {},
): Promise<CliOutput> {
  const args = [...argv];
  if (args.length === 0) {
    return fail("缺少命令；使用 pm --help 查看可用命令。", CLI_EXIT.usage, false);
  }

  const command = args[0];
  const jsonFlag = parseJsonFlag(args, 0);

  if (command === "--help" || command === "-h") {
    if (args.length !== 1) {
      return fail("--help 不接受其他参数。", CLI_EXIT.usage, false);
    }
    return { stdout: usageText(), stderr: "", exitCode: CLI_EXIT.ok };
  }

  if (command === "--version" || command === "-v") {
    const allowed = jsonFlag.json ? 2 : 1;
    if (jsonFlag.error || args.length !== allowed) {
      return fail(`用法：pm ${command} [--json]`, CLI_EXIT.usage, false);
    }
    return ok(capabilityDto(), jsonFlag.json);
  }

  if (command === "status" || command === "doctor") {
    const allowed = jsonFlag.json ? 2 : 1;
    if (jsonFlag.error || args.length !== allowed) {
      return fail(`用法：pm ${command} [--json]`, CLI_EXIT.usage, false);
    }
    try {
      if (command === "status") {
        return ok(await readStatus(deps.status), jsonFlag.json);
      }
      return ok(await readDoctor(deps.status), jsonFlag.json);
    } catch (error) {
      const code =
        error !== null &&
        typeof error === "object" &&
        "reason" in error &&
        (error as { reason?: unknown }).reason === "AGENT_CONNECTION_INVALID"
          ? CLI_EXIT.config
          : CLI_EXIT.connection;
      return fail(safeError(error), code, jsonFlag.json);
    }
  }

  if (command === "service") {
    const action = args[1];
    // `--json` must follow the action: `pm service status --json`.
    const jsonFlagService = parseJsonFlag(args, 1);
    const allowed = jsonFlagService.json ? 3 : 2;
    if (
      action === undefined ||
      !(SERVICE_ACTIONS as readonly string[]).includes(action) ||
      jsonFlagService.error ||
      args.length !== allowed
    ) {
      return fail(
        "用法：pm service status|start|stop|restart [--json]",
        CLI_EXIT.usage,
        false,
      );
    }
    const typedAction = action as ServiceAction;
    try {
      const result = await runServiceAction(typedAction, deps.service);
      return {
        stdout: jsonFlagService.json
          ? `${JSON.stringify(serviceDto(result.status), null, 2)}\n`
          : formatServiceStatus(typedAction, result.status),
        stderr: "",
        exitCode: result.exitCode,
      };
    } catch (error) {
      return fail(
        safeError(error),
        exitCodeForServiceError(error),
        jsonFlagService.json,
      );
    }
  }

  if (command === "project") {
    return executeProject(args, deps);
  }

  if (command === "auth") {
    return executeAuth(args, deps);
  }

  if (command === "connection") {
    return executeConnection(args, deps);
  }

  if (command === "mcp-config") {
    return executeMcpConfig(args, deps);
  }

  if (command === "solo") {
    return executeSolo(args, deps);
  }

  if (command === "mcp") {
    if (args.length !== 1) {
      return fail("pm mcp 不接受其他参数。", CLI_EXIT.usage, false);
    }
    try {
      const session = startMcp(deps.mcp);
      deps.onMcp?.(session);
      return { stdout: "", stderr: "", exitCode: CLI_EXIT.ok };
    } catch (error) {
      return fail(safeError(error), CLI_EXIT.internal, false);
    }
  }

  // Explicitly reject secret-bearing flags rather than ignoring them.
  if (args.some((value) => /--credential|--token|--bearer|--secret/iu.test(value))) {
    return fail("凭据不得通过命令行参数传入；请配置本机凭据文件。", CLI_EXIT.usage, false);
  }
  return fail(`未知命令：${command}`, CLI_EXIT.usage, false);
}

/**
 * `pm project list|use|add|remove [args] [--json]`
 * `pm project init <projectId> [--name <name>] [--dir <path>] [--force] [--json]`
 * `pm project clear [--dir <path>] [--json]`
 * `pm project resolve [--dir <path>] [--json]`
 */
async function executeProject(
  args: readonly string[],
  deps: ExecuteDeps,
): Promise<CliOutput> {
  const { json, rest } = splitTrailingJson(args);
  const action = rest[1];
  if (action === "init" || action === "clear" || action === "resolve") {
    return executeProjectPointer(action, rest.slice(2), json);
  }
  const positionals = rest.slice(2);
  const expected =
    action === "list"
      ? 0
      : action === "add"
        ? 2
        : action === "use" || action === "remove"
          ? 1
          : -1;
  if (
    action === undefined ||
    !(PROJECT_ACTIONS as readonly string[]).includes(action) ||
    positionals.length !== expected
  ) {
    return fail(
      "用法：pm project list | pm project use <projectId> | pm project add <projectId> <name> | pm project remove <projectId> [--json]",
      CLI_EXIT.usage,
      false,
    );
  }
  // A secret passed as a positional argument is never a project id or a name.
  if (positionals.some((value) => /uat-|agt-|Bearer /iu.test(value))) {
    return fail(
      "项目参数不得包含凭据；凭据只从本机凭据文件读取。",
      CLI_EXIT.usage,
      false,
    );
  }
  const typedAction = action as ProjectAction;
  try {
    const document = await runProjectAction(typedAction, positionals, deps.project);
    return ok(
      json ? document : formatProjectDocument(typedAction, document),
      false,
    );
  } catch (error) {
    if (error instanceof ProjectProfileMissingError) {
      return fail(safeError(error), CLI_EXIT.config, json);
    }
    return fail(
      safeError(error),
      isConfigurationError(error) ? CLI_EXIT.config : CLI_EXIT.internal,
      json,
    );
  }
}

/** The non-secret document `pm project init|clear|resolve --json` prints. */
interface ProjectPointerDto {
  readonly action: "init" | "clear" | "resolve";
  readonly root: string;
  readonly path: string;
  readonly projectId: string | null;
  readonly name: string | null;
  readonly changed: boolean;
  readonly resolved: string | null;
  readonly resolvedFrom: string | null;
}

interface ProjectPointerOptions {
  readonly projectId: string | null;
  readonly name: string | null;
  readonly directory: string | null;
  readonly force: boolean;
}

/**
 * Parses `init|clear|resolve` options in any order.
 *
 * Values are checked for a credential shape before anything else, so a secret
 * pasted into `--name`/`--dir` never reaches a file or an error message.
 */
function parsePointerOptions(
  action: "init" | "clear" | "resolve",
  tokens: readonly string[],
): ProjectPointerOptions | string {
  let name: string | null = null;
  let directory: string | null = null;
  let force = false;
  let positional: string | null = null;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? "";
    if (token === "--force" && action === "init") {
      if (force) {
        return "duplicate";
      }
      force = true;
      continue;
    }
    if (token === "--name" || token === "--dir") {
      const value = tokens[index + 1];
      if (value === undefined || value.startsWith("--")) {
        return "missing-value";
      }
      if (token === "--name") {
        if (action !== "init" || name !== null) {
          return "duplicate";
        }
        name = value;
      } else {
        if (directory !== null) {
          return "duplicate";
        }
        directory = value;
      }
      index += 1;
      continue;
    }
    if (token.startsWith("--")) {
      return "unknown";
    }
    if (action !== "init" || positional !== null) {
      return "unknown";
    }
    positional = token;
  }
  if (action === "init" && positional === null) {
    return "missing-value";
  }
  return { projectId: positional, name, directory, force };
}

const PROJECT_INIT_USAGE =
  "用法：pm project init <projectId> [--name <name>] [--dir <path>] [--force] [--json]";
const PROJECT_CLEAR_USAGE = "用法：pm project clear [--dir <path>] [--json]";
const PROJECT_RESOLVE_USAGE = "用法：pm project resolve [--dir <path>] [--json]";

/** `pm project init|clear|resolve`: the `.pm/project.json` pointer commands. */
async function executeProjectPointer(
  action: "init" | "clear" | "resolve",
  tokens: readonly string[],
  json: boolean,
): Promise<CliOutput> {
  const usage =
    action === "init"
      ? PROJECT_INIT_USAGE
      : action === "clear"
        ? PROJECT_CLEAR_USAGE
        : PROJECT_RESOLVE_USAGE;
  if (tokens.some((value) => /uat-|agt-|Bearer /iu.test(value))) {
    return fail(
      "项目参数不得包含凭据；`.pm/project.json` 只保存 projectId 与名称。",
      CLI_EXIT.usage,
      json,
    );
  }
  const parsed = parsePointerOptions(action, tokens);
  if (typeof parsed === "string") {
    return fail(
      parsed === "unknown"
        ? `${usage}（不支持该参数）`
        : parsed === "duplicate"
          ? `${usage}（参数重复）`
          : `${usage}（缺少参数值）`,
      CLI_EXIT.usage,
      false,
    );
  }
  const directory = parsed.directory ?? process.cwd();
  try {
    if (action === "clear") {
      const result = await clearProjectPointer(directory);
      return ok(
        {
          action,
          root: result.root,
          path: result.path,
          projectId: null,
          name: null,
          changed: result.removed,
          resolved: null,
          resolvedFrom: null,
        } satisfies ProjectPointerDto,
        json,
      );
    }
    if (action === "resolve") {
      const resolved = await resolveProjectForDirectory(directory);
      const own = readProjectPointer(resolved.root);
      return ok(
        {
          action,
          root: resolved.root,
          path: projectPointerPath(resolved.root),
          projectId: resolved.own,
          name: own.kind === "ready" ? (own.document.name ?? null) : null,
          changed: false,
          resolved: resolved.nearest?.projectId ?? null,
          resolvedFrom: resolved.nearest?.directory ?? null,
        } satisfies ProjectPointerDto,
        json,
      );
    }
    const result: InitProjectPointerResult = await initProjectPointer({
      directory,
      projectId: parsed.projectId ?? "",
      name: parsed.name,
      force: parsed.force,
    });
    return ok(
      {
        action,
        root: result.root,
        path: result.path,
        projectId: result.document.projectId,
        name: result.document.name ?? null,
        changed: !result.unchanged,
        resolved: result.replaced,
        resolvedFrom: null,
      } satisfies ProjectPointerDto,
      json,
    );
  } catch (error) {
    if (error instanceof ProjectPointerError) {
      return fail(safeError(error), error.exitCode, json);
    }
    return fail(safeError(error), CLI_EXIT.internal, json);
  }
}

const AUTH_LOGIN_USAGE =
  "用法：pm auth login --server <url> [--project <id>] [--agent <id>] [--label <text>] [--json]";

/** Rejects every secret-bearing flag before argument parsing. */
function secretFlagIn(args: readonly string[]): boolean {
  return args.some((value) =>
    /^--?(credential|token|bearer|secret)(=|$)/iu.test(value),
  );
}

/** `pm auth login --server <url> [--project <id>] [--agent <id>] [--label <text>] [--json]` */
async function executeAuth(
  args: readonly string[],
  deps: ExecuteDeps,
): Promise<CliOutput> {
  const action = args[1];
  // `--json` is the trailing flag of this command (`pm auth login... --json`).
  const jsonFlag = parseTrailingJsonFlag(args);
  if (action !== "login") {
    return fail(
      "用法：pm auth login --server <url> [--project <id>] [--agent <id>] [--label <text>] [--json]",
      CLI_EXIT.usage,
      false,
    );
  }
  if (secretFlagIn(args)) {
    return fail(
      "凭据不得通过命令行参数传入；请执行 pm auth login 由浏览器授权写入本机凭据文件。",
      CLI_EXIT.usage,
      jsonFlag.json,
    );
  }
  if (jsonFlag.error) {
    return fail("--json 只能出现在命令末尾。", CLI_EXIT.usage, false);
  }
  const options: {
    serverUrl: string | null;
    projectId: string | null;
    agentId: string | null;
    label: string | null;
  } = { serverUrl: null, projectId: null, agentId: null, label: null };
  const tokens = args.slice(2).filter((value) => value !== "--json");
  for (let index = 0; index < tokens.length; index += 2) {
    const flag = tokens[index];
    const value = tokens[index + 1];
    const key =
      flag === "--server"
        ? "serverUrl"
        : flag === "--project"
          ? "projectId"
          : flag === "--agent"
            ? "agentId"
            : flag === "--label"
              ? "label"
              : null;
    if (key === null || value === undefined || options[key] !== null) {
      return fail(AUTH_LOGIN_USAGE, CLI_EXIT.usage, jsonFlag.json);
    }
    options[key] = value;
  }
  if (options.serverUrl !== null && /uat-|agt-|Bearer /iu.test(options.serverUrl)) {
    return fail(
      "凭据不得通过命令行参数传入。",
      CLI_EXIT.usage,
      jsonFlag.json,
    );
  }
  const progress: string[] = [];
  try {
    const result = await runAuthLogin(
      {
        ...options,
        onProgress: (line) => {
          progress.push(line);
          // Progress only ever goes to stderr, so stdout stays exactly one
          // document in both modes. The headless line carries the URL a run
          // without a browser must open by hand, so it is always reported.
          const manual = line.startsWith(HEADLESS_PROGRESS_PREFIX);
          if (manual || !jsonFlag.json) {
            process.stderr.write(`pm: ${line}\n`);
          }
        },
      },
      deps.auth ?? {},
    );
    if (jsonFlag.json) {
      return ok(loginDto(result), true);
    }
    return {
      stdout: `${formatLoginResult(result)}`,
      stderr: "",
      exitCode: CLI_EXIT.ok,
    };
  } catch (error) {
    const exitCode =
      error instanceof LoginError ? error.exitCode : CLI_EXIT.internal;
    return fail(safeError(error), exitCode, jsonFlag.json);
  }
}

const CONNECTION_USAGE =
  "用法：pm connection add --url <url> [--label <text>] | pm connection list | pm connection test [--name <id>] | pm connection remove --name <id> [--json]";

/** `pm connection add|list|test|remove` */
async function executeConnection(
  args: readonly string[],
  deps: ExecuteDeps,
): Promise<CliOutput> {
  const { json, rest } = splitTrailingJson(args);
  const action = rest[1];
  if (secretFlagIn(rest)) {
    return fail(
      "凭据不得通过命令行参数传入；请执行 pm auth login 建立连接凭据。",
      CLI_EXIT.usage,
      json,
    );
  }
  if (
    action === undefined ||
    !(CONNECTION_ACTIONS as readonly string[]).includes(action)
  ) {
    return fail(CONNECTION_USAGE, CLI_EXIT.usage, false);
  }
  const allowedFlags: Record<ConnectionAction, readonly string[]> = {
    add: ["--url", "--label"],
    list: [],
    test: ["--name"],
    remove: ["--name"],
  };
  const input: { serverUrl: string | null; label: string | null; name: string | null } =
    { serverUrl: null, label: null, name: null };
  const tokens = rest.slice(2);
  for (let index = 0; index < tokens.length; index += 2) {
    const flag = tokens[index] ?? "";
    const value = tokens[index + 1];
    if (!allowedFlags[action as ConnectionAction].includes(flag) || value === undefined) {
      return fail(CONNECTION_USAGE, CLI_EXIT.usage, json);
    }
    if (flag === "--url") {
      if (input.serverUrl !== null) {
        return fail(CONNECTION_USAGE, CLI_EXIT.usage, json);
      }
      input.serverUrl = value;
    } else if (flag === "--label") {
      if (input.label !== null) {
        return fail(CONNECTION_USAGE, CLI_EXIT.usage, json);
      }
      input.label = value;
    } else {
      if (input.name !== null) {
        return fail(CONNECTION_USAGE, CLI_EXIT.usage, json);
      }
      input.name = value;
    }
  }
  if (action === "add" && input.serverUrl === null) {
    return fail(CONNECTION_USAGE, CLI_EXIT.usage, json);
  }
  if (action === "remove" && input.name === null) {
    return fail(CONNECTION_USAGE, CLI_EXIT.usage, json);
  }
  if (input.serverUrl !== null && /uat-|agt-|Bearer /iu.test(input.serverUrl)) {
    return fail("凭据不得通过命令行参数传入。", CLI_EXIT.usage, json);
  }
  try {
    const result = await runConnectionAction(action as ConnectionAction, input, deps.connection ?? {});
    return {
      stdout: json
        ? `${JSON.stringify(connectionRunDto(result), null, 2)}\n`
        : action === "list"
          ? formatConnectionList(result.connections)
          : formatConnectionResult(result),
      stderr: "",
      exitCode: result.exitCode,
    };
  } catch (error) {
    const exitCode =
      (error as { readonly name?: string } | null)?.name === "ServerUrlRejectedError"
        ? CLI_EXIT.usage
        : isConfigurationError(error)
          ? CLI_EXIT.config
          : exitCodeOf(error, CLI_EXIT.internal);
    return fail(safeError(error), exitCode, json);
  }
}

const SOLO_USAGE =
  "用法：pm solo start [--dir <path>] | pm solo status | pm solo stop | pm solo open [--json]";

/**
 * `pm solo start [--dir <path>] | status | stop | open [--json]`
 *
 * `start` writes or reuses `<dir>/.pm/project.json` (project resolution): the solo
 * project lives in the repository pointer, never in the retired machine-wide
 * `workspaces.json` map. A pointer that already names another project is
 * reported as a conflict and left untouched.
 */
async function executeSolo(
  args: readonly string[],
  deps: ExecuteDeps,
): Promise<CliOutput> {
  const { json, rest } = splitTrailingJson(args);
  const action = rest[1];
  if (
    action === undefined ||
    !(SOLO_ACTIONS as readonly string[]).includes(action)
  ) {
    return fail(SOLO_USAGE, CLI_EXIT.usage, false);
  }
  const tokens = rest.slice(2);
  let directory: string | null = null;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === "--dir" && action === "start" && directory === null) {
      const value = tokens[index + 1];
      if (value === undefined || value.startsWith("--")) {
        return fail(SOLO_USAGE, CLI_EXIT.usage, false);
      }
      if (/uat-|agt-|Bearer /iu.test(value)) {
        return fail("参数不得包含凭据。", CLI_EXIT.usage, false);
      }
      directory = value;
      index += 1;
      continue;
    }
    return fail(SOLO_USAGE, CLI_EXIT.usage, false);
  }
  try {
    const outcome = await runSoloAction(action as SoloAction, {
      ...deps.solo,
      ...(directory === null ? {} : { directory }),
    });
    const lines = [
      outcome.result.message,
      `项目：${outcome.result.projectId ?? "-"}`,
      `状态目录：${outcome.result.stateDir}`,
      `数据目录：${outcome.result.dataDir}`,
      `凭据文件：${outcome.result.credentialFile}`,
      outcome.result.projectPointerFile === null
        ? "项目指针：-"
        : `项目指针：${outcome.result.projectPointerFile}（${outcome.result.projectPointer ?? "unchanged"}）`,
    ];
    if (outcome.result.projectPointerMessage !== null) {
      lines.push(outcome.result.projectPointerMessage);
    }
    return {
      stdout: json
        ? `${JSON.stringify(outcome.result, null, 2)}\n`
        : `${lines.join("\n")}\n`,
      stderr: "",
      exitCode: outcome.exitCode,
    };
  } catch (error) {
    return fail(safeError(error), CLI_EXIT.internal, json);
  }
}

/** `pm mcp-config [--write <file>] [--json]` */
async function executeMcpConfig(
  args: readonly string[],
  deps: ExecuteDeps,
): Promise<CliOutput> {
  const { json: jsonFlag, rest } = splitTrailingJson(args);
  let writePath: string | null = null;
  if (rest.length > 1) {
    if (rest.length !== 3 || rest[1] !== "--write" || rest[2] === undefined) {
      return fail("用法：pm mcp-config [--write <file>] [--json]", CLI_EXIT.usage, false);
    }
    writePath = rest[2];
  }
  try {
    const result = await generateMcpConfig({
      ...(deps.mcpConfig?.env === undefined ? {} : { env: deps.mcpConfig.env }),
      ...(deps.mcpConfig?.readFile === undefined
        ? {}
        : { readFile: deps.mcpConfig.readFile }),
      ...(deps.mcpConfig?.writeFile === undefined
        ? {}
        : { writeFile: deps.mcpConfig.writeFile }),
      writePath,
    });
    if (jsonFlag) {
      return ok(result, true);
    }
    const lines = [
      `PM MCP 配置（pm mcp-config）`,
      `启动器：${result.cliPath}`,
      result.written === null
        ? "写入：未写入（仅生成，使用 --write <file> 合并到宿主配置）"
        : `写入：${result.written}`,
      "配置片段：",
      JSON.stringify(result.config, null, 2),
      "凭据不写入宿主配置；连接变量仍由宿主环境或本机凭据文件提供。",
    ];
    return { stdout: `${lines.join("\n")}\n`, stderr: "", exitCode: CLI_EXIT.ok };
  } catch (error) {
    return fail(
      safeError(error),
      error instanceof McpConfigError &&
        MCP_CONFIG_ERROR_REASONS.includes(error.reason)
        ? CLI_EXIT.config
        : CLI_EXIT.internal,
      jsonFlag,
    );
  }
}

/** True for shared settings/configuration failures the user must fix. */
function isConfigurationError(error: unknown): boolean {
  if (error instanceof SettingsConfigError || error instanceof LocalConfigError) {
    return true;
  }
  const reason = (error as { reason?: unknown } | null)?.reason;
  return typeof reason === "string" && reason.startsWith("CONFIG_");
}

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : "未知错误";
  if (/uat-|agt-|Bearer|token|secret/iu.test(message)) {
    return "连接或配置失败（详细信息已脱敏）";
  }
  return message.slice(0, 200);
}
