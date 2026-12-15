import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CLI_EXIT,
  MCP_CONFIG_ERROR_REASONS,
  McpConfigError,
  execute,
  generateMcpConfig,
  isPmLauncherPath,
  mergeMcpConfig,
  readPmCliPath,
  resolveCliPathFile,
} from "./index.js";

const USER_TOKEN = `uat-cli-project_${"a".repeat(40)}`;

let root = "";
let cliPathFile = "";
let hostConfigFile = "";

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pm-cli-foundation-"));
  cliPathFile = join(root, "pm-cli-path.txt");
  hostConfigFile = join(root, "host-mcp.json");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function configEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { PM_CLI_PATH_FILE: cliPathFile, ...extra };
}

const PM_LAUNCHER = "C:\\Program Files\\PM Platform\\app\\cli\\pm.cmd";

describe("pm project", () => {
  async function repo(): Promise<string> {
    const directory = join(root, "repo");
    await mkdir(directory, { recursive: true });
    return directory;
  }

  function pointerFile(directory: string): string {
    return join(directory, ".pm", "project.json");
  }

  it("writes independent solo and team bindings into the v2 pointer", async () => {
    const directory = await repo();
    const solo = await execute([
      "project", "init", "prj_solo", "--mode", "solo", "--name", "Solo 项目", "--dir", directory, "--json",
    ]);
    expect(solo.exitCode, solo.stderr).toBe(CLI_EXIT.ok);
    expect(await readFile(pointerFile(directory), "utf8")).toBe(
      `${JSON.stringify({ version: 2, bindings: { solo: { projectId: "prj_solo", name: "Solo 项目" } } }, null, 2)}\n`,
    );
    const team = await execute([
      "project", "init", "prj_team", "--mode", "team", "--dir", directory, "--json",
    ]);
    expect(team.exitCode, team.stderr).toBe(CLI_EXIT.ok);
    expect(JSON.parse(await readFile(pointerFile(directory), "utf8"))).toEqual({
      version: 2,
      bindings: {
        solo: { projectId: "prj_solo", name: "Solo 项目" },
        team: { projectId: "prj_team" },
      },
    });
  });

  it("resolves only the requested mode and reports no binding as a normal empty state", async () => {
    const directory = await repo();
    const empty = await execute(["project", "resolve", "--mode", "solo", "--dir", directory, "--json"]);
    expect(empty.exitCode, empty.stderr).toBe(CLI_EXIT.ok);
    expect(JSON.parse(empty.stdout)).toMatchObject({ mode: "solo", projectId: null, resolved: null });
    await execute(["project", "init", "prj_team", "--mode", "team", "--dir", directory, "--json"]);
    const solo = await execute(["project", "resolve", "--mode", "solo", "--dir", directory, "--json"]);
    expect(JSON.parse(solo.stdout)).toMatchObject({ mode: "solo", projectId: null, resolved: null });
    // The omitted mode keeps the historical team default.
    const team = await execute(["project", "resolve", "--dir", directory, "--json"]);
    expect(JSON.parse(team.stdout)).toMatchObject({ mode: "team", projectId: "prj_team", resolved: "prj_team" });
  });

  it("clears only the requested mode and keeps the other binding", async () => {
    const directory = await repo();
    await execute(["project", "init", "prj_solo", "--mode", "solo", "--dir", directory, "--json"]);
    await execute(["project", "init", "prj_team", "--mode", "team", "--dir", directory, "--json"]);
    const cleared = await execute(["project", "clear", "--mode", "solo", "--dir", directory, "--json"]);
    expect(cleared.exitCode, cleared.stderr).toBe(CLI_EXIT.ok);
    expect(JSON.parse(cleared.stdout)).toMatchObject({ action: "clear", mode: "solo", changed: true });
    expect(JSON.parse(await readFile(pointerFile(directory), "utf8"))).toEqual({
      version: 2,
      bindings: { team: { projectId: "prj_team" } },
    });
    const again = await execute(["project", "clear", "--mode", "solo", "--dir", directory, "--json"]);
    expect(JSON.parse(again.stdout)).toMatchObject({ mode: "solo", changed: false });
    const last = await execute(["project", "clear", "--mode", "team", "--dir", directory, "--json"]);
    expect(JSON.parse(last.stdout)).toMatchObject({ mode: "team", changed: true });
    await expect(stat(pointerFile(directory))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects the removed profile binding commands, secret-bearing arguments and malformed invocations", async () => {
    const directory = await repo();
    for (const argv of [
      ["project"],
      ["project", "bogus"],
      ["project", "list"],
      ["project", "use", "prj_one"],
      ["project", "add", "prj_one", "名称"],
      ["project", "remove", "prj_one"],
      ["project", "init"],
      ["project", "init", "prj_one", "--mode", "other"],
      ["project", "--json", "init", "prj_one"],
    ]) {
      const result = await execute(argv);
      expect(result.exitCode).toBe(CLI_EXIT.usage);
      expect(result.stderr).toContain("用法：pm project");
    }
    const secret = await execute(["project", "init", USER_TOKEN, "--dir", directory]);
    expect(secret.exitCode).toBe(CLI_EXIT.usage);
    expect(secret.stderr).not.toContain(USER_TOKEN);
    const invalid = await execute(["project", "init", "bad project id", "--dir", directory, "--json"]);
    expect(invalid.exitCode).toBe(CLI_EXIT.usage);
    expect(invalid.stderr).not.toContain(USER_TOKEN);
  });
});

describe("pm mcp-config", () => {
  it("resolves the installer state directory and the explicit override", () => {
    expect(
      resolveCliPathFile({
        LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local",
      }),
    ).toBe(join("C:\\Users\\tester\\AppData\\Local", "PM Platform", "pm-cli-path.txt"));
    expect(
      resolveCliPathFile({ PM_STATE_DIR: "D:\\state" }),
    ).toBe(join("D:\\state", "pm-cli-path.txt"));
    expect(
      resolveCliPathFile({ PM_CLI_PATH_FILE: cliPathFile, PM_STATE_DIR: "D:\\state" }),
    ).toBe(cliPathFile);
    expect(resolveCliPathFile({})).toBeNull();
  });

  it("accepts only an absolute pm launcher path", () => {
    expect(isPmLauncherPath(PM_LAUNCHER)).toBe(true);
    expect(isPmLauncherPath("C:\\app\\cli\\pm")).toBe(true);
    expect(isPmLauncherPath("pm.cmd")).toBe(false);
    expect(isPmLauncherPath("C:\\app\\cli\\node.exe")).toBe(false);
    expect(isPmLauncherPath("  C:\\app\\cli\\pm.cmd")).toBe(false);
    expect(isPmLauncherPath(42)).toBe(false);
  });

  it("reads pm-cli-path.txt and generates the pm-platform entry", async () => {
    await writeFile(cliPathFile, PM_LAUNCHER, "utf8");

    const result = await execute(["mcp-config", "--json"], {
      mcpConfig: { env: configEnv() },
    });

    expect(result.exitCode).toBe(CLI_EXIT.ok);
    expect(result.stderr).toBe("");
    const document = JSON.parse(result.stdout) as {
      cliPath: string;
      written: string | null;
      config: { mcpServers: Record<string, { command: string; args: string[] }> };
    };
    expect(document.cliPath).toBe(PM_LAUNCHER);
    expect(document.written).toBeNull();
    expect(document.config.mcpServers["pm-platform"]).toEqual({
      command: PM_LAUNCHER,
      args: ["mcp"],
    });
    // The generated entry carries no credential and no environment injection.
    expect(JSON.stringify(document)).not.toMatch(/uat-|agt-|Bearer|token|secret/iu);
  });

  it("merges into a host config and keeps everything else", async () => {
    await writeFile(cliPathFile, PM_LAUNCHER, "utf8");
    await writeFile(
      hostConfigFile,
      JSON.stringify({
        theme: "dark",
        mcpServers: { other: { command: "other.cmd", args: [] } },
      }),
      "utf8",
    );

    const result = await execute(["mcp-config", "--write", hostConfigFile, "--json"], {
      mcpConfig: { env: configEnv() },
    });

    expect(result.exitCode).toBe(CLI_EXIT.ok);
    const merged = JSON.parse(await readFile(hostConfigFile, "utf8")) as {
      theme: string;
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    expect(merged.theme).toBe("dark");
    expect(merged.mcpServers["other"]).toEqual({ command: "other.cmd", args: [] });
    expect(merged.mcpServers["pm-platform"]).toEqual({
      command: PM_LAUNCHER,
      args: ["mcp"],
    });
    // No bookkeeping key is injected into a host-owned file.
    expect(Object.keys(merged).sort()).toEqual(["mcpServers", "theme"]);
    expect(JSON.stringify(merged)).not.toMatch(/uat-|agt-|Bearer|token|secret/iu);
  });

  it("creates a missing host config file", async () => {
    await writeFile(cliPathFile, PM_LAUNCHER, "utf8");

    const result = await execute(["mcp-config", "--write", hostConfigFile], {
      mcpConfig: { env: configEnv() },
    });

    expect(result.exitCode).toBe(CLI_EXIT.ok);
    expect(result.stdout).toContain("PM MCP 配置（pm mcp-config）");
    const merged = JSON.parse(await readFile(hostConfigFile, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(Object.keys(merged.mcpServers)).toEqual(["pm-platform"]);
  });

  it("fails with the config exit code when pm-cli-path.txt is missing or invalid", async () => {
    const missing = await execute(["mcp-config", "--json"], {
      mcpConfig: { env: configEnv() },
    });
    expect(missing.exitCode).toBe(CLI_EXIT.config);
    expect(missing.stdout).toBe("");
    expect(JSON.parse(missing.stderr)).toMatchObject({ exitCode: CLI_EXIT.config });

    await writeFile(cliPathFile, "not-a-launcher", "utf8");
    const invalid = await execute(["mcp-config", "--json"], {
      mcpConfig: { env: configEnv() },
    });
    expect(invalid.exitCode).toBe(CLI_EXIT.config);
    expect(invalid.stderr).toContain("pm-cli-path.txt");
  });

  it("refuses to overwrite a host config that is not a JSON object", async () => {
    await writeFile(cliPathFile, PM_LAUNCHER, "utf8");
    const original = "[1, 2, 3]";
    await writeFile(hostConfigFile, original, "utf8");

    const result = await execute(["mcp-config", "--write", hostConfigFile, "--json"], {
      mcpConfig: { env: configEnv() },
    });

    expect(result.exitCode).toBe(CLI_EXIT.config);
    expect(await readFile(hostConfigFile, "utf8")).toBe(original);
  });

  it("rejects malformed invocations", async () => {
    await writeFile(cliPathFile, PM_LAUNCHER, "utf8");
    for (const argv of [
      ["mcp-config", "extra"],
      ["mcp-config", "--write"],
      ["mcp-config", "--json", "--write", hostConfigFile],
    ]) {
      const result = await execute(argv, { mcpConfig: { env: configEnv() } });
      expect(result.exitCode).toBe(CLI_EXIT.usage);
      expect(result.stderr).toContain("用法：pm mcp-config");
    }
  });
});

describe("mcp config generator units", () => {
  it("merges without dropping unknown nested servers", () => {
    const merged = mergeMcpConfig(
      { mcpServers: { other: { command: "x" } }, custom: true },
      { command: PM_LAUNCHER, args: ["mcp"] },
    );
    expect(merged["custom"]).toBe(true);
    expect(merged["mcpServers"]).toEqual({
      other: { command: "x" },
      "pm-platform": { command: PM_LAUNCHER, args: ["mcp"] },
    });
  });

  it("fails closed when mcpServers is not an object", () => {
    expect(() =>
      mergeMcpConfig({ mcpServers: "nope" }, { command: PM_LAUNCHER, args: ["mcp"] }),
    ).toThrow(McpConfigError);
  });

  it("reports a distinct reason for a missing and an invalid path file", () => {
    expect(() => readPmCliPath({ env: configEnv() })).toThrow(McpConfigError);
    try {
      readPmCliPath({ env: configEnv() });
    } catch (error) {
      expect((error as McpConfigError).reason).toBe("CLI_PATH_FILE_MISSING");
      expect(MCP_CONFIG_ERROR_REASONS).toContain((error as McpConfigError).reason);
    }
  });

  it("generates without writing when no write path is given", async () => {
    await writeFile(cliPathFile, PM_LAUNCHER, "utf8");
    const result = await generateMcpConfig({ env: configEnv() });
    expect(result.written).toBeNull();
    expect(result.cliPathFile).toBe(cliPathFile);
  });
});
