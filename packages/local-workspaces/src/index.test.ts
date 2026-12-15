import { mkdirSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PROJECT_POINTER_INIT_HINT,
  WORKSPACE_ERROR_MESSAGES,
  WorkspaceError,
  deprecatedWorkspaceFileError,
  ensureProjectPointer,
  findDeprecatedWorkspaceFile,
  findGitRoot,
  findProjectPointer,
  isWithin,
  matchBinding,
  parseWorkspaceStore,
  readProjectPointer,
  readProjectPointerState,
  resolveProjectForMode,
  readWorkspaceStore,
  removeBinding,
  resolveProjectForDirectory,
  resolveWorkspaceFilePath,
  samePath,
  serializeWorkspaceStore,
  upsertBinding,
  writeWorkspaceStore,
  type WorkspaceBinding,
} from "./index.js";

let root = "";

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pm-local-workspaces-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function binding(path: string, projectId: string, name = "local"): WorkspaceBinding {
  return { path, projectId, name };
}

describe("resolveWorkspaceFilePath", () => {
  it("uses the environment override when set", () => {
    const path = resolveWorkspaceFilePath(
      { PM_WORKSPACE_FILE: join(root, "custom.json") },
      root,
    );
    expect(path).toBe(join(root, "custom.json"));
  });

  it("ignores a blank override and uses the home directory", () => {
    expect(resolveWorkspaceFilePath({ PM_WORKSPACE_FILE: "   " }, root)).toBe(
      join(root, ".pm-platform", "workspaces.json"),
    );
  });

  it("defaults beside the shared credential file", () => {
    expect(resolveWorkspaceFilePath({}, root)).toBe(
      join(root, ".pm-platform", "workspaces.json"),
    );
  });
});

describe("workspace mapping file (project resolution)", () => {
  it("still reads the pre-rename file for display purposes", async () => {
    const directory = join(root, ".pm-platform");
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, "dsh-workspaces.json"),
      JSON.stringify({ version: 1, bindings: [binding(root, "prj_legacy")] }),
      "utf8",
    );
    const store = await readWorkspaceStore(join(directory, "workspaces.json"));
    expect(store.bindings.map((item) => item.projectId)).toEqual(["prj_legacy"]);
  });

  it("prefers the canonical file when both exist", async () => {
    const directory = join(root, ".pm-platform");
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, "dsh-workspaces.json"),
      JSON.stringify({ version: 1, bindings: [binding(root, "prj_legacy")] }),
      "utf8",
    );
    await writeFile(
      join(directory, "workspaces.json"),
      JSON.stringify({ version: 1, bindings: [binding(root, "prj_current")] }),
      "utf8",
    );
    const store = await readWorkspaceStore(join(directory, "workspaces.json"));
    expect(store.bindings.map((item) => item.projectId)).toEqual(["prj_current"]);
  });

  it("keeps a missing mapping file an empty store", async () => {
    const store = await readWorkspaceStore(join(root, ".pm-platform", "workspaces.json"));
    expect(store.bindings).toEqual([]);
  });
});

