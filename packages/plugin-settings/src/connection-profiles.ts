/**
 * Connection profile metadata and approved server origins (local access).
 *
 * Two surfaces now create credential profiles: the browser login of the `pm`
 * CLI (`pm auth login`) and the connection manager (`pm connection`). Both
 * write through this module so the credential file keeps one writer path:
 * `mutateCredentialStore` serializes writers under @pm-platform/local-config's
 * cross-process lock, re-reads the file under that lock (compare-and-swap on
 * the committed state), validates through the shared schema reader and only
 * then performs the same-directory atomic rename.
 *
 * The secret enters the process exactly once, as the token-endpoint response.
 * This module accepts it, stores it on the draft profile and never returns it,
 * logs it or copies it anywhere else; every projection here carries the
 * credential id only.
 *
 * Server-origin policy lives here too, so "which URL may hold a credential"
 * has one implementation: loopback over `http://`, and any other server only
 * over `https://` after it has been registered with `pm connection add`.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import {
  LocalConfigError,
  MAX_PROFILE_LABEL_LENGTH,
  MAX_PROJECT_BINDINGS,
  MAX_PROJECT_NAME_LENGTH,
  mutateConfigFile,
  parseCredential,
  parseServerUrlValue,
  type CredentialProject,
} from "@pm-platform/local-config";
import { SettingsConfigError } from "./config-store.js";
import {
  mutateCredentialStore,
  readRegistrationState,
  readStoreState,
  activateProfile,
  type RegistrationState,
} from "./credential-store.js";
import { deploymentModeForProfile } from "@pm-platform/mcp-host";

/** Host label of the approved-origin file next to the credential file. */
export const CONNECTIONS_FILE_NAME = "connections.json";
export const CONNECTIONS_FILE_VERSION = 1;

/** Local loopback hosts; only these may be reached over plain `http://`. */
const LOOPBACK_HOSTNAMES = new Set([
  "127.0.0.1",
  "localhost",
  "[::1]",
  "0:0:0:0:0:0:0:1",
]);

/**
 * Hosts a solo deployment profile runs on (Solo). The solo host keeps
 * its own credential file; a change made against one of these hosts must never
 * move the team store's `activeProfileId`.
 */
const SOLO_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

export interface ServerOriginDocument {
  readonly serverUrl: string;
  readonly loopback: boolean;
}

export interface ServerOriginOptions {
  /** Origins the user may hold a credential for besides loopback servers. */
  readonly allowedOrigins?: readonly string[];
  /**
   * Skips the registration allow-list for a *new* registration
   * (`pm connection add` chooses the server). A login must leave it unset.
   */
  readonly allowUnregistered?: boolean;
}

export interface ApprovedOriginsFile {
  readonly origins: readonly string[];
  readonly raw: Record<string, unknown>;
}

export interface ApprovedOriginsRead {
  readonly filePath: string;
  readonly read:
    | { readonly kind: "missing" }
    | { readonly kind: "invalid"; readonly problem: string }
    | { readonly kind: "ready"; readonly file: ApprovedOriginsFile };
}

/** Thrown when a URL is not an acceptable PM server origin. */
export class ServerUrlRejectedError extends Error {
  readonly reason: string;

  constructor(reason: string, message: string) {
    super(message);
    this.name = "ServerUrlRejectedError";
    this.reason = reason;
  }
}

function reject(reason: string, message: string): never {
  throw new ServerUrlRejectedError(reason, message);
}

/** True when the origin's host is a local loopback interface. */
export function isLoopbackOrigin(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  return (
    (parsed.protocol === "http:" || parsed.protocol === "https:") &&
    LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase())
  );
}

/**
 * True when the origin belongs to a solo profile host.
 *
 * A deployment-shape hint, not a security boundary: whether a *file* is a
 * solo credential file is also decided by its profile ids and by
 * `PM_SOLO_CREDENTIAL_FILE`.
 */
