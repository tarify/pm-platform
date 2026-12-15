/**
 * Saved workspaces for quick switching (Console).
 *
 * A workspace is an API base URL plus the project IDs last opened against it.
 * Bearer tokens are never persisted: choosing a saved workspace only pre-fills
 * the connection form, the token is still typed for the session.
 */
export const WORKSPACES_STORAGE_KEY = "pm-platform.console.workspaces";
export const ACTIVE_WORKSPACE_STORAGE_KEY =
  "pm-platform.console.active-workspace";
export const MAX_WORKSPACES = 8;
const MAX_FIELD_LENGTH = 512;
const MAX_RECENT_PER_WORKSPACE = 10;

export interface SavedWorkspace {
  readonly id: string;
  readonly label: string;
  readonly baseUrl: string;
  readonly recentProjectIds: readonly string[];
  readonly lastUsedAt: string;
}

function resolveStorage(explicit: Storage | undefined): Storage | null {
  if (explicit !== undefined) {
    return explicit;
  }
  try {
    const candidate = (globalThis as { readonly localStorage?: Storage })
      .localStorage;
    return candidate ?? null;
  } catch {
    return null;
  }
}

function readText(storage: Storage | null, key: string): string | null {
  if (storage === null) {
    return null;
  }
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function writeText(storage: Storage | null, key: string, value: string): void {
  if (storage === null) {
    return;
  }
  try {
    storage.setItem(key, value);
  } catch {
    // Quota or security failures must not break the in-memory session.
  }
}

function cleanText(value: unknown, maxLength = MAX_FIELD_LENGTH): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) {
    return null;
  }
  return trimmed;
}

/** Accepts only absolute http(s) origins without embedded credentials. */
export function normalizeBaseUrl(value: unknown): string | null {
  const text = cleanText(value);
  if (text === null) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return null;
  }
  if (url.username !== "" || url.password !== "") {
    return null;
  }
  return url.origin;
}

function parseWorkspace(value: unknown): SavedWorkspace | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const id = cleanText(record["id"], 64);
  const baseUrl = normalizeBaseUrl(record["baseUrl"]);
  if (id === null || baseUrl === null) {
    return null;
  }
  const recent: string[] = [];
  if (Array.isArray(record["recentProjectIds"])) {
    for (const entry of record["recentProjectIds"]) {
      const cleaned = cleanText(entry);
      if (cleaned !== null && !recent.includes(cleaned)) {
        recent.push(cleaned);
      }
      if (recent.length >= MAX_RECENT_PER_WORKSPACE) {
        break;
      }
    }
  }
  return {
    id,
    label: cleanText(record["label"], 80) ?? baseUrl,
    baseUrl,
    recentProjectIds: recent,
    lastUsedAt: cleanText(record["lastUsedAt"], 40) ?? "",
  };
}

export function parseWorkspaces(raw: string | null): SavedWorkspace[] {
  if (raw === null) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }
  const seen = new Set<string>();
  const result: SavedWorkspace[] = [];
  for (const entry of parsed) {
    const workspace = parseWorkspace(entry);
    if (workspace === null || seen.has(workspace.id)) {
      continue;
    }
    seen.add(workspace.id);
    result.push(workspace);
    if (result.length >= MAX_WORKSPACES) {
      break;
    }
  }
  return result;
}

export function loadWorkspaces(explicit?: Storage): SavedWorkspace[] {
  return parseWorkspaces(
    readText(resolveStorage(explicit), WORKSPACES_STORAGE_KEY),
  );
}

export function saveWorkspaces(
  workspaces: readonly SavedWorkspace[],
  explicit?: Storage,
): void {
  writeText(
    resolveStorage(explicit),
    WORKSPACES_STORAGE_KEY,
    JSON.stringify(workspaces.slice(0, MAX_WORKSPACES)),
  );
}

export function loadActiveWorkspaceId(explicit?: Storage): string | null {
  return cleanText(
    readText(resolveStorage(explicit), ACTIVE_WORKSPACE_STORAGE_KEY),
    64,
  );
}

export function saveActiveWorkspaceId(
  id: string | null,
  explicit?: Storage,
): void {
  const storage = resolveStorage(explicit);
  if (id === null) {
    if (storage === null) {
      return;
    }
    try {
      storage.removeItem(ACTIVE_WORKSPACE_STORAGE_KEY);
    } catch {
      // Ignored: the active workspace is only a convenience.
    }
    return;
  }
  writeText(storage, ACTIVE_WORKSPACE_STORAGE_KEY, id);
}

/**
 * Records that a project was opened against a base URL. The workspace is
 * matched by base URL so an existing entry is reused instead of duplicated.
 */
export function rememberWorkspaceUse(
  workspaces: readonly SavedWorkspace[],
  input: {
    readonly baseUrl: string;
    readonly projectId: string;
    readonly label?: string;
    readonly now: string;
  },
): SavedWorkspace[] {
  const baseUrl = normalizeBaseUrl(input.baseUrl);
  const projectId = cleanText(input.projectId);
  if (baseUrl === null || projectId === null) {
    return [...workspaces];
  }
  const existing = workspaces.find((entry) => entry.baseUrl === baseUrl);
  const recent = [
    projectId,
    ...(existing?.recentProjectIds ?? []).filter((id) => id !== projectId),
  ].slice(0, MAX_RECENT_PER_WORKSPACE);
  const updated: SavedWorkspace = {
    id: existing?.id ?? `ws_${baseUrl.replace(/[^a-z0-9]/giu, "").slice(0, 24)}`,
    label: cleanText(input.label, 80) ?? existing?.label ?? baseUrl,
    baseUrl,
    recentProjectIds: recent,
    lastUsedAt: input.now,
  };
  return [updated, ...workspaces.filter((entry) => entry.id !== updated.id)].slice(
    0,
    MAX_WORKSPACES,
  );
}

export function removeWorkspace(
  workspaces: readonly SavedWorkspace[],
  id: string,
): SavedWorkspace[] {
  return workspaces.filter((entry) => entry.id !== id);
}

/**
 * Relative "last used" wording shared by the connect page and the switcher, so
 * the same workspace never reads differently in the two places. An empty or
 * unparsable timestamp has no relative form and returns null.
 */
export function describeLastUse(
  value: string,
  now: number = Date.now(),
): string | null {
  if (value.length === 0) {
    return null;
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    return null;
  }
  const minutes = Math.max(0, Math.floor((now - parsed) / 60_000));
  if (minutes < 1) {
    return "刚刚使用";
  }
  if (minutes < 60) {
    return `${String(minutes)} 分钟前使用`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${String(hours)} 小时前使用`;
  }
  return `${String(Math.floor(hours / 24))} 天前使用`;
}

/** Derives the saved workspace that matches the controller's current base URL. */
export function workspaceForBaseUrl(
  workspaces: readonly SavedWorkspace[],
  baseUrl: string,
): SavedWorkspace | null {
  const normalized = normalizeBaseUrl(baseUrl);
  if (normalized === null) {
    return null;
  }
  return workspaces.find((entry) => entry.baseUrl === normalized) ?? null;
}
