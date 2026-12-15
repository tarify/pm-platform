/**
 * Credential file v1/v2 schema, reading and serialization (credential store, local tooling).
 *
 * Migrated from @pm-platform/mcp-host so the low-level file format has one
 * owner. The reader is synchronous and pure apart from the injected read seam,
 * preserving the existing "valid file wins / missing falls back / invalid
 * fails closed" semantics. Writes upgrade to v2 and preserve unknown fields.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  AGENT_ID_PATTERN,
  PROFILE_ID_PATTERN,
  PROJECT_ID_PATTERN,
  isRecord,
  parseCredential,
  parseServerUrlValue,
} from "./tokens.js";

export const CREDENTIAL_FILE_VERSION = 2;
const SUPPORTED_CREDENTIAL_FILE_VERSIONS = [1, 2] as const;
export const DEFAULT_CREDENTIAL_FILE = join(".pm-platform", "credentials.json");
export const MAX_CREDENTIAL_FILE_BYTES = 256 * 1024;
export const MAX_CREDENTIAL_PROFILES = 50;
export const MAX_PROFILE_LABEL_LENGTH = 80;
export const MAX_PROJECT_BINDINGS = 20;
export const MAX_PROJECT_NAME_LENGTH = 80;
export const MAX_PROJECT_ID_LENGTH = 200;

/** Low-layer reason codes; hosts map these to their own safe enums. */
export const LOCAL_CONFIG_ERROR_REASONS = [
  "CONFIG_INVALID",
  "CONFIG_CONFLICT",
  "CONFIG_LOCKED",
] as const;
export type LocalConfigErrorReason =
  (typeof LOCAL_CONFIG_ERROR_REASONS)[number];

export class LocalConfigError extends Error {
  readonly reason: LocalConfigErrorReason;

  constructor(reason: LocalConfigErrorReason, message: string) {
    super(message);
    this.name = "LocalConfigError";
    this.reason = reason;
  }
}

export interface CredentialProject {
  readonly id: string;
  readonly name: string;
}

export interface CredentialProfile {
  readonly id: string;
  readonly label: string;
  /**
   * Machine-side deployment routing for this connection. Absent means the
   * historical team profile. It is not a credential or a server trust input.
   */
  readonly deploymentMode?: "solo" | "team";
  readonly serverUrl: string;
  readonly credential: string;
  readonly agentId: string | null;
  readonly agents: readonly { readonly id: string; readonly label: string }[];
  readonly projects: readonly CredentialProject[];
  readonly activeProjectId: string | null;
}

export interface CredentialStore {
  readonly version: number;
  readonly activeProfileId: string;
  readonly profiles: readonly CredentialProfile[];
  readonly raw: Record<string, unknown>;
}

/**
 * The local deployment route of one credential profile. `deploymentMode` is
 * the explicit route; a legacy file without it keeps its historical id-based
 * reading (`solo` is the reserved local profile id, every other id is team).
 */
export function deploymentModeForProfile(
  profile: Pick<CredentialProfile, "id" | "deploymentMode">,
): "solo" | "team" {
  return profile.deploymentMode ?? (profile.id === "solo" ? "solo" : "team");
}

export type CredentialFileRead =
  | { readonly kind: "missing" }
  | { readonly kind: "invalid"; readonly problem: string }
  | { readonly kind: "ready"; readonly store: CredentialStore };

export interface CredentialFilePath {
  readonly path: string;
  readonly source: "environment" | "default";
}

export interface ReadCredentialFileOptions {
  readonly readFile?: ((path: string) => string) | undefined;
  readonly homeDir?: string | undefined;
}

/**
 * `PM_CONNECTION_FILE` wins and must be an absolute path; otherwise the
 * default `%USERPROFILE%\.pm-platform\credentials.json` is used.
 */
export function resolveCredentialFilePath(
  env: NodeJS.ProcessEnv,
  homeDir: string = homedir(),
): CredentialFilePath {
  const raw = env["PM_CONNECTION_FILE"];
  if (raw !== undefined) {
    const candidate = raw.trim();
    if (candidate.length === 0 || candidate !== raw || !isAbsolute(candidate)) {
      throw new LocalConfigError(
        "CONFIG_INVALID",
        "PM_CONNECTION_FILE must be an absolute path.",
      );
    }
    return { path: candidate, source: "environment" };
  }
  return { path: join(homeDir, DEFAULT_CREDENTIAL_FILE), source: "default" };
}