export function isSoloHost(value: string): boolean {
  try {
    return SOLO_HOSTNAMES.has(new URL(value).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Validates a PM server origin against local access.
 *
 * Accepted: `http://127.0.0.1:<port>` / `http://localhost:<port>` (and the
 * equivalent `https://` loopback listeners), plus `https://<host>[:<port>]`
 * origins listed in `allowedOrigins`. Rejected: plain HTTP anywhere else,
 * userinfo, sub-paths, query strings, fragments, other schemes, non-ASCII
 * spellings and non-normalized origins.
 */
export function validateServerOrigin(
  value: unknown,
  options: ServerOriginOptions = {},
): ServerOriginDocument {
  if (typeof value !== "string") {
    reject("SERVER_URL_INVALID", "服务地址必须是字符串。");
  }
  if (value.length === 0 || value.length > 2048) {
    reject("SERVER_URL_INVALID", "服务地址长度必须在 1-2048 个字符之间。");
  }
  if (value.trim() !== value) {
    reject("SERVER_URL_INVALID", "服务地址不能包含首尾空白。");
  }
  if (/[^\u0000-\u007f]/u.test(value)) {
    reject("SERVER_URL_INVALID", "服务地址必须使用 ASCII/Punycode 形式。");
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    reject(
      "SERVER_URL_INVALID",
      "服务地址不是合法 URL；示例：https://pm.example.com 或 http://127.0.0.1:3000。",
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    reject("SERVER_URL_INVALID", "服务地址只支持 http:// 或 https://。");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    reject("SERVER_URL_USERINFO", "服务地址不能包含用户名或密码。");
  }
  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    reject("SERVER_URL_PATH", "服务地址必须是根路径，不能包含子路径。");
  }
  if (parsed.search !== "") {
    reject("SERVER_URL_QUERY", "服务地址不能包含查询串。");
  }
  if (parsed.hash !== "") {
    reject("SERVER_URL_FRAGMENT", "服务地址不能包含片段标识。");
  }
  const normalized = parseServerUrlValue(parsed.origin);
  if (normalized === null) {
    reject("SERVER_URL_INVALID", "服务地址不是合法的 http(s) origin。");
  }
  if (isLoopbackOrigin(normalized)) {
    return { serverUrl: normalized, loopback: true };
  }
  if (parsed.protocol !== "https:") {
    reject(
      "SERVER_URL_INSECURE",
      "远程服务必须使用 https:// 根路径；只有本机回环允许 http://。",
    );
  }
  if (options.allowUnregistered === true) {
    return { serverUrl: normalized, loopback: false };
  }
  const approved = normalizeOriginSet(options.allowedOrigins ?? []);
  if (!approved.has(normalized.toLowerCase())) {
    reject(
      "SERVER_URL_NOT_REGISTERED",
      `远程服务 ${normalized} 尚未登记；请先执行 pm connection add --url ${normalized}。`,
    );
  }
  return { serverUrl: normalized, loopback: false };
}

function normalizeOriginSet(values: readonly unknown[]): Set<string> {
  const origins = new Set<string>();
  for (const value of values) {
    const origin = parseServerUrlValue(value);
    if (origin !== null) {
      origins.add(origin.toLowerCase());
    }
  }
  return origins;
}

/** Path of the approved-origin file that belongs to a credential file. */
export function approvedOriginsPath(credentialFilePath: string): string {
  return `${dirname(credentialFilePath)}/${CONNECTIONS_FILE_NAME}`;
}

function parseOriginsFile(text: string): ApprovedOriginsFile | string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return "连接登记文件不是合法 JSON；请修复或删除该文件。";
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return "连接登记文件顶层必须是 JSON 对象。";
  }
  const record = parsed as Record<string, unknown>;
  if (!("version" in record) || record["version"] === undefined) {
    // `mutateConfigFile` hands `{}` for a file that does not exist yet.
    return { origins: [], raw: record };
  }
  if (record["version"] !== CONNECTIONS_FILE_VERSION) {
    return `连接登记文件 version 必须为 ${String(CONNECTIONS_FILE_VERSION)}。`;
  }
  const rawOrigins = record["origins"];
  if (!Array.isArray(rawOrigins)) {
    return "连接登记文件的 origins 必须是数组。";
  }
  const origins: string[] = [];
  for (const entry of rawOrigins) {
    const origin = parseServerUrlValue(entry);
    if (origin === null) {
      return "连接登记文件包含非法的服务地址。";
    }
    if (!origins.some((known) => known.toLowerCase() === origin.toLowerCase())) {
      origins.push(origin);
    }
  }
  return { origins, raw: record };
}

/**
 * Reads the approved-origin file that lives next to the credential file.
 *
 * `PM_CONNECTION_FILE` may be a per-profile path; the registry follows the
 * credential file instead of adding a second global location. A malformed
 * registry fails closed (as "no approved origins"), never open.
 */
export function readApprovedOrigins(env: NodeJS.ProcessEnv): ApprovedOriginsRead {
  const state = readStoreState(env);
  const filePath = approvedOriginsPath(state.filePath);
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { filePath, read: { kind: "missing" } };
    }
    return {
      filePath,
      read: {
        kind: "invalid",
        problem: "连接登记文件无法读取；请检查路径与文件权限。",
      },
    };
  }
  const parsed = parseOriginsFile(text);
  return typeof parsed === "string"
    ? { filePath, read: { kind: "invalid", problem: parsed } }
    : { filePath, read: { kind: "ready", file: parsed } };
}

