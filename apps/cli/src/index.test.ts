import { describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLI_EXIT,
  capabilityDto,
  execute,
  usageText,
} from "./index.js";
import {
  exitCodeForOutcome,
  exitCodeForStatus,
  formatServiceStatus,
  isLoopbackServerUrl,
  serviceDto,
} from "./service.js";
import type { LocalServiceController, LocalServiceStatus } from "@pm-platform/local-service";
import { LocalServiceError } from "@pm-platform/local-service";

const READY_STATUS: LocalServiceStatus = {
  state: "ready",
  origin: "http://127.0.0.1:3000",
  stateDir: "C:\\Users\\tester\\AppData\\Local\\PM Platform",
  health: "ok",
  ready: "ready",
  database: "ready",
  product: "pm-platform",
  productVersion: "0.12.0",
  sourceCommit: "fedcba98",
  apiContractVersion: 1,
  schemaVersion: 12,
  detail: "本机服务就绪。日志目录：C:\\Users\\tester\\AppData\\Local\\PM Platform\\logs",
};

const STOPPED_STATUS: LocalServiceStatus = {
  ...READY_STATUS,
  state: "stopped",
  health: "unavailable",
  ready: "unavailable",
  database: "stopped",
  detail: "本机服务已停止；计划任务未运行且端口无监听。",
};

/** A credential file with one active profile at the given origin. */
function credentialFile(serverUrl: string): string {
  return JSON.stringify({
    version: 2,
    activeProfileId: "local",
    profiles: [
      {
        id: "local",
        label: "本机",
        serverUrl,
        credential: "uat-cli-test_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        agentId: "cli-agent",
      },
    ],
  });
}

interface FakeController extends LocalServiceController {
  readonly calls: readonly string[];
}

function fakeController(
  status: LocalServiceStatus,
  override: Partial<LocalServiceController> = {},
): FakeController {
  const calls: string[] = [];
  const record = (name: string) => {
    calls.push(name);
    return Promise.resolve(status);
  };
  return {
    calls,
    status: () => record("status"),
    start: override.start ?? (() => record("start")),
    stop: override.stop ?? (() => record("stop")),
    restart: override.restart ?? (() => record("restart")),
  };
}

/** Test deps: a local profile plus an injected controller. */
function deps(
  controller: LocalServiceController,
  serverUrl = "http://127.0.0.1:3000",
) {
  return {
    service: {
      controller,
      env: { PM_CONNECTION_FILE: "C:\\config\\credentials.json" },
      readFile: () => credentialFile(serverUrl),
    },
  };
}

describe("pm CLI contract", () => {
  it("prints a single capability document for --version --json", async () => {
    const result = await execute(["--version", "--json"]);
    expect(result.exitCode).toBe(CLI_EXIT.ok);
    expect(result.stderr).toBe("");
    const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(parsed["productVersion"]).toBe(capabilityDto().productVersion);
    expect(parsed["apiContractVersion"]).toBe(1);
    expect(JSON.stringify(parsed)).not.toMatch(/uat-|agt-|tenant|projectId/iu);
  });

  it("prints human help for --help and never mixes JSON", async () => {
    const result = await execute(["--help"]);
    expect(result.exitCode).toBe(CLI_EXIT.ok);
    expect(result.stdout).toBe(usageText());
    expect(() => {
      JSON.parse(result.stdout);
    }).toThrow();
  });

  it("documents the service command in usage text", () => {
    expect(usageText()).toContain("pm service status|start|stop|restart");
  });

  it("rejects unknown commands with usage exit code", async () => {
    const result = await execute(["nope"]);
    expect(result.exitCode).toBe(CLI_EXIT.usage);
    expect(result.stderr).toContain("未知命令");
    expect(result.stdout).toBe("");
  });

  it("rejects secrets passed through argv", async () => {
    const result = await execute(["profile", "add", "--credential", "uat-secret"]);
    expect(result.exitCode).toBe(CLI_EXIT.usage);
    expect(result.stderr).toContain("凭据不得通过命令行参数传入");
    expect(result.stderr).not.toContain("uat-secret");
  });

  it("rejects a misplaced --json flag", async () => {
    expect((await execute(["--json", "--version"])).exitCode).toBe(CLI_EXIT.usage);
    expect((await execute(["status", "--json", "extra"])).exitCode).toBe(CLI_EXIT.usage);
  });

  it("maps an invalid local configuration to the config exit code", async () => {
    const result = await execute(["status", "--json"], {
      status: {
        readFile: () => "{not valid json",
      },
    });
    expect(result.exitCode).toBe(CLI_EXIT.config);
    const parsed = JSON.parse(result.stderr) as Record<string, unknown>;
    expect(parsed["error"]).toBeDefined();
  });

  it("reports a failed handshake as a doctor check, not a thrown error", async () => {
    const result = await execute(["doctor", "--json"], {
      status: {
        fetchImplementation: () =>
          Promise.reject(new Error("service down uat-secret")),
      },
    });
    expect(result.exitCode).toBe(CLI_EXIT.ok);
    const parsed = JSON.parse(result.stdout) as {
      ok: boolean;
      checks: readonly { name: string; ok: boolean; detail: string }[];
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.checks.find((check) => check.name === "connection")?.ok).toBe(false);
    expect(result.stdout).not.toContain("uat-secret");
  });

  it("wires pm mcp through the shared proxy without writing to stdout itself", async () => {
    const { Readable, Writable } = await import("node:stream");
    const input = Readable.from([]);
    const chunks: string[] = [];
    const output = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(String(chunk));
        callback();
      },
    });
    let closed = false;
    const result = await execute(["mcp"], {
      mcp: { input, output },
      onMcp(session) {
        void session.close().then(() => {
          closed = true;
        });
      },
    });
    expect(result.exitCode).toBe(CLI_EXIT.ok);
    expect(result.stdout).toBe("");
    expect(chunks).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(closed).toBe(true);
  });
});

