/**
 * `pm service` — the CLI face of the shared local-service facade
 * (local service, I142).
 *
 * All control rules live in `@pm-platform/local-service`; this module only
 * decides the CLI contract: which profile may trigger a local action, what the
 * human document looks like, and which exit code a state maps to.
 *
 * A non-loopback active profile means the user is pointed at a remote server.
 * Local actions are then refused *before* any control call, because stopping a
 * local service would not affect the server the user is actually talking to.
 */
import {
  activeProfile,
  readCredentialFile,
  resolveCredentialFilePath,
} from "@pm-platform/local-config";
import {
  LocalServiceError,
  createLocalServiceController,
  type LocalServiceController,
  type LocalServiceStatus,
} from "@pm-platform/local-service";
import { CLI_EXIT } from "./contract.js";
import type { CliExitCode } from "./contract.js";

/** The four actions this command exposes; nothing else is accepted. */
export const SERVICE_ACTIONS = ["status", "start", "stop", "restart"] as const;

export type ServiceAction = (typeof SERVICE_ACTIONS)[number];

export interface ServiceDeps {
  /** Injected controller (tests and hosts); otherwise the real facade. */
  readonly controller?: LocalServiceController;
  /** Passed to the real controller and the credential-file lookup. */
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly readyTimeoutMs?: number;
  readonly readFile?: (path: string) => string;
  readonly homeDir?: string;
}

export interface ServiceResult {
  readonly status: LocalServiceStatus;
  readonly exitCode: CliExitCode;
}

/** Thrown when the active profile points at a remote (non-loopback) server. */
export class RemoteProfileError extends Error {
  constructor() {
    super("当前 profile 指向远程服务；本机服务控制只对受管本机服务生效。");
    this.name = "RemoteProfileError";
  }
}

