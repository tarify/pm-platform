/**
 * Solo deployment profile end to end: owner-only bootstrap, multiple projects,
 * per-mode repository bindings, and the real stdio host.
 *
 * The suite drives the real product surface. `pm solo start` initializes the
 * embedded server and the owner identity but creates no project and no
 * binding; the owner creates projects through the Console API and binds a
 * repository explicitly with the v2 pointer.
 */
import { mkdtemp, readFile, rm, stat, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { execute, runSoloAction } from "@pm-platform/cli";
import { createMcpHostProxy } from "@pm-platform/mcp-host";

vi.setConfig({ testTimeout: 180_000 });

const REPO_ROOT = resolve(process.cwd());
const temporaryDirectories: string[] = [];

const runningFixtures: SoloFixture[] = [];

afterEach(async () => {
  for (const fixture of runningFixtures.splice(0)) {
    await runSoloAction("stop", { env: fixture.env, cwd: fixture.workDir }).catch(
      () => undefined,
    );
  }
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 }).catch(
      () => undefined,
    );
    await rm(`${directory}.lock`, { force: true }).catch(() => undefined);
  }
});

interface SoloFixture {
  readonly stateDir: string;
  readonly workDir: string;
  /** `<workDir>/.pm/project.json`, the only directory→project fact. */
  readonly pointerFile: string;
  readonly env: NodeJS.ProcessEnv;
}

let portCursor = 32_100;

async function makeFixture(): Promise<SoloFixture> {
  const stateDir = await mkdtemp(join(tmpdir(), "pm-solo-integration-"));
  const workDir = await mkdtemp(join(tmpdir(), "pm-solo-work-"));
  temporaryDirectories.push(stateDir);
  temporaryDirectories.push(workDir);
  portCursor += 1;
  const fixture: SoloFixture = {
    stateDir,
    workDir,
    pointerFile: join(workDir, ".pm", "project.json"),
    env: {
      ...process.env,
      PM_SOLO_STATE_DIR: stateDir,
      PM_SOLO_PORT: String(portCursor),
      PM_SOLO_CONSOLE_ROOT: join(REPO_ROOT, "apps", "console", "dist", "web"),
    },
  };
  runningFixtures.push(fixture);
  return fixture;
}

/** True when a path exists; a missing path is the expected outcome here. */
async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function startSolo(fixture: SoloFixture): Promise<{
  readonly url: string;
  readonly credentialReused: boolean;
}> {
  const outcome = await runSoloAction("start", {
    env: fixture.env,
    cwd: fixture.workDir,
    openBrowser: () => undefined,
  });
  expect(outcome.exitCode, outcome.result.message).toBe(0);
  expect(outcome.result.url).not.toBeNull();
  expect(outcome.result.projectId).toBeNull();
  expect(outcome.result.projectPointer).toBeNull();
  return {
    url: outcome.result.url ?? "",
    credentialReused: outcome.result.credentialReused,
  };
}

async function stopSolo(fixture: SoloFixture): Promise<void> {
  const outcome = await runSoloAction("stop", {
    env: fixture.env,
    cwd: fixture.workDir,
  });
  expect(outcome.exitCode).toBe(0);
}

interface SessionBody {
  readonly session: { readonly kind: string };
  readonly projects: readonly { readonly id: string; readonly name: string }[];
}

