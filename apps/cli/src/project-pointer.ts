/**
 * `.pm/project.json` — the repository-side project pointer.
 *
 * The pointer is the only directory→project fact a host needs: it is written
 * into the repository root so it can be committed and shared across machines,
 * and it never carries an `agentId`. The agent a host acts as is local user
 * state (`PM_AGENT_CONFIG_FILE` / the credential profile), and copy-ing it
 * into a committed file would let another person's checkout declare an agent
 * it does not own — which the server then rejects at the ownership check.
 *
 * Reads and the plain write reuse @pm-platform/local-workspaces, so the CLI and
 * the hosts parse and produce exactly one pointer format. This module adds what
 * the hosts do not need: the `--force` rebind, the name field, clearing the
 * pointer, and the resolution report.
 */
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { atomicWriteJson, readConfigSnapshot } from "@pm-platform/local-config";
import {
  findGitRoot,
  parseProjectPointerValue,
  resolveProjectForMode,
  samePath,
} from "@pm-platform/local-workspaces";
import type { ProjectDeploymentMode } from "@pm-platform/local-workspaces";
import { CLI_EXIT } from "./contract.js";
import type { CliExitCode } from "./contract.js";

/** Directory holding the pointer, relative to the project root. */
export const PROJECT_POINTER_DIR = ".pm";
export const PROJECT_POINTER_FILE = "project.json";
export const PROJECT_POINTER_VERSION = 2;

const PROJECT_ID_PATTERN = /^[A-Za-z0-9_-]{1,200}$/u;
const MAX_PROJECT_NAME_LENGTH = 80;

/** Thrown for a pointer conflict or an unusable invocation. */
export class ProjectPointerError extends Error {
  readonly reason: string;
  readonly exitCode: CliExitCode;

  constructor(reason: string, message: string, exitCode: CliExitCode) {
    super(message);
    this.name = "ProjectPointerError";
    this.reason = reason;
    this.exitCode = exitCode;
  }
}

/** The pointer document exactly as it is written. */
export interface ProjectPointerDocument {
  readonly version: 2;
  readonly bindings: {
    readonly solo?: { readonly projectId: string; readonly name?: string };
    readonly team?: { readonly projectId: string; readonly name?: string };
  };
}

/** How a pointer was read. */
export type ProjectPointerRead =
  | { readonly kind: "missing" }
  | { readonly kind: "invalid"; readonly problem: string }
  | {
      readonly kind: "ready";
      readonly document: ProjectPointerDocument;
      /** True when the file was the legacy version-1 single binding. */
      readonly legacy: boolean;
      /** Field names the schema does not define (e.g. a smuggled `agentId`). */
      readonly ignoredFields: readonly string[];
    };

/** Path of the pointer inside one directory. */
export function projectPointerPath(directory: string): string {
  return join(directory, PROJECT_POINTER_DIR, PROJECT_POINTER_FILE);
}

/**
 * Resolves the directory that owns the pointer: the Git work-tree root of
 * `start` (via `git rev-parse --show-toplevel`), or `start` itself when it is
 * not inside a Git work tree.
 *
 * The `git` call decides a linked worktree correctly (where `.git` is a file),
 * so it is preferred; the shared `.git`-directory walk is the fallback when
 * `git` is not installed or reports nothing usable.
 */
export function resolveProjectRoot(start: string): string {
  const directory = resolve(start);
  const result = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: directory,
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
  });
  if (result.error === undefined && result.status === 0) {
    const root = (result.stdout ?? "").trim();
    if (root.length > 0) {
      return resolve(root);
    }
  }
  return findGitRoot(directory) ?? directory;
}

/** Parses the on-disk pointer text. Unknown fields are reported, not kept. */
export function parseProjectPointer(text: string): ProjectPointerRead {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return { kind: "invalid", problem: "不是合法 JSON" };
  }
  const read = parseProjectPointerValue(parsed, "");
  if (read.kind === "unusable") {
    return { kind: "invalid", problem: read.problem };
  }
  if (read.kind !== "present") {
    return { kind: "invalid", problem: "缺少 projectId" };
  }
  const bindings: {
    solo?: { projectId: string; name?: string };
    team?: { projectId: string; name?: string };
  } = {};
  for (const mode of ["solo", "team"] as const) {
    const binding = read.bindings[mode];
    if (binding !== undefined) {
      bindings[mode] = {
        projectId: binding.projectId,
        ...(binding.name === null ? {} : { name: binding.name }),
      };
    }
  }
  const record = parsed as Record<string, unknown>;
  const allowed =
    read.version === 1
      ? new Set(["version", "projectId", "name"])
      : new Set(["version", "bindings"]);
  const ignoredFields = Object.keys(record).filter((key) => !allowed.has(key));
  return {
    kind: "ready",
    document: { version: PROJECT_POINTER_VERSION, bindings },
    legacy: read.version === 1,
    ignoredFields,
  };
}

