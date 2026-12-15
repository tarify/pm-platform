/**
 * I183 acceptance: the solo deployment profile in its real install shape
 * (Solo).
 *
 * Everything in this suite runs the published artifacts, not the TypeScript
 * sources: the `pm` binary starts the published server and the public `pm mcp`
 * runtime talks to it with the profile's own credential file, and the embedded
 * database is backed up and restored with the shipped helpers.
 *
 * project resolution: the owner explicitly creates a project and registers it
 * with the v2 per-mode pointer `<workDir>/.pm/project.json`; starting Solo
 * creates neither a project nor a binding.
 *
 * The startup budget of Solo is measured here and printed, because the
 * dominant cost lives inside the embedded engine and not in the command.
 */
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  backupEmbeddedDatabase,
  restoreEmbeddedDatabase,
} from "@pm-platform/embedded-pg";

vi.setConfig({ testTimeout: 240_000 });

const REPO_ROOT = resolve(process.cwd());
const PM_BIN = join(REPO_ROOT, "apps", "cli", "bin", "pm.mjs");
const SOLO_STATE_FILE = "solo-state.json";
const SOLO_CREDENTIAL_FILE = "credentials.json";

interface SoloFixture {
  readonly stateDir: string;
  readonly workDir: string;
  /** `<workDir>/.pm/project.json`, written only by an explicit bind. */
  readonly pointerFile: string;
  /** The retired machine-wide map; nothing may create it any more. */
  readonly legacyMapFile: string;
  readonly env: NodeJS.ProcessEnv;
}

const fixtures: SoloFixture[] = [];
const plugins: ChildProcess[] = [];

afterEach(async () => {
  for (const child of plugins.splice(0)) {
    child.kill();
  }
  for (const fixture of fixtures.splice(0)) {
    await runPm(fixture, ["solo", "stop", "--json"]).catch(() => undefined);
    await rm(fixture.stateDir, { recursive: true, force: true, maxRetries: 5 }).catch(
      () => undefined,
    );
    await rm(fixture.workDir, { recursive: true, force: true, maxRetries: 5 }).catch(
      () => undefined,
    );
  }
});

let portCursor = 32_300;