describe("deprecated mapping file detection (project resolution)", () => {
  it("returns null when neither file exists", async () => {
    expect(await findDeprecatedWorkspaceFile({}, root)).toBeNull();
  });

  it("reports the canonical file and its binding count", async () => {
    const directory = join(root, ".pm-platform");
    await mkdir(directory, { recursive: true });
    const file = join(directory, "workspaces.json");
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        bindings: [binding(root, "prj_one"), binding(join(root, "b"), "prj_two")],
      }),
      "utf8",
    );
    expect(await findDeprecatedWorkspaceFile({}, root)).toEqual({
      path: file,
      bindings: 2,
    });
  });

  it("falls back to the legacy name and tolerates a corrupt file", async () => {
    const directory = join(root, ".pm-platform");
    await mkdir(directory, { recursive: true });
    const legacy = join(directory, "dsh-workspaces.json");
    await writeFile(legacy, "{broken", "utf8");
    expect(await findDeprecatedWorkspaceFile({}, root)).toEqual({
      path: legacy,
      bindings: null,
    });
  });

  it("honours PM_WORKSPACE_FILE and explains the migration", async () => {
    const custom = join(root, "custom", "workspaces.json");
    await mkdir(join(root, "custom"), { recursive: true });
    await writeFile(custom, JSON.stringify({ version: 1, bindings: [] }), "utf8");
    const found = await findDeprecatedWorkspaceFile(
      { PM_WORKSPACE_FILE: custom },
      root,
    );
    expect(found).toEqual({ path: custom, bindings: 0 });
    const error = deprecatedWorkspaceFileError(found!, root);
    expect(error).toBeInstanceOf(WorkspaceError);
    expect(error.reason).toBe("WORKSPACE_FILE_DEPRECATED");
    expect(error.filePath).toBe(custom);
    expect(error.message).toContain(PROJECT_POINTER_INIT_HINT);
    expect(error.message).toContain(custom);
    expect(error.message).toContain("deprecated");
  });
});

describe("ensureProjectPointer (pm project init)", () => {
  it("writes a version-2 mode binding and reports it as written", async () => {
    const repository = join(root, "repo");
    const result = await ensureProjectPointer(repository, "prj_new", {
      mode: "solo",
      name: "Solo project",
    });
    expect(result.outcome).toBe("written");
    expect(result.projectId).toBe("prj_new");
    const text = await readFile(join(repository, ".pm", "project.json"), "utf8");
    expect(JSON.parse(text)).toEqual({
      version: 2,
      bindings: { solo: { projectId: "prj_new", name: "Solo project" } },
    });
    expect(text).not.toContain("agentId");
    expect(text).not.toContain("configVersion");
  });

  it("reuses an identical pointer without touching the file", async () => {
    const repository = join(root, "repo");
    await ensureProjectPointer(repository, "prj_same", {
      mode: "team",
      name: null,
    });
    const before = await readFile(join(repository, ".pm", "project.json"), "utf8");
    const second = await ensureProjectPointer(repository, "prj_same", {
      mode: "team",
      name: null,
    });
    expect(second.outcome).toBe("unchanged");
    expect(await readFile(join(repository, ".pm", "project.json"), "utf8")).toBe(
      before,
    );
  });

  it("reports a conflict and never overwrites another project", async () => {
    const repository = join(root, "repo");
    await ensureProjectPointer(repository, "prj_first", {
      mode: "team",
      name: null,
    });
    const before = await readFile(join(repository, ".pm", "project.json"), "utf8");
    const second = await ensureProjectPointer(repository, "prj_second", {
      mode: "team",
      name: null,
    });
    expect(second.outcome).toBe("conflict");
    expect(second.projectId).toBe("prj_first");
    expect(await readFile(join(repository, ".pm", "project.json"), "utf8")).toBe(
      before,
    );
  });

  it("rejects a malformed project id", async () => {
    await expect(
      ensureProjectPointer(join(root, "repo"), "prj x", {
        mode: "team",
        name: null,
      }),
    ).rejects.toMatchObject({
      reason: "PROJECT_POINTER_INVALID",
    });
  });
});