/** Thrown when no managed local deployment is configured. */
export class LocalServiceUnavailableError extends Error {
  constructor() {
    super("未检测到受管本机服务；请先安装或修复本机服务。");
    this.name = "LocalServiceUnavailableError";
  }
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** True when the URL is a loopback http(s) origin. */
export function isLoopbackServerUrl(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
}

type ProfileVerdict =
  | { readonly kind: "no-profile" }
  | { readonly kind: "remote" }
  | { readonly kind: "local" };

/**
 * Reads only the active profile's origin.
 *
 * A missing or unreadable credential file is "no profile": the CLI then asks the
 * user to install/fix the local service instead of guessing a server. The
 * credential value itself is never inspected, returned or logged.
 */
export function readProfileVerdict(deps: ServiceDeps): ProfileVerdict {
  const env = deps.env ?? process.env;
  let filePath: string;
  try {
    filePath =
      deps.homeDir === undefined
        ? resolveCredentialFilePath(env).path
        : resolveCredentialFilePath(env, deps.homeDir).path;
  } catch {
    return { kind: "no-profile" };
  }
  const read = readCredentialFile(
    filePath,
    deps.readFile === undefined ? {} : { readFile: deps.readFile },
  );
  if (read.kind !== "ready") {
    return { kind: "no-profile" };
  }
  let profile;
  try {
    profile = activeProfile(read.store);
  } catch {
    return { kind: "no-profile" };
  }
  return isLoopbackServerUrl(profile.serverUrl)
    ? { kind: "local" }
    : { kind: "remote" };
}

/**
 * Exit code for an action's outcome.
 *
 * `status` reports the state, so a stopped service is a non-zero exit that
 * scripts can test. A lifecycle action instead reports whether it reached its
 * own goal: a successful `stop` exits 0 when the service really is stopped, and
 * `start`/`restart` exit 0 only when the service is ready.
 */
export function exitCodeForOutcome(
  action: ServiceAction,
  status: LocalServiceStatus,
): CliExitCode {
  if (status.state === "unknown") {
    return CLI_EXIT.config;
  }
  if (action === "status") {
    return exitCodeForStatus(status);
  }
  const goal = action === "stop" ? "stopped" : "ready";
  return status.state === goal ? CLI_EXIT.ok : CLI_EXIT.service;
}

/** Maps a service state to the documented CLI exit code. */
export function exitCodeForStatus(status: LocalServiceStatus): CliExitCode {
  switch (status.state) {
    case "ready":
      return CLI_EXIT.ok;
    case "unknown":
      return CLI_EXIT.config;
    case "stopped":
    case "starting":
    case "degraded":
      return CLI_EXIT.service;
    default:
      return CLI_EXIT.internal;
  }
}

/** Maps a facade error onto the CLI contract. */
export function exitCodeForServiceError(error: unknown): CliExitCode {
  if (error instanceof RemoteProfileError || error instanceof LocalServiceUnavailableError) {
    return CLI_EXIT.config;
  }
  if (error instanceof LocalServiceError) {
    return error.reason === "CONFIG_UNAVAILABLE" ||
      error.reason === "SCRIPT_MISSING" ||
      error.reason === "TASK_NOT_INSTALLED" ||
      error.reason === "POWERSHELL_MISSING"
      ? CLI_EXIT.config
      : CLI_EXIT.service;
  }
  return CLI_EXIT.internal;
}

/** The single JSON document `--json` prints. */
export function serviceDto(
  status: LocalServiceStatus,
): Record<string, unknown> {
  return {
    state: status.state,
    origin: status.origin,
    stateDir: status.stateDir,
    health: status.health,
    ready: status.ready,
    database: status.database,
    product: status.product,
    productVersion: status.productVersion,
    sourceCommit: status.sourceCommit,
    apiContractVersion: status.apiContractVersion,
    schemaVersion: status.schemaVersion,
    detail: status.detail,
  };
}

const STATE_LABELS: Readonly<Record<LocalServiceStatus["state"], string>> = {
  ready: "就绪",
  starting: "启动中",
  stopped: "已停止",
  degraded: "异常",
  unknown: "未知",
};

const DATABASE_LABELS: Readonly<
  Record<LocalServiceStatus["database"], string>
> = {
  ready: "就绪",
  stopped: "已停止",
  degraded: "异常",
  unknown: "未知",
};

/** One Chinese document for the human output. */
export function formatServiceStatus(
  action: ServiceAction,
  status: LocalServiceStatus,
): string {
  const unknown = "未知";
  const lines = [
    `PM 本机服务（${action}）`,
    `状态：${STATE_LABELS[status.state]}（${status.state}）`,
    `地址：${status.origin.length === 0 ? unknown : status.origin}`,
    `健康：${status.health === "ok" ? "正常" : "不可用"}；就绪：${
      status.ready === "ready" ? "就绪" : "未就绪"
    }`,
    `数据库：${DATABASE_LABELS[status.database]}（${status.database}）`,
    `产品：${status.product}${
      status.productVersion === null ? "" : ` ${status.productVersion}`
    }`,
    `提交：${status.sourceCommit ?? unknown}；API 契约：${
      status.apiContractVersion === null
        ? unknown
        : String(status.apiContractVersion)
    }；schema：${status.schemaVersion === null ? unknown : String(status.schemaVersion)}`,
    `状态目录：${status.stateDir.length === 0 ? unknown : status.stateDir}`,
    `诊断：${status.detail}`,
  ];
  return `${lines.join("\n")}\n`;
}

/** The real facade, or the injected one. */
function controllerFor(deps: ServiceDeps): LocalServiceController {
  if (deps.controller !== undefined) {
    return deps.controller;
  }
  return createLocalServiceController({
    ...(deps.env === undefined ? {} : { env: deps.env }),
    ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
    ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
    ...(deps.readyTimeoutMs === undefined
      ? {}
      : { readyTimeoutMs: deps.readyTimeoutMs }),
  });
}

/**
 * Runs one `pm service <action>`.
 *
 * Order matters: the profile verdict is decided first, so a remote profile
 * never reaches the controller and therefore never triggers a local action.
 */
export async function runServiceAction(
  action: ServiceAction,
  deps: ServiceDeps = {},
): Promise<ServiceResult> {
  const verdict = readProfileVerdict(deps);
  if (verdict.kind === "remote") {
    throw new RemoteProfileError();
  }
  if (verdict.kind === "no-profile") {
    throw new LocalServiceUnavailableError();
  }
  const status = await controllerFor(deps)[action]();
  return { status, exitCode: exitCodeForOutcome(action, status) };
}
