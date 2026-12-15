import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createLocalServiceController,
  LOCAL_SERVICE_ERROR_MESSAGES,
  LOCAL_SERVICE_TASK_NAME,
  LocalServiceError,
  parseLocalEnv,
  parseTaskState,
  probeHealth,
  probeReady,
  readProductFile,
  resolveLocalServicePaths,
  resolvePowerShellPath,
  type LocalServiceStatus,
  type PowerShellResult,
  type PowerShellRun,
} from "./index.js";

const SECRET_ENV = [
  "PM_HOST=127.0.0.1",
  "PM_PORT=3123",
  "PM_STATE_DIR=__STATE__",
  "PM_CONSOLE_ROOT=C:\\console",
  "PM_POSTGRES_PORT=5432",
  "PM_POSTGRES_DB=pm_platform",
  "PM_POSTGRES_USER=pm_platform",
  "PM_POSTGRES_PASSWORD=super-secret-password",
  "PM_LOCAL_OWNER_TOKEN=owner-token-value",
  "PM_DATABASE_URL=postgresql://pm_platform:super-secret-password@127.0.0.1:5432/pm_platform",
].join("\n");

const temporaryDirectories: string[] = [];

interface StateDirOptions {
  /** PID written into `server.lock`; defaults to this test process. */
  readonly lockPid?: number;
  /** When false, no lock file is created at all. */
  readonly writeLock?: boolean;
}

async function makeStateDir(options: StateDirOptions = {}): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "pm-local-service-test-"));
  temporaryDirectories.push(directory);
  await writeFile(
    join(directory, "local.env"),
    SECRET_ENV.replace("__STATE__", directory),
    "utf8",
  );
  await mkdir(join(directory, "app", "scripts"), { recursive: true });
  await writeFile(
    join(directory, "app", "scripts", "pm-local.ps1"),
    "# fixed deployment script\n",
    "utf8",
  );
  if (options.writeLock !== false) {
    // A live lock owned by this process is the ordinary managed instance case.
    await writeFile(
      join(directory, "server.lock"),
      JSON.stringify({
        pid: options.lockPid ?? process.pid,
        startedAt: new Date().toISOString(),
      }),
      "utf8",
    );
  }
  return directory;
}

/** Monotonic test clock so bounded waits terminate deterministically. */
function tickingClock(step = 1): () => number {
  let value = 0;
  return () => {
    value += step;
    return value;
  };
}

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