/** The approved (non-loopback) remote origins of the current credential file. */
export function allowedOriginsOf(env: NodeJS.ProcessEnv): readonly string[] {
  const approved = readApprovedOrigins(env);
  if (approved.read.kind !== "ready") {
    return [];
  }
  return approved.read.file.origins.filter((origin) => !isLoopbackOrigin(origin));
}

async function mutateApprovedOrigins(
  env: NodeJS.ProcessEnv,
  mutate: (origins: string[]) => void,
): Promise<readonly string[]> {
  const state = readStoreState(env);
  const filePath = approvedOriginsPath(state.filePath);
  await mkdir(dirname(filePath), { recursive: true });
  let result: readonly string[] = [];
  try {
    await mutateConfigFile(filePath, (base) => {
      const parsed = parseOriginsFile(JSON.stringify(base));
      if (typeof parsed === "string") {
        throw new SettingsConfigError(
          `连接登记文件当前不可用：${parsed} 为避免覆盖现有内容，本次操作已取消。`,
        );
      }
      const origins = [...parsed.origins];
      mutate(origins);
      result = origins;
      return { ...parsed.raw, version: CONNECTIONS_FILE_VERSION, origins };
    });
  } catch (error) {
    if (error instanceof LocalConfigError && error.reason === "CONFIG_INVALID") {
      throw new SettingsConfigError(
        `连接登记文件当前不可用：${error.message} 为避免覆盖现有内容，本次操作已取消。`,
      );
    }
    throw error;
  }
  return result;
}

/** Registers an origin as approved for a later browser login. */
export async function approveOrigin(
  env: NodeJS.ProcessEnv,
  serverUrl: string,
): Promise<readonly string[]> {
  const origin = validateServerOrigin(serverUrl, { allowedOrigins: [serverUrl] });
  if (origin.loopback) {
    return allowedOriginsOf(env);
  }
  return mutateApprovedOrigins(env, (origins) => {
    if (
      !origins.some(
        (known) => known.toLowerCase() === origin.serverUrl.toLowerCase(),
      )
    ) {
      origins.push(origin.serverUrl);
    }
  });
}

