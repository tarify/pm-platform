/**
 * Host-neutral settings facade shared by every adapter's settings surface.
 *
 * A host settings surface needs the same operations over the same local files:
 * credential profiles and the agent roster. This module owns those operations so each surface only has to expose
 * them over its own transport; neither host re-implements credential writing.
 *
 * Secrets never leave this layer: profiles are projected with the credential
 * id only (`uat-<uuid>` / `agt-<uuid>`), never the secret half.
 */
import { parseCredential } from "@pm-platform/mcp-host";
import {
  MAX_ROSTER_ENTRIES,
  SettingsConfigError,
  normalizeAgentIdInput,
  normalizeLabelInput,
  type RosterEntry,
} from "./config-store.js";
import {
  activeCredential,
  readStoreState,
  summaries,
  mutateActiveRoster,
  type CredentialProfileSummary,
} from "./credential-store.js";
export {
  AGENT_ID_PATTERN,
  MAX_ROSTER_ENTRIES,
  MAX_ROSTER_LABEL_LENGTH,
  SettingsConfigError,
  isRecord,
  mutateSettingsConfig,
  normalizeAgentIdInput,
  normalizeLabelInput,
  readSettingsConfig,
  type RosterEntry,
  type SettingsConfigRead,
  type SettingsConfigState,
} from "./config-store.js";
export {
  CONNECTIONS_FILE_NAME,
  CONNECTIONS_FILE_VERSION,
  ServerUrlRejectedError,
  allowedOriginsOf,
  approveOrigin,
  approvedOriginsPath,
  authenticatedConnection,
  findConnection,
  findLoginTarget,
  isLoopbackOrigin,
  isSoloHost,
  listConnections,
  readApprovedOrigins,
  registerConnection,
  removeConnection,
  upsertConnectionCredential,
  validateServerOrigin,
  type ConnectionView,
  type RegistrationState,
  type ServerOriginDocument,
  type ServerOriginOptions,
  type UpsertConnectionCredentialInput,
  type ApprovedOriginsFile,
  type ApprovedOriginsRead,
  type RegisterConnectionInput,
  type RemoveConnectionResult,
} from "./connection-profiles.js";
export {
  activeCredential,
  activateProfile,
  addProfile,
  addProjectBinding,
  mutateActiveRoster,
  mutateCredentialStore,
  readStoreState,
  removeProfile,
  removeProjectBinding,
  summaries,
  updateProfile,
  useProjectBinding,
  type AddProfileInput,
  type CredentialProfileSummary,
  type CredentialStoreState,
  type RosterDraft,
  type UpdateProfileInput,
} from "./credential-store.js";

/** One roster entry with a stable, panel-friendly shape. */
export interface AgentRosterView {
  readonly agents: readonly RosterEntry[];
  /** The agent every request declares right now, or null. */
  readonly agentId: string | null;
  /** True when the active credential fixes the agent instead of the roster. */
  readonly fixedByCredential: boolean;
}

/** The active credential plus its roster, as a surface renders it. */
export interface ActiveCredentialView {
  readonly profileId: string | null;
  readonly label: string | null;
  readonly mode: "user-credential" | "agent-credential" | null;
  readonly credentialId: string | null;
  readonly serverUrl: string | null;
  readonly roster: AgentRosterView;
}

/**
 * Reads the credential state a settings surface renders.
 *
 * Never includes a secret: only profile ids, labels, modes, origins and the
 * currently declared agent.
 */
export function readSettingsView(env: NodeJS.ProcessEnv): {
  readonly filePath: string;
  readonly profiles: readonly CredentialProfileSummary[];
  readonly active: ActiveCredentialView;
} {
  const state = readStoreState(env);
  const profiles = state.read.kind === "ready" ? summaries(state.read.store) : [];
  const current = activeCredential(env);
  if (current === null) {
    return {
      filePath: state.filePath,
      profiles,
      active: {
        profileId: null,
        label: null,
        mode: null,
        credentialId: null,
        serverUrl: null,
        roster: { agents: [], agentId: null, fixedByCredential: false },
      },
    };
  }
  const parsed = parseCredential(current.profile.credential);
  const mode = parsed?.mode ?? null;
  return {
    filePath: state.filePath,
    profiles,
    active: {
      profileId: current.profile.id,
      label: current.profile.label,
      mode,
      credentialId: parsed?.credentialId ?? null,
      serverUrl: current.profile.serverUrl,
      roster: {
        agents: current.profile.agents,
        agentId: current.profile.agentId,
        fixedByCredential: mode !== "user-credential",
      },
    },
  };
}