/** Reads the pointer of one directory without creating anything. */
export function readProjectPointer(directory: string): ProjectPointerRead {
  const path = projectPointerPath(directory);
  let text: string | null;
  try {
    text = readConfigSnapshot(path).text;
  } catch {
    return { kind: "invalid", problem: "文件无法读取（请检查权限）" };
  }
  if (text === null) {
    return { kind: "missing" };
  }
  return parseProjectPointer(text);
}

/** The serialized document `--json` reports for one pointer file. */
export function readProjectPointerDocument(
  directory: string,
): ProjectPointerDocument | null {
  const read = readProjectPointer(directory);
  return read.kind === "ready" ? read.document : null;
}

/** The pointer text for one document; the only shape this module writes. */
export function serializeProjectPointer(
  document: ProjectPointerDocument,
): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}

export interface InitProjectPointerOptions {
  readonly directory: string;
  readonly projectId: string;
  /** Binding slot to write; omitted keeps the historical team default. */
  readonly mode?: ProjectDeploymentMode;
  readonly name: string | null;
  readonly force: boolean;
}

export interface InitProjectPointerResult {
  /** Directory that owns the pointer (the Git root, or the directory). */
  readonly root: string;
  readonly path: string;
  readonly document: ProjectPointerDocument;
  /** True when an existing, identical pointer was left as it was. */
  readonly unchanged: boolean;
  /** Project id displaced by `--force`, if any. */
  readonly replaced: string | null;
}

/**
 * Writes `.pm/project.json` in the resolved root.
 *
 * An existing pointer for the *same* project is rewritten only when its name
 * changed; a pointer for a *different* project is a conflict unless `--force`
 * was given. A pointer that carries an `agentId` is never merged with: it is
 * refused, or rewritten clean with `--force`.
 */
export async function initProjectPointer(
  options: InitProjectPointerOptions,
): Promise<InitProjectPointerResult> {
  const mode: ProjectDeploymentMode = options.mode ?? "team";
  if (!PROJECT_ID_PATTERN.test(options.projectId)) {
    throw new ProjectPointerError(
      "PROJECT_ID_INVALID",
      "projectId 形态非法：需为 1-200 个字母、数字、下划线或连字符。",
      CLI_EXIT.usage,
    );
  }
  if (mode !== "solo" && mode !== "team") {
    throw new ProjectPointerError(
      "PROJECT_MODE_INVALID",
      "必须指定 --mode solo 或 --mode team。",
      CLI_EXIT.usage,
    );
  }
  const name = options.name;
  if (
    name !== null &&
    (name.trim().length === 0 ||
      name.trim() !== name ||
      name.length > MAX_PROJECT_NAME_LENGTH ||
      /[\u0000-\u001f\u007f]/u.test(name))
  ) {
    throw new ProjectPointerError(
      "PROJECT_NAME_INVALID",
      `项目名称需为 1-${String(MAX_PROJECT_NAME_LENGTH)} 个字符且不能含首尾空白。`,
      CLI_EXIT.usage,
    );
  }
  const root = resolveProjectRoot(options.directory);
  const path = projectPointerPath(root);
  const binding = name === null
    ? { projectId: options.projectId }
    : { projectId: options.projectId, name };

  let replaced: string | null = null;
  let unchanged = false;
  const current = readProjectPointer(root);
  const bindings: {
    solo?: { readonly projectId: string; readonly name?: string };
    team?: { readonly projectId: string; readonly name?: string };
  } = current.kind === "ready" && !current.legacy
    ? { ...current.document.bindings }
    : {};
  if (current.kind === "missing") {
    // fall through to the single atomic write below
  } else if (current.kind === "invalid") {
    if (!options.force) {
      throw new ProjectPointerError(
        "PROJECT_POINTER_INVALID",
        `现有项目指针无法解析（${current.problem}）：${path}。请修复该文件，或使用 --force 覆盖。`,
        CLI_EXIT.config,
      );
    }
  } else {
    const existing = current.document.bindings[mode];
    if (existing !== undefined && existing.projectId !== options.projectId) {
      if (!options.force) {
        throw new ProjectPointerError(
          "PROJECT_POINTER_CONFLICT",
          `该目录的 ${mode} 模式已绑定到项目 ${existing.projectId}（${path}）；未覆盖。确认要改绑请加 --force。`,
          CLI_EXIT.config,
        );
      }
      replaced = existing.projectId;
      delete bindings[mode];
    } else if (current.ignoredFields.length > 0) {
      // A committed pointer must not carry agent bindings or anything else the
      // schema does not define; rewriting it is how a smuggled field is cleaned.
      if (!options.force) {
        throw new ProjectPointerError(
          "PROJECT_POINTER_INVALID",
          `现有项目指针包含 ${current.ignoredFields.join("、")} 等非本机字段（${path}）；agent 绑定不得写入仓库，请加 --force 重写为干净指针。`,
          CLI_EXIT.config,
        );
      }
    } else if (current.legacy || current.ignoredFields.length > 0) {
      unchanged = false;
    } else if (
      serializeProjectPointer(current.document) ===
      serializeProjectPointer({ version: PROJECT_POINTER_VERSION, bindings: { ...bindings, [mode]: binding } })
    ) {
      unchanged = true;
    }
  }
  bindings[mode] = binding;
  const document: ProjectPointerDocument = {
    version: PROJECT_POINTER_VERSION,
    bindings,
  };
  if (!unchanged) {
    await atomicWriteJson(path, document as unknown as Record<string, unknown>);
  }
  return { root, path, document, unchanged, replaced };
}