/** Deterministic `fetch` for a running, ready, managed service. */
function healthyFetch(
  metadata: Record<string, unknown> = {
    product: "pm-platform",
    productVersion: "0.11.0",
    sourceCommit: "abc123",
    apiContractVersion: 1,
  },
): typeof fetch {
  return (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.endsWith("/healthz")) {
      return Promise.resolve(
        new Response(JSON.stringify({ status: "ok", ...metadata }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }
    if (url.endsWith("/readyz")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({ status: "ready", schemaVersion: 12, ...metadata }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.reject(new Error("unexpected probe"));
  };
}

/** A `fetch` that refuses every connection, as when the port is closed. */
const closedFetch = (() =>
  Promise.reject(new Error("ECONNREFUSED"))) as typeof fetch;

interface Recorded {
  readonly calls: readonly (readonly string[])[];
}

function runner(
  state: string,
  options: { readonly nodeCount?: number; readonly code?: number } = {},
): PowerShellRun & Recorded {
  const calls: string[][] = [];
  const run = (args: readonly string[]): Promise<PowerShellResult> => {
    calls.push([...args]);
    const command = args.join(" ");
    if (command.includes("Get-ScheduledTask")) {
      return Promise.resolve({ stdout: `${state}\r\n`, code: options.code ?? 0 });
    }
    if (command.includes("Win32_Process")) {
      return Promise.resolve({
        stdout: `${String(options.nodeCount ?? 0)}\r\n`,
        code: 0,
      });
    }
    return Promise.resolve({ stdout: "", code: options.code ?? 0 });
  };
  return Object.assign(run, { calls });
}

function controllerFor(
  stateDir: string,
  overrides: {
    readonly fetchImpl?: typeof fetch;
    readonly runPowerShell?: PowerShellRun;
    readonly now?: () => number;
    readonly sleep?: (ms: number) => Promise<void>;
  } = {},
) {
  return createLocalServiceController({
    env: { PM_STATE_DIR: stateDir },
    fetchImpl: overrides.fetchImpl ?? healthyFetch(),
    timeoutMs: 50,
    readyTimeoutMs: 1,
    ...(overrides.runPowerShell === undefined
      ? {}
      : { runPowerShell: overrides.runPowerShell }),
    ...(overrides.now === undefined ? {} : { now: overrides.now }),
    ...(overrides.sleep === undefined ? {} : { sleep: overrides.sleep }),
  });
}

function expectNoSecret(status: LocalServiceStatus): void {
  const text = JSON.stringify(status);
  expect(text).not.toContain("super-secret-password");
  expect(text).not.toContain("owner-token-value");
  expect(text).not.toContain("postgresql://");
  expect(text).not.toMatch(/uat-|agt-/u);
}

describe("probe transport", () => {
  it("never reuses a pooled connection", async () => {
    // Regression: during startup a different program can hold the port. A
    // kept-alive socket from before the PM service bound would keep reporting
    // that program's answer, because 500ms polling never lets the pool expire.
    const seen: (string | null)[] = [];
    const recordingFetch = ((
      _input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const headers = new Headers(init?.headers);
      seen.push(headers.get("connection"));
      return Promise.resolve(
        new Response(JSON.stringify({ status: "ok" }), { status: 200 }),
      );
    }) as typeof fetch;
    await probeHealth("http://127.0.0.1:3000", recordingFetch, 50);
    await probeReady("http://127.0.0.1:3000", recordingFetch, 50);
    expect(seen).toHaveLength(2);
    expect(seen.every((value) => value === "close")).toBe(true);
  });

  it("treats a foreign answer as reachable but not healthy", async () => {
    const foreign = (() =>
      Promise.resolve(
        new Response("404 Not Found", { status: 404 }),
      )) as typeof fetch;
    const health = await probeHealth("http://127.0.0.1:3000", foreign, 50);
    expect(health.ok).toBe(false);
    expect(health.reachable).toBe(true);
    expect(health.metadata.product).toBeNull();
  });

  it("reports unreachable when nothing answers", async () => {
    const closed = (() =>
      Promise.reject(new Error("ECONNREFUSED"))) as typeof fetch;
    const health = await probeHealth("http://127.0.0.1:3000", closed, 50);
    expect(health.ok).toBe(false);
    expect(health.reachable).toBe(false);
  });
});

describe("local-service configuration reading", () => {
  it("keeps only the allowlisted non-secret keys", () => {
    const values = parseLocalEnv(SECRET_ENV.replace("__STATE__", "C:\\state"));
    expect(Object.keys(values).sort()).toEqual([
      "PM_CONSOLE_ROOT",
      "PM_HOST",
      "PM_PORT",
      "PM_POSTGRES_DB",
      "PM_POSTGRES_PORT",
      "PM_POSTGRES_USER",
      "PM_STATE_DIR",
    ]);
    expect(JSON.stringify(values)).not.toContain("super-secret-password");
    expect(JSON.stringify(values)).not.toContain("owner-token-value");
  });

  it("resolves the fixed script and lock paths under the state directory", () => {
    const resolved = resolveLocalServicePaths({
      PM_STATE_DIR: "C:\\state",
    });
    expect(resolved.kind).toBe("ok");
    if (resolved.kind !== "ok") {
      return;
    }
    expect(resolved.paths.configFile).toBe("C:\\state\\local.env");
    expect(resolved.paths.scriptPath).toBe(
      "C:\\state\\app\\scripts\\pm-local.ps1",
    );
    expect(resolved.paths.productFile).toBe("C:\\state\\app\\product.json");
    expect(resolved.paths.lockFile).toBe("C:\\state\\server.lock");
    expect(resolved.paths.logsDir).toBe("C:\\state\\logs");
  });

  it("falls back to %LOCALAPPDATA%\\PM Platform and honours the script injection", () => {
    const resolved = resolveLocalServicePaths({
      LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local",
      PM_LOCAL_SCRIPT: "C:\\injected\\pm-local.ps1",
    });
    expect(resolved.kind).toBe("ok");
    if (resolved.kind !== "ok") {
      return;
    }
    expect(resolved.paths.stateDir).toBe(
      "C:\\Users\\tester\\AppData\\Local\\PM Platform",
    );
    expect(resolved.paths.scriptPath).toBe("C:\\injected\\pm-local.ps1");
  });

  it("reports unresolved paths when neither state directory source exists", () => {
    expect(resolveLocalServicePaths({}).kind).toBe("unresolved");
  });

  it("never resolves PowerShell through PATH", () => {
    expect(() =>
      resolvePowerShellPath({ SystemRoot: "C:\\Windows\\missing" }),
    ).toThrow(LocalServiceError);
    expect(() => resolvePowerShellPath({})).toThrow(LocalServiceError);
    expect(() =>
      resolvePowerShellPath({ PM_LOCAL_POWERSHELL: "C:\\nope\\pwsh.exe" }),
    ).toThrow(LocalServiceError);
    const real = resolvePowerShellPath({
      SystemRoot: process.env["SystemRoot"] ?? "C:\\Windows",
    });
    expect(real).toMatch(/System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/u);
  });

  it("parses only the known scheduled task states", () => {
    expect(parseTaskState("Running\r\n")).toBe("Running");
    expect(parseTaskState("Ready\n")).toBe("Ready");
    expect(parseTaskState("NotInstalled")).toBe("NotInstalled");
    expect(parseTaskState("SomethingElse")).toBe("Unknown");
    expect(parseTaskState("")).toBe("Unknown");
  });

  it("rejects a product.json that does not carry a release identity", async () => {
    const directory = await makeStateDir();
    const file = join(directory, "app", "product.json");
    await writeFile(file, JSON.stringify({ product: "development" }), "utf8");
    expect((await readProductFile(file)).kind).toBe("invalid");
    await writeFile(
      file,
      JSON.stringify({
        product: "pm-platform",
        productVersion: "0.11.0",
        sourceCommit: "abc123",
        apiContractVersion: 0,
      }),
      "utf8",
    );
    expect((await readProductFile(file)).kind).toBe("invalid");
    await writeFile(
      file,
      JSON.stringify({
        product: "pm-platform",
        productVersion: "0.11.0",
        sourceCommit: "abc123",
        apiContractVersion: 1,
        schemaVersion: 12,
      }),
      "utf8",
    );
    const read = await readProductFile(file);
    expect(read.kind).toBe("ok");
    expect((await readProductFile(join(directory, "absent.json"))).kind).toBe(
      "absent",
    );
  });
});

describe("local-service status state machine", () => {
  it("reports ready with health, ready and database separated", async () => {
    const stateDir = await makeStateDir();
    const status = await controllerFor(stateDir, {
      runPowerShell: runner("Running"),
    }).status();
    expect(status.state).toBe("ready");
    expect(status.origin).toBe("http://127.0.0.1:3123");
    expect(status.health).toBe("ok");
    expect(status.ready).toBe("ready");
    expect(status.database).toBe("ready");
    expect(status.product).toBe("pm-platform");
    expect(status.schemaVersion).toBe(12);
    expect(status.detail).toContain("就绪");
    expectNoSecret(status);
  });

  it("reports unknown when local.env is missing", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pm-local-service-empty-"));
    temporaryDirectories.push(directory);
    const status = await controllerFor(directory, {
      runPowerShell: runner("Running"),
    }).status();
    expect(status.state).toBe("unknown");
    expect(status.health).toBe("unavailable");
    expect(status.detail).toContain("未安装或本机配置不可用");
  });

  it("reports unknown when PM_PORT is missing from an existing local.env", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pm-local-service-noport-"));
    temporaryDirectories.push(directory);
    await writeFile(join(directory, "local.env"), "PM_HOST=127.0.0.1\n", "utf8");
    const status = await controllerFor(directory, {
      runPowerShell: runner("Running"),
    }).status();
    expect(status.state).toBe("unknown");
  });

  it("reports stopped when the task is not running and nothing listens", async () => {
    const stateDir = await makeStateDir({ writeLock: false });
    const status = await controllerFor(stateDir, {
      fetchImpl: closedFetch,
      runPowerShell: runner("Ready"),
    }).status();
    expect(status.state).toBe("stopped");
    expect(status.database).toBe("stopped");
    expect(status.health).toBe("unavailable");
  });

  it("treats a healthy service with an unparseable lock as ready", async () => {
    const stateDir = await makeStateDir();
    await writeFile(join(stateDir, "server.lock"), "", "utf8");
    const status = await controllerFor(stateDir, {
      runPowerShell: runner("Running"),
    }).status();
    expect(status.state).toBe("ready");
    expect(status.detail).toContain("锁文件不可解析但服务健康");
    // The lock file is untouched.
    const { readFile } = await import("node:fs/promises");
    expect(await readFile(join(stateDir, "server.lock"), "utf8")).toBe("");
  });

  it("reports ready with a consistent live lock", async () => {
    const stateDir = await makeStateDir();
    const status = await controllerFor(stateDir, {
      runPowerShell: runner("Running"),
    }).status();
    expect(status.state).toBe("ready");
    expect(status.detail).toContain("本机服务就绪");
  });

  it("reports ready when no lock file exists but the service is healthy", async () => {
    const stateDir = await makeStateDir({ writeLock: false });
    const status = await controllerFor(stateDir, {
      runPowerShell: runner("Running"),
    }).status();
    expect(status.state).toBe("ready");
    expect(status.detail).toContain("未发现单实例锁文件");
  });

  it("reports stopped, not degraded, for the lock a stop leaves behind", async () => {
    // The deployment script kills the server, so its lock release never runs and
    // the file stays on disk with a dead PID. That is the normal post-stop state.
    const stateDir = await makeStateDir({ lockPid: 999_999 });
    const status = await controllerFor(stateDir, {
      fetchImpl: closedFetch,
      runPowerShell: runner("Ready"),
    }).status();
    expect(status.state).toBe("stopped");
    expect(status.detail).toContain("已原样保留");
    // The residue is not deleted by a read-only status call.
    const { readFile } = await import("node:fs/promises");
    expect(await readFile(join(stateDir, "server.lock"), "utf8")).toContain(
      "999999",
    );
  });

  it("reports degraded when a dead lock contradicts a serving service", async () => {
    const stateDir = await makeStateDir({ lockPid: 999_999 });
    const status = await controllerFor(stateDir, {
      runPowerShell: runner("Running"),
    }).status();
    expect(status.state).toBe("degraded");
    expect(status.detail).toContain("陈旧锁");
  });

  it("reports degraded for a live lock whose process is not serving", async () => {
    // This test process holds a valid PID, but nothing answers on the port.
    const stateDir = await makeStateDir();
    const status = await controllerFor(stateDir, {
      fetchImpl: closedFetch,
      runPowerShell: runner("Ready"),
    }).status();
    expect(status.state).toBe("degraded");
    expect(status.detail).toContain("陈旧锁");
  });

  it("reports starting while the task runs but ready is not available", async () => {
    const stateDir = await makeStateDir();
    const fetchImpl = (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/healthz")) {
        return Promise.resolve(
          new Response(JSON.stringify({ status: "ok" }), { status: 200 }),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ status: "unavailable" }), { status: 503 }),
      );
    };
    const status = await controllerFor(stateDir, {
      fetchImpl,
      runPowerShell: runner("Running"),
    }).status();
    expect(status.state).toBe("starting");
    expect(status.health).toBe("ok");
    expect(status.ready).toBe("unavailable");
    expect(status.database).toBe("degraded");
  });

  it("reports degraded when the product identity does not match product.json", async () => {
    const stateDir = await makeStateDir();
    await writeFile(
      join(stateDir, "app", "product.json"),
      JSON.stringify({
        product: "pm-platform",
        productVersion: "0.12.0",
        sourceCommit: "def456",
        apiContractVersion: 1,
      }),
      "utf8",
    );
    const status = await controllerFor(stateDir, {
      runPowerShell: runner("Running"),
    }).status();
    expect(status.state).toBe("degraded");
    expect(status.detail).toContain("产品身份");
  });

  it("accepts a matching product.json identity", async () => {
    const stateDir = await makeStateDir();
    await writeFile(
      join(stateDir, "app", "product.json"),
      JSON.stringify({
        product: "pm-platform",
        productVersion: "0.11.0",
        sourceCommit: "abc123",
        apiContractVersion: 1,
      }),
      "utf8",
    );
    const status = await controllerFor(stateDir, {
      runPowerShell: runner("Running"),
    }).status();
    expect(status.state).toBe("ready");
  });

  it("reports stopped with a port note when an idle task leaves a foreign answer", async () => {
    const stateDir = await makeStateDir({ writeLock: false });
    // Somebody else's HTTP server answers on the configured loopback origin.
    // An idle task means the PM service is stopped; the port is not reclaimed.
    const foreignFetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify({ message: "not the PM service" }), {
          status: 404,
        }),
      )) as typeof fetch;
    const status = await controllerFor(stateDir, {
      fetchImpl: foreignFetch,
      runPowerShell: runner("Ready"),
    }).status();
    expect(status.state).toBe("stopped");
    expect(status.detail).toContain("其他程序在应答");
    expect(status.detail).toContain("不属于 PM 服务");
  });

  it("stays starting when the task runs and a foreign answer holds the port", async () => {
    const stateDir = await makeStateDir({ writeLock: false });
    const foreignFetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify({ message: "not the PM service" }), {
          status: 404,
        }),
      )) as typeof fetch;
    const status = await controllerFor(stateDir, {
      fetchImpl: foreignFetch,
      runPowerShell: runner("Running"),
    }).status();
    expect(status.state).toBe("starting");
    expect(status.detail).toContain("端口被其他进程占用");
  });

  it("reports stopped when nothing answers and the task is idle", async () => {
    const stateDir = await makeStateDir({ writeLock: false });
    const status = await controllerFor(stateDir, {
      fetchImpl: closedFetch,
      runPowerShell: runner("Ready"),
    }).status();
    expect(status.state).toBe("stopped");
    expect(status.detail).toContain("本机服务已停止");
  });
});