async function openConsole(url: string): Promise<string> {
  const page = await fetch(url);
  expect(page.status).toBe(200);
  const cookie = (page.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  expect(cookie).toContain("pm_console_session=");
  return cookie;
}

async function readSession(url: string, cookie: string): Promise<SessionBody> {
  const response = await fetch(`${url}/v1/console-session`, {
    headers: { cookie },
  });
  expect(response.status).toBe(200);
  return (await response.json()) as SessionBody;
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
  const body = JSON.parse(text) as { projectId?: unknown };
  expect(typeof body.projectId).toBe("string");
  return body.projectId as string;
}

async function readCredentialProfile(fixture: SoloFixture): Promise<{
  readonly activeProfileId: string;
  readonly id: string;
  readonly deploymentMode?: string;
  readonly projects: readonly unknown[];
  readonly activeProjectId: string | null;
  readonly credential: string;
  readonly agentId: string;
}> {
  const store = JSON.parse(
    await readFile(join(fixture.stateDir, "credentials.json"), "utf8"),
  ) as {
    activeProfileId: string;
    profiles: readonly {
      id: string;
      deploymentMode?: string;
      projects: readonly unknown[];
      activeProjectId: string | null;
      credential: string;
      agentId: string;
    }[];
  };
  expect(store.profiles).toHaveLength(1);
  return { activeProfileId: store.activeProfileId, ...store.profiles[0]! };
}

async function initPointer(
  fixture: SoloFixture,
  projectId: string,
  mode: "solo" | "team",
  extra: readonly string[] = [],
): Promise<void> {
  const result = await execute([
    "project", "init", projectId, "--mode", mode,
    "--dir", fixture.workDir,
    ...extra,
    "--json",
  ]);
  expect(result.exitCode, result.stderr).toBe(0);
}

async function readPointer(
  fixture: SoloFixture,
): Promise<{ version: number; bindings: Record<string, { projectId: string; name?: string }> }> {
  const parsed = JSON.parse(await readFile(fixture.pointerFile, "utf8")) as Record<string, unknown>;
  expect(Object.keys(parsed).sort()).toEqual(["bindings", "version"]);
  expect(parsed["version"]).toBe(2);
  return parsed as unknown as { version: number; bindings: Record<string, { projectId: string; name?: string }> };
}

interface HostCall {
  readonly id: number;
  readonly result?: unknown;
  readonly error?: {
    readonly code?: number;
    readonly message?: string;
    readonly data?: { readonly reason?: string };
  };
}

/** Drives the shared MCP host with the solo credential and mapping files. */
async function callHostTool(
  fixture: SoloFixture,
  toolName: string,
  args: Record<string, unknown>,
): Promise<HostCall> {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines: string[] = [];
  let buffer = "";
  output.on("data", (chunk: Buffer | string) => {
    buffer += String(chunk);
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line.length > 0) {
        lines.push(line);
      }
      index = buffer.indexOf("\n");
    }
  });
  const proxy = createMcpHostProxy({
    input,
    output,
    env: {
      ...fixture.env,
      PM_CONNECTION_FILE: join(fixture.stateDir, "credentials.json"),
    },
    homeDir: fixture.stateDir,
  });
  proxy.start();
  const id = 1;
  input.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    })}\n`,
  );
  const deadline = Date.now() + 30_000;
  for (;;) {
    for (const line of lines) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line) as unknown;
      } catch {
        continue;
      }
      const record = parsed as { readonly id?: unknown };
      if (record.id === id) {
        await proxy.close();
        return parsed as HostCall;
      }
    }
    if (Date.now() >= deadline) {
      await proxy.close();
      throw new Error("The MCP host did not answer in time.");
    }
    await new Promise((resolveDelay) => {
      setTimeout(resolveDelay, 50);
    });
  }
}

describe("solo deployment profile", () => {
  it("starts with only an owner and no default project or binding", async () => {
    const fixture = await makeFixture();
    const started = await startSolo(fixture);

    const health = await fetch(`${started.url}/healthz`);
    expect(health.status).toBe(200);
    expect((await health.json()) as { profile: string }).toMatchObject({ profile: "solo" });

    const cookie = await openConsole(started.url);
    const body = await readSession(started.url, cookie);
    expect(body.session.kind).toBe("console-session");
    expect(body.projects).toEqual([]);

    const profile = await readCredentialProfile(fixture);
    expect(profile.activeProfileId).toBe("solo");
    expect(profile.id).toBe("solo");
    expect(profile.deploymentMode).toBe("solo");
    expect(profile.credential.startsWith("uat-")).toBe(true);
    expect(profile.projects).toEqual([]);
    expect(profile.activeProjectId).toBeNull();

    const state = JSON.parse(
      await readFile(join(fixture.stateDir, "solo-state.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(state).not.toHaveProperty("projectId");
    expect(await exists(fixture.pointerFile)).toBe(false);

    await stopSolo(fixture);
  });

  it("lets the owner create and switch between multiple projects without auto-selecting one", async () => {
    const fixture = await makeFixture();
    const { url } = await startSolo(fixture);
    const cookie = await openConsole(url);
    const first = await createProject(url, cookie, "第一个项目", "solo-create-first");
    const second = await createProject(url, cookie, "第二个项目", "solo-create-second");
    expect(second).not.toBe(first);

    const body = await readSession(url, cookie);
    expect(body.projects.map((project) => project.id).sort()).toEqual([first, second].sort());
    expect(body.projects.map((project) => project.name).sort()).toEqual(["第一个项目", "第二个项目"].sort());

    // Creating projects does not silently choose one, write a repository
    // binding, or revive the profile-level project list as routing state.
    const profile = await readCredentialProfile(fixture);
    expect(profile.projects).toEqual([]);
    expect(profile.activeProjectId).toBeNull();
    expect(await exists(fixture.pointerFile)).toBe(false);
    const unbound = await callHostTool(fixture, "pm_get_project", {
      sourceDirectory: fixture.workDir,
    });
    expect(unbound.error?.data?.reason).toBe("PROJECT_NOT_BOUND");

    await initPointer(fixture, second, "solo", ["--name", "二号"]);
    const bound = await callHostTool(fixture, "pm_get_project", {
      sourceDirectory: fixture.workDir,
    });
    expect(bound.error, JSON.stringify(bound)).toBeUndefined();
    expect(JSON.stringify(bound.result)).toContain(second);
    expect(JSON.stringify(bound.result)).not.toContain(first);

    await stopSolo(fixture);
  });

  it("reuses the solo credential across a restart without creating or selecting a project", async () => {
    const fixture = await makeFixture();
    await startSolo(fixture);
    await stopSolo(fixture);
    const second = await startSolo(fixture);
    expect(second.credentialReused).toBe(true);
    const cookie = await openConsole(second.url);
    expect((await readSession(second.url, cookie)).projects).toEqual([]);
    expect(await exists(fixture.pointerFile)).toBe(false);
    await stopSolo(fixture);
  });

  it("keeps an owner's projects across a restart, still without selecting one", async () => {
    const fixture = await makeFixture();
    const firstStart = await startSolo(fixture);
    const cookie = await openConsole(firstStart.url);
    const created = await createProject(firstStart.url, cookie, "保留项目", "solo-restart-project");
    await stopSolo(fixture);
    const secondStart = await startSolo(fixture);
    expect(secondStart.credentialReused).toBe(true);
    const secondCookie = await openConsole(secondStart.url);
    expect((await readSession(secondStart.url, secondCookie)).projects.map((project) => project.id)).toEqual([created]);
    expect(await exists(fixture.pointerFile)).toBe(false);
    await stopSolo(fixture);
  });

  it("refuses a second instance on the same data directory", async () => {
    const fixture = await makeFixture();
    await startSolo(fixture);
    const child = spawn(
      process.execPath,
      [join(REPO_ROOT, "apps", "server", "dist", "solo-main.js")],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          PM_SOLO_STATE_DIR: fixture.stateDir,
          PM_SOLO_PORT: String(portCursor + 1),
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderr += String(chunk);
    });
    const code = await new Promise<number | null>((resolveExit) => {
      child.once("exit", (exitCode) => {
        resolveExit(exitCode);
      });
    });
    expect(code).not.toBe(0);
    expect(stderr).toContain("数据目录已被另一个 PM 进程占用");
    await stopSolo(fixture);
  });

  it("resolves only the current mode's binding and treats a missing binding as normal empty", async () => {
    const fixture = await makeFixture();
    const { url } = await startSolo(fixture);
    const cookie = await openConsole(url);

    const missingDirectory = await callHostTool(fixture, "pm_get_project", {
      sourceDirectory: join(fixture.stateDir, "not-registered"),
    });
    expect(missingDirectory.error?.data?.reason).toBe("PROJECT_NOT_BOUND");

    const soloProject = await createProject(url, cookie, "Solo 项目", "solo-route-solo");
    const teamProject = await createProject(url, cookie, "Team 形状的项目", "solo-route-team");

    // A team-only binding must not be borrowed by the active solo mode.
    await initPointer(fixture, teamProject, "team");
    const wrongMode = await callHostTool(fixture, "pm_get_project", {
      sourceDirectory: fixture.workDir,
    });
    expect(wrongMode.error?.data?.reason).toBe("PROJECT_NOT_BOUND");
    expect(JSON.stringify(wrongMode)).not.toContain(teamProject);

    // Both bindings can live in the same pointer; solo reads only its own.
    await initPointer(fixture, soloProject, "solo");
    expect(await readPointer(fixture)).toEqual({
      version: 2,
      bindings: {
        solo: { projectId: soloProject },
        team: { projectId: teamProject },
      },
    });
    const answer = await callHostTool(fixture, "pm_get_project", {
      sourceDirectory: fixture.workDir,
    });
    expect(answer.error, JSON.stringify(answer)).toBeUndefined();
    const text = JSON.stringify(answer.result);
    expect(text).toContain(soloProject);
    expect(text).not.toContain(teamProject);

    // A corrupt pointer is an error, not an empty state and not a fallback.
    await mkdir(join(fixture.workDir, ".pm"), { recursive: true });
    await writeFile(fixture.pointerFile, "{ not json", "utf8");
    const broken = await callHostTool(fixture, "pm_get_project", {
      sourceDirectory: fixture.workDir,
    });
    expect(broken.error?.data?.reason).toBe("PROJECT_POINTER_INVALID");

    await stopSolo(fixture);
  });

  it("ignores a stray PM_WORKSPACE_FILE and an inherited team mode variable", async () => {
    const fixture = await makeFixture();
    fixture.env["PM_WORKSPACE_FILE"] = join(fixture.stateDir, "workspaces.json");
    fixture.env["PM_DEPLOYMENT_MODE"] = "team";
    const { url } = await startSolo(fixture);
    const cookie = await openConsole(url);
    const project = await createProject(url, cookie, "隔离项目", "solo-isolated-env");
    const answerBefore = await callHostTool(fixture, "pm_get_project", {
      sourceDirectory: fixture.workDir,
    });
    expect(answerBefore.error?.data?.reason).toBe("PROJECT_NOT_BOUND");
    await initPointer(fixture, project, "solo");
    const answer = await callHostTool(fixture, "pm_get_project", {
      sourceDirectory: fixture.workDir,
    });
    expect(answer.error).toBeUndefined();
    expect(JSON.stringify(answer.result)).toContain(project);
    expect(await exists(join(fixture.stateDir, "workspaces.json"))).toBe(false);
    await stopSolo(fixture);
  });
});
