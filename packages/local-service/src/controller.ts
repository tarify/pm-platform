/**
 * `@pm-platform/local-service` — the single control facade for the managed
 * local PM service (local service).
 *
 * Desktop and CLI both call this module; neither owns a supervisor of its own.
 * The only process this package may start is the registered Windows scheduled
 * task (`Start-ScheduledTask`), and the only script it may run is the fixed
 * deployment entry with the fixed `stop` verb. There is no parameter for an
 * executable path, a shell fragment, SQL, an actor, a tenant or a role, and no
 * credential file is ever read.
 *
 * Every wait is bounded. Every `detail` is a fixed Chinese sentence that may
 * name the log directory but never a secret.
 */
import { LocalServiceError } from "./errors.js";
import { readLockFile, readProductFile, processIsAlive } from "./identity.js";
import type { LockRead, ProductFileRead } from "./identity.js";
import { readLocalEnv, resolveLocalServicePaths, scriptExists } from "./paths.js";
import type { LocalEnvValues, LocalServicePaths } from "./paths.js";
import { probeHealth, probeReady } from "./probe.js";
import type { ServiceMetadata } from "./probe.js";
import {
  createPowerShellRunner,
  nodeCountArgs,
  parseTaskScriptPath,
  parseTaskState,
  resolvePowerShellPath,
  scriptArgs,
  startTaskArgs,
  taskScriptArgs,
  taskStateArgs,
} from "./powershell.js";
import type { PowerShellRun, TaskState } from "./powershell.js";
import { existsSync } from "node:fs";

/** What the caller observes; `unknown` means "cannot determine safely". */
export type LocalServiceState =
  | "unknown"
  | "stopped"
  | "starting"
  | "ready"
  | "degraded";

/** Non-secret projection of one managed service. */
export interface LocalServiceStatus {
  readonly state: LocalServiceState;
  /** `http://127.0.0.1:<port>` without a path; empty when unknown. */
  readonly origin: string;
  readonly stateDir: string;
  readonly health: "ok" | "unavailable";
  readonly ready: "ready" | "unavailable";
  readonly database: "ready" | "stopped" | "degraded" | "unknown";
  readonly product: "pm-platform" | "development";
  readonly productVersion: string | null;
  readonly sourceCommit: string | null;
  readonly apiContractVersion: number | null;
  readonly schemaVersion: number | null;
  /** Fixed, redacted Chinese diagnostic; may name the log directory. */
  readonly detail: string;
}

export interface LocalServiceController {
  status(): Promise<LocalServiceStatus>;
  start(): Promise<LocalServiceStatus>;
  stop(): Promise<LocalServiceStatus>;
  restart(): Promise<LocalServiceStatus>;
}

export interface LocalServiceControllerOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  /** Single probe timeout in milliseconds; defaults to 5000. */
  readonly timeoutMs?: number;
  /** Bounded wait for readiness after start/restart; defaults to 120000. */
  readonly readyTimeoutMs?: number;
  /** Test injection for the fixed PowerShell invocations. */
  readonly runPowerShell?: PowerShellRun;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 5_000;
/**
 * Bounded wait for readiness after `start`/`restart`.
 *
 * Measured on the reference machine: a warm restart reaches ready in ~15s, while
 * a cold start (the `stop` script also stops PostgreSQL) needs ~63s. 120s leaves
 * margin without letting a genuinely broken start hang.
 */
const DEFAULT_READY_TIMEOUT_MS = 120_000;
const POLL_INTERVAL_MS = 500;
/** Fixed control timeout for one scheduled-task command. */
const CONTROL_TIMEOUT_MS = 30_000;
/** The stop script stops PostgreSQL with its own bounded `pg_ctl` wait. */
const STOP_TIMEOUT_MS = 180_000;
/**
 * Bounded wait for the stop to settle.
 *
 * The script already awaits PostgreSQL shutdown, so this only covers the task
 * going idle and the server process exiting; it is deliberately independent of
 * `readyTimeoutMs`, which sizes the much slower cold start.
 */