/** One connection profile as `pm connection` renders it; never a secret. */
export interface ConnectionView {
  /** Handle used by `--name`: the stable profile id. */
  readonly name: string;
  readonly profileId: string;
  readonly label: string;
  readonly serverUrl: string;
  readonly agentId: string | null;
  readonly mode: "user-credential" | "agent-credential";
  /** Prefix half of the credential (`uat-...` / `agt-...`), never the secret. */
  readonly credentialId: string;
  /** True when this profile is the store's active profile. */
  readonly active: boolean;
  /** Local deployment route selected together with this connection. */
  readonly deploymentMode: "solo" | "team";
  /** True when the credential file came from `PM_CONNECTION_FILE`. */
  readonly fromFile: boolean;
  readonly projectIds: readonly string[];
  /** `pending` / `deferred` while no usable credential exists yet. */
  readonly registration: RegistrationState | null;
}

export type { RegistrationState };

function normalizeConnectionLabel(value: unknown): string {
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value !== "string") {
    throw new SettingsConfigError("连接名称必须是字符串。");
  }
  const label = value.trim();
  if (label.length === 0) {
    throw new SettingsConfigError("连接名称不能为空。");
  }
  if (label.length > MAX_PROFILE_LABEL_LENGTH) {
    throw new SettingsConfigError(
      `连接名称最长 ${String(MAX_PROFILE_LABEL_LENGTH)} 个字符。`,
    );
  }
  if (/[\u0000-\u001f\u007f]/u.test(label)) {
    throw new SettingsConfigError("连接名称不能包含控制字符。");
  }
  return label;
}

function normalizeProjectName(value: unknown): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.trim() !== value ||
    value.length > MAX_PROJECT_NAME_LENGTH ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new SettingsConfigError(
      `项目名称需为 1-${String(MAX_PROJECT_NAME_LENGTH)} 个字符且不能含首尾空白。`,
    );
  }
  return value;
}

function newProfileId(): string {
  return `profile-${randomUUID().slice(0, 8)}`;
}

/**
 * Every connection profile of the credential file, in file order.
 *
 * Built from the raw file rather than the typed store: the typed profile
 * requires a parsable credential, and a registered-but-not-logged-in
 * connection deliberately has none. Everything projected here is non-secret
 * (ids, labels, origins, the agent id and the credential *id*), and an entry
 * that is not a usable profile object is skipped instead of failing the list.
 */
export function listConnections(env: NodeJS.ProcessEnv): ConnectionView[] {
  const state = readStoreState(env);
  if (state.read.kind === "invalid") {
    throw new SettingsConfigError(
      `凭据文件当前不可用：${state.read.problem} 为避免覆盖现有内容，本次操作已取消。`,
    );
  }
  if (state.read.kind !== "ready") {
    return [];
  }
  const { store } = state.read;
  const rawProfiles = Array.isArray(store.raw["profiles"])
    ? (store.raw["profiles"] as readonly unknown[])
    : [];
  const connections: ConnectionView[] = [];
  for (const entry of rawProfiles) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const id = record["id"];
    const label = record["label"];
    const serverUrl = parseServerUrlValue(record["serverUrl"]);
    const credential = record["credential"];
    if (
      typeof id !== "string" ||
      typeof label !== "string" ||
      serverUrl === null ||
      typeof credential !== "string"
    ) {
      continue;
    }
    const parsed =
      credential.length === 0 ? null : parseCredential(credential);
    const rawDeploymentMode = record["deploymentMode"];
    if (
      rawDeploymentMode !== undefined &&
      rawDeploymentMode !== "solo" &&
      rawDeploymentMode !== "team"
    ) {
      throw new SettingsConfigError(
        `凭据文件中的 profile ${id} 的 deploymentMode 只能是 solo 或 team。`,
      );
    }
    const deploymentMode = deploymentModeForProfile({
      id,
      ...(rawDeploymentMode === undefined
        ? {}
        : { deploymentMode: rawDeploymentMode }),
    });
    const projects = Array.isArray(record["projects"])
      ? record["projects"]
          .map((project) =>
            typeof project === "object" && project !== null
              ? (project as Record<string, unknown>)["id"]
              : undefined,
          )
          .filter((projectId): projectId is string => typeof projectId === "string")
      : [];
    connections.push({
      name: id,
      profileId: id,
      label,
      serverUrl,
      agentId: typeof record["agentId"] === "string" ? record["agentId"] : null,
      mode: parsed?.mode ?? "user-credential",
      credentialId: parsed?.credentialId ?? "",
      active: id === store.activeProfileId,
      deploymentMode,
      fromFile: state.source === "environment",
      projectIds: projects,
      registration:
        readRegistrationState(record["registration"]) ??
        (parsed === null
          ? credential.length === 0
            ? "pending"
            : "deferred"
          : null),
    });
  }
  return connections;
}

