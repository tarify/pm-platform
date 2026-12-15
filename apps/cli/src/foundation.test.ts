import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
const AGENT_TOKEN = `agt-cli-agent_${"b".repeat(40)}`;

let root = "";
let credentialsFile = "";
let cliPathFile = "";
let hostConfigFile = "";

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pm-cli-foundation-"));
  credentialsFile = join(root, "credentials.json");
  cliPathFile = join(root, "pm-cli-path.txt");
  hostConfigFile = join(root, "host-mcp.json");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function profile(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "profile-local",
    label: "本机",
    serverUrl: "http://127.0.0.1:3000",
    credential: USER_TOKEN,
    agentId: "cli-agent",
    agents: [],
    projects: [],
    ...overrides,
  };
}

async function writeStore(
  profiles: readonly Record<string, unknown>[],
  activeProfileId = "profile-local",
): Promise<void> {
  await writeFile(
    credentialsFile,
    JSON.stringify({ version: 2, activeProfileId, profiles }),
    "utf8",
  );
}

function projectEnv(): NodeJS.ProcessEnv {
  return { PM_CONNECTION_FILE: credentialsFile };
}

function configEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { PM_CLI_PATH_FILE: cliPathFile, ...extra };
}

const PM_LAUNCHER = "C:\\Program Files\\PM Platform\\app\\cli\\pm.cmd";

describe("pm project", () => {
  it("lists an empty binding set for a profile with no projects", async () => {
    await writeStore([profile()]);

    const result = await execute(["project", "list", "--json"], {
      project: { env: projectEnv() },
    });

    expect(result.exitCode).toBe(CLI_EXIT.ok);
    expect(result.stderr).toBe("");
    const document = JSON.parse(result.stdout) as {
      profileId: string;
      activeProjectId: string | null;
      projects: readonly unknown[];
    };
    expect(document.profileId).toBe("profile-local");
    expect(document.activeProjectId).toBeNull();
    expect(document.projects).toEqual([]);
  });

  it("binds, selects and removes projects through the shared settings facade", async () => {
    await writeStore([profile()]);

    const added = await execute(
      ["project", "add", "prj_one", "第一个项目", "--json"],
      { project: { env: projectEnv() } },
    );
    expect(added.exitCode).toBe(CLI_EXIT.ok);
    const afterAdd = JSON.parse(added.stdout) as {
      activeProjectId: string | null;
      projects: readonly { id: string; name: string; active: boolean }[];
    };
    expect(afterAdd.projects).toEqual([
      { id: "prj_one", name: "第一个项目", active: true },
    ]);
    // The first bound project becomes the active one, like the runtime CLI.
    expect(afterAdd.activeProjectId).toBe("prj_one");

    const second = await execute(
      ["project", "add", "prj_two", "第二个项目", "--json"],
      { project: { env: projectEnv() } },
    );
    expect(second.exitCode).toBe(CLI_EXIT.ok);
    expect(
      (JSON.parse(second.stdout) as { activeProjectId: string }).activeProjectId,
    ).toBe("prj_one");

    const used = await execute(["project", "use", "prj_two", "--json"], {
      project: { env: projectEnv() },
    });
    expect(used.exitCode).toBe(CLI_EXIT.ok);
    expect(
      (JSON.parse(used.stdout) as { activeProjectId: string }).activeProjectId,
    ).toBe("prj_two");

    const removed = await execute(["project", "remove", "prj_two", "--json"], {
      project: { env: projectEnv() },
    });
    expect(removed.exitCode).toBe(CLI_EXIT.ok);
    const afterRemove = JSON.parse(removed.stdout) as {
      activeProjectId: string | null;
      projects: readonly { id: string }[];
    };
    expect(afterRemove.projects.map((project) => project.id)).toEqual(["prj_one"]);
    expect(afterRemove.activeProjectId).toBe("prj_one");
  });

  it("keeps the credential file compatible with the shared runtime schema", async () => {
    await writeStore([profile()]);

    await execute(["project", "add", "prj_one", "第一个项目", "--json"], {
      project: { env: projectEnv() },
    });

    const written = JSON.parse(
      await readFile(credentialsFile, "utf8"),
    ) as {
      version: number;
      activeProfileId: string;
      profiles: { projects: { id: string; name: string }[]; activeProjectId: string }[];
    };
    expect(written.version).toBe(2);
    expect(written.activeProfileId).toBe("profile-local");
    expect(written.profiles[0]?.projects).toEqual([
      { id: "prj_one", name: "第一个项目" },
    ]);
    expect(written.profiles[0]?.activeProjectId).toBe("prj_one");
  });

  it("rejects an unbound project and an invalid project id with the config exit code", async () => {
    await writeStore([profile()]);

    const unbound = await execute(["project", "use", "prj_missing", "--json"], {
      project: { env: projectEnv() },
    });
    expect(unbound.exitCode).toBe(CLI_EXIT.config);
    expect(unbound.stdout).toBe("");
    expect(unbound.stderr).toContain("尚未绑定");

    const invalid = await execute(
      ["project", "add", "bad project id", "名称", "--json"],
      { project: { env: projectEnv() } },
    );
    expect(invalid.exitCode).toBe(CLI_EXIT.config);
    expect(invalid.stderr).not.toContain(USER_TOKEN);
  });

  it("asks for a credential profile when the file is missing", async () => {
    const result = await execute(["project", "list", "--json"], {
      project: { env: projectEnv() },
    });
    expect(result.exitCode).toBe(CLI_EXIT.config);
    expect(result.stderr).toContain("凭据 profile");
  });

  it("renders a human document without JSON", async () => {
    await writeStore([profile({ projects: [{ id: "prj_one", name: "第一个项目" }], activeProjectId: "prj_one" })]);

    const result = await execute(["project", "list"], {
      project: { env: projectEnv() },
    });

    expect(result.exitCode).toBe(CLI_EXIT.ok);
    expect(result.stdout).toContain("PM 项目绑定（list）");
    expect(result.stdout).toContain("* prj_one");
    expect(() => {
      JSON.parse(result.stdout);
    }).toThrow();
  });

  it("rejects secret-bearing arguments and malformed invocations", async () => {
    await writeStore([profile()]);

    for (const argv of [
      ["project"],
      ["project", "bogus"],
      ["project", "list", "extra"],
      ["project", "add", "prj_one"],
      ["project", "use"],
      ["project", "--json", "list"],
    ]) {
      const result = await execute(argv, { project: { env: projectEnv() } });
      expect(result.exitCode).toBe(CLI_EXIT.usage);
      expect(result.stderr).toContain("用法：pm project");
    }

    const secret = await execute(["project", "add", USER_TOKEN, "名称"], {
      project: { env: projectEnv() },
    });
    expect(secret.exitCode).toBe(CLI_EXIT.usage);
    expect(secret.stderr).not.toContain(USER_TOKEN);

    const agentSecret = await execute(["project", "use", AGENT_TOKEN, "--json"], {
      project: { env: projectEnv() },
    });
    expect(agentSecret.exitCode).toBe(CLI_EXIT.usage);
    expect(agentSecret.stderr).not.toContain(AGENT_TOKEN);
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