describe("parseWorkspaceStore", () => {
  it("accepts an empty store", () => {
    expect(parseWorkspaceStore('{"version":1,"bindings":[]}')).toEqual({
      version: 1,
      bindings: [],
    });
  });

  it("accepts a store without bindings", () => {
    expect(parseWorkspaceStore('{"version":1}')).toEqual({
      version: 1,
      bindings: [],
    });
  });

  it("rejects an unsupported version", () => {
    expect(() => parseWorkspaceStore('{"version":2,"bindings":[]}')).toThrow(
      WorkspaceError,
    );
  });

  it("rejects invalid JSON with the stable invalid-file message", () => {
    try {
      parseWorkspaceStore("{not json");
      throw new Error("expected a WorkspaceError");
    } catch (error) {
      expect(error).toBeInstanceOf(WorkspaceError);
      expect((error as WorkspaceError).reason).toBe("WORKSPACE_FILE_INVALID");
      expect((error as WorkspaceError).message).toBe(
        WORKSPACE_ERROR_MESSAGES.WORKSPACE_FILE_INVALID,
      );
    }
  });

  it("rejects a non-object top level", () => {
    expect(() => parseWorkspaceStore("[]")).toThrow(WorkspaceError);
  });

  it("rejects a non-array bindings field", () => {
    expect(() =>
      parseWorkspaceStore('{"version":1,"bindings":{}}'),
    ).toThrow(WorkspaceError);
  });

  it("rejects an invalid path", () => {
    expect(() =>
      parseWorkspaceStore(
        JSON.stringify({
          version: 1,
          bindings: [{ path: "", projectId: "prj_one", name: "x" }],
        }),
      ),
    ).toThrow(WorkspaceError);
  });

  it("rejects an invalid projectId", () => {
    expect(() =>
      parseWorkspaceStore(
        JSON.stringify({
          version: 1,
          bindings: [{ path: root, projectId: "prj with space", name: "x" }],
        }),
      ),
    ).toThrow(WorkspaceError);
  });

  it("rejects an invalid name", () => {
    expect(() =>
      parseWorkspaceStore(
        JSON.stringify({
          version: 1,
          bindings: [{ path: root, projectId: "prj_one", name: " has space" }],
        }),
      ),
    ).toThrow(WorkspaceError);
  });

  it("rejects two bindings on the same path", () => {
    expect(() =>
      parseWorkspaceStore(
        JSON.stringify({
          version: 1,
          bindings: [
            { path: root, projectId: "prj_one", name: "a" },
            { path: root, projectId: "prj_two", name: "b" },
          ],
        }),
      ),
    ).toThrow(WorkspaceError);
  });

  it("rejects more bindings than the limit", () => {
    const bindings = Array.from({ length: 101 }, (_, index) => ({
      path: join(root, `p${String(index)}`),
      projectId: `prj_${String(index)}`,
      name: `p${String(index)}`,
    }));
    expect(() =>
      parseWorkspaceStore(JSON.stringify({ version: 1, bindings })),
    ).toThrow(WorkspaceError);
  });
});

describe("readWorkspaceStore and writeWorkspaceStore", () => {
  it("treats a missing file as empty", async () => {
    expect(await readWorkspaceStore(join(root, "absent.json"))).toEqual({
      version: 1,
      bindings: [],
    });
  });

  it("treats a corrupt file as invalid (fail closed on read)", async () => {
    const path = join(root, "broken.json");
    await writeFile(path, "{not json", "utf8");
    await expect(readWorkspaceStore(path)).rejects.toBeInstanceOf(WorkspaceError);
  });

  it("round-trips bindings and preserves unknown top-level fields", async () => {
    const path = join(root, "nested", "dsh-workspaces.json");
    await mkdir(join(root, "nested"), { recursive: true });
    await writeFile(
      path,
      JSON.stringify({ version: 1, bindings: [], ownerNote: "keep me" }),
      "utf8",
    );

    await writeWorkspaceStore(path, [binding(root, "prj_one")]);

    const text = await readFile(path, "utf8");
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(parsed["ownerNote"]).toBe("keep me");
    const store = await readWorkspaceStore(path);
    expect(store.bindings).toHaveLength(1);
    expect(store.bindings[0]?.projectId).toBe("prj_one");
    // Atomic write uses a unique temp file, never the legacy PID-named one.
    expect(text.endsWith("\n")).toBe(true);
    expect(text).not.toContain(".tmp");
  });

  it("writes a fresh file when absent and keeps version 1", async () => {
    const path = join(root, "created", "dsh-workspaces.json");
    await writeWorkspaceStore(path, [binding(root, "prj_new")]);
    expect(await readWorkspaceStore(path)).toEqual({
      version: 1,
      bindings: [binding(root, "prj_new")],
    });
  });

  it("fails closed when the existing file is corrupt (never overwrites it)", async () => {
    const path = join(root, "corrupt.json");
    await writeFile(path, "{broken", "utf8");
    await expect(
      writeWorkspaceStore(path, [binding(root, "prj_after")]),
    ).rejects.toMatchObject({ reason: "CONFIG_INVALID" });
    // The original bytes are preserved, not replaced by an empty store.
    expect(await readFile(path, "utf8")).toBe("{broken");
  });

  it("keeps unknown fields on serialize", () => {
    const text = serializeWorkspaceStore(
      { version: 1, bindings: [] },
      { ownerNote: "keep me" },
    );
    expect(JSON.parse(text)).toMatchObject({ ownerNote: "keep me", version: 1 });
  });

  it("upserts and removes by path", () => {
    const first = upsertBinding([], binding(root, "prj_one"));
    const replaced = upsertBinding(first, binding(root, "prj_two", "renamed"));
    expect(replaced).toHaveLength(1);
    expect(replaced[0]?.projectId).toBe("prj_two");
    expect(removeBinding(replaced, root)).toEqual([]);
    expect(samePath(join(root, "a"), join(root, "a", "b"))).toBe(false);
  });
});

