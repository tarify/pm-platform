/**
 * Credential profile storage shared by every host adapter's settings surface
 * (credential store).
 *
 * The file format is owned by @pm-platform/mcp-host (`credential-file.ts`);
 * mcp-host reads it on every request and this module writes it. Writes are
 * atomic under @pm-platform/local-config's cross-process lock, merge with the
 * file's current contents so parallel windows do not clobber each other, and
 * never log or return the credential secret.
 */
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import {
  LocalConfigError,
  mutateConfigFile,
} from "@pm-platform/local-config";
import {
  CREDENTIAL_FILE_VERSION,
  MAX_CREDENTIAL_PROFILES,
  MAX_PROFILE_LABEL_LENGTH,
  MAX_PROJECT_BINDINGS,
  MAX_PROJECT_NAME_LENGTH,
  activeProfile,
  isValidAgentId,
  isValidProfileId,
  isValidProjectId,
  parseCredential,
  parseServerUrlValue,
  readCredentialFile,
  resolveCredentialFilePath,
  type CredentialFileRead,
  type CredentialProfile,
  type CredentialProject,
  type CredentialStore,
} from "@pm-platform/mcp-host";
import {
  MAX_ROSTER_ENTRIES,
  MAX_ROSTER_LABEL_LENGTH,
  SettingsConfigError,
  normalizeAgentIdInput,
  normalizeLabelInput,
  type RosterEntry,
} from "./config-store.js";

export interface CredentialProfileSummary {
  readonly id: string;
  readonly label: string;
  readonly mode: "user-credential" | "agent-credential";
  /** Prefix half of the credential (`uat-...` / `agt-...`); never the secret. */
  readonly credentialId: string;
  readonly serverUrl: string;
  readonly agentId: string | null;
  readonly active: boolean;
}

export interface CredentialStoreState {
  readonly filePath: string;
  readonly source: "environment" | "default";
  readonly read: CredentialFileRead;
}

interface DraftProject {
  id: string;
  name: string;
}

/**
 * Credential-lifecycle marker of a connection profile (connection profiles).
 *
 * `pending` is the `pm connection add` product: the origin is registered but
 * no credential exists yet, so the profile is dormant until `pm auth login`
 * fills it in. `deferred` is almost the same state for a profile that was
 * written with a credential-shaped value: it is preserved byte for byte
 * instead of blocking every later write to the file, but it is never treated
 * as an active credential. Omitted means an ordinary credential.
 */
export type RegistrationState = "pending" | "deferred";

const REGISTRATION_STATES: readonly string[] = ["pending", "deferred"];

/** Reads the registration marker of a raw profile entry. */
export function readRegistrationState(value: unknown): RegistrationState | null {
  return typeof value === "string" && REGISTRATION_STATES.includes(value)
    ? (value as RegistrationState)
    : null;
}

interface DraftProfile {
  id: string;
  label: string;
  serverUrl: string;
  credential: string;
  agentId: string | null;
  agents: RosterEntry[];
  projects: DraftProject[];
  activeProjectId: string | null;
  /** Set only while the profile is a registered connection. */
  registration: RegistrationState | null;
}

interface DraftStore {
  activeProfileId: string | null;
  profiles: DraftProfile[];
  raw: Record<string, unknown>;
}

export interface RosterDraft {
  agents: RosterEntry[];
  agentId: string | null;
}

export function readStoreState(env: NodeJS.ProcessEnv): CredentialStoreState {
  let filePath: string;
  let source: "environment" | "default";
  try {
    const resolved = resolveCredentialFilePath(env);
    filePath = resolved.path;
    source = resolved.source;
  } catch {
    throw new SettingsConfigError(
      "PM_CONNECTION_FILE 必须是绝对路径；请修正后重启宿主。",
    );
  }
  return { filePath, source, read: readCredentialFile(filePath) };
}