export interface SelectConnectionInput {
  /** Profile id or unique label. */
  readonly name: unknown;
  /**
   * When given, the selected connection must belong to this deployment mode.
   * The mode is not stored separately: activating the matching profile is the
   * single atomic operation that selects both the route and its connection.
   */
  readonly deploymentMode?: "solo" | "team";
}

/**
 * Selects one connection for the current user session. The connection's
 * persisted deployment mode becomes the local route in the same locked write;
 * a mismatched requested mode is rejected and leaves the active profile alone.
 */
export async function selectConnection(
  env: NodeJS.ProcessEnv,
  input: SelectConnectionInput,
): Promise<ConnectionView> {
  const connection = findConnection(env, input.name);
  if (connection === null) {
    throw new SettingsConfigError(
      "连接不存在；使用 pm connection list 查看已登记的连接。",
    );
  }
  const requested = input.deploymentMode ?? connection.deploymentMode;
  if (requested !== "solo" && requested !== "team") {
    throw new SettingsConfigError("部署模式只能是 solo 或 team。");
  }
  if (connection.deploymentMode !== requested) {
    throw new SettingsConfigError(
      `连接「${connection.label}」属于 ${connection.deploymentMode} 模式，不能用于 ${requested} 模式；模式和连接必须在同一次选择中匹配。`,
    );
  }
  await activateProfile(env, connection.profileId, requested);
  const selected = listConnections(env).find(
    (entry) => entry.profileId === connection.profileId,
  );
  if (selected === undefined) {
    throw new SettingsConfigError("切换后未能读回所选连接。");
  }
  return selected;
}

/** Resolves one connection by `--name` (profile id) or its exact label. */
export function findConnection(
  env: NodeJS.ProcessEnv,
  name: unknown,
): ConnectionView | null {
  if (typeof name !== "string" || name.trim().length === 0) {
    throw new SettingsConfigError("请用 --name 指定连接。");
  }
  const wanted = name.trim();
  const connections = listConnections(env);
  const byId = connections.find((connection) => connection.profileId === wanted);
  if (byId !== undefined) {
    return byId;
  }
  const byLabel = connections.filter((connection) => connection.label === wanted);
  if (byLabel.length > 1) {
    throw new SettingsConfigError(
      `连接名称「${wanted}」不唯一；请改用 profile id。`,
    );
  }
  return byLabel[0] ?? null;
}

/** The credential profile a connection test should authenticate as. */
export function authenticatedConnection(
  connection: ConnectionView,
): connection is ConnectionView & { readonly agentId: string } {
  return connection.mode === "user-credential" && connection.agentId !== null;
}

export interface RemoveConnectionResult {
  readonly removed: ConnectionView;
  readonly remaining: readonly ConnectionView[];
}

/**
 * Removes a connection profile.
 *
 * The shared credential schema requires at least one profile that holds a real
 * credential, so removing the last of those is refused with the same rule
 * `removeProfile` applies; a pending registration can always be removed. An
 * approved remote origin is forgotten once no other connection uses it —
 * except when the removed profile still had a credential, because forgetting
 * it would make a later `pm auth login` fail for a server the user did log in
 * to.
 */