const STOP_SETTLE_TIMEOUT_MS = 60_000;
/**
 * How often `start` re-issues `Start-ScheduledTask` while nothing is running yet.
 *
 * The registered task uses `MultipleInstances = IgnoreNew`, so a start issued
 * while the previous instance is still terminating is silently ignored and the
 * task then runs tens of seconds later. Re-issuing the same fixed command is
 * harmless under `IgnoreNew` and closes that gap; it never spawns a second
 * instance and never uses another start path.
 */
const START_NUDGE_INTERVAL_MS = 10_000;

const DETAIL_UNKNOWN =
  "未安装或本机配置不可用：缺少 local.env 或 PM_PORT；请先安装或修复本机服务。";
const DETAIL_STOPPED = "本机服务已停止；计划任务未运行且端口无监听。";
const DETAIL_STOPPED_STALE_LOCK =
  "本机服务已停止；计划任务未运行且端口无监听。锁文件为上次运行残留，已原样保留，服务下次启动时自行清理。";
// Worded so nobody reads it as "PM is still running": the PM service is stopped,
// and the answers on the port come from a different program.
const DETAIL_STOPPED_PORT_TAKEN =
  "本机服务已停止（计划任务未运行、无 PM 服务进程）。但配置端口上有其他程序在应答，那不属于 PM 服务；启动前请确认该端口占用情况。";
const DETAIL_READY = "本机服务就绪。";
const DETAIL_READY_LOCK_UNPARSEABLE =
  "锁文件不可解析但服务健康；未删除或重写锁文件。";
const DETAIL_READY_LOCK_ABSENT = "未发现单实例锁文件，但服务健康。";
const DETAIL_STARTING = "服务正在启动，数据库尚未就绪。";
const DETAIL_DEGRADED_PORT =
  "端口被其他进程占用且不是 PM 服务；未改端口、未改数据库。";
const DETAIL_DEGRADED_STALE_LOCK =
  "单实例锁记录的进程已不存在（陈旧锁）；未删除或重写锁文件。";
const DETAIL_DEGRADED_IDENTITY =
  "产品身份与本机 product.json 不一致；请重新安装同一版本。";
const DETAIL_DEGRADED_READY = "服务进程健康，但数据库或 schema 未就绪。";
const DETAIL_DEGRADED_CONTROL = "服务控制未完成；计划任务状态与预期不一致。";
const DETAIL_TIMEOUT = "等待服务就绪超时。";

function withLogs(detail: string, logsDir: string): string {
  return `${detail}日志目录：${logsDir}`;
}

function readPort(values: LocalEnvValues): number | null {
  const raw = values["PM_PORT"];
  if (raw === undefined || !/^\d{1,5}$/u.test(raw)) {
    return null;
  }
  const port = Number(raw);
  return Number.isSafeInteger(port) && port >= 1 && port <= 65_535 ? port : null;
}

function hasRequiredKeys(values: LocalEnvValues): boolean {
  return (
    readPort(values) !== null &&
    (values["PM_HOST"] ?? "127.0.0.1").trim().length > 0
  );
}

interface ProbeSnapshot {
  readonly healthOk: boolean;
  readonly readyOk: boolean;
  readonly readyReachable: boolean;
  readonly metadata: ServiceMetadata;
  readonly schemaVersion: number | null;
  /** True when any HTTP server answered on the loopback origin. */
  readonly answered: boolean;
}

type LockVerdict =
  | "consistent"
  | "stale"
  | "residue"
  | "orphan"
  | "unparseable-healthy"
  | "unparseable-unknown"
  | "absent";

interface Evaluated {
  readonly status: LocalServiceStatus;
  readonly paths: LocalServicePaths | null;
  readonly task: TaskState | null;
  readonly snapshot: ProbeSnapshot | null;
  readonly lock: LockRead | null;
}

function unknownStatus(stateDir: string): LocalServiceStatus {
  return {
    state: "unknown",
    origin: "",
    stateDir,
    health: "unavailable",
    ready: "unavailable",
    database: "unknown",
    product: "development",
    productVersion: null,
    sourceCommit: null,
    apiContractVersion: null,
    schemaVersion: null,
    detail: DETAIL_UNKNOWN,
  };
}