export function summaries(store: CredentialStore): CredentialProfileSummary[] {
  // A registered connection has no credential yet and cannot authenticate, so
  // it is not part of the credential summary a settings surface renders.
  return store.profiles.filter((profile) => profile.credential.length > 0).map((profile) => {
    const parsed = parseCredential(profile.credential);
    if (parsed === null) {
      throw new SettingsConfigError("凭据文件中的 credential 形态非法。");
    }
    return {
      id: profile.id,
      label: profile.label,
      mode: parsed.mode,
      credentialId: parsed.credentialId,
      serverUrl: profile.serverUrl,
      agentId: profile.agentId,
      active: profile.id === store.activeProfileId,
    };
  });
}

export function activeCredential(
  env: NodeJS.ProcessEnv,
): { readonly profile: CredentialProfile; readonly filePath: string } | null {
  const state = readStoreState(env);
  if (state.read.kind !== "ready") {
    return null;
  }
  return { profile: activeProfile(state.read.store), filePath: state.filePath };
}

function toDraft(raw: Record<string, unknown>): DraftStore {
  const profilesRaw = raw["profiles"];
  const profiles: DraftProfile[] = [];
  if (Array.isArray(profilesRaw)) {
    for (const entry of profilesRaw) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
        continue;
      }
      const record = entry as Record<string, unknown>;
      const id = record["id"];
      const label = record["label"];
      const serverUrl = record["serverUrl"];
      const credential = record["credential"];
      if (
        typeof id !== "string" ||
        typeof label !== "string" ||
        typeof serverUrl !== "string" ||
        typeof credential !== "string"
      ) {
        continue;
      }
      // An explicit marker wins. Otherwise a profile whose credential does not
      // parse (an empty value from an older `pm connection add`, or a damaged
      // half) is preserved as `deferred` instead of blocking every write to the
      // file: it is never treated as an active credential, and every operation
      // that needs one rejects it explicitly.
      const marker = readRegistrationState(record["registration"]);
      const registration: RegistrationState | null =
        marker ??
        (parseCredential(credential) === null
          ? credential === ""
            ? "pending"
            : "deferred"
          : null);
      const agentId =
        typeof record["agentId"] === "string" ? record["agentId"] : null;
      const projects: CredentialProject[] = [];
      const projectsRaw = record["projects"];
      if (Array.isArray(projectsRaw)) {
        for (const item of projectsRaw) {
          if (typeof item !== "object" || item === null) {
            continue;
          }
          const project = item as Record<string, unknown>;
          const projectId = project["id"];
          const projectName = project["name"];
          if (
            isValidProjectId(projectId) &&
            typeof projectName === "string" &&
            projectName.trim().length > 0 &&
            projectName.trim() === projectName &&
            projectName.length <= MAX_PROJECT_NAME_LENGTH &&
            !projects.some((candidate) => candidate.id === projectId)
          ) {
            projects.push({ id: projectId, name: projectName });
          }
        }
      }
      const activeProjectId =
        typeof record["activeProjectId"] === "string" &&
        projects.some((project) => project.id === record["activeProjectId"])
          ? record["activeProjectId"]
          : null;
      const agents: RosterEntry[] = [];
      const agentsRaw = record["agents"];
      if (Array.isArray(agentsRaw)) {
        for (const item of agentsRaw) {
          if (typeof item !== "object" || item === null) {
            continue;
          }
          const agent = item as Record<string, unknown>;
          const agentEntryId = agent["id"];
          const agentLabel = agent["label"];
          if (
            typeof agentEntryId === "string" &&
            isValidAgentId(agentEntryId) &&
            typeof agentLabel === "string" &&
            agentLabel.trim().length > 0 &&
            agentLabel.length <= MAX_ROSTER_LABEL_LENGTH
          ) {
            agents.push({ id: agentEntryId, label: agentLabel });
          }
        }
      }
      profiles.push({
        id,
        label,
        serverUrl,
        credential,
        agentId,
        agents,
        projects,
        activeProjectId,
        registration,
      });
    }
  }
  const active = raw["activeProfileId"];
  return {
    activeProfileId: typeof active === "string" ? active : null,
    profiles,
    raw: { ...raw },
  };
}