function invalidProfile(index: number, detail: string): CredentialFileRead {
  return {
    kind: "invalid",
    problem: `凭据文件第 ${String(index + 1)} 个 profile ${detail}；主机将拒绝读取。`,
  };
}

function readProjects(
  index: number,
  rawProjects: unknown,
  rawActiveProjectId: unknown,
  fileVersion: number,
): { readonly projects: readonly CredentialProject[] } | CredentialFileRead {
  if (fileVersion < 2) {
    return { projects: [] };
  }
  const projects: CredentialProject[] = [];
  if (rawProjects !== undefined && rawProjects !== null) {
    if (!Array.isArray(rawProjects)) {
      return invalidProfile(index, "的 projects 必须是数组");
    }
    if (rawProjects.length > MAX_PROJECT_BINDINGS) {
      return invalidProfile(
        index,
        `的 projects 最多保存 ${String(MAX_PROJECT_BINDINGS)} 个项目`,
      );
    }
    for (const rawProject of rawProjects) {
      if (!isRecord(rawProject)) {
        return invalidProfile(index, "的 projects 条目不是 JSON 对象");
      }
      const id = rawProject["id"];
      const name = rawProject["name"];
      if (
        typeof id !== "string" ||
        id.length === 0 ||
        id.length > MAX_PROJECT_ID_LENGTH ||
        !PROJECT_ID_PATTERN.test(id) ||
        projects.some((project) => project.id === id)
      ) {
        return invalidProfile(index, "的 projects 存在非法或重复的项目 id");
      }
      if (
        typeof name !== "string" ||
        name.trim().length === 0 ||
        name.trim() !== name ||
        name.length > MAX_PROJECT_NAME_LENGTH ||
        /[\u0000-\u001f\u007f]/u.test(name)
      ) {
        return invalidProfile(
          index,
          `的 projects 名称必须为 1-${String(MAX_PROJECT_NAME_LENGTH)} 个字符且无控制字符`,
        );
      }
      projects.push({ id, name });
    }
  }
  const activeProjectId =
    rawActiveProjectId === undefined || rawActiveProjectId === null
      ? null
      : rawActiveProjectId;
  if (typeof rawActiveProjectId === "string" || activeProjectId !== null) {
    if (
      typeof activeProjectId !== "string" ||
      !PROJECT_ID_PATTERN.test(activeProjectId)
    ) {
      return invalidProfile(index, "的 activeProjectId 形态非法");
    }
  }
  if (
    activeProjectId !== null &&
    !projects.some((project) => project.id === activeProjectId)
  ) {
    return invalidProfile(index, "的 activeProjectId 未指向已绑定项目");
  }
  return { projects };
}