describe("path matching", () => {
  it("treats a directory as within itself", () => {
    expect(isWithin(root, root)).toBe(true);
  });

  it("matches descendants but not sibling prefixes", () => {
    const child = join(root, "packages", "app");
    expect(isWithin(child, root)).toBe(true);
    expect(isWithin(`${root}-two`, root)).toBe(false);
  });

  it("prefers the longest matching binding", () => {
    const child = join(root, "packages", "app");
    const bindings = [
      binding(root, "prj_root"),
      binding(join(root, "packages"), "prj_packages"),
      binding(child, "prj_app"),
    ];
    expect(matchBinding(child, bindings)?.projectId).toBe("prj_app");
    expect(matchBinding(join(root, "other"), bindings)?.projectId).toBe("prj_root");
    expect(matchBinding(join(root, "..", "outside"), bindings)).toBeNull();
  });
});

describe("project pointers and git root", () => {
  it("reads a valid pointer, treats a missing file as absent and rejects a damaged one", async () => {
    const repository = join(root, "repo");
    await mkdir(join(repository, ".pm"), { recursive: true });
    const pointer = join(repository, ".pm", "project.json");
    expect(await readProjectPointer(repository)).toBeNull();
    await writeFile(pointer, "{broken", "utf8");
    await expect(readProjectPointer(repository)).rejects.toMatchObject({
      reason: "PROJECT_POINTER_INVALID",
      directory: repository,
      filePath: pointer,
    });
    await writeFile(pointer, JSON.stringify({ projectId: "prj_ok" }), "utf8");
    expect(await readProjectPointer(repository)).toBe("prj_ok");
  });

  it("reports no pointer when absent and finds the nearest one above", async () => {
    expect(await findProjectPointer(root)).toBeNull();
    const repository = join(root, "repo");
    const nested = join(repository, "packages", "app");
    await mkdir(join(repository, ".pm"), { recursive: true });
    await mkdir(nested, { recursive: true });
    await writeFile(
      join(repository, ".pm", "project.json"),
      JSON.stringify({ projectId: "prj_above" }),
      "utf8",
    );
    expect(await findProjectPointer(nested)).toEqual({
      directory: repository,
      projectId: "prj_above",
    });
  });

  it("classifies a missing .pm directory as absent, not unusable", async () => {
    const repository = join(root, "plain");
    await mkdir(repository, { recursive: true });
    expect(await readProjectPointerState(repository)).toEqual({ kind: "absent" });
    expect(await readProjectPointer(repository)).toBeNull();
  });

  it("reports every present-but-unusable pointer shape with a safe problem", async () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["{broken", "不是合法 JSON"],
      ["[]", "顶层必须是 JSON 对象"],
      ['{"version":1}', "缺少 projectId"],
      ['{"projectId":"prj with space"}', "projectId 形态非法（需为字母、数字、下划线或连字符）"],
      ['{"projectId":42}', "projectId 形态非法（需为字母、数字、下划线或连字符）"],
    ];
    for (const [index, [text, problem]] of cases.entries()) {
      const repository = join(root, `repo-case-${String(index)}`);
      await mkdir(join(repository, ".pm"), { recursive: true });
      await writeFile(join(repository, ".pm", "project.json"), text, "utf8");
      expect(await readProjectPointerState(repository)).toMatchObject({
        kind: "unusable",
        problem,
      });
      const failure = await findProjectPointer(repository).catch(
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(WorkspaceError);
      expect((failure as WorkspaceError).reason).toBe("PROJECT_POINTER_INVALID");
      // The message never echoes file contents, only its path and the reason.
      expect((failure as WorkspaceError).message).not.toContain("prj with space");
      expect((failure as WorkspaceError).message).toContain("pm project init");
    }
  });

  it("treats an unreadable pointer as unusable rather than absent", async () => {
    const repository = join(root, "locked");
    await mkdir(join(repository, ".pm", "project.json"), { recursive: true });
    const read = await readProjectPointerState(repository);
    expect(read.kind).toBe("unusable");
    expect(await findProjectPointer(repository).catch((error: unknown) => error)).toMatchObject({
      reason: "PROJECT_POINTER_INVALID",
    });
  });

  it("stops a damaged pointer in a sub-repository instead of using the parent's", async () => {
    const parent = join(root, "parent-repo");
    const child = join(parent, "packages", "child");
    await mkdir(join(parent, ".pm"), { recursive: true });
    await mkdir(join(child, ".pm"), { recursive: true });
    await writeFile(
      join(parent, ".pm", "project.json"),
      JSON.stringify({ version: 1, projectId: "prj_parent" }),
      "utf8",
    );
    await writeFile(join(child, ".pm", "project.json"), "{broken", "utf8");

    const nested = join(child, "src", "deep");
    await mkdir(nested, { recursive: true });
    for (const start of [child, nested]) {
      const failure = await findProjectPointer(start).catch(
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(WorkspaceError);
      expect((failure as WorkspaceError).reason).toBe("PROJECT_POINTER_INVALID");
      expect((failure as WorkspaceError).directory).toBe(child);
      const resolved = await resolveProjectForDirectory(start).catch(
        (error: unknown) => error,
      );
      expect((resolved as WorkspaceError).reason).toBe("PROJECT_POINTER_INVALID");
    }
    // The parent's valid pointer is never used as a fallback.
    expect(await findProjectPointer(parent)).toEqual({
      directory: parent,
      projectId: "prj_parent",
    });
  });

  it("never overwrites a damaged pointer when writing a new one", async () => {
    const repository = join(root, "damaged-repo");
    await mkdir(join(repository, ".pm"), { recursive: true });
    const pointer = join(repository, ".pm", "project.json");
    await writeFile(pointer, "{keep me", "utf8");
    await expect(
      ensureProjectPointer(repository, "prj_new", { mode: "team", name: null }),
    ).rejects.toMatchObject({
      reason: "PROJECT_POINTER_INVALID",
    });
    expect(await readFile(pointer, "utf8")).toBe("{keep me");
  });

  it("finds a git root through nested directories", () => {
    const repository = join(root, "repo");
    const nested = join(repository, "src", "deep");
    expect(findGitRoot(nested)).toBeNull();
    mkdirSync(join(repository, ".git"), { recursive: true });
    expect(findGitRoot(nested)).toBe(repository);
  });
});

