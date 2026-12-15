/**
 * `pm solo` — the single-person deployment profile (Solo).
 *
 * The command owns the machine-side state of the solo profile: it starts the
 * solo server and keeps the profile's own credential file up to date. Startup
 * creates no default project and writes no repository binding: projects are
 * chosen through the Console, and `.pm/project.json` is bound explicitly per
 * mode with `pm project init --mode`.
 *
 * It never rewrites the team profile's credential file and never changes the
 * store-level active profile of a shared credential file (E11).
 */
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ensureProjectPointer,
  findProjectPointer,
  readProjectPointer,
  type EnsureProjectPointerResult,
} from "@pm-platform/local-workspaces";
import { mutateCredentialStore } from "@pm-platform/plugin-settings";
import { createPmClient } from "@pm-platform/sdk";
import { openInDefaultBrowser } from "./browser-open.js";
import { CLI_EXIT } from "./contract.js";
import type { CliExitCode } from "./contract.js";
import type { PmClient } from "@pm-platform/sdk";

/** The actions `pm solo` understands. */
export const SOLO_ACTIONS = ["start", "status", "stop", "open"] as const;

export type SoloAction = (typeof SOLO_ACTIONS)[number];

/** Stable profile id inside the solo credential file. */
export const SOLO_PROFILE_ID = "solo";

/** Display name of the agent the solo host acts as. */
export const SOLO_AGENT_DISPLAY_NAME = "PM Solo Agent";

/** Label of the user credential the solo host uses. */
export const SOLO_CREDENTIAL_LABEL = "PM Solo";

/** Lifetime of the solo user credential (the server caps it at 366 days). */
export const SOLO_USER_CREDENTIAL_TTL_SECONDS = 366 * 24 * 60 * 60;

const SOLO_STATE_DIR_NAME = "PM Solo";
const SOLO_STATE_FILE_NAME = "solo-state.json";
const SOLO_STOP_FILE_NAME = "stop.request";
const SOLO_CREDENTIAL_FILE_NAME = "credentials.json";
const SOLO_DEFAULT_PORT = 3100;
const SOLO_START_TIMEOUT_MS = 60_000;
const SOLO_STOP_TIMEOUT_MS = 30_000;
const SOLO_POLL_MS = 250;
const SOLO_STATE_FILE_TIMEOUT_MS = 10_000;

/** Environment variables of the team profile that the solo child must not inherit. */
const TEAM_PROFILE_ENV_NAMES = [
  "PM_AGENT_BEARER",
  "PM_AGENT_TOKEN",
  "PM_CONNECTION_FILE",
  "PM_DEPLOYMENT_MODE",
  "PM_CONSOLE_COOKIE_SECURE",
  "PM_CONSOLE_ROOT",
  "PM_DATABASE_URL",
  "PM_HOST",
  "PM_LOCAL_OWNER_TOKEN",
  "PM_PORT",
  "PM_PRODUCT_FILE",
  "PM_REMOTE_CONSOLE_ORIGINS",
  "PM_SERVER_URL",
  "PM_STATE_DIR",
  "PM_TLS_CERT_FILE",
  "PM_TLS_KEY_FILE",
  "PM_USER_BEARER",
  "PM_USER_TOKEN",
  // The solo project now lives in the repository's `.pm/project.json`
  // (project resolution); a team-profile map path must never reach the child.
  "PM_WORKSPACE_FILE",
] as const;

/** Machine-side paths of the solo profile. */
export interface SoloPaths {
  readonly stateDir: string;
  readonly dataDir: string;
  readonly snapshotDir: string;
  readonly credentialFile: string;
  readonly stateFile: string;
  readonly stopFile: string;
  readonly port: number;
  readonly consoleRoot: string;
}