export async function removeConnection(
  env: NodeJS.ProcessEnv,
  name: unknown,
): Promise<RemoveConnectionResult> {
  const connection = findConnection(env, name);
  if (connection === null) {
    throw new SettingsConfigError(
      "连接不存在；使用 pm connection list 查看已登记的连接。",
    );
  }
  await mutateCredentialStore(env, (draft) => {
    const credentialed = draft.profiles.filter(
      (profile) => profile.registration !== "pending",
    );
    const target = draft.profiles.find(
      (profile) => profile.id === connection.profileId,
    );
    const removingReal =
      target !== undefined && target.registration !== "pending";
    if (removingReal && credentialed.length <= 1) {
      throw new SettingsConfigError("至少需要保留一个凭据。");
    }
    const index = draft.profiles.findIndex(
      (profile) => profile.id === connection.profileId,
    );
    if (index === -1) {
      throw new SettingsConfigError("连接不存在。");
    }
    draft.profiles.splice(index, 1);
    if (draft.activeProfileId === connection.profileId) {
      draft.activeProfileId =
        draft.profiles.find((profile) => profile.registration !== "pending")
          ?.id ?? null;
    }
  });
  const remaining = listConnections(env);
  const stillWanted =
    connection.credentialId !== "" ||
    remaining.some(
      (entry) =>
        entry.serverUrl.toLowerCase() === connection.serverUrl.toLowerCase(),
    );
  if (!stillWanted && !isLoopbackOrigin(connection.serverUrl)) {
    await mutateApprovedOrigins(env, (origins) => {
      const index = origins.findIndex(
        (origin) => origin.toLowerCase() === connection.serverUrl.toLowerCase(),
      );
      if (index !== -1) {
        origins.splice(index, 1);
      }
    });
  }
  return { removed: connection, remaining };
}

export interface RegisterConnectionInput {
  readonly serverUrl: unknown;
  readonly label?: unknown;
}

/**
 * Registers a remote origin and a credential-less connection profile.
 *
 * This is the `pm connection add` path: it proves the user deliberately chose
 * this server, and it is what lets a later
 * `pm auth login --server <https origin>` accept it. It never creates a
 * credential — only `pm auth login` does.
 */
export async function registerConnection(
  env: NodeJS.ProcessEnv,
  input: RegisterConnectionInput,
): Promise<ConnectionView> {
  const origin = validateServerOrigin(input.serverUrl, {
    allowedOrigins: allowedOriginsOf(env),
    // Registering is how a remote origin enters the allow-list, so this call
    // checks the URL shape and the HTTPS rule only.
    allowUnregistered: true,
  });
  const label = normalizeConnectionLabel(input.label);
  const profileId = newProfileId();
  await mutateCredentialStore(env, (draft) => {
    const duplicate = draft.profiles.some(
      (profile) =>
        profile.serverUrl.toLowerCase() === origin.serverUrl.toLowerCase(),
    );
    if (duplicate) {
      throw new SettingsConfigError(
        `连接 ${origin.serverUrl} 已存在；使用 pm connection list 查看。`,
      );
    }
    draft.profiles.push({
      id: profileId,
      label: label.length === 0 ? origin.serverUrl : label,
      serverUrl: origin.serverUrl,
      credential: "",
      agentId: null,
      agents: [],
      projects: [],
      activeProjectId: null,
      registration: "pending",
    });
  });
  // The origin is approved only after the profile is committed, so a rejected
  // duplicate never widens what a later login may target.
  if (!origin.loopback) {
    await approveOrigin(env, origin.serverUrl);
  }
  const view = listConnections(env).find(
    (connection) => connection.profileId === profileId,
  );
  if (view === undefined) {
    throw new SettingsConfigError("连接登记后未能读回该 profile。");
  }
  return view;
}

/** The profile id a login should reuse for one origin and agent, if any. */
export function findLoginTarget(
  env: NodeJS.ProcessEnv,
  serverUrl: string,
  agentId: string,
): ConnectionView | null {
  const connections = listConnections(env);
  const sameOrigin = connections.filter(
    (connection) =>
      connection.serverUrl.toLowerCase() === serverUrl.toLowerCase() &&
      connection.mode === "user-credential",
  );
  return (
    sameOrigin.find((connection) => connection.agentId === agentId) ??
    sameOrigin.find((connection) => connection.credentialId === "") ??
    null
  );
}