/**
 * Adds one agent to the active credential's roster and declares it.
 *
 * Rejects a duplicate id, an agent credential (which fixes the agent), and an
 * over-full roster with the same errors a host settings surface shows.
 */
export async function addRosterAgent(
  env: NodeJS.ProcessEnv,
  input: { readonly id: unknown; readonly label: unknown },
): Promise<RosterEntry> {
  const id = normalizeAgentIdInput(input.id);
  const label = normalizeLabelInput(input.label);
  const entry: RosterEntry = { id, label };
  await mutateActiveRoster(env, (draft) => {
    if (draft.agents.some((agent) => agent.id === id)) {
      throw new SettingsConfigError("该 agent 已在花名册中。");
    }
    if (draft.agents.length >= MAX_ROSTER_ENTRIES) {
      throw new SettingsConfigError(
        `花名册最多保存 ${String(MAX_ROSTER_ENTRIES)} 个 agent。`,
      );
    }
    if (label !== id && draft.agents.some((agent) => agent.label === label)) {
      throw new SettingsConfigError("该名称已在花名册中。");
    }
    draft.agents = [...draft.agents, entry];
    draft.agentId ??= id;
  });
  return entry;
}

/** Renames one roster agent. */
export async function renameRosterAgent(
  env: NodeJS.ProcessEnv,
  input: { readonly id: unknown; readonly label: unknown },
): Promise<RosterEntry> {
  const id = normalizeAgentIdInput(input.id);
  const label = normalizeLabelInput(input.label);
  await mutateActiveRoster(env, (draft) => {
    const existing = draft.agents.find((agent) => agent.id === id);
    if (existing === undefined) {
      throw new SettingsConfigError("该 agent 不在花名册中。");
    }
    if (
      label !== existing.label &&
      draft.agents.some((agent) => agent.label === label)
    ) {
      throw new SettingsConfigError("该名称已在花名册中。");
    }
    draft.agents = draft.agents.map((agent) =>
      agent.id === id ? { id, label } : agent,
    );
  });
  return { id, label };
}

/**
 * Removes one roster agent.
 *
 * The roster and the declared agent are separate: a profile can declare an
 * agent that has no roster row. Removing an entry therefore only matters for
 * the declaration when it *is* the declared agent — and a `uat-` profile must
 * always declare one, so that removal needs another roster entry to fall back
 * to. Removing any other entry is always allowed.
 */
export async function removeRosterAgent(
  env: NodeJS.ProcessEnv,
  value: unknown,
): Promise<string> {
  const id = normalizeAgentIdInput(value);
  let label = id;
  await mutateActiveRoster(env, (draft) => {
    const existing = draft.agents.find((agent) => agent.id === id);
    if (existing === undefined) {
      throw new SettingsConfigError("该 agent 不在花名册中。");
    }
    const remaining = draft.agents.filter((agent) => agent.id !== id);
    if (draft.agentId === id && remaining.length === 0) {
      throw new SettingsConfigError(
        "用户凭据必须始终声明一个 agent；请先切换到其他 agent，或改用 agent 凭据。",
      );
    }
    label = existing.label;
    draft.agents = remaining;
    if (draft.agentId === id) {
      draft.agentId = remaining[0]?.id ?? null;
    }
  });
  return label;
}

/**
 * Declares one roster agent for subsequent requests.
 *
 * The id is validated against the roster, so a typo cannot silently change the
 * audit subject of every following call.
 */
export async function activateRosterAgent(
  env: NodeJS.ProcessEnv,
  value: unknown,
): Promise<RosterEntry> {
  const id = normalizeAgentIdInput(value);
  let selected: RosterEntry | null = null;
  await mutateActiveRoster(env, (draft) => {
    const existing = draft.agents.find((agent) => agent.id === id);
    if (existing === undefined) {
      throw new SettingsConfigError("该 agent 不在花名册中。");
    }
    draft.agentId = id;
    selected = existing;
  });
  if (selected === null) {
    throw new SettingsConfigError("agent 切换失败。");
  }
  return selected;
}