/** The state the solo server publishes for the host and the CLI. */
export interface SoloState {
  readonly version: 1;
  readonly profile: "solo";
  /** Present only in state files written by older default-project builds. */
  readonly projectId?: string;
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

/** Test seams for the command. */
export interface SoloDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  /**
   * Directory that receives `.pm/project.json`; defaults to `cwd`.
   *
   * The `pm` CLI exposes it as `pm solo start --dir <path>`; `cwd` stays the
   * process working directory the command was launched from.
   */
  readonly directory?: string;
  readonly fetchImpl?: typeof fetch;
  readonly spawnProcess?: (
    entry: string,
    env: NodeJS.ProcessEnv,
    cwd: string,
  ) => ChildProcess;
  readonly openBrowser?: (url: string) => void;
}

export class SoloCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SoloCommandError";
  }
}

function readPort(env: NodeJS.ProcessEnv): number {
  const raw = env["PM_SOLO_PORT"] ?? String(SOLO_DEFAULT_PORT);
  if (!/^\d{1,5}$/u.test(raw)) {
    throw new SoloCommandError("PM_SOLO_PORT 必须是 1-65535 之间的整数。");
  }
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new SoloCommandError("PM_SOLO_PORT 必须是 1-65535 之间的整数。");
  }
  return port;
}

/**
 * Resolves the built Console that the solo profile serves.
 *
 * The installation layout wins, so `pm solo` works from any working
 * directory; the working directory is only the fallback for a source checkout
 * that was started from its own root.
 */
function resolveConsoleRoot(
  env: NodeJS.ProcessEnv,
  cwd: string,
): string {
  const configured = env["PM_SOLO_CONSOLE_ROOT"];
  if (configured !== undefined && configured.trim().length > 0) {
    return resolve(configured.trim());
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "..", "..", "console", "dist", "web"),
    resolve(cwd, "apps", "console", "dist", "web"),
  ];
  for (const candidate of candidates) {
    if (existsSync(resolve(candidate, "index.html"))) {
      return candidate;
    }
  }
  return candidates[0] ?? resolve(cwd, "apps", "console", "dist", "web");
}

/** Resolves the machine-side paths of the solo profile. */
export function resolveSoloPaths(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): SoloPaths {
  const localAppData = env["LOCALAPPDATA"];
  const stateDir = resolve(
    env["PM_SOLO_STATE_DIR"] ??
      (localAppData !== undefined && localAppData.trim().length > 0
        ? join(localAppData, SOLO_STATE_DIR_NAME)
        : join(homedir(), ".pm-platform", "solo")),
  );
  return {
    stateDir,
    dataDir: resolve(env["PM_SOLO_DATA_DIR"] ?? join(stateDir, "data")),
    snapshotDir: resolve(
      env["PM_SOLO_SNAPSHOT_DIR"] ?? join(stateDir, "snapshots"),
    ),
    credentialFile: resolve(
      env["PM_SOLO_CREDENTIAL_FILE"] ?? join(stateDir, SOLO_CREDENTIAL_FILE_NAME),
    ),
    stateFile: join(stateDir, SOLO_STATE_FILE_NAME),
    stopFile: join(stateDir, SOLO_STOP_FILE_NAME),
    port: readPort(env),
    consoleRoot: resolveConsoleRoot(env, cwd),
  };
}