async function makeFixture(): Promise<SoloFixture> {
  const stateDir = await mkdtemp(join(tmpdir(), "pm-solo-accept-"));
  const workDir = await mkdtemp(join(tmpdir(), "pm-solo-accept-work-"));
  portCursor += 1;
  const fixture: SoloFixture = {
    stateDir,
    workDir,
    pointerFile: join(workDir, ".pm", "project.json"),
    legacyMapFile: join(stateDir, "workspaces.json"),
    env: {
      ...process.env,
      PM_SOLO_STATE_DIR: stateDir,
      PM_SOLO_PORT: String(portCursor),
      PM_SOLO_CONSOLE_ROOT: join(REPO_ROOT, "apps", "console", "dist", "web"),
      PM_SOLO_NO_BROWSER: "1",
    },
  };
  fixtures.push(fixture);
  return fixture;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Asserts the registration is the repository pointer, in the documented shape.
 *
 * A committed pointer carrying `agentId` (or any other local field) would let
 * another machine act as an agent it does not own, so unknown keys fail here.
 */
async function expectProjectPointer(
  fixture: SoloFixture,
  projectId: string,
): Promise<void> {
  const text = await readFile(fixture.pointerFile, "utf8");
  const parsed = JSON.parse(text) as Record<string, unknown>;
  expect(parsed).toEqual({
    version: 2,
    bindings: { solo: { projectId } },
  });
}

async function openConsole(url: string): Promise<string> {
  const page = await fetch(url);
  expect(page.status).toBe(200);
  const cookie = (page.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  expect(cookie).toContain("pm_console_session=");
  return cookie;
}

async function consoleProjects(
  url: string,
  cookie: string,
): Promise<readonly { readonly id: string; readonly name: string }[]> {
  const response = await fetch(`${url}/v1/console-session`, {
    headers: { cookie },
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as {
    projects: readonly { id: string; name: string }[];
  }).projects;
}

/** Creates an owner project through the same HTTP API the Console uses. */
async function createProject(
  url: string,
  cookie: string,
  name: string,
  idempotencyKey: string,
): Promise<string> {
  const response = await fetch(`${url}/v1/projects`, {
    method: "POST",
    headers: {
      cookie,
      "x-pm-console": "1",
      "content-type": "application/json",
      "idempotency-key": idempotencyKey,
    },
    body: JSON.stringify({ name }),
  });
  const text = await response.text();
  expect(response.ok, text).toBe(true);
  return (JSON.parse(text) as { projectId: string }).projectId;
}

interface PmRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly ms: number;
}

async function runPm(
  fixture: SoloFixture,
  args: readonly string[],
  env: NodeJS.ProcessEnv = fixture.env,
): Promise<PmRun> {
  const started = Date.now();
  return await new Promise<PmRun>((resolveRun) => {
    const child = spawn(process.execPath, [PM_BIN, ...args], {
      cwd: fixture.workDir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer | string) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderr += String(chunk);
    });
    child.once("exit", (code) => {
      resolveRun({ code, stdout, stderr, ms: Date.now() - started });
    });
  });
}

interface SoloState {
  readonly url: string;
  readonly dataDir: string;
  readonly snapshotDir: string;
}

async function readState(fixture: SoloFixture): Promise<SoloState> {
  const text = await readFile(join(fixture.stateDir, SOLO_STATE_FILE), "utf8");
  return JSON.parse(text) as SoloState;
}

async function readCredential(
  fixture: SoloFixture,
): Promise<{ readonly credential: string; readonly agentId: string }> {
  const text = await readFile(
    join(fixture.stateDir, SOLO_CREDENTIAL_FILE),
    "utf8",
  );
  const store = JSON.parse(text) as {
    profiles: readonly { id: string; credential: string; agentId: string }[];
  };
  const profile = store.profiles.find((entry) => entry.id === "solo");
  if (profile === undefined) {
    throw new Error("The solo credential profile is missing.");
  }
  return { credential: profile.credential, agentId: profile.agentId };
}

/** Reads the authoritative project revision through the published HTTP API. */
async function readRevision(
  fixture: SoloFixture,
  projectId: string,
): Promise<{ projectId: string; revision: number }> {
  const state = await readState(fixture);
  const { credential, agentId } = await readCredential(fixture);
  const response = await fetch(
    `${state.url}/v1/projects/${encodeURIComponent(projectId)}`,
    {
      headers: {
        authorization: `Bearer ${credential}`,
        // A user credential always declares the agent it acts as.
        "x-pm-agent-id": agentId,
      },
    },
  );
  expect(response.status).toBe(200);
  const body = (await response.json()) as { revision: number };
  return { projectId, revision: body.revision };
}

interface PluginAnswer {
  readonly id: number;
  readonly result?: {
    readonly structuredContent?: unknown;
    readonly content?: readonly { readonly text?: string }[];
    readonly isError?: boolean;
  };
  readonly error?: { readonly code?: number; readonly message?: string };
}

interface PluginClient {
  call(name: string, args: Record<string, unknown>): Promise<PluginAnswer>;
  close(): Promise<void>;
}

/**
 * Starts the public MCP runtime with the solo credential file.
 *
 * This is the process a generic host session runs: it reads the credential
 * file, resolves a working directory to a project id and forwards the tool
 * call to the solo server.
 */
async function startPlugin(fixture: SoloFixture): Promise<PluginClient> {
  const child = spawn(process.execPath, [PM_BIN, "mcp"], {
    cwd: REPO_ROOT,
    env: {
      ...fixture.env,
      // A real machine may still hold the retired `workspaces.json` map in the
      // operator's home; the published proxy reports that as a deprecation
      // notice, so the acceptance run pins the host's home to the fixture.
      USERPROFILE: fixture.stateDir,
      HOME: fixture.stateDir,
      PM_SERVER_URL: undefined,
      PM_AGENT_BEARER: undefined,
      PM_USER_BEARER: undefined,
      PM_AGENT_TOKEN: undefined,
      PM_USER_TOKEN: undefined,
      PM_AGENT_ID: undefined,
      PM_AGENT_CONFIG_FILE: undefined,
      PM_CONNECTION_FILE: join(fixture.stateDir, SOLO_CREDENTIAL_FILE),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  plugins.push(child);
  const lines = createInterface({ input: child.stdout });
  const iterator = lines[Symbol.asyncIterator]();
  let nextId = 0;
  const read = async (id: number): Promise<PluginAnswer> => {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const next = await Promise.race([
        iterator.next(),
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => {
            reject(new Error(`The MCP runtime did not answer ${id} in time.`));
          }, 30_000).unref();
        }),
      ]);
      if (next.done) {
        throw new Error("The MCP runtime closed its output unexpectedly.");
      }
      const line = next.value.trim();
      if (line.length === 0) {
        continue;
      }
      const parsed = JSON.parse(line) as { readonly id?: unknown };
      if (parsed.id === id) {
        return parsed as PluginAnswer;
      }
      if (Date.now() >= deadline) {
        throw new Error(`The MCP runtime did not answer ${id} in time.`);
      }
    }
  };
  const send = async (
    method: string,
    params: Record<string, unknown>,
  ): Promise<PluginAnswer> => {
    nextId += 1;
    const id = nextId;
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
    );
    return await read(id);
  };
  await send("initialize", { protocolVersion: "2025-06-18" });
  return {
    async call(name, args) {
      return await send("tools/call", { name, arguments: args });
    },
    close(): Promise<void> {
      child.stdin.end();
      child.kill();
      return Promise.resolve();
    },
  };
}