function assertDraftValid(draft: DraftStore): void {
  if (draft.profiles.length === 0) {
    throw new SettingsConfigError("至少需要保留一个凭据。");
  }
  if (draft.profiles.length > MAX_CREDENTIAL_PROFILES) {
    throw new SettingsConfigError(
      `凭据最多保存 ${String(MAX_CREDENTIAL_PROFILES)} 个。`,
    );
  }
  const seen = new Set<string>();
  for (const profile of draft.profiles) {
    if (!isValidProfileId(profile.id)) {
      throw new SettingsConfigError("profile id 形态非法。");
    }
    if (seen.has(profile.id)) {
      throw new SettingsConfigError("profile id 重复。");
    }
    seen.add(profile.id);
    if (
      profile.label.trim().length === 0 ||
      profile.label.trim() !== profile.label ||
      profile.label.length > MAX_PROFILE_LABEL_LENGTH
    ) {
      throw new SettingsConfigError(
        `凭据名称需为 1-${String(MAX_PROFILE_LABEL_LENGTH)} 个字符且不能含首尾空白。`,
      );
    }
    if (parseServerUrlValue(profile.serverUrl) === null) {
      throw new SettingsConfigError(
        "服务地址只能是 http(s) origin，不能包含路径、查询串或凭据。",
      );
    }
    if (profile.registration === "pending") {
      // A connection registered by `pm connection add`: the origin is chosen
      // but no credential exists yet, and only `pm auth login` fills it in.
      if (profile.credential !== "") {
        throw new SettingsConfigError("待登录连接不能携带凭据。");
      }
      continue;
    }
    const parsed = parseCredential(profile.credential);
    if (parsed === null) {
      throw new SettingsConfigError(
        "凭据形态非法：需 uat-<id>_<secret> 或 agt-<id>_<secret>。",
      );
    }
    if (profile.registration === "deferred") {
      continue;
    }
    if (parsed.mode === "user-credential") {
      if (profile.agentId === null || !isValidAgentId(profile.agentId)) {
        throw new SettingsConfigError(
          "用户凭据（uat-）必须声明一个合法 agentId。",
        );
      }
    } else {
      profile.agentId = null;
    }
    if (profile.agents.length > MAX_ROSTER_ENTRIES) {
      throw new SettingsConfigError(
        `花名册最多保存 ${String(MAX_ROSTER_ENTRIES)} 个 agent。`,
      );
    }
    if (profile.projects.length > MAX_PROJECT_BINDINGS) {
      throw new SettingsConfigError(
        `每个凭据最多绑定 ${String(MAX_PROJECT_BINDINGS)} 个项目。`,
      );
    }
    const projectIds = new Set<string>();
    for (const project of profile.projects) {
      if (!isValidProjectId(project.id)) {
        throw new SettingsConfigError("项目 id 形态非法。");
      }
      if (projectIds.has(project.id)) {
        throw new SettingsConfigError("项目 id 重复。");
      }
      projectIds.add(project.id);
      if (
        project.name.trim().length === 0 ||
        project.name.trim() !== project.name ||
        project.name.length > MAX_PROJECT_NAME_LENGTH
      ) {
        throw new SettingsConfigError(
          `项目名称需为 1-${String(MAX_PROJECT_NAME_LENGTH)} 个字符且不能含首尾空白。`,
        );
      }
    }
    if (
      profile.activeProjectId !== null &&
      !projectIds.has(profile.activeProjectId)
    ) {
      throw new SettingsConfigError("当前项目不在已绑定项目列表中。");
    }
  }
  if (
    draft.activeProfileId === null ||
    !draft.profiles.some(
      (profile) =>
        profile.id === draft.activeProfileId &&
        profile.registration !== "pending",
    )
  ) {
    // A connection that has no credential yet can never be the active profile:
    // every request through it would fail authentication.
    draft.activeProfileId =
      draft.profiles.find((profile) => profile.registration !== "pending")?.id ??
      // The reader requires a non-empty `activeProfileId`, so a file that only
      // holds registrations still names one; it has no credential, reads as
      // "no active credential", and the next real one replaces it.
      draft.profiles[0]?.id ??
      null;
  }
  if (draft.activeProfileId === null) {
    throw new SettingsConfigError("至少需要保留一个生效凭据。");
  }
}

