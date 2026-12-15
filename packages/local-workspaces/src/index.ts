/**
 * @pm-platform/local-workspaces — directory → project resolution.
 *
 * A host that knows the working directory of a session, including a native
 * host or the shared MCP host from the directory the caller supplies, decides which PM
 * project a call belongs to. Resolution is ordered and explicit; when nothing
 * matches, the call fails with `PROJECT_NOT_RESOLVED` and writes nothing,
 * instead of guessing or silently using another project.
 *
 * The only active directory→project source is the
 * `.pm/project.json` pointer: a repository commits one, `pm project init`
 * writes one, and `pm solo start` reuses or creates one in its working
 * directory. The former machine-wide map (`workspaces.json`, and its
 * legacy sibling `dsh-workspaces.json`) no longer participates in
 * resolution. It is still *read* so a stale file can be reported to the user
 * with an explicit deprecation notice; it is never written.
 *
 * The atomic write and record-guard primitives come from
 * `@pm-platform/local-config`.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import {
  LocalConfigError,
  isRecord,
  mutateConfigFile,
  writeCredentialFileAtomic,
} from "@pm-platform/local-config";

/**
 * Environment override for the deprecated mapping file.
 *
 * Kept only so a machine that still sets it can be told the file is obsolete;
 * the variable no longer influences project resolution.
 */
export const WORKSPACE_FILE_ENV = "PM_WORKSPACE_FILE";

/**
 * Name of the deprecated machine-wide mapping file.
 *
 * Nothing resolves through it any more: a repository declares its project in
 * `.pm/project.json`, written by `pm project init` (or `pm solo start`).
 */
export const WORKSPACE_FILE_NAME = "workspaces.json";

/**
 * Legacy name of the same deprecated file.
 *
 * It is still read when the canonical file is absent, so a user who has one is
 * told to migrate; the canonical file always wins when both exist.
 */
export const LEGACY_WORKSPACE_FILE_NAME = "dsh-workspaces.json";

/** Default location of the deprecated file, beside the shared credential file. */
export const DEFAULT_WORKSPACE_FILE = join(
  homedir(),
  ".pm-platform",
  WORKSPACE_FILE_NAME,
);

export const WORKSPACE_FILE_VERSION = 1;
export const MAX_BINDINGS = 100;
export const MAX_PATH_LENGTH = 1024;
export const MAX_PROJECT_ID_LENGTH = 200;
export const MAX_PROJECT_NAME_LENGTH = 200;

const PROJECT_ID_PATTERN = /^[A-Za-z0-9_-]+$/u;

/** One entry of the deprecated repository → project mapping. */
export interface WorkspaceBinding {
  /** Absolute repository or sub-directory path the mapping applies to. */
  readonly path: string;
  /** PM project the mapping resolves to. */
  readonly projectId: string;
  /** Local display label; never sent to PM. */
  readonly name: string;
}

/** Parsed deprecated mapping file. */
export interface WorkspaceStore {
  readonly version: typeof WORKSPACE_FILE_VERSION;
  readonly bindings: readonly WorkspaceBinding[];
}

/** Why a repository could not be mapped onto a project. */
export const WORKSPACE_ERROR_REASONS = [
  "PROJECT_NOT_RESOLVED",
  "WORKSPACE_FILE_INVALID",
  "WORKSPACE_FILE_DEPRECATED",
  "PROJECT_POINTER_INVALID",
] as const;

export type WorkspaceErrorReason = (typeof WORKSPACE_ERROR_REASONS)[number];

/** A mapping-read or resolution failure with a safe, actionable reason. */
export class WorkspaceError extends Error {
  readonly reason: WorkspaceErrorReason;
  /** The directory that was resolved, for the user-facing message. */
  readonly directory: string | null;
  /**
   * The deprecated mapping file this failure is about, when the message is a
   * deprecation notice. Never contains a PM entity or a credential.
   */
  readonly filePath: string | null;

  constructor(
    reason: WorkspaceErrorReason,
    message: string,
    directory: string | null = null,
    filePath: string | null = null,
  ) {
    super(message);
    this.name = "WorkspaceError";
    this.reason = reason;
    this.directory = directory;
    this.filePath = filePath;
  }
}