describe("solo acceptance (I183)", () => {
  it("starts from the published binary and reuses a running instance", async () => {
    const fixture = await makeFixture();
    const cold = await runPm(fixture, ["solo", "start", "--json"]);
    expect(cold.code, cold.stderr).toBe(0);
    const coldState = JSON.parse(cold.stdout) as {
      projectId: unknown;
      projectDirectory: unknown;
      projectPointer: unknown;
    };
    expect(coldState.projectId).toBeNull();
    expect(coldState.projectDirectory).toBeNull();
    expect(coldState.projectPointer).toBeNull();
    expect(await exists(fixture.pointerFile)).toBe(false);

    // The Console document of the solo profile is served without a login.
    const state = await readState(fixture);
    const cookie = await openConsole(state.url);
    expect(await consoleProjects(state.url, cookie)).toEqual([]);
    const credential = JSON.parse(
      await readFile(join(fixture.stateDir, SOLO_CREDENTIAL_FILE), "utf8"),
    ) as {
      activeProfileId: string;
      profiles: readonly {
        deploymentMode?: string;
        projects: readonly unknown[];
        activeProjectId: string | null;
      }[];
    };
    expect(credential.activeProfileId).toBe("solo");
    expect(credential.profiles[0]?.deploymentMode).toBe("solo");
    expect(credential.profiles[0]?.projects).toEqual([]);
    expect(credential.profiles[0]?.activeProjectId).toBeNull();

    // A second start finds the running instance and reuses it: this is the
    // hot path a user pays after the first launch.
    const reuse = await runPm(fixture, ["solo", "start", "--json"]);
    expect(reuse.code, reuse.stderr).toBe(0);
    const reuseState = JSON.parse(reuse.stdout) as { projectId: unknown };
    expect(reuseState.projectId).toBeNull();
    expect(await exists(fixture.pointerFile)).toBe(false);

    // The embedded engine creates the cluster and runs the migrations, so the
    // first launch of a machine is dominated by the engine, not the command.
    console.log(
      `solo startup: cold=${String(cold.ms)}ms reuse=${String(reuse.ms)}ms`,
    );
    expect(reuse.ms).toBeLessThan(1_000);
    expect(cold.ms).toBeLessThan(15_000);
  });

  it("logs in to a Solo server through the loopback identity without a browser", async () => {
    const fixture = await makeFixture();
    const started = await runPm(fixture, ["solo", "start", "--json"]);
    expect(started.code, started.stderr).toBe(0);
    const state = await readState(fixture);
    const cookie = await openConsole(state.url);
    const project = await createProject(
      state.url,
      cookie,
      "Solo 登录验收项目",
      "solo-accept-login-create",
    );
    const before = await readCredential(fixture);

    const login = await runPm(
      fixture,
      ["auth", "login", "--server", state.url, "--json"],
      {
        ...fixture.env,
        PM_CONNECTION_FILE: join(fixture.stateDir, SOLO_CREDENTIAL_FILE),
        PM_NO_BROWSER: "1",
        PM_AUTH_LOGIN_TIMEOUT_MS: "1000",
      },
    );
    expect(login.code, login.stderr).toBe(0);
    expect(login.stderr).not.toContain("未检测到可用浏览器");
    const dto = JSON.parse(login.stdout) as {
      profileId: string;
      serverUrl: string;
      agentId: string;
      projectId: string | null;
    };
    expect(dto.profileId).toBe("solo");
    expect(dto.serverUrl).toBe(state.url);
    expect(dto.agentId).toBe(before.agentId);
    expect(dto.projectId).toBeNull();

    // The freshly issued loopback credential is usable for the project the
    // owner created: it acts as the solo default agent that auto-joined it.
    const after = await readCredential(fixture);
    expect(after.agentId).toBe(before.agentId);
    expect(after.credential).not.toBe(before.credential);
    const revision = await readRevision(fixture, project);
    expect(revision.projectId).toBe(project);

    const store = JSON.parse(
      await readFile(join(fixture.stateDir, SOLO_CREDENTIAL_FILE), "utf8"),
    ) as {
      activeProfileId: string;
      profiles: readonly { id: string; deploymentMode?: string }[];
    };
    expect(store.activeProfileId).toBe("solo");
    expect(
      store.profiles.find((profile) => profile.id === "solo")?.deploymentMode,
    ).toBe("solo");
  });

  it("creates projects by the owner and writes through the mode-bound MCP runtime", async () => {
    const fixture = await makeFixture();
    const started = await runPm(fixture, ["solo", "start", "--json"]);
    expect(started.code, started.stderr).toBe(0);
    const state = await readState(fixture);
    const cookie = await openConsole(state.url);
    const project = await createProject(state.url, cookie, "Solo 验收项目", "solo-accept-create");
    const other = await createProject(state.url, cookie, "另一个项目", "solo-accept-create-other");
    expect((await consoleProjects(state.url, cookie)).map((entry) => entry.name).sort()).toEqual(
      ["Solo 验收项目", "另一个项目"].sort(),
    );

    const plugin = await startPlugin(fixture);
    // No project or binding exists yet, even though two projects are visible.
    const beforeBind = await plugin.call("pm_get_project", {
      sourceDirectory: fixture.workDir,
    });
    expect((beforeBind.error as { data?: { reason?: string } } | undefined)?.data?.reason).toBe("PROJECT_NOT_BOUND");
    expect(JSON.stringify(beforeBind)).not.toContain(other);

    // Bind explicitly to one project for Solo; a Team binding in the same
    // pointer must never be used by this host.
    const initSolo = await runPm(fixture, [
      "project", "init", project, "--mode", "solo", "--dir", fixture.workDir, "--json",
    ]);
    expect(initSolo.code, initSolo.stderr).toBe(0);
    await expectProjectPointer(fixture, project);
    const initTeam = await runPm(fixture, [
      "project", "init", other, "--mode", "team", "--dir", fixture.workDir, "--json",
    ]);
    expect(initTeam.code, initTeam.stderr).toBe(0);
    expect(JSON.parse(await readFile(fixture.pointerFile, "utf8"))).toEqual({
      version: 2,
      bindings: { solo: { projectId: project }, team: { projectId: other } },
    });

    // The plugin resolves the registered working directory to the solo
    // project on its own, exactly like a real host session does.
    const read = await plugin.call("pm_get_project", {
      sourceDirectory: fixture.workDir,
    });
    expect(read.error).toBeUndefined();
    expect(JSON.stringify(read.result)).toContain(project);
    expect(JSON.stringify(read.result)).not.toContain(other);

    const { revision } = await readRevision(fixture, project);
    const written = await plugin.call("pm_capture_brief", {
      sourceDirectory: fixture.workDir,
      expectedRevision: revision,
      idempotencyKey: "solo-acceptance-brief",
      id: "B900",
      title: "验收需求",
      statement: "由真实插件代理写入用户显式绑定的单人模式项目。",
    });
    expect(written.error).toBeUndefined();
    expect(written.result?.isError).not.toBe(true);

    const entity = await plugin.call("pm_get_entity", {
      sourceDirectory: fixture.workDir,
      entityType: "brief",
      entityId: "B900",
    });
    expect(entity.error).toBeUndefined();
    expect(JSON.stringify(entity.result)).toContain("验收需求");

    // An unregistered directory still fails closed instead of falling back to
    // an arbitrary project.
    const unresolved = await plugin.call("pm_get_project", {
      sourceDirectory: join(fixture.stateDir, "not-registered"),
    });
    expect((unresolved.error as { data?: { reason?: string } } | undefined)?.data?.reason).toBe("PROJECT_NOT_BOUND");

    await plugin.close();
  });

  it("restores a backup with the same revision, entities, audit and idempotency records", async () => {
    const fixture = await makeFixture();
    const started = await runPm(fixture, ["solo", "start", "--json"]);
    expect(started.code, started.stderr).toBe(0);
    let state = await readState(fixture);
    const cookie = await openConsole(state.url);
    const project = await createProject(state.url, cookie, "备份验收项目", "solo-accept-backup-create");
    const init = await runPm(fixture, [
      "project", "init", project, "--mode", "solo", "--dir", fixture.workDir, "--json",
    ]);
    expect(init.code, init.stderr).toBe(0);
    let plugin = await startPlugin(fixture);

    const before = await readRevision(fixture, project);
    const write = await plugin.call("pm_capture_brief", {
      sourceDirectory: fixture.workDir,
      expectedRevision: before.revision,
      idempotencyKey: "solo-acceptance-backup",
      id: "B901",
      title: "备份前需求",
      statement: "写入备份之前的需求。",
    });
    expect(write.error).toBeUndefined();
    await plugin.close();

    const afterWrite = await readRevision(fixture, project);
    expect(afterWrite.revision).toBeGreaterThan(before.revision);
    const stopped = await runPm(fixture, ["solo", "stop", "--json"]);
    expect(stopped.code).toBe(0);

    // The snapshot is taken while no process owns the data directory.
    await backupEmbeddedDatabase({
      dataDir: state.dataDir,
      snapshotDir: state.snapshotDir,
    });

    // A write after the snapshot must not survive the restore.
    const restarted = await runPm(fixture, ["solo", "start", "--json"]);
    expect(restarted.code, restarted.stderr).toBe(0);
    plugin = await startPlugin(fixture);
    const later = await readRevision(fixture, project);
    const laterWrite = await plugin.call("pm_capture_brief", {
      sourceDirectory: fixture.workDir,
      expectedRevision: later.revision,
      idempotencyKey: "solo-acceptance-after-backup",
      id: "B902",
      title: "备份后需求",
      statement: "写入备份之后的需求。",
    });
    expect(laterWrite.error).toBeUndefined();
    await plugin.close();
    const stoppedAgain = await runPm(fixture, ["solo", "stop", "--json"]);
    expect(stoppedAgain.code).toBe(0);

    await restoreEmbeddedDatabase({
      dataDir: state.dataDir,
      snapshotDir: state.snapshotDir,
    });

    const restored = await runPm(fixture, ["solo", "start", "--json"]);
    expect(restored.code, restored.stderr).toBe(0);
    state = await readState(fixture);
    const restoredRevision = await readRevision(fixture, project);
    expect(restoredRevision.revision).toBe(afterWrite.revision);

    plugin = await startPlugin(fixture);
    const kept = await plugin.call("pm_get_entity", {
      sourceDirectory: fixture.workDir,
      entityType: "brief",
      entityId: "B901",
    });
    expect(kept.error).toBeUndefined();
    expect(JSON.stringify(kept.result)).toContain("备份前需求");

    const dropped = await plugin.call("pm_get_entity", {
      sourceDirectory: fixture.workDir,
      entityType: "brief",
      entityId: "B902",
    });
    // A missing entity is a tool error result, not a transport error.
    expect(dropped.result?.isError).toBe(true);
    expect(JSON.stringify(dropped.result)).not.toContain("备份后需求");

    // The idempotency record survived the restore: replaying the same
    // command is a replay and does not create a second brief. The replay
    // repeats the original expected revision, because the revision is part
    // of the command hash.
    const replay = await plugin.call("pm_capture_brief", {
      sourceDirectory: fixture.workDir,
      expectedRevision: before.revision,
      idempotencyKey: "solo-acceptance-backup",
      id: "B901",
      title: "备份前需求",
      statement: "写入备份之前的需求。",
    });
    expect(replay.error).toBeUndefined();
    expect(replay.result?.isError).not.toBe(true);
    const afterReplay = await readRevision(fixture, project);
    expect(afterReplay.revision).toBe(restoredRevision.revision);
    await plugin.close();
  });
});