/**
 * Validates an already-read raw credential value with the exact same schema
 * reader the host uses, without touching the filesystem. mutateConfigFile
 * hands the callback a structured-clone of the on-disk object; validating that
 * clone under the lock keeps the read semantics in one place and makes a
 * concurrent writer's committed state visible to this mutation.
 */
function readCredentialValue(
  raw: Record<string, unknown> | null,
): CredentialFileRead {
  if (raw === null) {
    return { kind: "missing" };
  }
  // mutateConfigFile hands `{}` for a missing file. A real credential file
  // always has a `version` field, so an object without one is a missing file
  // from the store's point of view (a genuinely corrupt file is rejected by
  // the preflight readStoreState before the lock is taken).
  if (!("version" in raw)) {
    return { kind: "missing" };
  }
  return readCredentialFile("in-memory", {
    readFile: () => JSON.stringify(raw),
  });
}

export async function mutateCredentialStore(
  env: NodeJS.ProcessEnv,
  mutate: (draft: {
    activeProfileId: string | null;
    profiles: DraftProfile[];
  }) => void,
): Promise<void> {
  // Preflight validation keeps the historical fail-closed message before the
  // lock is taken; a damaged file is never rewritten with an empty draft.
  const state = readStoreState(env);
  if (state.read.kind === "invalid") {
    throw new SettingsConfigError(
      `凭据文件当前不可用：${state.read.problem} 为避免覆盖现有内容，本次操作已取消。`,
    );
  }

  // The lock file lives next to the target; make sure that directory exists.
  await mkdir(dirname(state.filePath), { recursive: true });

  try {
    await mutateConfigFile(state.filePath, (base) => {
      const read = readCredentialValue(base);
      if (read.kind === "invalid") {
        throw new SettingsConfigError(
          `凭据文件当前不可用：${read.problem} 为避免覆盖现有内容，本次操作已取消。`,
        );
      }
      const draft: DraftStore =
        read.kind === "ready" ? toDraft(read.store.raw) : {
          activeProfileId: null,
          profiles: [],
          raw: {},
        };
      mutate(draft);
      assertDraftValid(draft);
      return {
        ...draft.raw,
        version: CREDENTIAL_FILE_VERSION,
        activeProfileId: draft.activeProfileId,
        profiles: draft.profiles.map((profile) => ({
          id: profile.id,
          label: profile.label,
          serverUrl: profile.serverUrl,
          credential: profile.credential,
          ...profile.registration === null
            ? {}
            : { registration: profile.registration },
          ...profile.agentId === null ? {} : { agentId: profile.agentId },
          ...profile.agents.length === 0
            ? {}
            : { agents: profile.agents.map((agent) => ({ id: agent.id, label: agent.label })) },
          projects: profile.projects.map((project) => ({
            id: project.id,
            name: project.name,
          })),
          activeProjectId: profile.activeProjectId,
        })),
      };
    });
  } catch (error) {
    if (error instanceof SettingsConfigError) {
      throw error;
    }
    if (error instanceof LocalConfigError && error.reason === "CONFIG_INVALID") {
      // readConfigSnapshot rejected the on-disk file before mutate ran.
      throw new SettingsConfigError(
        `凭据文件当前不可用：${error.message} 为避免覆盖现有内容，本次操作已取消。`,
      );
    }
    throw error;
  }
}

function normalizeServerUrlInput(value: unknown): string {
  const serverUrl = parseServerUrlValue(value);
  if (serverUrl === null) {
    throw new SettingsConfigError(
      "服务地址只能是 http(s) origin，例如 http://127.0.0.1:3000，不能包含路径、查询串或凭据。",
    );
  }
  return serverUrl;
}

function normalizeCredentialInput(value: unknown): string {
  const candidate = typeof value === "string" ? value.trim() : "";
  const parsed = parseCredential(candidate);
  if (candidate.length === 0 || parsed === null) {
    throw new SettingsConfigError(
      "凭据形态非法：需 uat-<id>_<secret>（用户凭据）或 agt-<id>_<secret>（agent 凭据）。",
    );
  }
  return candidate;
}