/** The one canonical way to declare a repository's PM project. */
export const PROJECT_POINTER_INIT_HINT = "pm project init <projectId>";

export const WORKSPACE_ERROR_MESSAGES: Readonly<
  Record<WorkspaceErrorReason, string>
> = {
  PROJECT_NOT_RESOLVED:
    `No .pm/project.json declares a PM project for this directory or any parent, and no project is active in the local profile; run "${PROJECT_POINTER_INIT_HINT}" in the repository root to create .pm/project.json, then retry.`,
  WORKSPACE_FILE_INVALID:
    "The local PM workspace mapping file is invalid; it is no longer used for project resolution, so delete it and run \"pm project init <projectId>\" in the repository instead.",
  WORKSPACE_FILE_DEPRECATED:
    "The machine-wide workspace mapping file is deprecated and no longer resolves projects; run \"pm project init <projectId>\" in each repository and delete the old file.",
  PROJECT_POINTER_INVALID:
    "The .pm/project.json pointer cannot be used; fix or remove it, then run \"pm project init <projectId>\" again.",
};

/** Where the mapping file lives for a given environment. */
export function resolveWorkspaceFilePath(
  env: NodeJS.ProcessEnv = process.env,
  homeDirectory: string = homedir(),
): string {
  const raw = env[WORKSPACE_FILE_ENV];
  if (raw !== undefined && raw.trim().length > 0) {
    return resolve(raw);
  }
  return join(homeDirectory, ".pm-platform", WORKSPACE_FILE_NAME);
}

function invalid(message: string, directory: string | null = null): WorkspaceError {
  return new WorkspaceError("WORKSPACE_FILE_INVALID", message, directory);
}

function validPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_PATH_LENGTH &&
    !/[\u0000-\u001f\u007f]/u.test(value)
  );
}

function validProjectId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_PROJECT_ID_LENGTH &&
    PROJECT_ID_PATTERN.test(value)
  );
}

function validName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.trim() === value &&
    value.length <= MAX_PROJECT_NAME_LENGTH &&
    !/[\u0000-\u001f\u007f]/u.test(value)
  );
}

/** Parses a mapping file's JSON text, rejecting unusable shapes loudly. */
export function parseWorkspaceStore(text: string): WorkspaceStore {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw invalid(WORKSPACE_ERROR_MESSAGES.WORKSPACE_FILE_INVALID);
  }
  if (!isRecord(value)) {
    throw invalid("The PM workspace mapping file must be a JSON object.");
  }
  if (value["version"] !== WORKSPACE_FILE_VERSION) {
    throw invalid("The PM workspace mapping file has an unsupported version.");
  }
  const rawBindings = value["bindings"];
  if (rawBindings === undefined) {
    return { version: WORKSPACE_FILE_VERSION, bindings: [] };
  }
  if (!Array.isArray(rawBindings)) {
    throw invalid("The PM workspace bindings must be an array.");
  }
  if (rawBindings.length > MAX_BINDINGS) {
    throw invalid(`At most ${String(MAX_BINDINGS)} workspace bindings are allowed.`);
  }
  const bindings: WorkspaceBinding[] = [];
  for (const raw of rawBindings) {
    if (!isRecord(raw)) {
      throw invalid("A PM workspace binding is not a JSON object.");
    }
    const path = raw["path"];
    const projectId = raw["projectId"];
    const name = raw["name"];
    if (!validPath(path)) {
      throw invalid("A PM workspace binding has an invalid path.");
    }
    if (!validProjectId(projectId)) {
      throw invalid("A PM workspace binding has an invalid projectId.");
    }
    if (!validName(name)) {
      throw invalid("A PM workspace binding has an invalid name.");
    }
    if (bindings.some((binding) => samePath(binding.path, path))) {
      throw invalid("Two PM workspace bindings use the same path.");
    }
    bindings.push({ path, projectId, name });
  }
  return { version: WORKSPACE_FILE_VERSION, bindings };
}

/** Serializes a store, keeping any fields this version does not know. */
export function serializeWorkspaceStore(
  store: WorkspaceStore,
  unknownFields: Record<string, unknown> = {},
): string {
  return `${JSON.stringify(
    { ...unknownFields, version: WORKSPACE_FILE_VERSION, bindings: store.bindings },
    null,
    2,
  )}\n`;
}

