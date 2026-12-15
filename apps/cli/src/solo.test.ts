import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  SOLO_ACTIONS,
  SOLO_PROFILE_ID,
  ensureSoloProjectPointer,
  readSoloState,
  resolveSoloPaths,
  resolveServerEntry,
  soloChildEnv,
} from "./solo.js";

const ENV = {
  LOCALAPPDATA: "C:\\Users\\test\\AppData\\Local",
} as NodeJS.ProcessEnv;

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "pm-solo-unit-"));
  roots.push(root);
  return root;
}

describe("pm solo", () => {
  it("exposes the four lifecycle actions", () => {
    expect(SOLO_ACTIONS).toEqual(["start", "status", "stop", "open"]);
  });

  it("keeps every solo path inside the solo home directory", () => {
    const paths = resolveSoloPaths(ENV, "D:\\repo");
    expect(paths.stateDir).toBe(
      "C:\\Users\\test\\AppData\\Local\\PM Solo",
    );
    expect(paths.dataDir.startsWith(paths.stateDir)).toBe(true);
    expect(paths.credentialFile.startsWith(paths.stateDir)).toBe(true);
    expect(paths.stopFile.startsWith(paths.stateDir)).toBe(true);
    expect(paths.port).toBe(3100);
  });

  it("reads an explicit port and rejects an invalid one", () => {
    expect(
      resolveSoloPaths({ ...ENV, PM_SOLO_PORT: "4100" }, "D:\\repo").port,
    ).toBe(4100);
    expect(() =>
      resolveSoloPaths({ ...ENV, PM_SOLO_PORT: "abc" }, "D:\\repo"),
    ).toThrow(/PM_SOLO_PORT/u);
  });

  it("never passes a team profile variable to the solo child", () => {
    const env = {
      ...ENV,
      PM_LOCAL_OWNER_TOKEN: "team-token",
      PM_CONNECTION_FILE: "C:\\team\\credentials.json",
      PM_DATABASE_URL: "postgresql://team",
      PM_WORKSPACE_FILE: "C:\\team\\workspaces.json",
    } as NodeJS.ProcessEnv;
    const child = soloChildEnv(env, resolveSoloPaths(env, "D:\\repo"));
    expect(child["PM_LOCAL_OWNER_TOKEN"]).toBeUndefined();
    expect(child["PM_CONNECTION_FILE"]).toBeUndefined();
    expect(child["PM_DATABASE_URL"]).toBeUndefined();
    expect(child["PM_WORKSPACE_FILE"]).toBeUndefined();
    expect(child["PM_SOLO_STATE_DIR"]).toBe(
      "C:\\Users\\test\\AppData\\Local\\PM Solo",
    );
  });

  it("reads the published state and rejects an unusable file", async () => {
    expect(await readSoloState("C:\\missing\\solo-state.json")).toBeNull();
  });

  it("names a stable profile id", () => {
    expect(SOLO_PROFILE_ID).toBe("solo");
  });

  it("resolves the server entry from the installation layout", () => {
    const entry = resolveServerEntry(ENV, "D:\\repo");
    expect(entry.replace(/\\/gu, "/")).toContain("server/dist/solo-main.js");
  });
});

describe("pm solo project pointer (project resolution)", () => {
  it("writes .pm/project.json in the working directory", async () => {
    const directory = await temporaryRoot();
    const report = await ensureSoloProjectPointer(directory, "prj_solo");
    expect(report.outcome).toBe("written");
    expect(report.projectId).toBe("prj_solo");
    expect(report.filePath).toBe(join(directory, ".pm", "project.json"));
    const text = await readFile(report.filePath, "utf8");
    expect(JSON.parse(text)).toEqual({
      version: 2,
      bindings: { solo: { projectId: "prj_solo" } },
    });
    expect(text).not.toContain("agentId");
  });

  it("reuses an identical pointer and reports it as unchanged", async () => {
    const directory = await temporaryRoot();
    await ensureSoloProjectPointer(directory, "prj_solo");
    const before = await readFile(join(directory, ".pm", "project.json"), "utf8");
    const second = await ensureSoloProjectPointer(directory, "prj_solo");
    expect(second.outcome).toBe("unchanged");
    expect(second.message).toContain("复用");
    expect(await readFile(join(directory, ".pm", "project.json"), "utf8")).toBe(
      before,
    );
  });

  it("reports a conflict for another project and never overwrites it", async () => {
    const directory = await temporaryRoot();
    await mkdir(join(directory, ".pm"), { recursive: true });
    const pointer = join(directory, ".pm", "project.json");
    const original = `${JSON.stringify({ version: 1, projectId: "prj_other" }, null, 2)}\n`;
    await writeFile(pointer, original, "utf8");

    const report = await ensureSoloProjectPointer(directory, "prj_solo");
    expect(report.outcome).toBe("conflict");
    expect(report.projectId).toBe("prj_other");
    expect(report.message).toContain("未覆盖");
    expect(await readFile(pointer, "utf8")).toBe(original);
  });

  it("notes a parent pointer that names another project", async () => {
    const parent = await temporaryRoot();
    await mkdir(join(parent, ".pm"), { recursive: true });
    await writeFile(
      join(parent, ".pm", "project.json"),
      JSON.stringify({ version: 1, projectId: "prj_parent" }),
      "utf8",
    );
    const child = join(parent, "work");
    await mkdir(child, { recursive: true });

    const report = await ensureSoloProjectPointer(child, "prj_solo");
    expect(report.outcome).toBe("written");
    expect(report.conflictingParent).toBe("prj_parent");
  });
});
