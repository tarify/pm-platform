/**
 * The only place this package starts a process (local service).
 *
 * The executable is resolved to an absolute path — never through `PATH`, so an
 * empty `PATH` still works — and the argument vectors are fixed templates. A
 * caller can inject a runner for tests, but it can never supply an executable
 * path, a script body, SQL or arbitrary arguments: `LocalServiceControllerOptions`
 * has no such field.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { LocalServiceError } from "./errors.js";

/** Task name registered by the Windows installer; never caller-supplied. */
export const LOCAL_SERVICE_TASK_NAME = "PM Platform Local Production";

/** Outcome of one bounded PowerShell invocation. */
export interface PowerShellResult {
  readonly stdout: string;
  readonly code: number;
}

/** Injected process seam; the default implementation is below. */
export type PowerShellRun = (
  args: readonly string[],
) => Promise<PowerShellResult>;

const COMMON_ARGS = [
  "-NoProfile",
  "-NonInteractive",
  "-ExecutionPolicy",
  "Bypass",
] as const;

/**
 * Resolves `powershell.exe` to an absolute path without touching `PATH`.
 *
 * `PM_LOCAL_POWERSHELL` is a host/test injection and fails closed when it does
 * not exist; the production fallback is the Windows PowerShell 1.0 directory
 * under `%SystemRoot%`.
 */
export function resolvePowerShellPath(env: NodeJS.ProcessEnv): string {
  const injected = env["PM_LOCAL_POWERSHELL"];
  if (injected !== undefined && injected.trim().length > 0) {
    const candidate = injected.trim();
    if (!existsSync(candidate)) {
      throw new LocalServiceError("POWERSHELL_MISSING");
    }
    return candidate;
  }
  const systemRoot = env["SystemRoot"] ?? env["windir"];
  if (systemRoot === undefined || systemRoot.trim().length === 0) {
    throw new LocalServiceError("POWERSHELL_MISSING");
  }
  const candidate = join(
    systemRoot.trim(),
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  if (!existsSync(candidate)) {
    throw new LocalServiceError("POWERSHELL_MISSING");
  }
  return candidate;
}

/** Runs one fixed argument vector, bounded by `timeoutMs`. */
export function createPowerShellRunner(
  executable: string,
  timeoutMs: number,
): PowerShellRun {
  return (args: readonly string[]) =>
    new Promise<PowerShellResult>((resolveRun, rejectRun) => {
      let settled = false;
      const child = spawn(executable, [...args], {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        child.kill();
        rejectRun(new LocalServiceError("CONTROL_TIMEOUT"));
      }, timeoutMs);
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        stdout += chunk;
      });
      // Diagnostics are drained and discarded: they may quote paths or an
      // upstream body, and none of that belongs in a service DTO.
      child.stderr?.on("data", () => undefined);
      child.on("error", () => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        rejectRun(new LocalServiceError("POWERSHELL_MISSING"));
      });
      child.on("close", (code) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolveRun({ stdout, code: code ?? 1 });
      });
    });
}

/** `Get-ScheduledTask` state query; prints `NotInstalled` when absent. */
export function taskStateArgs(): readonly string[] {
  return [
    ...COMMON_ARGS,
    "-Command",
    `$task = Get-ScheduledTask -TaskName '${LOCAL_SERVICE_TASK_NAME}' -ErrorAction SilentlyContinue; if ($null -eq $task) { 'NotInstalled' } else { $task.State }`,
  ];
}

/** The single allowed production start path: `Start-ScheduledTask`. */
export function startTaskArgs(): readonly string[] {
  return [
    ...COMMON_ARGS,
    "-Command",
    `Start-ScheduledTask -TaskName '${LOCAL_SERVICE_TASK_NAME}'`,
  ];
}

/** Fixed script invocation; the only caller-supplied part is the command. */
export function scriptArgs(
  scriptPath: string,
  command: "stop",
): readonly string[] {
  return [...COMMON_ARGS, "-File", scriptPath, command];
}

/**
 * Reads the script path registered in the scheduled task action.
 *
 * The task registration *is* the installation record (local service): when a
 * development install has no `<AppRoot>/scripts/pm-local.ps1`, the registered
 * action still names the fixed deployment entry the installer chose. Read-only,
 * and the result is only used after it is confirmed to exist as a `.ps1` file.
 */
export function taskScriptArgs(): readonly string[] {
  return [
    ...COMMON_ARGS,
    "-Command",
    `$task = Get-ScheduledTask -TaskName '${LOCAL_SERVICE_TASK_NAME}' -ErrorAction SilentlyContinue; if ($null -eq $task) { '' } else { $a = $task.Actions | Select-Object -First 1; if ($null -eq $a) { '' } else { if ($a.Arguments -match '-File\\s+"([^"]+)"') { $matches[1] } elseif ($a.Arguments -match '-File\\s+(\\S+)') { $matches[1] } else { '' } } }`,
  ];
}

/** Parses the single script path line; anything else is `null`. */
export function parseTaskScriptPath(stdout: string): string | null {
  const line = stdout.trim().split(/\r?\n/u).pop()?.trim() ?? "";
  return line.length > 0 && line.toLowerCase().endsWith(".ps1") ? line : null;
}

/**
 * Counts running PM server Node processes.
 *
 * Read-only: it never stops anything. Matching requires an absolute
 * `local-production-main.js` path, which is what the installed task runs; a
 * relative-path development process is somebody else's and must not be mistaken
 * for the managed service. `--stdio` MCP sessions are excluded.
 */
export function nodeCountArgs(): readonly string[] {
  return [
    ...COMMON_ARGS,
    "-Command",
    `@(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine -match '[A-Za-z]:[\\\\/][^"]*local-production-main\\.js' -and $_.CommandLine -notmatch '--stdio' }).Count`,
  ];
}

/** Scheduled task states this package understands. */
export type TaskState =
  | "Running"
  | "Ready"
  | "Disabled"
  | "Queued"
  | "NotInstalled"
  | "Unknown";

const KNOWN_TASK_STATES: readonly string[] = [
  "Running",
  "Ready",
  "Disabled",
  "Queued",
  "NotInstalled",
];

/** Parses the fixed state line; anything else is `Unknown`, never guessed. */
export function parseTaskState(stdout: string): TaskState {
  const line = stdout.trim().split(/\r?\n/u).pop()?.trim() ?? "";
  if (line === "NotInstalled") {
    return "NotInstalled";
  }
  return KNOWN_TASK_STATES.includes(line) ? (line as TaskState) : "Unknown";
}