export interface ClearProjectPointerResult {
  readonly root: string;
  readonly path: string;
  /** True when a binding (or, for a whole clear, the file) was removed. */
  readonly removed: boolean;
}

/**
 * Removes `.pm/project.json` from the resolved root, or only one mode's
 * binding when `mode` is given. Clearing one mode never removes the other
 * mode's binding. A legacy v1 pointer is treated as a binding for both modes
 * and is rewritten as v2 when only one is cleared.
 */
export async function clearProjectPointer(
  directory: string,
  mode?: ProjectDeploymentMode,
): Promise<ClearProjectPointerResult> {
  const root = resolveProjectRoot(directory);
  const path = projectPointerPath(root);
  if (mode === undefined) {
    const existed = existsSync(path);
    if (existed) {
      await rm(path, { force: true });
    }
    return { root, path, removed: existed };
  }
  if (mode !== "solo" && mode !== "team") {
    throw new ProjectPointerError(
      "PROJECT_MODE_INVALID",
      "必须指定 --mode solo 或 --mode team。",
      CLI_EXIT.usage,
    );
  }
  const current = readProjectPointer(root);
  if (current.kind === "missing") {
    return { root, path, removed: false };
  }
  if (current.kind === "invalid") {
    throw new ProjectPointerError(
      "PROJECT_POINTER_INVALID",
      `现有项目指针无法解析（${current.problem}）：${path}。请修复该文件，或使用 pm project clear（不带 --mode）清除整个指针。`,
      CLI_EXIT.config,
    );
  }
  if (current.document.bindings[mode] === undefined) {
    return { root, path, removed: false };
  }
  const bindings: {
    solo?: { readonly projectId: string; readonly name?: string };
    team?: { readonly projectId: string; readonly name?: string };
  } = { ...current.document.bindings };
  delete bindings[mode];
  if (bindings.solo === undefined && bindings.team === undefined) {
    await rm(path, { force: true });
  } else {
    await atomicWriteJson(path, {
      version: PROJECT_POINTER_VERSION,
      bindings,
    });
  }
  return { root, path, removed: true };
}

/** What the resolve report says about one directory. */
export interface ResolvedProjectPointer {
  readonly requested: string;
  /** The Git root (or the directory itself) that owns the pointer. */
  readonly root: string;
  /** Binding for the requested mode in the root itself, if any. */
  readonly own: string | null;
  /** Nearest binding for the requested mode at or above the directory. */
  readonly nearest: {
    readonly directory: string;
    readonly projectId: string;
    readonly name: string | null;
  } | null;
}

/**
 * Resolves the project a directory belongs to: the root pointer first, then
 * the nearest pointer up the tree . Nothing is written, and a
 * pointer in the requested directory is not assumed to be the root's.
 */
export async function resolveProjectForDirectory(
  start: string,
  mode: ProjectDeploymentMode = "team",
): Promise<ResolvedProjectPointer> {
  const requested = resolve(start);
  const root = resolveProjectRoot(requested);
  const ownRead = readProjectPointer(root);
  if (ownRead.kind === "invalid") {
    throw new ProjectPointerError(
      "PROJECT_POINTER_INVALID",
      `现有项目指针无法解析（${ownRead.problem}）：${projectPointerPath(root)}`,
      CLI_EXIT.config,
    );
  }
  const own = ownRead.kind === "ready"
    ? (ownRead.document.bindings[mode]?.projectId ?? null)
    : null;
  const upward = await resolveProjectForMode(requested, mode);
  return {
    requested,
    root,
    own,
    nearest:
      upward === null
        ? null
        : {
            directory: upward.directory,
            projectId: upward.projectId,
            name: upward.name,
          },
  };
}

/** True when both paths name the same directory (platform-aware). */
export function isSameProjectRoot(left: string, right: string): boolean {
  return samePath(left, right);
}