/**
 * Compares the anonymous health/ready metadata with the deployed manifest.
 *
 * `product.json` is authoritative only when it exists and parses: a development
 * install has none, and a development server truthfully reports `development`.
 * A managed install must match `productVersion` and `sourceCommit` exactly.
 */
function identityMatches(
  metadata: ServiceMetadata,
  product: ProductFileRead,
): boolean {
  if (product.kind === "absent") {
    return true;
  }
  if (product.kind === "invalid") {
    return false;
  }
  return (
    metadata.product === "pm-platform" &&
    metadata.productVersion === product.identity.productVersion &&
    metadata.sourceCommit === product.identity.sourceCommit
  );
}

/**
 * Classifies `server.lock`.
 *
 * `stale` and `residue` are both "the recorded PID is gone", and they differ in
 * what the service is doing:
 *
 * - `residue`: the service is down. The deployment script kills the server
 *   process, so its `release()` never runs and the lock file is left behind by
 *   design. This is the normal post-stop state, not a fault.
 * - `stale`: the recorded PID is gone while the service is still up, which means
 *   the lock no longer describes the running instance.
 * - `orphan`: the recorded PID is alive but the service is not reachable, i.e. a
 *   lock without a working service.
 */
function lockVerdict(
  lock: LockRead,
  snapshot: ProbeSnapshot,
  task: TaskState | null,
): LockVerdict {
  if (lock.kind === "absent") {
    return "absent";
  }
  if (lock.kind === "ok") {
    const alive = processIsAlive(lock.pid);
    const serving = snapshot.healthOk || snapshot.answered;
    if (!alive) {
      return serving ? "stale" : "residue";
    }
    return serving ? "consistent" : "orphan";
  }
  // A zero-byte or otherwise unparseable lock is not proof of a second
  // instance. When the service is healthy and the task is Running, the healthy
  // service wins and the lock file is left exactly as it is.
  return snapshot.healthOk && task === "Running"
    ? "unparseable-healthy"
    : "unparseable-unknown";
}