function readProfiles(
  entries: readonly unknown[],
  fileVersion: number,
): CredentialFileRead {
  const profiles: CredentialProfile[] = [];
  for (const [index, entry] of entries.entries()) {
    if (!isRecord(entry)) {
      return invalidProfile(index, "不是 JSON 对象");
    }
    const id = entry["id"];
    if (typeof id !== "string" || !PROFILE_ID_PATTERN.test(id)) {
      return invalidProfile(index, "的 id 形态非法");
    }
    if (profiles.some((profile) => profile.id === id)) {
      return invalidProfile(index, `的 id「${id}」重复`);
    }
    const label = entry["label"];
    if (
      typeof label !== "string" ||
      label.trim().length === 0 ||
      label.trim() !== label ||
      label.length > MAX_PROFILE_LABEL_LENGTH ||
      /[\u0000-\u001f\u007f]/u.test(label)
    ) {
      return invalidProfile(
        index,
        `的 label 缺失或超过 ${String(MAX_PROFILE_LABEL_LENGTH)} 字符`,
      );
    }
    const serverUrl = parseServerUrlValue(entry["serverUrl"]);
    if (serverUrl === null) {
      return invalidProfile(index, "的 serverUrl 不是合法的 http(s) origin");
    }
    const rawDeploymentMode = entry["deploymentMode"];
    if (
      rawDeploymentMode !== undefined &&
      rawDeploymentMode !== "solo" &&
      rawDeploymentMode !== "team"
    ) {
      return invalidProfile(index, "的 deploymentMode 只能是 solo 或 team");
    }
    const deploymentMode = rawDeploymentMode;
    const credential = entry["credential"];
    if (typeof credential !== "string") {
      return invalidProfile(index, "缺少 credential");
    }
    // A connection registered by `pm connection add` (connection profiles) has no
    // credential yet. It is a valid, dormant profile: the runtime must expose
    // it in a way every credential consumer rejects explicitly, rather than
    // rejecting the whole file (which would block `pm auth login` from
    // filling it in and make the other profiles unreadable).
    if (credential.length === 0 && entry["registration"] === "pending") {
      profiles.push({
        id,
        label,
        ...(deploymentMode === undefined ? {} : { deploymentMode }),
        serverUrl,
        credential,
        agentId: null,
        agents: [],
        projects: [],
        activeProjectId: null,
      });
      continue;
    }
    const parsed = parseCredential(credential.trim());
    if (credential.trim() !== credential || parsed === null) {
      return invalidProfile(
        index,
        "的 credential 形态非法（需 uat-<id>_<secret> 或 agt-<id>_<secret>）",
      );
    }
    let agentId: string | null = null;
    const rawAgentId = entry["agentId"];
    if (rawAgentId !== undefined && rawAgentId !== null) {
      if (typeof rawAgentId !== "string" || !AGENT_ID_PATTERN.test(rawAgentId)) {
        return invalidProfile(index, "的 agentId 形态非法");
      }
      agentId = rawAgentId;
    }
    if (parsed.mode === "user-credential" && agentId === null) {
      return invalidProfile(index, "使用 uat- 凭据时缺少 agentId");
    }
    const agents: { id: string; label: string }[] = [];
    const rawAgents = entry["agents"];
    if (Array.isArray(rawAgents)) {
      for (const item of rawAgents) {
        const agentEntryId = isRecord(item) ? item["id"] : undefined;
        const agentEntryLabel = isRecord(item) ? item["label"] : undefined;
        if (
          typeof agentEntryId === "string" &&
          AGENT_ID_PATTERN.test(agentEntryId) &&
          typeof agentEntryLabel === "string" &&
          agentEntryLabel.trim().length > 0 &&
          agentEntryLabel.length <= MAX_PROFILE_LABEL_LENGTH &&
          !agents.some((agent) => agent.id === agentEntryId)
        ) {
          agents.push({ id: agentEntryId, label: agentEntryLabel });
        }
      }
    }
    const projectRead = readProjects(
      index,
      entry["projects"],
      entry["activeProjectId"],
      fileVersion,
    );
    if (!("projects" in projectRead)) {
      return projectRead;
    }
    const activeProjectId =
      fileVersion >= 2 && typeof entry["activeProjectId"] === "string"
        ? entry["activeProjectId"]
        : null;
    profiles.push({
      id,
      label,
      ...(deploymentMode === undefined ? {} : { deploymentMode }),
      serverUrl,
      credential,
      agentId,
      agents,
      projects: projectRead.projects,
      activeProjectId,
    });
  }
  return {
    kind: "ready",
    store: {
      version: fileVersion,
      activeProfileId: "",
      profiles,
      raw: {},
    },
  };
}

/**
 * Reads and validates the credential file. A missing file is a normal state;
 * an existing but invalid file fails closed so a broken setup is never
 * silently bypassed.
 */