describe("pm solo command (project resolution)", () => {
  it("rejects solo arguments other than --dir on start", async () => {
    expect((await execute(["solo", "status", "--dir", "C:\\x"])).exitCode).toBe(
      CLI_EXIT.usage,
    );
    expect((await execute(["solo", "start", "--dir"])).exitCode).toBe(CLI_EXIT.usage);
    expect((await execute(["solo", "start", "--unknown"])).exitCode).toBe(
      CLI_EXIT.usage,
    );
    expect(
      (await execute(["solo", "start", "--dir", "uat-secret"])).exitCode,
    ).toBe(CLI_EXIT.usage);
  });

  it("writes .pm/project.json instead of the retired workspaces.json", async () => {
    const root = await mkdtemp(join(tmpdir(), "pm-cli-solo-"));
    const stateDir = join(root, "state");
    const workDir = join(root, "work");
    await mkdir(stateDir, { recursive: true });
    await mkdir(workDir, { recursive: true });
    const legacyMap = join(stateDir, "workspaces.json");
    const legacyText = JSON.stringify({ version: 1, bindings: [] });
    await writeFile(legacyMap, legacyText, "utf8");
    try {
      // The fake child never listens, so the start command fails after the
      // host setup; the assertion is that the protocol step never wrote to
      // the retired machine-wide map.
      await execute(["solo", "start", "--dir", workDir, "--json"], {
        solo: {
          env: {
            PM_SOLO_STATE_DIR: stateDir,
            PM_SOLO_PORT: "1",
            PM_SOLO_CONSOLE_ROOT: join(root, "console"),
          },
          cwd: root,
          openBrowser: () => undefined,
          fetchImpl: () => Promise.reject(new Error("no service")),
          spawnProcess: () => {
            throw new Error("the solo server must not be spawned in this test");
          },
        },
      });
      expect(await readFile(legacyMap, "utf8")).toBe(legacyText);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("pm service command", () => {
  it("prints one JSON document for status --json with exit 0", async () => {
    const controller = fakeController(READY_STATUS);
    const result = await execute(["service", "status", "--json"], deps(controller));
    expect(result.exitCode).toBe(CLI_EXIT.ok);
    expect(result.stderr).toBe("");
    const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(parsed["state"]).toBe("ready");
    expect(parsed["origin"]).toBe("http://127.0.0.1:3000");
    expect(parsed["health"]).toBe("ok");
    expect(parsed["ready"]).toBe("ready");
    expect(parsed["database"]).toBe("ready");
    expect(parsed["schemaVersion"]).toBe(12);
    expect(controller.calls).toEqual(["status"]);
    // Exactly one document, never a mix of text and JSON.
    expect(result.stdout.trim().split("\n")[0]).toBe("{");
  });

  it("prints one Chinese human document without JSON", async () => {
    const result = await execute(
      ["service", "status"],
      deps(fakeController(READY_STATUS)),
    );
    expect(result.exitCode).toBe(CLI_EXIT.ok);
    expect(result.stdout).toContain("PM 本机服务（status）");
    expect(result.stdout).toContain("状态：就绪");
    expect(result.stdout).toContain("地址：http://127.0.0.1:3000");
    expect(() => {
      JSON.parse(result.stdout);
    }).toThrow();
  });

  it("returns the service exit code for a stopped status check", async () => {
    const result = await execute(
      ["service", "status", "--json"],
      deps(fakeController(STOPPED_STATUS)),
    );
    expect(result.exitCode).toBe(CLI_EXIT.service);
    expect(result.stderr).toBe("");
    const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(parsed["state"]).toBe("stopped");
  });

  it("exits 0 for a successful stop, even though the state is stopped", async () => {
    const result = await execute(
      ["service", "stop", "--json"],
      deps(fakeController(STOPPED_STATUS)),
    );
    expect(result.exitCode).toBe(CLI_EXIT.ok);
    const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(parsed["state"]).toBe("stopped");
  });

  it("exits non-zero when a lifecycle action does not reach its goal", async () => {
    const startFailed = await execute(
      ["service", "start", "--json"],
      deps(fakeController(STOPPED_STATUS)),
    );
    expect(startFailed.exitCode).toBe(CLI_EXIT.service);
    const stopFailed = await execute(
      ["service", "stop", "--json"],
      deps(fakeController(READY_STATUS)),
    );
    expect(stopFailed.exitCode).toBe(CLI_EXIT.service);
  });

  it("returns the config exit code for an unknown service state", async () => {
    const result = await execute(
      ["service", "status", "--json"],
      deps(
        fakeController({
          ...READY_STATUS,
          state: "unknown",
          origin: "",
          product: "development",
          productVersion: null,
          sourceCommit: null,
          apiContractVersion: null,
          schemaVersion: null,
          detail: "未安装或本机配置不可用：缺少 local.env 或 PM_PORT。",
        }),
      ),
    );
    expect(result.exitCode).toBe(CLI_EXIT.config);
  });

  it("dispatches each action to the matching controller method", async () => {
    const goals = {
      start: READY_STATUS,
      stop: STOPPED_STATUS,
      restart: READY_STATUS,
    } as const;
    for (const action of ["start", "stop", "restart"] as const) {
      const controller = fakeController(goals[action]);
      const result = await execute(
        ["service", action, "--json"],
        deps(controller),
      );
      expect(result.exitCode).toBe(CLI_EXIT.ok);
      expect(controller.calls).toEqual([action]);
    }
  });

  it("refuses a remote profile without touching the controller", async () => {
    const controller = fakeController(READY_STATUS);
    const result = await execute(
      ["service", "stop", "--json"],
      deps(controller, "https://pm.example.com"),
    );
    expect(result.exitCode).toBe(CLI_EXIT.config);
    expect(controller.calls).toEqual([]);
    const parsed = JSON.parse(result.stderr) as Record<string, unknown>;
    expect(String(parsed["error"])).toContain("远程服务");
    expect(result.stdout).toBe("");
  });

  it("refuses every action for a remote profile, not just stop", async () => {
    for (const action of ["status", "start", "stop", "restart"] as const) {
      const controller = fakeController(READY_STATUS);
      const result = await execute(
        ["service", action],
        deps(controller, "http://192.168.1.10:3000"),
      );
      expect(result.exitCode).toBe(CLI_EXIT.config);
      expect(controller.calls).toEqual([]);
    }
  });

  it("asks the user to install the service when no profile exists", async () => {
    const controller = fakeController(READY_STATUS);
    const result = await execute(["service", "status", "--json"], {
      service: {
        controller,
        env: { PM_CONNECTION_FILE: "C:\\config\\credentials.json" },
        readFile: () => {
          const error = new Error("missing") as NodeJS.ErrnoException;
          error.code = "ENOENT";
          throw error;
        },
      },
    });
    expect(result.exitCode).toBe(CLI_EXIT.config);
    expect(controller.calls).toEqual([]);
    expect(result.stderr).toContain("先安装或修复本机服务");
  });

  it("maps a facade failure to the documented exit codes", async () => {
    const controller = fakeController(READY_STATUS, {
      stop: () => Promise.reject(new LocalServiceError("SCRIPT_MISSING")),
    });
    const result = await execute(["service", "stop", "--json"], deps(controller));
    expect(result.exitCode).toBe(CLI_EXIT.config);
    const parsed = JSON.parse(result.stderr) as Record<string, unknown>;
    expect(parsed["exitCode"]).toBe(CLI_EXIT.config);
    expect(String(parsed["error"])).toContain("先安装或修复本机服务");
  });

  it("maps a control timeout to the service exit code", async () => {
    const controller = fakeController(READY_STATUS, {
      restart: () => Promise.reject(new LocalServiceError("CONTROL_TIMEOUT")),
    });
    const result = await execute(
      ["service", "restart", "--json"],
      deps(controller),
    );
    expect(result.exitCode).toBe(CLI_EXIT.service);
  });

  it("rejects a missing or unknown action with the usage exit code", async () => {
    for (const argv of [
      ["service"],
      ["service", "bogus"],
      ["service", "status", "extra"],
      ["service", "--json", "status"],
    ]) {
      const controller = fakeController(READY_STATUS);
      const result = await execute(argv, deps(controller));
      expect(result.exitCode).toBe(CLI_EXIT.usage);
      expect(result.stderr).toContain("用法：pm service");
      expect(controller.calls).toEqual([]);
    }
  });

  it("never echoes a credential from the profile file", async () => {
    const result = await execute(
      ["service", "status", "--json"],
      deps(fakeController(READY_STATUS)),
    );
    expect(result.stdout).not.toMatch(/uat-|agt-/u);
    expect(result.stderr).not.toMatch(/uat-|agt-/u);
  });
});

describe("pm service helpers", () => {
  it("classifies loopback origins and rejects everything else", () => {
    expect(isLoopbackServerUrl("http://127.0.0.1:3000")).toBe(true);
    expect(isLoopbackServerUrl("http://localhost:3000")).toBe(true);
    expect(isLoopbackServerUrl("http://[::1]:3000")).toBe(true);
    expect(isLoopbackServerUrl("https://pm.example.com")).toBe(false);
    expect(isLoopbackServerUrl("http://192.168.1.10:3000")).toBe(false);
    expect(isLoopbackServerUrl("not a url")).toBe(false);
    expect(isLoopbackServerUrl("file:///c:/tmp")).toBe(false);
  });

  it("maps every state to a stable exit code", () => {
    expect(exitCodeForStatus(READY_STATUS)).toBe(CLI_EXIT.ok);
    expect(exitCodeForStatus(STOPPED_STATUS)).toBe(CLI_EXIT.service);
    expect(exitCodeForStatus({ ...READY_STATUS, state: "starting" })).toBe(
      CLI_EXIT.service,
    );
    expect(exitCodeForStatus({ ...READY_STATUS, state: "degraded" })).toBe(
      CLI_EXIT.service,
    );
    expect(exitCodeForStatus({ ...READY_STATUS, state: "unknown" })).toBe(
      CLI_EXIT.config,
    );
  });

  it("judges lifecycle actions by whether they reached their goal", () => {
    expect(exitCodeForOutcome("stop", STOPPED_STATUS)).toBe(CLI_EXIT.ok);
    expect(exitCodeForOutcome("start", READY_STATUS)).toBe(CLI_EXIT.ok);
    expect(exitCodeForOutcome("restart", READY_STATUS)).toBe(CLI_EXIT.ok);
    expect(exitCodeForOutcome("stop", READY_STATUS)).toBe(CLI_EXIT.service);
    expect(exitCodeForOutcome("start", STOPPED_STATUS)).toBe(CLI_EXIT.service);
    expect(exitCodeForOutcome("restart", STOPPED_STATUS)).toBe(
      CLI_EXIT.service,
    );
    expect(
      exitCodeForOutcome("stop", { ...READY_STATUS, state: "unknown" }),
    ).toBe(CLI_EXIT.config);
  });

  it("projects only the documented status fields", () => {
    expect(Object.keys(serviceDto(READY_STATUS)).sort()).toEqual([
      "apiContractVersion",
      "database",
      "detail",
      "health",
      "origin",
      "product",
      "productVersion",
      "ready",
      "schemaVersion",
      "sourceCommit",
      "state",
      "stateDir",
    ]);
  });

  it("renders the human document with the action name", () => {
    const text = formatServiceStatus("restart", READY_STATUS);
    expect(text).toContain("PM 本机服务（restart）");
    expect(text.trim().split("\n").length).toBeGreaterThan(5);
  });
});