export function createLocalServiceController(
  options: LocalServiceControllerOptions = {},
): LocalServiceController {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const now = options.now ?? (() => Date.now());
  const sleep =
    options.sleep ??
    ((ms: number) =>
      new Promise<void>((resolveSleep) => {
        setTimeout(resolveSleep, ms);
      }));

  const pathsRead = resolveLocalServicePaths(env);

  /** The injected runner, or the real fixed PowerShell runner. */
  function controlRunner(): PowerShellRun {
    if (options.runPowerShell !== undefined) {
      return options.runPowerShell;
    }
    return createPowerShellRunner(
      resolvePowerShellPath(env),
      CONTROL_TIMEOUT_MS,
    );
  }

  /** Same as `controlRunner`, but a missing PowerShell yields null. */
  function probeRunner(): PowerShellRun | null {
    try {
      return controlRunner();
    } catch {
      return null;
    }
  }

  async function readTaskState(
    runner: PowerShellRun,
  ): Promise<TaskState | null> {
    try {
      const result = await runner(taskStateArgs());
      return result.code === 0 ? parseTaskState(result.stdout) : null;
    } catch {
      return null;
    }
  }

  async function countServerProcesses(
    runner: PowerShellRun,
  ): Promise<number | null> {
    try {
      const result = await runner(nodeCountArgs());
      if (result.code !== 0) {
        return null;
      }
      const parsed = Number(result.stdout.trim());
      return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
    } catch {
      return null;
    }
  }

  /**
   * Resolves the deployment entry to run.
   *
   * Preference order: the installed `<AppRoot>/scripts/pm-local.ps1`, then the
   * script path recorded in the scheduled task registration. Both are fixed
   * installer artifacts; neither is caller-supplied, and a path is only used
   * after it is confirmed to exist.
   */
  async function resolveStopScript(
    paths: LocalServicePaths,
    runner: PowerShellRun,
  ): Promise<string | null> {
    if (scriptExists(paths)) {
      return paths.scriptPath;
    }
    try {
      const result = await runner(taskScriptArgs());
      if (result.code !== 0) {
        return null;
      }
      const registered = parseTaskScriptPath(result.stdout);
      return registered !== null && existsSync(registered) ? registered : null;
    } catch {
      return null;
    }
  }

  async function probeSnapshot(origin: string): Promise<ProbeSnapshot> {
    const [health, ready] = await Promise.all([
      probeHealth(origin, fetchImpl, timeoutMs),
      probeReady(origin, fetchImpl, timeoutMs),
    ]);
    const metadata =
      health.metadata.product !== null ? health.metadata : ready.metadata;
    return {
      healthOk: health.ok,
      readyOk: ready.ok,
      readyReachable: ready.reachable,
      metadata,
      schemaVersion: ready.schemaVersion,
      answered: health.reachable || ready.reachable,
    };
  }

  function buildStatus(input: {
    readonly paths: LocalServicePaths;
    readonly port: number;
    readonly snapshot: ProbeSnapshot;
    readonly task: TaskState | null;
    readonly lock: LockRead;
    readonly product: ProductFileRead;
  }): LocalServiceStatus {
    const { paths, port, snapshot, task, lock, product } = input;
    const metadata = snapshot.metadata;
    const managed = identityMatches(metadata, product);
    const verdict = lockVerdict(lock, snapshot, task);
    const taskRunning = task === "Running";
    const logs = paths.logsDir;

    const base = {
      origin: `http://127.0.0.1:${String(port)}`,
      stateDir: paths.stateDir,
      health: snapshot.healthOk ? ("ok" as const) : ("unavailable" as const),
      ready: snapshot.readyOk ? ("ready" as const) : ("unavailable" as const),
      product:
        metadata.product === "pm-platform"
          ? ("pm-platform" as const)
          : ("development" as const),
      productVersion: metadata.productVersion,
      sourceCommit: metadata.sourceCommit,
      apiContractVersion: metadata.apiContractVersion,
      schemaVersion: snapshot.schemaVersion,
    };

    if (snapshot.healthOk && snapshot.readyOk) {
      if (!managed) {
        return {
          ...base,
          state: "degraded",
          database: "ready",
          detail: withLogs(DETAIL_DEGRADED_IDENTITY, logs),
        };
      }
      if (verdict === "stale" || verdict === "orphan") {
        return {
          ...base,
          state: "degraded",
          database: "ready",
          detail: withLogs(DETAIL_DEGRADED_STALE_LOCK, logs),
        };
      }
      return {
        ...base,
        state: "ready",
        database: "ready",
        detail: withLogs(
          verdict === "unparseable-healthy"
            ? DETAIL_READY_LOCK_UNPARSEABLE
            : verdict === "absent"
              ? DETAIL_READY_LOCK_ABSENT
              : DETAIL_READY,
          logs,
        ),
      };
    }

    if (snapshot.healthOk && !snapshot.readyOk) {
      // The process answers; the database or schema does not. While the task is
      // Running this is the bounded startup window, otherwise a real defect.
      return {
        ...base,
        state: taskRunning ? "starting" : "degraded",
        database: snapshot.readyReachable ? "degraded" : "unknown",
        detail: withLogs(
          taskRunning ? DETAIL_STARTING : DETAIL_DEGRADED_READY,
          logs,
        ),
      };
    }

    if (snapshot.answered) {
      // Something answers on the loopback origin but it is not a healthy PM
      // service. While the task runs that is a startup window; with an idle task
      // the service is simply stopped and a foreign listener holds the port.
      return {
        ...base,
        state: taskRunning ? "starting" : "stopped",
        database: taskRunning ? "unknown" : "stopped",
        detail: withLogs(
          taskRunning ? DETAIL_DEGRADED_PORT : DETAIL_STOPPED_PORT_TAKEN,
          logs,
        ),
      };
    }

    if (taskRunning) {
      // Running task, nothing bound yet: the bounded startup window.
      return {
        ...base,
        state: "starting",
        database: "stopped",
        detail: withLogs(DETAIL_STARTING, logs),
      };
    }

    if (verdict === "orphan") {
      // A live PID holds the lock, yet nothing answers: the lock describes a
      // process that is not serving. Never delete it; report and let a human
      // inspect the log directory.
      return {
        ...base,
        state: "degraded",
        database: "unknown",
        detail: withLogs(DETAIL_DEGRADED_STALE_LOCK, logs),
      };
    }

    return {
      ...base,
      state: "stopped",
      database: "stopped",
      detail: withLogs(
        verdict === "residue" ? DETAIL_STOPPED_STALE_LOCK : DETAIL_STOPPED,
        logs,
      ),
    };
  }

  async function evaluate(
    runner: PowerShellRun | null,
  ): Promise<Evaluated> {
    if (pathsRead.kind === "unresolved") {
      return {
        status: unknownStatus(""),
        paths: null,
        task: null,
        snapshot: null,
        lock: null,
      };
    }
    const paths = pathsRead.paths;
    const config = await readLocalEnv(paths.configFile);
    if (config.kind !== "ok" || !hasRequiredKeys(config.values)) {
      return {
        status: unknownStatus(paths.stateDir),
        paths,
        task: null,
        snapshot: null,
        lock: null,
      };
    }
    const port = readPort(config.values);
    if (port === null) {
      return {
        status: unknownStatus(paths.stateDir),
        paths,
        task: null,
        snapshot: null,
        lock: null,
      };
    }
    const origin = `http://127.0.0.1:${String(port)}`;
    const [snapshot, lock, product] = await Promise.all([
      probeSnapshot(origin),
      readLockFile(paths.lockFile),
      readProductFile(paths.productFile),
    ]);
    const task = runner === null ? null : await readTaskState(runner);
    return {
      status: buildStatus({ paths, port, snapshot, task, lock, product }),
      paths,
      task,
      snapshot,
      lock,
    };
  }

  /**
   * Waits for readiness after a start, re-issuing the fixed start command while
   * the task has not begun running.
   *
   * Only `Start-ScheduledTask` is ever re-issued, and only when the task is idle
   * (never when it already reports Running), so no second instance can appear.
   */
  async function waitForReadyAfterStart(
    deadline: number,
    runner: PowerShellRun,
  ): Promise<Evaluated> {
    let evaluated = await evaluate(runner);
    let lastNudge = now();
    while (evaluated.status.state !== "ready" && now() < deadline) {
      await sleep(POLL_INTERVAL_MS);
      if (
        evaluated.task !== "Running" &&
        now() - lastNudge >= START_NUDGE_INTERVAL_MS
      ) {
        lastNudge = now();
        try {
          await startTask(runner);
        } catch {
          // A failed nudge is not fatal: the bounded loop decides the outcome.
        }
      }
      evaluated = await evaluate(runner);
    }
    return evaluated;
  }

  /** Resolves the fixed deployment context, or fails closed before spawning. */
  async function requireControlContext(): Promise<{
    readonly paths: LocalServicePaths;
    readonly runner: PowerShellRun;
  }> {
    if (pathsRead.kind === "unresolved") {
      throw new LocalServiceError("CONFIG_UNAVAILABLE");
    }
    const paths = pathsRead.paths;
    const config = await readLocalEnv(paths.configFile);
    if (config.kind !== "ok" || !hasRequiredKeys(config.values)) {
      throw new LocalServiceError("CONFIG_UNAVAILABLE");
    }
    return { paths, runner: controlRunner() };
  }

  async function startTask(runner: PowerShellRun): Promise<void> {
    const result = await runner(startTaskArgs());
    if (result.code !== 0) {
      throw new LocalServiceError("TASK_START_FAILED");
    }
  }

  function timeoutStatus(
    evaluated: Evaluated,
    paths: LocalServicePaths,
  ): LocalServiceStatus {
    return {
      ...evaluated.status,
      state: "degraded",
      detail: withLogs(
        evaluated.status.state === "degraded"
          ? evaluated.status.detail
          : DETAIL_TIMEOUT,
        paths.logsDir,
      ),
    };
  }

  async function status(): Promise<LocalServiceStatus> {
    const evaluated = await evaluate(probeRunner());
    return evaluated.status;
  }

  async function start(): Promise<LocalServiceStatus> {
    const before = await evaluate(probeRunner());
    if (before.status.state === "unknown") {
      // Not installed or unusable configuration: never spawn anything.
      throw new LocalServiceError("CONFIG_UNAVAILABLE");
    }
    if (before.status.state === "ready") {
      // Idempotent: an already-managed service is never started twice.
      return before.status;
    }
    if (before.status.state === "degraded") {
      // Port conflict, stale lock or identity mismatch: report, never repair.
      return before.status;
    }
    const { paths, runner } = await requireControlContext();
    if (before.task === "NotInstalled") {
      throw new LocalServiceError("TASK_NOT_INSTALLED");
    }
    if (before.task === null) {
      throw new LocalServiceError("POWERSHELL_MISSING");
    }
    const deadline = now() + readyTimeoutMs;
    if (before.task !== "Running") {
      await startTask(runner);
    }
    const waited = await waitForReadyAfterStart(deadline, runner);
    return waited.status.state === "ready"
      ? waited.status
      : timeoutStatus(waited, paths);
  }

  /**
   * True once the PM service is genuinely down.
   *
   * Deliberately does not require a free port: another application may hold the
   * same port (a wildcard socket on `[::]:<port>` coexists with our loopback
   * bind), and that is not a failed stop. What matters is that the task is idle,
   * no PM server process survives, and the service no longer answers.
   */
  function stoppedSettled(
    evaluated: Evaluated,
    processes: number | null,
  ): boolean {
    if (evaluated.status.state === "unknown") {
      return true;
    }
    const taskIdle = evaluated.task !== null && evaluated.task !== "Running";
    const noProcess = processes === 0;
    const notServing =
      evaluated.status.health === "unavailable" &&
      evaluated.status.ready === "unavailable";
    return taskIdle && noProcess && notServing;
  }

  async function stopAndSettle(): Promise<{
    readonly status: LocalServiceStatus;
    readonly settled: boolean;
    readonly paths: LocalServicePaths;
  }> {
    const { paths, runner } = await requireControlContext();
    const script = await resolveStopScript(paths, runner);
    if (script === null) {
      // Never report success for a stop that could not run.
      throw new LocalServiceError("SCRIPT_MISSING");
    }
    const stopRunner =
      options.runPowerShell ??
      createPowerShellRunner(resolvePowerShellPath(env), STOP_TIMEOUT_MS);
    const result = await stopRunner(scriptArgs(script, "stop"));
    if (result.code !== 0) {
      throw new LocalServiceError("TASK_STOP_FAILED");
    }
    const deadline = now() + STOP_SETTLE_TIMEOUT_MS;
    let evaluated = await evaluate(runner);
    let processes = await countServerProcesses(runner);
    while (!stoppedSettled(evaluated, processes) && now() < deadline) {
      await sleep(POLL_INTERVAL_MS);
      evaluated = await evaluate(runner);
      processes = await countServerProcesses(runner);
    }
    const settled = stoppedSettled(evaluated, processes);
    if (!settled) {
      return {
        status: {
          ...evaluated.status,
          state: "degraded",
          detail: withLogs(DETAIL_DEGRADED_CONTROL, paths.logsDir),
        },
        settled: false,
        paths,
      };
    }
    if (evaluated.status.state === "ready" || evaluated.status.state === "starting") {
      // The task, the process or the listener survived the bounded wait.
      return {
        status: {
          ...evaluated.status,
          state: "degraded",
          detail: withLogs(DETAIL_DEGRADED_CONTROL, paths.logsDir),
        },
        settled: false,
        paths,
      };
    }
    return { status: evaluated.status, settled: true, paths };
  }

  async function stop(): Promise<LocalServiceStatus> {
    const result = await stopAndSettle();
    return result.status;
  }

  async function restart(): Promise<LocalServiceStatus> {
    const stopped = await stopAndSettle();
    if (!stopped.settled) {
      // The bounded stop did not settle: report instead of starting twice.
      return stopped.status;
    }
    const { runner } = await requireControlContext();
    const deadline = now() + readyTimeoutMs;
    await startTask(runner);
    const waited = await waitForReadyAfterStart(deadline, runner);
    return waited.status.state === "ready"
      ? waited.status
      : timeoutStatus(waited, stopped.paths);
  }

  return { status, start, stop, restart };
}