describe("local-service lifecycle", () => {
  it("never spawns anything when the configuration is unavailable", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pm-local-service-noconf-"));
    temporaryDirectories.push(directory);
    const recorded = runner("Running");
    const controller = controllerFor(directory, { runPowerShell: recorded });
    await expect(controller.start()).rejects.toMatchObject({
      reason: "CONFIG_UNAVAILABLE",
    });
    await expect(controller.stop()).rejects.toMatchObject({
      reason: "CONFIG_UNAVAILABLE",
    });
    await expect(controller.restart()).rejects.toMatchObject({
      reason: "CONFIG_UNAVAILABLE",
    });
    expect(recorded.calls).toHaveLength(0);
  });

  it("does not start an already-ready service twice", async () => {
    const stateDir = await makeStateDir();
    const recorded = runner("Running");
    const status = await controllerFor(stateDir, {
      runPowerShell: recorded,
    }).start();
    expect(status.state).toBe("ready");
    expect(
      recorded.calls.some((args) => args.join(" ").includes("Start-ScheduledTask")),
    ).toBe(false);
  });

  it("starts only through Start-ScheduledTask and never the deployment script", async () => {
    // A stopped service leaves a dead-PID lock residue behind.
    const stateDir = await makeStateDir({ lockPid: 999_999 });
    const recorded = runner("Ready");
    const controller = controllerFor(stateDir, {
      fetchImpl: closedFetch,
      runPowerShell: recorded,
      now: tickingClock(),
      sleep: () => Promise.resolve(),
    });
    await controller.start();
    const startCalls = recorded.calls.filter((args) =>
      args.join(" ").includes("Start-ScheduledTask"),
    );
    expect(startCalls).toHaveLength(1);
    expect(startCalls[0]?.join(" ")).toContain(
      `Start-ScheduledTask -TaskName '${LOCAL_SERVICE_TASK_NAME}'`,
    );
    for (const args of recorded.calls) {
      const joined = args.join(" ");
      expect(joined).not.toMatch(/pm-local\.ps1\s+start/u);
      expect(joined).not.toMatch(/Start-Process/u);
    }
  });

  it("fails closed when the scheduled task is not installed", async () => {
    const stateDir = await makeStateDir({ writeLock: false });
    const recorded = runner("NotInstalled");
    await expect(
      controllerFor(stateDir, {
        fetchImpl: closedFetch,
        runPowerShell: recorded,
      }).start(),
    ).rejects.toMatchObject({ reason: "TASK_NOT_INSTALLED" });
    expect(
      recorded.calls.some((args) => args.join(" ").includes("Start-ScheduledTask")),
    ).toBe(false);
  });

  it("fails closed when neither the installed nor the registered script exists", async () => {
    const stateDir = await makeStateDir();
    const { rm: remove } = await import("node:fs/promises");
    await remove(join(stateDir, "app", "scripts"), { recursive: true });
    const recorded = runner("Running");
    await expect(
      controllerFor(stateDir, {
        fetchImpl: closedFetch,
        runPowerShell: recorded,
      }).stop(),
    ).rejects.toMatchObject({ reason: "SCRIPT_MISSING" });
    // No stop was attempted without a script.
    expect(recorded.calls.some((args) => args.includes("-File"))).toBe(false);
  });

  it("uses the script path recorded in the scheduled task when AppRoot has none", async () => {
    // A development install: no <AppRoot>/scripts/pm-local.ps1, but the task
    // registration names the fixed deployment entry that the installer chose.
    const stateDir = await makeStateDir({ writeLock: false });
    const { rm: remove } = await import("node:fs/promises");
    await remove(join(stateDir, "app", "scripts"), { recursive: true });
    const registeredScript = join(stateDir, "registered-pm-local.ps1");
    await writeFile(registeredScript, "# registered deployment entry\n", "utf8");
    const calls: string[][] = [];
    const run: PowerShellRun = (args) => {
      const joined = args.join(" ");
      calls.push([...args]);
      if (joined.includes("Get-ScheduledTask") && joined.includes("-File")) {
        return Promise.resolve({ stdout: `${registeredScript}\r\n`, code: 0 });
      }
      if (joined.includes("Get-ScheduledTask")) {
        return Promise.resolve({ stdout: "Ready\r\n", code: 0 });
      }
      if (joined.includes("Win32_Process")) {
        return Promise.resolve({ stdout: "0\r\n", code: 0 });
      }
      return Promise.resolve({ stdout: "", code: 0 });
    };
    const status = await controllerFor(stateDir, {
      fetchImpl: closedFetch,
      runPowerShell: run,
      now: tickingClock(),
      sleep: () => Promise.resolve(),
    }).stop();
    expect(status.state).toBe("stopped");
    const stopCall = calls.find((args) => args.includes("-File"));
    expect(stopCall?.join(" ")).toContain(registeredScript);
    expect(stopCall?.join(" ")).toContain("stop");
    expect(stopCall?.join(" ")).not.toContain("stop-app");
  });

  it("stops through the fixed script stop verb and reports the settled state", async () => {
    // A real stop removes server.lock, so the settled fixture has none.
    const stateDir = await makeStateDir({ writeLock: false });
    const recorded = runner("Ready", { nodeCount: 0 });
    const controller = controllerFor(stateDir, {
      fetchImpl: closedFetch,
      runPowerShell: recorded,
      now: tickingClock(),
      sleep: () => Promise.resolve(),
    });
    const status = await controller.stop();
    expect(status.state).toBe("stopped");
    const stopCalls = recorded.calls.filter((args) =>
      args.join(" ").includes("pm-local.ps1"),
    );
    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0]?.join(" ")).toContain("stop");
    expect(stopCalls[0]?.join(" ")).not.toContain("stop-app");
    expect(stopCalls[0]?.join(" ")).toContain("-NoProfile");
    expect(stopCalls[0]?.join(" ")).toContain("-NonInteractive");
    expect(stopCalls[0]?.join(" ")).toContain("-ExecutionPolicy Bypass");
  });

  it("reports degraded instead of firing a second start when stop does not settle", async () => {
    const stateDir = await makeStateDir();
    // The task keeps reporting Running and a server process stays alive.
    const recorded = runner("Running", { nodeCount: 1 });
    const controller = controllerFor(stateDir, {
      fetchImpl: healthyFetch(),
      runPowerShell: recorded,
      // One tick exhausts the stop settle window, so the test stays fast.
      now: tickingClock(60_000),
      sleep: () => Promise.resolve(),
    });
    const status = await controller.restart();
    expect(status.state).toBe("degraded");
    expect(status.detail).toContain("服务控制未完成");
    expect(
      recorded.calls.some((args) => args.join(" ").includes("Start-ScheduledTask")),
    ).toBe(false);
  });

  it("restarts by stopping first and then starting the fixed task", async () => {
    // The stop phase settles only when the lock is released, as after a stop.
    const stateDir = await makeStateDir({ writeLock: false });
    let taskState = "Running";
    const calls: string[][] = [];
    const run: PowerShellRun = (args) => {
      const joined = args.join(" ");
      calls.push([...args]);
      if (joined.includes("Get-ScheduledTask")) {
        return Promise.resolve({ stdout: `${taskState}\r\n`, code: 0 });
      }
      if (joined.includes("Win32_Process")) {
        return Promise.resolve({ stdout: "0\r\n", code: 0 });
      }
      if (joined.includes("Start-ScheduledTask")) {
        taskState = "Running";
        return Promise.resolve({ stdout: "", code: 0 });
      }
      // The fixed `stop` script: the task goes idle afterwards.
      taskState = "Ready";
      return Promise.resolve({ stdout: "", code: 0 });
    };
    const controller = createLocalServiceController({
      env: { PM_STATE_DIR: stateDir },
      // The server only answers while the task is Running, as in production.
      fetchImpl: (input) => {
        if (taskState !== "Running") {
          return Promise.reject(new Error("ECONNREFUSED"));
        }
        return healthyFetch()(input);
      },
      timeoutMs: 50,
      readyTimeoutMs: 5,
      runPowerShell: run,
      now: tickingClock(),
      sleep: () => Promise.resolve(),
    });
    const status = await controller.restart();
    expect(status.state).toBe("ready");
    const joinedCalls = calls.map((args) => args.join(" "));
    const stopIndex = joinedCalls.findIndex((call) => call.includes("pm-local.ps1"));
    const startIndex = joinedCalls.findIndex((call) =>
      call.includes("Start-ScheduledTask"),
    );
    expect(stopIndex).toBeGreaterThanOrEqual(0);
    expect(startIndex).toBeGreaterThan(stopIndex);
  });

  it("keeps every detail free of secrets in every state", async () => {
    const stateDir = await makeStateDir();
    const statuses = await Promise.all([
      controllerFor(stateDir, { runPowerShell: runner("Running") }).status(),
      controllerFor(stateDir, {
        fetchImpl: closedFetch,
        runPowerShell: runner("Ready"),
      }).status(),
    ]);
    for (const status of statuses) {
      expectNoSecret(status);
      expect(status.detail).not.toMatch(/PASSWORD|TOKEN|DATABASE_URL/u);
    }
    expect(LOCAL_SERVICE_ERROR_MESSAGES.CONFIG_UNAVAILABLE).not.toMatch(
      /[\\/]/u,
    );
  });
});