export interface UpsertConnectionCredentialInput {
  readonly serverUrl: string;
  readonly credential: string;
  readonly agentId: string;
  readonly agentLabel: string | null;
  readonly label: string;
  readonly projectId: string | null;
  readonly projectName: string | null;
  /** Whether the store-level `activeProfileId` should follow this profile. */
  readonly makeActive: boolean;
  /** Machine-side routing context for this connection; omitted means team. */
  readonly deploymentMode?: "solo" | "team";
}

/**
 * Stores one freshly issued credential and its `projectId → agentId` binding.
 *
 * The caller has already decided the origin policy and whether this store is
 * the team store. Everything here runs inside the shared credential-store
 * lock, on a draft built from the file re-read under that lock:
 *
 * - an existing profile for the same origin and agent is updated in place, so
 *   a re-login never duplicates a connection;
 * - a credential-less registration for the same origin is filled in;
 * - otherwise a new profile is appended;
 * - `makeActive` decides whether `activeProfileId` follows the profile, which
 *   is how a solo login leaves the team profile alone (Solo credentials).
 */
export async function upsertConnectionCredential(
  env: NodeJS.ProcessEnv,
  input: UpsertConnectionCredentialInput,
): Promise<{ readonly profileId: string; readonly label: string }> {
  const serverUrl = parseServerUrlValue(input.serverUrl);
  if (serverUrl === null) {
    throw new SettingsConfigError("服务地址不是合法的 http(s) origin。");
  }
  if (parseCredential(input.credential)?.mode !== "user-credential") {
    throw new SettingsConfigError(
      "登录返回的凭据形态非法（需 uat-<id>_<secret>）。",
    );
  }
  const label = normalizeConnectionLabel(input.label);
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/u.test(input.agentId)) {
    throw new SettingsConfigError("登录返回的 agentId 形态非法。");
  }
  const projectName = normalizeProjectName(input.projectName);
  let profileId = "";
  await mutateCredentialStore(env, (draft) => {
    const binding: CredentialProject | null =
      input.projectId === null
        ? null
        : { id: input.projectId, name: projectName ?? input.projectId };
    const sameOrigin = draft.profiles.filter(
      (profile) =>
        profile.serverUrl.toLowerCase() === serverUrl.toLowerCase(),
    );
    const target =
      sameOrigin.find((profile) => profile.agentId === input.agentId) ??
      sameOrigin.find(
        (profile) => profile.credential === "" || profile.registration === "pending",
      );
    profileId =
      target?.id ??
      ((): string => {
        const id = newProfileId();
        draft.profiles.push({
          id,
          label,
          serverUrl,
          credential: "",
          agentId: null,
          agents: [],
          projects: [],
          activeProjectId: null,
          registration: null,
        });
        return id;
      })();
    const profile = draft.profiles.find((entry) => entry.id === profileId);
    if (profile === undefined) {
      throw new SettingsConfigError("凭据写入目标不存在。");
    }
    profile.label = label;
    profile.serverUrl = serverUrl;
    profile.credential = input.credential;
    profile.agentId = input.agentId;
    if (input.deploymentMode !== undefined) {
      profile.deploymentMode = input.deploymentMode;
    }
    // The profile now holds the credential the registration was created for.
    profile.registration = null;
    profile.agents = [{ id: input.agentId, label: input.agentLabel ?? input.agentId }];
    if (binding !== null) {
      const known = profile.projects.find((project) => project.id === binding.id);
      if (known !== undefined) {
        known.name = binding.name;
      } else {
        if (profile.projects.length >= MAX_PROJECT_BINDINGS) {
          throw new SettingsConfigError(
            `每个凭据最多绑定 ${String(MAX_PROJECT_BINDINGS)} 个项目。`,
          );
        }
        profile.projects.push(binding);
      }
      profile.activeProjectId = binding.id;
    }
    if (input.makeActive || draft.activeProfileId === null) {
      draft.activeProfileId = profile.id;
    }
  });
  return { profileId, label };
}