export function readCredentialFile(
  filePath: string,
  options: ReadCredentialFileOptions = {},
): CredentialFileRead {
  const readFile =
    options.readFile ?? ((path: string) => readFileSync(path, "utf8"));
  let text: string;
  try {
    text = readFile(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { kind: "missing" };
    }
    return {
      kind: "invalid",
      problem: "凭据文件无法读取；请检查路径与文件权限。",
    };
  }
  if (text.length > MAX_CREDENTIAL_FILE_BYTES) {
    return {
      kind: "invalid",
      problem: `凭据文件超过 ${String(MAX_CREDENTIAL_FILE_BYTES / 1024)} KiB；主机将拒绝读取。`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return {
      kind: "invalid",
      problem: "凭据文件不是合法 JSON；主机将拒绝读取，请修复或删除该文件。",
    };
  }
  if (!isRecord(parsed)) {
    return {
      kind: "invalid",
      problem: "凭据文件顶层必须是 JSON 对象；主机将拒绝读取。",
    };
  }
  const fileVersion = parsed["version"];
  if (
    typeof fileVersion !== "number" ||
    !SUPPORTED_CREDENTIAL_FILE_VERSIONS.includes(
      fileVersion as (typeof SUPPORTED_CREDENTIAL_FILE_VERSIONS)[number],
    )
  ) {
    return {
      kind: "invalid",
      problem: "凭据文件 version 必须为 1 或 2；主机将拒绝读取。",
    };
  }
  const activeProfileId = parsed["activeProfileId"];
  if (typeof activeProfileId !== "string" || activeProfileId.length === 0) {
    return {
      kind: "invalid",
      problem: "凭据文件缺少 activeProfileId；主机将拒绝读取。",
    };
  }
  const rawProfiles = parsed["profiles"];
  if (!Array.isArray(rawProfiles) || rawProfiles.length === 0) {
    return {
      kind: "invalid",
      problem: "凭据文件的 profiles 必须是非空数组；主机将拒绝读取。",
    };
  }
  if (rawProfiles.length > MAX_CREDENTIAL_PROFILES) {
    return {
      kind: "invalid",
      problem: `凭据文件最多保存 ${String(MAX_CREDENTIAL_PROFILES)} 个 profile。`,
    };
  }
  const profilesRead = readProfiles(rawProfiles, fileVersion);
  if (profilesRead.kind !== "ready") {
    return profilesRead;
  }
  const profiles = profilesRead.store.profiles;
  if (!profiles.some((profile) => profile.id === activeProfileId)) {
    return {
      kind: "invalid",
      problem: "凭据文件的 activeProfileId 未指向任何 profile；主机将拒绝读取。",
    };
  }
  return {
    kind: "ready",
    store: {
      version: fileVersion,
      activeProfileId,
      profiles,
      raw: parsed,
    },
  };
}

/** The active profile of a parsed store, or a low-layer invalid error. */
export function activeProfile(store: CredentialStore): CredentialProfile {
  const profile = store.profiles.find(
    (candidate) => candidate.id === store.activeProfileId,
  );
  if (profile === undefined) {
    throw new LocalConfigError(
      "CONFIG_INVALID",
      "凭据文件的 activeProfile 不存在。",
    );
  }
  return profile;
}

/** The active project binding of one profile, or null when none is selected. */
export function activeProject(
  profile: CredentialProfile,
): CredentialProject | null {
  if (profile.activeProjectId === null) {
    return null;
  }
  return (
    profile.projects.find(
      (project) => project.id === profile.activeProjectId,
    ) ?? null
  );
}

/**
 * Serializes a parsed store back to the on-disk shape, preserving unknown
 * top-level and per-profile fields. Explicit writes always upgrade to v2.
 */
export function serializeCredentialStore(
  store: CredentialStore,
): Record<string, unknown> {
  const rawProfiles = Array.isArray(store.raw["profiles"])
    ? (store.raw["profiles"] as readonly unknown[])
    : [];
  const profiles = store.profiles.map((profile) => {
    const rawProfile =
      rawProfiles.find(
        (entry) =>
          isRecord(entry) &&
          typeof entry["id"] === "string" &&
          entry["id"] === profile.id,
      ) ?? {};
    return {
      ...(isRecord(rawProfile) ? rawProfile : {}),
      id: profile.id,
      label: profile.label,
      serverUrl: profile.serverUrl,
      credential: profile.credential,
      ...(profile.agentId === null ? {} : { agentId: profile.agentId }),
      ...(profile.agents.length === 0
        ? {}
        : {
            agents: profile.agents.map((agent) => ({
              id: agent.id,
              label: agent.label,
            })),
          }),
      projects: profile.projects.map((project) => ({
        id: project.id,
        name: project.name,
      })),
      activeProjectId: profile.activeProjectId,
    };
  });
  return {
    ...store.raw,
    version: CREDENTIAL_FILE_VERSION,
    activeProfileId: store.activeProfileId,
    profiles,
  };
}
