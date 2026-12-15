/**
 * I179-I183 integration: the solo deployment profile end to end (Solo).
 *
 * The suite drives the real product surface: `pm solo` starts the embedded
 * server, the server bootstraps the solo identity, the CLI writes the
 * profile's own credential file and registers the working directory, and the
 * shared MCP host then calls a project tool with a `sourceDirectory`.
 *
 * project resolution retired the machine-wide `workspaces.json` map: the registration
 * is the `{ version: 1, projectId }` pointer at `<workDir>/.pm/project.json`.
 */
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runSoloAction } from "@pm-platform/cli";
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
  /** The retired machine-wide map; nothing may create it any more. */
  readonly legacyMapFile: string;
  /** Directory the session runs in; `pm solo start` writes its pointer. */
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
    legacyMapFile: join(stateDir, "workspaces.json"),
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

/** Reads the committed pointer and asserts its exact documented shape. */
async function readPointer(
  fixture: SoloFixture,
): Promise<{ version: number; projectId: string }> {
  const text = await readFile(fixture.pointerFile, "utf8");
  const parsed = JSON.parse(text) as Record<string, unknown>;
  // The committed file may carry nothing but these two fields: an `agentId`
  // would let another checkout impersonate an agent it does not own.
  expect(Object.keys(parsed).sort()).toEqual(["projectId", "version"]);
  expect(parsed["version"]).toBe(1);
  expect(typeof parsed["projectId"]).toBe("string");
  return parsed as unknown as { version: number; projectId: string };
}

async function startSolo(fixture: SoloFixture): Promise<{
  readonly url: string;
  readonly projectId: string;
  readonly credentialReused: boolean;
}> {
  const outcome = await runSoloAction("start", {
    env: fixture.env,
    cwd: fixture.workDir,
    openBrowser: () => undefined,
  });
  expect(outcome.exitCode, outcome.result.message).toBe(0);
  expect(outcome.result.url).not.toBeNull();
  expect(outcome.result.projectId).not.toBeNull();
  return {
    url: outcome.result.url ?? "",
    projectId: outcome.result.projectId ?? "",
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

interface HostCall {
  readonly id: number;
  readonly result?: unknown;
  readonly error?: { readonly code?: string; readonly message?: string };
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
    // The host reports a leftover machine-wide map as a deprecation notice, so
    // the run must not observe the machine it is running on: the fixture's
    // state directory is its home.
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
  it("starts, serves the Console session and writes its own host state", async () => {
    const fixture = await makeFixture();
    const started = await startSolo(fixture);

    const health = await fetch(`${started.url}/healthz`);
    expect(health.status).toBe(200);
    expect((await health.json()) as { profile: string }).toMatchObject({
      profile: "solo",
    });

    // The Console document issues the HttpOnly session cookie; the read-only
    // session endpoint then reports that session unchanged.
    const page = await fetch(started.url);
    const cookie = page.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("pm_console_session=");
    const session = await fetch(`${started.url}/v1/console-session`, {
      headers: { cookie: cookie.split(";")[0] ?? "" },
    });
    expect(session.status).toBe(200);
    const body = (await session.json()) as {
      session: { kind: string };
      projects: readonly { id: string }[];
    };
    expect(body.session.kind).toBe("console-session");
    expect(body.projects[0]?.id).toBe(started.projectId);

    // The credential file belongs to the solo profile and never leaks the
    // secret into the profile id or the server url.
    const credentialText = await readFile(
      join(fixture.stateDir, "credentials.json"),
      "utf8",
    );
    const credential = JSON.parse(credentialText) as {
      activeProfileId: string;
      profiles: readonly {
        id: string;
        serverUrl: string;
        credential: string;
        agentId: string;
        projects: readonly { id: string }[];
        activeProjectId: string;
      }[];
    };
    expect(credential.activeProfileId).toBe("solo");
    expect(credential.profiles).toHaveLength(1);
    expect(credential.profiles[0]?.credential.startsWith("uat-")).toBe(true);
    expect(credential.profiles[0]?.projects[0]?.id).toBe(started.projectId);
    expect(credential.profiles[0]?.activeProjectId).toBe(started.projectId);

    // The registration is the repository pointer in the call directory; the
    // retired machine-wide map is not written at all.
    const pointer = await readPointer(fixture);
    expect(pointer.version).toBe(1);
    expect(pointer.projectId).toBe(started.projectId);
    expect(await exists(fixture.legacyMapFile)).toBe(false);

    await stopSolo(fixture);
  });

  it("ignores a stray PM_WORKSPACE_FILE and still writes the pointer", async () => {
    const fixture = await makeFixture();
    // A team-profile map variable inherited from an older shell must not
    // decide where the solo registration goes (project resolution).
    fixture.env["PM_WORKSPACE_FILE"] = fixture.legacyMapFile;
    const started = await startSolo(fixture);

    const pointer = await readPointer(fixture);
    expect(pointer.projectId).toBe(started.projectId);
    expect(await exists(fixture.legacyMapFile)).toBe(false);

    // The host resolves the very same directory through the pointer alone.
    const answer = await callHostTool(fixture, "pm_get_project", {
      sourceDirectory: fixture.workDir,
    });
    expect(answer.error).toBeUndefined();
    expect(JSON.stringify(answer.result)).toContain(started.projectId);

    await stopSolo(fixture);
  });

  it("keeps the default project stable across a restart and reuses the credential", async () => {
    const fixture = await makeFixture();
    const first = await startSolo(fixture);
    await stopSolo(fixture);
    const second = await startSolo(fixture);
    expect(second.projectId).toBe(first.projectId);
    expect(second.credentialReused).toBe(true);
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

  it("answers a host tool call that carries a registered source directory", async () => {
    const fixture = await makeFixture();
    const started = await startSolo(fixture);
    const answer = await callHostTool(fixture, "pm_get_project", {
      sourceDirectory: fixture.workDir,
    });
    expect(answer.error).toBeUndefined();
    const text = JSON.stringify(answer.result);
    expect(text).toContain(started.projectId);
    await stopSolo(fixture);
  });

  it("fails closed with PROJECT_NOT_RESOLVED for an unregistered directory", async () => {
    const fixture = await makeFixture();
    await startSolo(fixture);
    const answer = await callHostTool(fixture, "pm_get_project", {
      sourceDirectory: join(fixture.stateDir, "not-registered"),
    });
    expect(JSON.stringify(answer.error)).toContain("PROJECT_NOT_RESOLVED");
    await stopSolo(fixture);
  });
});