/** Reads the published solo state; a missing or invalid file is null. */
export async function readSoloState(
  stateFile: string,
): Promise<SoloState | null> {
  let text: string;
  try {
    text = await readFile(stateFile, "utf8");
  } catch {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (
    record["version"] !== 1 ||
    typeof record["url"] !== "string" ||
    typeof record["pid"] !== "number"
  ) {
    return null;
  }
  if (
    record["projectId"] !== undefined &&
    typeof record["projectId"] !== "string"
  ) {
    return null;
  }
  return value as SoloState;
}

/** True when a process with this id is still alive. */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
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

/**
 * Locates the solo server entry point.
 *
 * The CLI cannot import the server package (package contract), so it starts the
 * built entry as a child process. The path is resolved from an explicit
 * override, from the sibling layout of this workspace or from the workspace
 * root.
 */
export function resolveServerEntry(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): string {
  const override = env["PM_SOLO_SERVER_ENTRY"];
  if (override !== undefined && override.trim().length > 0) {
    return resolve(override.trim());
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "..", "..", "server", "dist", "solo-main.js"),
    resolve(cwd, "apps", "server", "dist", "solo-main.js"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new SoloCommandError(
    "找不到单人模式服务入口；请先构建 apps/server，或设置 PM_SOLO_SERVER_ENTRY。",
  );
}

/** The environment the solo child receives: no team profile configuration. */
export function soloChildEnv(
  env: NodeJS.ProcessEnv,
  paths: SoloPaths,
): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = { ...env };
  for (const name of TEAM_PROFILE_ENV_NAMES) {
    delete child[name];
  }
  child["PM_SOLO_STATE_DIR"] = paths.stateDir;
  child["PM_SOLO_DATA_DIR"] = paths.dataDir;
  child["PM_SOLO_SNAPSHOT_DIR"] = paths.snapshotDir;
  child["PM_SOLO_CREDENTIAL_FILE"] = paths.credentialFile;
  child["PM_SOLO_PORT"] = String(paths.port);
  child["PM_SOLO_CONSOLE_ROOT"] = paths.consoleRoot;
  return child;
}

async function waitFor(
  predicate: () => Promise<boolean>,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) {
      return true;
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await new Promise((resolveDelay) => {
      setTimeout(resolveDelay, SOLO_POLL_MS);
    });
  }
}

async function probeHealth(
  url: string,
  deps: SoloDeps,
): Promise<boolean> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(`${url}/healthz`, { method: "GET" });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Opens the Console in the default browser of the machine.
 *
 * A headless machine (CI, a remote shell, an acceptance run) sets
 * `PM_SOLO_NO_BROWSER=1` to keep the command from starting a browser.
 */
export function openDefaultBrowser(url: string): void {
  if (process.env["PM_SOLO_NO_BROWSER"] === "1") {
    return;
  }
  openInDefaultBrowser(url);
}

function createSoloClient(url: string, deps: SoloDeps): PmClient {
  return createPmClient({
    baseUrl: url,
    ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl as never }),
  });
}

interface SoloHostSetup {
  readonly projectId: string | null;
  readonly projectName: string | null;
  readonly agentId: string;
  readonly credential: string;
  readonly reusedCredential: boolean;
  /** Startup never writes a binding; null is the normal empty state. */
  readonly projectPointer: null;
}

/** Non-secret report of the pointer step; paths and ids only. */
export interface SoloProjectPointerReport {
  /** Absolute directory the pointer was looked for in. */
  readonly directory: string;
  /** Absolute `.pm/project.json` path. */
  readonly filePath: string;
  readonly outcome: EnsureProjectPointerResult["outcome"] | "unresolved";
  /** Project id the pointer declares (existing one when it conflicted). */
  readonly projectId: string;
  /** Project id of a parent pointer that would have declared something else. */
  readonly conflictingParent: string | null;
  /** One-line Chinese explanation for the human output. */
  readonly message: string;
}

/**
 * Explicit helper that writes or reuses a Solo-mode binding in
 * `<directory>/.pm/project.json`. `pm solo start` never calls it: a project
 * binding is always a separate user action, and only the `solo` slot is
 * written while the `team` slot is preserved.
 *
 * - No pointer: written, so every host on this machine resolves the directory.
 * - Same project: left untouched (reused).
 * - Another project: never overwritten; the caller reports the conflict.
 * - A pointer in a parent directory for another project is reported too: the
 *   directory's own pointer wins for callers that pass it, but a sub-directory
 *   without one would resolve to the parent's project, which is surprising.
 */