/**
 * The legacy sibling of a canonical mapping path.
 *
 * Returns null when the path already uses the legacy name, so the fallback
 * never reads the same file twice.
 */
export function legacyWorkspaceFilePath(filePath: string): string | null {
  const legacy = join(dirname(filePath), LEGACY_WORKSPACE_FILE_NAME);
  return samePath(legacy, filePath) ? null : legacy;
}

/**
 * Reads the mapping file; a missing file is an empty store, not an error.
 *
 * When the canonical file is absent the legacy legacy file in the same
 * directory is read instead, so bindings registered before the rename are
 * never lost. The legacy file is never written to and never deleted: the
 * canonical file wins as soon as it exists.
 */
export async function readWorkspaceStore(
  filePath: string,
): Promise<WorkspaceStore> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch {
    const legacy = legacyWorkspaceFilePath(filePath);
    if (legacy === null) {
      return { version: WORKSPACE_FILE_VERSION, bindings: [] };
    }
    try {
      text = await readFile(legacy, "utf8");
    } catch {
      return { version: WORKSPACE_FILE_VERSION, bindings: [] };
    }
  }
  return parseWorkspaceStore(text);
}

/**
 * Writes the deprecated mapping file atomically (legacy helper).
 *
 * Uses `mutateConfigFile` from `@pm-platform/local-config` so the whole
 * read-modify-write runs under one cross-process lock. Unknown top-level fields
 * are preserved. A missing file starts empty; a corrupt file fails closed and
 * is never overwritten (A05).
 *
 *  retired this file from project resolution. No product code path
 * calls this any more: `pm project init`, `pm solo start` and host settings
 * write `.pm/project.json` instead. It stays exported only so an older
 * installation that still links this package keeps working until it is
 * upgraded.
 */
export async function writeWorkspaceStore(
  filePath: string,
  bindings: readonly WorkspaceBinding[],
): Promise<void> {
  // The whole read-modify-write is serialized under the shared lock. The
  // callback receives the freshly re-read file, so two concurrent writers
  // cannot clobber each other's bindings or unknown fields.
  await mkdir(dirname(filePath), { recursive: true });
  await mutateConfigFile(filePath, (current) => {
    const unknownFields: Record<string, unknown> = { ...current };
    delete unknownFields["version"];
    delete unknownFields["bindings"];
    delete unknownFields["configVersion"];
    return {
      ...unknownFields,
      version: WORKSPACE_FILE_VERSION,
      bindings,
    };
  });
}

/** Windows paths compare case-insensitively; POSIX paths do not. */
export function samePath(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === "win32"
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

/**
 * True when `child` is `parent` or a descendant of it.
 *
 * Compares whole path segments so `C:\app` never matches `C:\app-two`.
 */
export function isWithin(child: string, parent: string): boolean {
  const a = resolve(child);
  const b = resolve(parent);
  const normalize = (value: string): string =>
    process.platform === "win32" ? value.toLowerCase() : value;
  const left = normalize(a);
  const right = normalize(b);
  if (left === right) {
    return true;
  }
  const withSeparator = right.endsWith(sep) ? right : `${right}${sep}`;
  return left.startsWith(withSeparator);
}

/** Outcome of reading one directory's `.pm/project.json`. */
export type ProjectPointerRead =
  /** No pointer file here; the walk may continue upward. */
  | { readonly kind: "absent" }
  /** A pointer exists and names a valid project. */
  | { readonly kind: "present"; readonly projectId: string; readonly path: string }
  /**
   * A pointer exists but cannot be trusted (damaged JSON, wrong shape, missing
   * or malformed `projectId`, unreadable file). : this stops the walk —
   * a broken pointer must never be skipped in favour of a parent project.
   */
  | {
      readonly kind: "unusable";
      readonly path: string;
      /** Why the file cannot be used; never contains file contents. */
      readonly problem: string;
    };

/** Absolute path of one directory's pointer file. */
export function projectPointerFile(directory: string): string {
  return join(resolve(directory), ".pm", "project.json");
}

/**
 * Reads one directory's `.pm/project.json` without throwing.
 *
 * `ENOENT` (file or `.pm` directory absent) is `absent`; every other failure —
 * damaged JSON, a non-object top level, a missing or malformed `projectId`,
 * `EACCES`/`EPERM`, any other I/O error — is `unusable`, because the file is
 * there and the user meant it to declare a project.
 */
export async function readProjectPointerState(
  directory: string,
): Promise<ProjectPointerRead> {
  const path = projectPointerFile(directory);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { kind: "absent" };
    }
    return { kind: "unusable", path, problem: "文件无法读取（请检查权限）" };
  }
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return { kind: "unusable", path, problem: "不是合法 JSON" };
  }
  if (!isRecord(value)) {
    return { kind: "unusable", path, problem: "顶层必须是 JSON 对象" };
  }
  const projectId = value["projectId"];
  if (!validProjectId(projectId)) {
    return {
      kind: "unusable",
      path,
      problem:
        projectId === undefined
          ? "缺少 projectId"
          : "projectId 形态非法（需为字母、数字、下划线或连字符）",
    };
  }
  return { kind: "present", projectId, path };
}