export interface AddProfileInput {
  readonly label: unknown;
  readonly serverUrl: unknown;
  readonly credential: unknown;
  readonly agentId?: unknown;
}

export async function addProfile(
  env: NodeJS.ProcessEnv,
  input: AddProfileInput,
): Promise<{ readonly id: string; readonly label: string }> {
  const label = normalizeLabelInput(input.label);
  const serverUrl = normalizeServerUrlInput(input.serverUrl);
  const credential = normalizeCredentialInput(input.credential);
  const parsed = parseCredential(credential);
  const agentId =
    parsed?.mode === "user-credential"
      ? normalizeAgentIdInput(input.agentId)
      : null;
  const id = `profile-${randomUUID().slice(0, 8)}`;
  await mutateCredentialStore(env, (draft) => {
    draft.profiles.push({
      id,
      label,
      serverUrl,
      credential,
      agentId,
      agents: [],
      projects: [],
      activeProjectId: null,
      registration: null,
    });
    draft.activeProfileId ??= id;
  });
  return { id, label };
}

export interface UpdateProfileInput {
  readonly profileId: unknown;
  readonly label: unknown;
  readonly serverUrl: unknown;
  readonly credential: unknown;
  readonly agentId: unknown;
}

export async function updateProfile(
  env: NodeJS.ProcessEnv,
  input: UpdateProfileInput,
): Promise<void> {
  const profileId = typeof input.profileId === "string" ? input.profileId : "";
  if (!isValidProfileId(profileId)) {
    throw new SettingsConfigError("profileId 形态非法。");
  }
  await mutateCredentialStore(env, (draft) => {
    const profile = draft.profiles.find((entry) => entry.id === profileId);
    if (profile === undefined) {
      throw new SettingsConfigError("凭据不存在。");
    }
    if (input.label !== undefined) {
      profile.label = normalizeLabelInput(input.label);
    }
    if (input.serverUrl !== undefined) {
      profile.serverUrl = normalizeServerUrlInput(input.serverUrl);
    }
    if (input.credential !== undefined && input.credential !== "") {
      profile.credential = normalizeCredentialInput(input.credential);
    }
    const parsed = parseCredential(profile.credential);
    if (parsed?.mode === "user-credential") {
      if (input.agentId !== undefined && input.agentId !== null && input.agentId !== "") {
        profile.agentId = normalizeAgentIdInput(input.agentId);
      } else if (profile.agentId === null) {
        throw new SettingsConfigError(
          "用户凭据（uat-）必须声明一个合法 agentId。",
        );
      }
    } else {
      profile.agentId = null;
    }
  });
}

export async function removeProfile(
  env: NodeJS.ProcessEnv,
  profileIdValue: unknown,
): Promise<string> {
  const profileId = typeof profileIdValue === "string" ? profileIdValue : "";
  if (!isValidProfileId(profileId)) {
    throw new SettingsConfigError("profileId 形态非法。");
  }
  let removedLabel = profileId;
  await mutateCredentialStore(env, (draft) => {
    if (draft.profiles.length <= 1) {
      throw new SettingsConfigError("至少需要保留一个凭据。");
    }
    const index = draft.profiles.findIndex((entry) => entry.id === profileId);
    if (index === -1) {
      throw new SettingsConfigError("凭据不存在。");
    }
    const [removed] = draft.profiles.splice(index, 1);
    removedLabel = removed?.label ?? profileId;
    if (draft.activeProfileId === profileId) {
      draft.activeProfileId = draft.profiles[0]?.id ?? null;
    }
  });
  return removedLabel;
}

export async function activateProfile(
  env: NodeJS.ProcessEnv,
  profileIdValue: unknown,
): Promise<string> {
  const profileId = typeof profileIdValue === "string" ? profileIdValue : "";
  if (!isValidProfileId(profileId)) {
    throw new SettingsConfigError("profileId 形态非法。");
  }
  let label = profileId;
  await mutateCredentialStore(env, (draft) => {
    const profile = draft.profiles.find((entry) => entry.id === profileId);
    if (profile === undefined) {
      throw new SettingsConfigError("凭据不存在。");
    }
    draft.activeProfileId = profileId;
    label = profile.label;
  });
  return label;
}