describe("resolveProjectForDirectory", () => {
  it("prefers the session directory's own pointer", async () => {
    const repository = join(root, "repo");
    await mkdir(join(repository, ".pm"), { recursive: true });
    await writeFile(
      join(repository, ".pm", "project.json"),
      JSON.stringify({ version: 1, projectId: "prj_pointer" }),
      "utf8",
    );

    const resolved = await resolveProjectForDirectory(repository, [
      binding(repository, "prj_mapped"),
    ]);
    expect(resolved).toEqual({
      projectId: "prj_pointer",
      source: "project-pointer",
      name: null,
      directory: repository,
    });
  });

  it("finds a pointer above the session directory", async () => {
    const repository = join(root, "repo");
    const nested = join(repository, "packages", "app");
    await mkdir(join(repository, ".pm"), { recursive: true });
    await mkdir(nested, { recursive: true });
    await writeFile(
      join(repository, ".pm", "project.json"),
      JSON.stringify({ projectId: "prj_above" }),
      "utf8",
    );

    const resolved = await resolveProjectForDirectory(nested, []);
    expect(resolved.source).toBe("parent-project-pointer");
    expect(resolved.projectId).toBe("prj_above");
  });

  it("never resolves through the deprecated local mapping (project resolution)", async () => {
    const repository = join(root, "repo");
    const nested = join(repository, "src", "deep");
    await mkdir(join(repository, ".git"), { recursive: true });
    await mkdir(nested, { recursive: true });

    expect(findGitRoot(nested)).toBe(repository);

    const failure = await resolveProjectForDirectory(nested, [
      binding(repository, "prj_git", "by-git"),
    ]).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(WorkspaceError);
    expect((failure as WorkspaceError).reason).toBe("PROJECT_NOT_RESOLVED");
  });

  it("resolves a sub-directory through the pointer above it (whole-segment boundary)", async () => {
    const repository = join(root, "repo");
    const nested = join(repository, "src", "deep");
    await mkdir(join(repository, ".pm"), { recursive: true });
    await mkdir(nested, { recursive: true });
    await writeFile(
      join(repository, ".pm", "project.json"),
      JSON.stringify({ version: 1, projectId: "prj_git" }),
      "utf8",
    );

    const resolved = await resolveProjectForDirectory(nested, []);
    expect(resolved.source).toBe("parent-project-pointer");
    expect(resolved.projectId).toBe("prj_git");
    expect(resolved.directory).toBe(repository);

    const sibling = join(root, "repo-two", "child");
    await mkdir(sibling, { recursive: true });
    const failure = await resolveProjectForDirectory(sibling, [
      binding(repository, "prj_git"),
    ]).catch((error: unknown) => error);
    expect((failure as WorkspaceError).reason).toBe("PROJECT_NOT_RESOLVED");
  });

  it("fails closed with PROJECT_NOT_RESOLVED and writes nothing", async () => {
    const repository = join(root, "unmapped");
    await mkdir(repository, { recursive: true });

    const failure = await resolveProjectForDirectory(repository, []).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(WorkspaceError);
    expect((failure as WorkspaceError).reason).toBe("PROJECT_NOT_RESOLVED");
    expect((failure as WorkspaceError).message).toBe(
      WORKSPACE_ERROR_MESSAGES.PROJECT_NOT_RESOLVED,
    );
    expect((failure as WorkspaceError).message).toContain(PROJECT_POINTER_INIT_HINT);
    expect((failure as WorkspaceError).directory).toBe(repository);
  });

  it("stops on an unusable pointer instead of falling back to the retired map", async () => {
    const repository = join(root, "repo");
    await mkdir(join(repository, ".pm"), { recursive: true });
    await writeFile(join(repository, ".pm", "project.json"), "{broken", "utf8");

    const failure = await resolveProjectForDirectory(repository, [
      binding(repository, "prj_mapped"),
    ]).catch((error: unknown) => error);
    expect((failure as WorkspaceError).reason).toBe("PROJECT_POINTER_INVALID");
  });
});

