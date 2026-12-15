/**
 * Web adapters for the shared workspace ports (local service, I144).
 *
 * The browser keeps exactly today's behaviour: entries live in `localStorage`
 * as `SavedWorkspace` records and a "switch" only disconnects the session so the
 * user can reconnect to the chosen address. Nothing here is privileged, and a
 * browser cannot perform a cross-origin whole-page load, so `canNavigate` is
 * false and `prepare`/`commit` fail closed.
 *
 * This adapter is the reason the shared switcher has no Desktop-specific branch:
 * both hosts receive the same `WorkspaceCatalogPort` shape and only the storage
 * and navigation capability differ.
 */
import {
  MAX_WORKSPACES,
  loadActiveWorkspaceId,
  loadWorkspaces,
  normalizeBaseUrl,
  removeWorkspace,
  rememberWorkspaceUse,
  saveActiveWorkspaceId,
  saveWorkspaces,
  type SavedWorkspace,
} from "../app/workspaces.js";
import {
  WORKSPACE_PORT_CONTRACT_VERSION,
  normalizeLoopbackOrigin,
  normalizeRemoteHttpsOrigin,
  WorkspacePortFailure,
  type WorkspaceCatalogPort,
  type WorkspaceCatalogSnapshot,
  type WorkspaceEntry,
  type WorkspaceKind,
  type WorkspaceNavigationPort,
} from "./workspace-ports.js";

function kindForOrigin(origin: string): WorkspaceKind {
  if (normalizeLoopbackOrigin(origin) !== null) {
    return "loopback";
  }
  return normalizeRemoteHttpsOrigin(origin) !== null ? "remote-https" : "web";
}

/** Projects one `SavedWorkspace` into the shared entry DTO. */
export function toWorkspaceEntry(workspace: SavedWorkspace): WorkspaceEntry {
  return {
    id: workspace.id,
    label: workspace.label,
    origin: workspace.baseUrl,
    kind: kindForOrigin(workspace.baseUrl),
    recentProjectIds: workspace.recentProjectIds,
    lastUsedAt: workspace.lastUsedAt,
  };
}

/** The Web snapshot: entries plus the stored active id, no config version. */
export function readWebSnapshot(
  storage?: Storage,
): WorkspaceCatalogSnapshot {
  return {
    entries: loadWorkspaces(storage).map(toWorkspaceEntry),
    activeId: loadActiveWorkspaceId(storage),
    configVersion: null,
  };
}

/**
 * Creates the `localStorage` catalog adapter.
 *
 * `available` is always true: a browser without storage still keeps the
 * in-memory session working, which is the documented Web degradation.
 */
export function createWebCatalogPort(storage?: Storage): WorkspaceCatalogPort {
  const snapshot = (): WorkspaceCatalogSnapshot => readWebSnapshot(storage);
  return {
    available: true,
    contractVersion: WORKSPACE_PORT_CONTRACT_VERSION,
    // A browser owns its own localStorage catalog; the desktop-only restriction
    // on catalog writes does not apply here (local service).
    canManage: true,
    read: () => Promise.resolve(snapshot()),
    add: (input) => {
      const origin = normalizeBaseUrl(input.origin);
      if (origin === null) {
        return Promise.reject(
          new WorkspacePortFailure("ORIGIN_REJECTED", "请输入不含账号密码的 http(s) 绝对地址。"),
        );
      }
      const current = loadWorkspaces(storage);
      if (current.some((entry) => entry.baseUrl === origin)) {
        return Promise.resolve(snapshot());
      }
      const label = input.label.trim();
      const created: SavedWorkspace = {
        id: `ws_${origin.replace(/[^a-z0-9]/giu, "").slice(0, 24)}`,
        label: label.length === 0 ? origin : label.slice(0, 80),
        baseUrl: origin,
        recentProjectIds: [],
        lastUsedAt: "",
      };
      saveWorkspaces([created, ...current].slice(0, MAX_WORKSPACES), storage);
      return Promise.resolve(snapshot());
    },
    remove: (id) => {
      saveWorkspaces(removeWorkspace(loadWorkspaces(storage), id), storage);
      if (loadActiveWorkspaceId(storage) === id) {
        saveActiveWorkspaceId(null, storage);
      }
      return Promise.resolve(snapshot());
    },
    recordUse: (input) => {
      // The Web catalog is keyed by address, so the current page's own origin
      // creates or updates the entry; `id` only names the entry the UI meant.
      const current = loadWorkspaces(storage);
      const target =
        current.find((entry) => entry.id === input.id) ??
        current.find((entry) => entry.baseUrl === input.origin);
      const baseUrl = target?.baseUrl ?? normalizeBaseUrl(input.origin);
      if (baseUrl === null) {
        return Promise.reject(new WorkspacePortFailure("ORIGIN_REJECTED"));
      }
      saveWorkspaces(
        rememberWorkspaceUse(current, {
          baseUrl,
          projectId: input.projectId,
          ...(target === undefined ? {} : { label: target.label }),
          now: input.now,
        }),
        storage,
      );
      return Promise.resolve(snapshot());
    },
  };
}

/**
 * The Web navigation adapter.
 *
 * A browser switch is a disconnect plus a chosen address in the connect form;
 * `prepare`/`commit` are explicit failures rather than silent no-ops so a
 * caller that expects a Desktop-style switch cannot believe it happened. The
 * shared Console still performs the teardown itself, so Web loses nothing.
 */
export function createWebNavigationPort(): WorkspaceNavigationPort {
  return {
    available: true,
    contractVersion: WORKSPACE_PORT_CONTRACT_VERSION,
    canNavigate: false,
    prepare: (workspaceId: string) => {
      if (workspaceId.trim().length === 0) {
        return Promise.reject(new WorkspacePortFailure("NOT_FOUND"));
      }
      return Promise.reject(new WorkspacePortFailure("BRIDGE_UNAVAILABLE"));
    },
    commit: () => Promise.reject(new WorkspacePortFailure("BRIDGE_UNAVAILABLE")),
  };
}