export async function ensureSoloProjectPointer(
  directory: string,
  projectId: string,
): Promise<SoloProjectPointerReport> {
  const root = resolve(directory);
  const result = await ensureProjectPointer(root, projectId, { mode: "solo" });
  if (result.outcome === "conflict") {
    return {
      directory: root,
      filePath: result.filePath,
      outcome: "conflict",
      projectId: result.projectId,
      conflictingParent: null,
      message: `${result.filePath} 已指向另一个项目（${result.projectId}），未覆盖；请改用其他目录或显式指定项目。`,
    };
  }
  const own = await readProjectPointer(root, "solo");
  const parent = await findProjectPointer(dirname(root), "solo");
  const conflictingParent =
    parent !== null && parent.projectId !== projectId ? parent.projectId : null;
  if (result.outcome === "unchanged") {
    return {
      directory: root,
      filePath: result.filePath,
      outcome: "unchanged",
      projectId,
      conflictingParent,
      message: `复用已有 ${result.filePath}（项目 ${projectId}）。`,
    };
  }
  if (own !== projectId) {
    // Another process created the pointer between our write and the re-read.
    return {
      directory: root,
      filePath: result.filePath,
      outcome: "conflict",
      projectId: own ?? "",
      conflictingParent,
      message: `${result.filePath} 已被并发写入为项目 ${own ?? "（无法读取）"}，未覆盖。`,
    };
  }
  return {
    directory: root,
    filePath: result.filePath,
    outcome: "written",
    projectId,
    conflictingParent,
    message: `已写入 ${result.filePath}（项目 ${projectId}）。`,
  };
}

/**
 * Reads the stored credential of the solo profile and reports whether it
 * still authenticates. An unusable credential is replaced, never silently
 * reused.
 */