/** The `PROJECT_POINTER_INVALID` error for one unusable pointer file. */
export function projectPointerInvalidError(
  read: Extract<ProjectPointerRead, { readonly kind: "unusable" }>,
  directory: string | null = null,
): WorkspaceError {
  return new WorkspaceError(
    "PROJECT_POINTER_INVALID",
    `The project pointer ${read.path} cannot be used (${read.problem}); fix or remove it, or rewrite it with "${PROJECT_POINTER_INIT_HINT}" in that directory. A broken pointer is never skipped in favour of a parent project.`,
    directory,
    read.path,
  );
}

/**
 * Reads a `.pm/project.json` pointer, or null when the file is absent.
 *
 * Throws `WorkspaceError("PROJECT_POINTER_INVALID")` when the file exists but
 * cannot be used (: an illegal pointer stops resolution instead of
 * silently falling back to another project).
 */
export async function readProjectPointer(
  directory: string,
): Promise<string | null> {
  const read = await readProjectPointerState(directory);
  if (read.kind === "unusable") {
    throw projectPointerInvalidError(read, resolve(directory));
  }
  return read.kind === "present" ? read.projectId : null;
}

/**
 * Walks from `start` upward looking for `.pm/project.json`.
 *
 * Returns the first usable pointer; `start` itself is checked first. The walk
 * stops with `PROJECT_POINTER_INVALID` at the first directory whose pointer
 * exists but cannot be used, so a damaged sub-repository pointer can never be
 * silently replaced by a parent directory's project.
 */