function normalizeProjectId(value: unknown): string {
  if (!isValidProjectId(value)) {
    throw new SettingsConfigError("项目 id 形态非法。");
  }
  return value;
}

function normalizeProjectName(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.trim() !== value ||
    value.length > MAX_PROJECT_NAME_LENGTH
  ) {
    throw new SettingsConfigError(
      `项目名称需为 1-${String(MAX_PROJECT_NAME_LENGTH)} 个字符且不能含首尾空白。`,
    );
  }
  return value;
}

function activeDraftProfile(draft: {
  activeProfileId: string | null;
  profiles: DraftProfile[];
}): DraftProfile {
  const profile = draft.profiles.find(
    (entry) => entry.id === draft.activeProfileId,
  );
  if (profile === undefined) {
    throw new SettingsConfigError("没有生效的凭据配置。");
  }
  return profile;
}

export async function addProjectBinding(
  env: NodeJS.ProcessEnv,
  input: { readonly projectId: unknown; readonly name: unknown },
): Promise<CredentialProject> {
  const projectId = normalizeProjectId(input.projectId);
  const name = normalizeProjectName(input.name);
  await mutateCredentialStore(env, (draft) => {
    const profile = activeDraftProfile(draft);
    const existing = profile.projects.find(
      (project) => project.id === projectId,
    );
    if (existing !== undefined) {
      existing.name = name;
    } else {
      if (profile.projects.length >= MAX_PROJECT_BINDINGS) {
        throw new SettingsConfigError(
          `每个凭据最多绑定 ${String(MAX_PROJECT_BINDINGS)} 个项目。`,
        );
      }
      profile.projects.push({ id: projectId, name });
    }
    profile.activeProjectId ??= projectId;
  });
  return { id: projectId, name };
}

export async function useProjectBinding(
  env: NodeJS.ProcessEnv,
  projectIdValue: unknown,
): Promise<CredentialProject> {
  const projectId = normalizeProjectId(projectIdValue);
  let selected: CredentialProject | null = null;
  await mutateCredentialStore(env, (draft) => {
    const profile = activeDraftProfile(draft);
    const project = profile.projects.find(
      (candidate) => candidate.id === projectId,
    );
    if (project === undefined) {
      throw new SettingsConfigError("项目尚未绑定到当前凭据。");
    }
    profile.activeProjectId = project.id;
    selected = project;
  });
  if (selected === null) {
    throw new SettingsConfigError("项目切换失败。");
  }
  return selected;
}

export async function removeProjectBinding(
  env: NodeJS.ProcessEnv,
  projectIdValue: unknown,
): Promise<string> {
  const projectId = normalizeProjectId(projectIdValue);
  let removedName = projectId;
  await mutateCredentialStore(env, (draft) => {
    const profile = activeDraftProfile(draft);
    const index = profile.projects.findIndex(
      (project) => project.id === projectId,
    );
    if (index === -1) {
      throw new SettingsConfigError("项目尚未绑定到当前凭据。");
    }
    const [removed] = profile.projects.splice(index, 1);
    removedName = removed?.name ?? projectId;
    if (profile.activeProjectId === projectId) {
      profile.activeProjectId = profile.projects[0]?.id ?? null;
    }
  });
  return removedName;
}

export async function mutateActiveRoster(
  env: NodeJS.ProcessEnv,
  mutate: (draft: RosterDraft) => void,
): Promise<void> {
  await mutateCredentialStore(env, (draft) => {
    const profile = draft.profiles.find(
      (entry) => entry.id === draft.activeProfileId,
    );
    if (profile === undefined) {
      throw new SettingsConfigError("没有生效的凭据配置。");
    }
    const parsed = parseCredential(profile.credential);
    if (parsed?.mode !== "user-credential") {
      throw new SettingsConfigError(
        "agent 凭据模式下 agent 由凭据决定，无需切换。",
      );
    }
    const roster: RosterDraft = {
      agents: profile.agents,
      agentId: profile.agentId,
    };
    mutate(roster);
    profile.agents = roster.agents;
    profile.agentId = roster.agentId;
  });
}