async function readStoredCredential(
  credentialFile: string,
): Promise<{ readonly credential: string; readonly agentId: string } | null> {
  let text: string;
  try {
    text = await readFile(credentialFile, "utf8");
  } catch {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const profiles = (value as Record<string, unknown>)["profiles"];
  if (!Array.isArray(profiles)) {
    return null;
  }
  for (const raw of profiles) {
    if (typeof raw !== "object" || raw === null) {
      continue;
    }
    const profile = raw as Record<string, unknown>;
    if (profile["id"] !== SOLO_PROFILE_ID) {
      continue;
    }
    const credential = profile["credential"];
    const agentId = profile["agentId"];
    if (typeof credential === "string" && typeof agentId === "string") {
      return { credential, agentId };
    }
  }
  return null;
}

async function credentialStillWorks(
  url: string,
  credential: string,
  agentId: string,
  deps: SoloDeps,
): Promise<boolean> {
  // A user credential only authenticates together with the agent it acts as,
  // so the probe has to declare the same agent the host would declare.
  const fetchImpl = deps.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(`${url}/v1/console-session`, {
      method: "GET",
      headers: {
        authorization: `Bearer ${credential}`,
        "x-pm-agent-id": agentId,
      },
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Resolves the agent a Solo host credential acts as.
 *
 * Without an explicit request this is the dedicated `PM Solo Agent` (created on
 * first use). A browser-free `pm auth login --agent` may name any owned,
 * unfrozen agent instead; it never falls back to a different agent.
 */
async function resolveSoloAgent(
  client: PmClient,
  requestedAgentId: string | null,
): Promise<string> {
  const agents = await client.listAgents();
  if (requestedAgentId !== null) {
    const requested = agents.agents.find(
      (agent) => agent.agentId === requestedAgentId,
    );
    if (requested === undefined) {
      throw new SoloCommandError(
        `找不到属于你的 Agent ${requestedAgentId}；请先在控制台「Agent 接入」中创建。`,
      );
    }
    if (requested.frozenAt !== null) {
      throw new SoloCommandError("指定的 Agent 已被冻结；请先在控制台解冻。");
    }
    return requested.agentId;
  }
  const existing = agents.agents.find(
    (agent) => agent.displayName === SOLO_AGENT_DISPLAY_NAME,
  );
  if (existing !== undefined) {
    return existing.agentId;
  }
  const created = await client.createAgent({
    displayName: SOLO_AGENT_DISPLAY_NAME,
  });
  if ("pendingApplication" in created) {
    throw new SoloCommandError(
      "单人模式的 agent 注册需要审批；请在控制台批准后再试。",
    );
  }
  return created.agentId;
}

/**
 * Issues a user credential for `pm auth login` against a Solo server.
 *
 * Solo is a single-owner loopback profile: the Console already resolves a
 * credential-less loopback caller as the owner, so the command does not start
 * a PKCE flow, callback listener or browser. The loopback owner identity
 * ensures the host agent (or the explicitly requested owned, unfrozen agent)
 * and issues a `uat-` credential. Storing the credential through the shared
 * settings facade remains the caller's job.
 */
export async function issueSoloLoginCredential(input: {
  readonly url: string;
  readonly label: string;
  readonly agentId?: string | null;
  readonly deps?: SoloDeps;
}): Promise<{
  readonly agentId: string;
  readonly credential: string;
  readonly expiresAt: string;
}> {
  const client = createSoloClient(input.url, input.deps ?? {});
  const agentId = await resolveSoloAgent(client, input.agentId ?? null);
  const issued = await client.issueUserCredential({
    label: input.label,
    ttlSeconds: SOLO_USER_CREDENTIAL_TTL_SECONDS,
  });
  return {
    agentId,
    credential: issued.token,
    expiresAt: issued.expiresAt,
  };
}

/**
 * Prepares the host side of the solo profile: its agent and its own credential
 * file. It grants no project membership and writes no project binding. Future
 * projects created by this owner automatically include the owner's default
 * agent through the ordinary project-membership rule.
 */
export async function ensureSoloHostReady(
  state: SoloState,
  paths: SoloPaths,
  deps: SoloDeps,
): Promise<SoloHostSetup> {
  const client = createSoloClient(state.url, deps);
  const agentId = await resolveSoloAgent(client, null);

  const stored = await readStoredCredential(paths.credentialFile);
  let credential: string;
  let reusedCredential = false;
  if (
    stored !== null &&
    stored.agentId === agentId &&
    (await credentialStillWorks(state.url, stored.credential, agentId, deps))
  ) {
    credential = stored.credential;
    reusedCredential = true;
  } else {
    const issued = await client.issueUserCredential({
      label: SOLO_CREDENTIAL_LABEL,
      ttlSeconds: SOLO_USER_CREDENTIAL_TTL_SECONDS,
    });
    credential = issued.token;
  }

  await mutateCredentialStore(
    { ...(deps.env ?? process.env), PM_CONNECTION_FILE: paths.credentialFile },
    (draft) => {
      const profile = draft.profiles.find(
        (entry) => entry.id === SOLO_PROFILE_ID,
      );
      const next = {
        id: SOLO_PROFILE_ID,
        label: SOLO_CREDENTIAL_LABEL,
        serverUrl: state.url,
        credential,
        agentId,
        agents: [{ id: agentId, label: SOLO_AGENT_DISPLAY_NAME }],
        deploymentMode: "solo" as const,
        registration: null,
      };
      if (profile === undefined) {
        draft.profiles.push({
          ...next,
          projects: [],
          activeProjectId: null,
        });
      } else {
        profile.label = next.label;
        profile.serverUrl = next.serverUrl;
        profile.credential = next.credential;
        profile.agentId = next.agentId;
        profile.agents = next.agents;
        profile.deploymentMode = "solo";
      }
      draft.activeProfileId = SOLO_PROFILE_ID;
    },
  );

  return {
    projectId: null,
    projectName: null,
    agentId,
    credential,
    reusedCredential,
    projectPointer: null,
  };
}

/** The outcome of one `pm solo` action. */
export interface SoloActionResult {
  readonly action: SoloAction;
  readonly running: boolean;
  readonly url: string | null;
  readonly projectId: string | null;
  readonly pid: number | null;
  readonly stateDir: string;
  readonly dataDir: string;
  readonly snapshotDir: string;
  readonly credentialFile: string;
  /** Repository that received `.pm/project.json`, or null when not touched. */
  readonly projectDirectory: string | null;
  /** Absolute `.pm/project.json` path, or null when not touched. */
  readonly projectPointerFile: string | null;
  /** `written` / `unchanged` / `conflict`, or null when not touched. */
  readonly projectPointer:
    | SoloProjectPointerReport["outcome"]
    | null;
  /** Existing pointer project id when it conflicted with the solo project. */
  readonly projectPointerConflict: string | null;
  /** One-line explanation of the pointer step, or null when not touched. */
  readonly projectPointerMessage: string | null;
  readonly credentialReused: boolean;
  readonly message: string;
}

function baseResult(
  action: SoloAction,
  paths: SoloPaths,
): SoloActionResult {
  return {
    action,
    running: false,
    url: null,
    projectId: null,
    pid: null,
    stateDir: paths.stateDir,
    dataDir: paths.dataDir,
    snapshotDir: paths.snapshotDir,
    credentialFile: paths.credentialFile,
    projectDirectory: null,
    projectPointerFile: null,
    projectPointer: null,
    projectPointerConflict: null,
    projectPointerMessage: null,
    credentialReused: false,
    message: "",
  };
}

async function statusSolo(
  action: SoloAction,
  paths: SoloPaths,
  deps: SoloDeps,
): Promise<{ readonly result: SoloActionResult; readonly exitCode: CliExitCode }> {
  const state = await readSoloState(paths.stateFile);
  if (state === null) {
    return {
      exitCode: 0,
      result: {
        ...baseResult(action, paths),
        message: "PM Solo 未在运行。",
      },
    };
  }
  const healthy = await probeHealth(state.url, deps);
  return {
    exitCode: 0,
    result: {
      ...baseResult(action, paths),
      running: healthy,
      url: state.url,
      projectId: null,
      pid: state.pid,
      dataDir: state.dataDir,
      snapshotDir: state.snapshotDir,
      credentialFile: state.credentialFile,
      message: healthy
        ? `PM Solo 正在运行（PID ${String(state.pid)}）。`
        : `PM Solo 状态文件存在，但服务没有响应（PID ${String(state.pid)}）。`,
    },
  };
}

async function openSolo(
  action: SoloAction,
  paths: SoloPaths,
  deps: SoloDeps,
): Promise<{ readonly result: SoloActionResult; readonly exitCode: CliExitCode }> {
  const state = await readSoloState(paths.stateFile);
  if (state === null) {
    return {
      exitCode: CLI_EXIT.internal,
      result: {
        ...baseResult(action, paths),
        message: "PM Solo 未在运行；请先执行 pm solo start。",
      },
    };
  }
  (deps.openBrowser ?? openDefaultBrowser)(state.url);
  return {
    exitCode: 0,
    result: {
      ...baseResult(action, paths),
      running: true,
      url: state.url,
      projectId: null,
      pid: state.pid,
      message: `已打开 ${state.url}`,
    },
  };
}

async function stopSolo(
  action: SoloAction,
  paths: SoloPaths,
): Promise<{ readonly result: SoloActionResult; readonly exitCode: CliExitCode }> {
  const state = await readSoloState(paths.stateFile);
  if (state === null || !isProcessAlive(state.pid)) {
    return {
      exitCode: 0,
      result: {
        ...baseResult(action, paths),
        message: "PM Solo 未在运行。",
      },
    };
  }
  // The server watches this file so it can close the listener, release the
  // data directory lock and close the embedded database in order.
  await writeFile(paths.stopFile, "stop\n", "utf8");
  const exited = await waitFor(
    () => Promise.resolve(!isProcessAlive(state.pid)),
    SOLO_STOP_TIMEOUT_MS,
  );
  if (!exited) {
    return {
      exitCode: CLI_EXIT.internal,
      result: {
        ...baseResult(action, paths),
        running: true,
        url: state.url,
        pid: state.pid,
        message: "PM Solo 未在超时时间内停止。",
      },
    };
  }
  await rm(paths.stopFile, { force: true }).catch(() => undefined);
  return {
    exitCode: 0,
    result: {
      ...baseResult(action, paths),
      url: state.url,
      projectId: null,
      pid: state.pid,
      message: `PM Solo 已停止；数据保留在 ${state.dataDir}。`,
    },
  };
}

async function startSolo(
  action: SoloAction,
  paths: SoloPaths,
  deps: SoloDeps,
): Promise<{ readonly result: SoloActionResult; readonly exitCode: CliExitCode }> {
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  const directory = resolve(deps.directory ?? cwd);
  if (!existsSync(directory)) {
    return {
      exitCode: CLI_EXIT.usage,
      result: {
        ...baseResult(action, paths),
        message: `目录不存在：${directory}`,
      },
    };
  }
  deps = { ...deps, directory };
  await mkdir(paths.stateDir, { recursive: true });
  const existing = await readSoloState(paths.stateFile);
  if (
    existing !== null &&
    isProcessAlive(existing.pid) &&
    (await probeHealth(existing.url, deps))
  ) {
    const ready = await ensureSoloHostReady(existing, paths, deps);
    return {
      exitCode: 0,
      result: {
        ...baseResult(action, paths),
        running: true,
        url: existing.url,
        projectId: ready.projectId,
        pid: existing.pid,
        dataDir: existing.dataDir,
        snapshotDir: existing.snapshotDir,
        credentialFile: existing.credentialFile,
        projectDirectory: null,
        projectPointerFile: null,
        projectPointer: null,
        projectPointerConflict: null,
        projectPointerMessage: null,
        credentialReused: ready.reusedCredential,
        message: `PM Solo 已在运行：${existing.url}`,
      },
    };
  }

  // A stop request left over from an earlier run must never reach the new
  // instance: the server would close itself right after it started.
  await rm(paths.stopFile, { force: true }).catch(() => undefined);
  const entry = resolveServerEntry(env, cwd);
  const childEnv = soloChildEnv(env, paths);
  const child =
    deps.spawnProcess === undefined
      ? spawn(process.execPath, [entry], {
          cwd: paths.stateDir,
          env: childEnv,
          detached: true,
          windowsHide: true,
          stdio: "ignore",
        })
      : deps.spawnProcess(entry, childEnv, paths.stateDir);
  child.unref();

  const url = `http://127.0.0.1:${String(paths.port)}`;
  const healthy = await waitFor(
    async () => await probeHealth(url, deps),
    SOLO_START_TIMEOUT_MS,
  );
  if (!healthy) {
    return {
      exitCode: CLI_EXIT.internal,
      result: {
        ...baseResult(action, paths),
        message:
          "PM Solo 启动超时；请检查端口占用、数据目录权限与 Console 构建产物。",
      },
    };
  }
  const state = await waitFor(
    async () => (await readSoloState(paths.stateFile)) !== null,
    SOLO_STATE_FILE_TIMEOUT_MS,
  ).then(async () => await readSoloState(paths.stateFile));
  if (state === null) {
    return {
      exitCode: CLI_EXIT.internal,
      result: {
        ...baseResult(action, paths),
        message: "PM Solo 已监听，但没有写入状态文件。",
      },
    };
  }
  const ready = await ensureSoloHostReady(state, paths, deps);
  (deps.openBrowser ?? openDefaultBrowser)(state.url);
  return {
    exitCode: 0,
    result: {
      ...baseResult(action, paths),
      running: true,
      url: state.url,
      projectId: ready.projectId,
      pid: state.pid,
      dataDir: state.dataDir,
      snapshotDir: state.snapshotDir,
      credentialFile: state.credentialFile,
      projectDirectory: null,
      projectPointerFile: null,
      projectPointer: null,
      projectPointerConflict: null,
      projectPointerMessage: null,
      credentialReused: ready.reusedCredential,
      message: `PM Solo 已就绪：${state.url}`,
    },
  };
}

/**
 * Runs one `pm solo` action.
 *
 * The result never contains a credential; only paths, the project id and the
 * process id are reported.
 */
export async function runSoloAction(
  action: SoloAction,
  deps: SoloDeps = {},
): Promise<{ readonly result: SoloActionResult; readonly exitCode: CliExitCode }> {
  const paths = resolveSoloPaths(deps.env ?? process.env, deps.cwd ?? process.cwd());
  if (action === "status") {
    return statusSolo(action, paths, deps);
  }
  if (action === "stop") {
    return stopSolo(action, paths);
  }
  if (action === "open") {
    return openSolo(action, paths, deps);
  }
  return startSolo(action, paths, deps);
}