describe("mode-specific project bindings", () => {
  it("keeps solo and team bindings independent in one v2 pointer", async () => {
    const repository = join(root, "modes");
    await ensureProjectPointer(repository, "prj_solo", {
      mode: "solo",
      name: "Solo project",
    });
    await ensureProjectPointer(repository, "prj_team", {
      mode: "team",
      name: "Team project",
    });
    const state = await readProjectPointerState(repository);
    expect(state).toMatchObject({
      kind: "present",
      version: 2,
      bindings: {
        solo: { projectId: "prj_solo", name: "Solo project" },
        team: { projectId: "prj_team", name: "Team project" },
      },
    });
    expect(await resolveProjectForMode(repository, "solo")).toMatchObject({
      projectId: "prj_solo",
      name: "Solo project",
    });
    expect(await resolveProjectForMode(repository, "team")).toMatchObject({
      projectId: "prj_team",
    });
  });

  it("returns null for an unbound mode and never borrows the other mode", async () => {
    const repository = join(root, "empty-mode");
    await ensureProjectPointer(repository, "prj_team_only", {
      mode: "team",
      name: null,
    });
    expect(await resolveProjectForMode(repository, "solo")).toBeNull();
    expect(
      await resolveProjectForDirectory(repository, [], { mode: "solo" }).catch(
        (error: unknown) => error,
      ),
    ).toMatchObject({ reason: "PROJECT_NOT_RESOLVED" });
  });

  it("stops at the nearest pointer even when it has no binding for this mode", async () => {
    const parent = join(root, "parent");
    const child = join(parent, "child");
    await mkdir(join(parent, ".pm"), { recursive: true });
    await mkdir(join(child, ".pm"), { recursive: true });
    await writeFile(
      join(parent, ".pm", "project.json"),
      JSON.stringify({ version: 1, projectId: "prj_parent" }),
      "utf8",
    );
    await writeFile(
      join(child, ".pm", "project.json"),
      JSON.stringify({
        version: 2,
        bindings: { team: { projectId: "prj_child_team" } },
      }),
      "utf8",
    );
    expect(await resolveProjectForMode(child, "solo")).toBeNull();
    expect(await findProjectPointer(child, "solo")).toBeNull();
    expect((await resolveProjectForMode(child, "team"))?.projectId).toBe(
      "prj_child_team",
    );
  });

  it("reads a legacy version-1 pointer for both modes", async () => {
    const repository = join(root, "legacy");
    await mkdir(join(repository, ".pm"), { recursive: true });
    await writeFile(
      join(repository, ".pm", "project.json"),
      JSON.stringify({ version: 1, projectId: "prj_legacy", name: "Legacy" }),
      "utf8",
    );
    expect(await readProjectPointerState(repository)).toMatchObject({
      kind: "present",
      version: 1,
      bindings: {
        solo: { projectId: "prj_legacy", name: "Legacy" },
        team: { projectId: "prj_legacy", name: "Legacy" },
      },
    });
    expect((await resolveProjectForMode(repository, "solo"))?.projectId).toBe(
      "prj_legacy",
    );
  });

  it("treats an empty v2 binding set as a valid empty state", async () => {
    const repository = join(root, "v2-empty");
    await mkdir(join(repository, ".pm"), { recursive: true });
    await writeFile(
      join(repository, ".pm", "project.json"),
      JSON.stringify({ version: 2, bindings: {} }),
      "utf8",
    );
    expect(await readProjectPointerState(repository)).toMatchObject({
      kind: "present",
      version: 2,
    });
    expect(await resolveProjectForMode(repository, "solo")).toBeNull();
    expect(await resolveProjectForMode(repository, "team")).toBeNull();
  });

  it("still rejects a malformed binding of any mode", async () => {
    const repository = join(root, "v2-invalid");
    await mkdir(join(repository, ".pm"), { recursive: true });
    await writeFile(
      join(repository, ".pm", "project.json"),
      JSON.stringify({
        version: 2,
        bindings: { team: { projectId: "prj_team" }, solo: { projectId: "bad id" } },
      }),
      "utf8",
    );
    const read = await readProjectPointerState(repository);
    expect(read.kind).toBe("unusable");
    await expect(resolveProjectForMode(repository, "team")).rejects.toMatchObject({
      reason: "PROJECT_POINTER_INVALID",
    });
  });
});