export async function findProjectPointer(
  start: string,
): Promise<{ readonly directory: string; readonly projectId: string } | null> {
  let current = resolve(start);
  for (;;) {
    const read = await readProjectPointerState(current);
    if (read.kind === "present") {
      return { directory: current, projectId: read.projectId };
    }
    if (read.kind === "unusable") {
      throw projectPointerInvalidError(read, current);
    }
    const parent = dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

/** True when the directory is (inside) a Git working tree root. */
export function findGitRoot(start: string): string | null {
  let current = resolve(start);
  for (;;) {
    if (existsSync(join(current, ".git"))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

/* -------------------------------------------------------------------------- */
/* Deprecated machine-wide mapping file ( → retired by )     */
/* -------------------------------------------------------------------------- */

/** One deprecated mapping file found on this machine. */
export interface DeprecatedWorkspaceFile {
  readonly path: string;
  /** Binding count when the file parses; `null` when it is not readable. */
  readonly bindings: number | null;
}

/**
 * Locates the deprecated machine-wide mapping file for an environment.
 *
 * Returns null when neither `PM_WORKSPACE_FILE` nor the default location
 * exists. The file is never written, never renamed and never deleted by this
 * package; the caller only uses the result to tell the user it is obsolete.
 */
export async function findDeprecatedWorkspaceFile(
  env: NodeJS.ProcessEnv = process.env,
  homeDirectory: string = homedir(),
): Promise<DeprecatedWorkspaceFile | null> {
  const canonical = resolveWorkspaceFilePath(env, homeDirectory);
  const candidates = [canonical, join(dirname(canonical), LEGACY_WORKSPACE_FILE_NAME)]
    .filter((candidate): candidate is string => candidate !== null)
    .filter(
      (candidate, index, all) =>
        all.findIndex((other) => samePath(other, candidate)) === index,
    );
  for (const candidate of candidates) {
    if (!existsSync(candidate)) {
      continue;
    }
    let bindings: number | null = null;
    try {
      bindings = (await readWorkspaceStore(candidate)).bindings.length;
    } catch (error) {
      if (!(error instanceof WorkspaceError)) {
        throw error;
      }
      bindings = null;
    }
    return { path: candidate, bindings };
  }
  return null;
}

/** The deprecation notice shown wherever a stale map is still found. */
export function deprecatedWorkspaceFileMessage(filePath: string): string {
  return `${filePath} is deprecated and no longer resolves a project; declare each repository with ".pm/project.json" ("${PROJECT_POINTER_INIT_HINT}") and delete the old file.`;
}

/**
 * The deprecation error a host raises when a call still relies on the old map.
 *
 * Raised only after a resolution failed *and* the deprecated file exists: the
 * user is most likely looking at a repository that used to be registered
 * there.
 */
export function deprecatedWorkspaceFileError(
  file: DeprecatedWorkspaceFile,
  directory: string | null = null,
): WorkspaceError {
  return new WorkspaceError(
    "WORKSPACE_FILE_DEPRECATED",
    deprecatedWorkspaceFileMessage(file.path),
    directory,
    file.path,
  );
}

/* -------------------------------------------------------------------------- */
/* `.pm/project.json` writer (`pm project init`, `pm solo start`)             */
/* -------------------------------------------------------------------------- */

/** The exact shape of a committed project pointer . */
export interface ProjectPointer {
  readonly version: typeof WORKSPACE_FILE_VERSION;
  readonly projectId: string;
}

/** Pointer file written, reused or refused. */
export const PROJECT_POINTER_OUTCOMES = [
  "written",
  "unchanged",
  "conflict",
] as const;

export type ProjectPointerOutcome = (typeof PROJECT_POINTER_OUTCOMES)[number];

export interface EnsureProjectPointerResult {
  readonly outcome: ProjectPointerOutcome;
  /** Absolute `.pm/project.json` path the write targeted. */
  readonly filePath: string;
  /** Project id the pointer now declares (the existing one on conflict). */
  readonly projectId: string;
}

/**
 * Writes or reuses `<directory>/.pm/project.json`.
 *
 * - Missing file: written atomically under the lock every local config writer
 *   shares. The committed file keeps the documented two-field shape, so the
 *   `configVersion` bookkeeping `mutateConfigFile` adds is stripped.
 * - Same `projectId`: reported as `unchanged`; the file is not touched.
 * - Different `projectId`: reported as `conflict`; nothing is written and the
 *   existing pointer is preserved byte for byte.
 *
 * The pointer never carries `agentId`: that is machine state and belongs in
 * the local agent declaration ; a committed `agentId` would let
 * other machines impersonate the agent.
 */
export async function ensureProjectPointer(
  directory: string,
  projectId: string,
): Promise<EnsureProjectPointerResult> {
  const root = resolve(directory);
  if (!validProjectId(projectId)) {
    throw new WorkspaceError(
      "PROJECT_POINTER_INVALID",
      "A valid PM project id (letters, digits, `_` or `-`) is required to write .pm/project.json.",
      root,
    );
  }
  const filePath = join(root, ".pm", "project.json");
  // A damaged or unreadable pointer is never overwritten: the user must fix or
  // remove it first , which is exactly what `pm project init --force`
  // does after confirming the intent.
  const existing = await readProjectPointerState(root);
  if (existing.kind === "unusable") {
    throw projectPointerInvalidError(existing, root);
  }
  if (existing.kind === "present" && existing.projectId === projectId) {
    return { outcome: "unchanged", filePath, projectId };
  }
  if (existing.kind === "present") {
    return { outcome: "conflict", filePath, projectId: existing.projectId };
  }
  await mkdir(dirname(filePath), { recursive: true });
  // A committed pointer must stay the documented two-field shape, so it is
  // written with the shared lock + atomic-rename primitive directly:
  // `mutateConfigFile` would add `configVersion` bookkeeping that has no
  // meaning in a file other machines clone. Between the pointer read above and
  // this write another process may have created the file; the post-write read
  // detects that and reports the conflict rather than silently replacing it.
  try {
    await writeCredentialFileAtomic(filePath, {
      version: WORKSPACE_FILE_VERSION,
      projectId,
    });
  } catch (error) {
    if (!(error instanceof LocalConfigError)) {
      throw error;
    }
    // A damaged existing file is reported with the same actionable reason as
    // any other unusable local mapping; it is never overwritten.
    throw new WorkspaceError(
      "WORKSPACE_FILE_INVALID",
      WORKSPACE_ERROR_MESSAGES.WORKSPACE_FILE_INVALID,
      root,
      filePath,
    );
  }
  const written = await readProjectPointer(root);
  if (written !== projectId) {
    return { outcome: "conflict", filePath, projectId: written ?? "" };
  }
  return { outcome: "written", filePath, projectId };
}

/**
 * The longest-prefix binding that contains `directory`, or null.
 *
 * Retained for reading a user's legacy file (display and migration hints
 * only). `resolveProjectForDirectory` never calls it:  removed
 * path-prefix matching from project resolution.
 */
export function matchBinding(
  directory: string,
  bindings: readonly WorkspaceBinding[],
): WorkspaceBinding | null {
  let best: WorkspaceBinding | null = null;
  let bestLength = -1;
  for (const binding of bindings) {
    if (!isWithin(directory, binding.path)) {
      continue;
    }
    const length = resolve(binding.path).length;
    if (length > bestLength) {
      best = binding;
      bestLength = length;
    }
  }
  return best;
}

/**
 * How one resolution succeeded; recorded for the panel and diagnostics.
 *
 * : only the pointer in the directory itself or in one of its
 * parents is a resolution source. `workspace-mapping` was removed.
 */
export type ResolutionSource = "project-pointer" | "parent-project-pointer";

/** The resolved project for one session directory. */
export interface ResolvedProject {
  readonly projectId: string;
  readonly source: ResolutionSource;
  /**
   * Optional local display label. Pointer resolution never produces one; the
   * field stays for hosts that add their own label.
   */
  readonly name: string | null;
  /** Directory the decision was based on. */
  readonly directory: string;
}

/**
 * Resolves the PM project for one Session directory.
 *
 * Resolution order: the directory's own `.pm/project.json`, then the nearest
 * one above it. Neither the deprecated `workspaces.json` map nor any other
 * machine-wide path prefix participates. Profile `activeProjectId` is the
 * last resort and is applied by the caller that owns the profile (the shared
 * MCP host); this function only answers for the directory. A failure writes
 * nothing and never falls back to another project: a pointer that exists but
 * cannot be used stops the walk with `PROJECT_POINTER_INVALID`.
 *
 * The second parameter is the deprecated binding list. It is accepted so old
 * call sites keep compiling, is deliberately ignored and defaults to empty.
 */
export async function resolveProjectForDirectory(
  directory: string,
  bindings: readonly WorkspaceBinding[] = [],
): Promise<ResolvedProject> {
  void bindings;
  const start = resolve(directory);

  const own = await readProjectPointerState(start);
  if (own.kind === "unusable") {
    throw projectPointerInvalidError(own, start);
  }
  if (own.kind === "present") {
    return {
      projectId: own.projectId,
      source: "project-pointer",
      name: null,
      directory: start,
    };
  }

  const upward = await findProjectPointer(start);
  if (upward !== null) {
    return {
      projectId: upward.projectId,
      source: "parent-project-pointer",
      name: null,
      directory: upward.directory,
    };
  }

  throw new WorkspaceError(
    "PROJECT_NOT_RESOLVED",
    WORKSPACE_ERROR_MESSAGES.PROJECT_NOT_RESOLVED,
    start,
  );
}

/** Adds or replaces one binding, keeping the list path-unique. */
export function upsertBinding(
  bindings: readonly WorkspaceBinding[],
  binding: WorkspaceBinding,
): readonly WorkspaceBinding[] {
  const rest = bindings.filter((item) => !samePath(item.path, binding.path));
  return [...rest, binding];
}

/** Removes one binding by path; returns the original list when absent. */
export function removeBinding(
  bindings: readonly WorkspaceBinding[],
  path: string,
): readonly WorkspaceBinding[] {
  return bindings.filter((item) => !samePath(item.path, path));
}
