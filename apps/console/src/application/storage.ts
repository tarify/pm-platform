/**
 * Minimal, failure-tolerant local preferences for the console (Console).
 *
 * Only two values are ever persisted:
 * - the API base URL;
 * - the most recent project IDs (bounded, de-duplicated).
 *
 * Bearer tokens, project snapshots and writable PM data are deliberately never
 * written here. A disabled, full or throwing `localStorage` must not break the
 * application: reads fall back to empty memory state and writes are ignored.
 */

export const API_BASE_URL_STORAGE_KEY = "pm-platform.console.api-base-url";
export const RECENT_PROJECT_IDS_STORAGE_KEY =
  "pm-platform.console.recent-project-ids";
export const MAX_RECENT_PROJECTS = 10;
const MAX_STORED_ID_LENGTH = 512;

function resolveStorage(explicit: Storage | undefined): Storage | null {
  if (explicit !== undefined) {
    return explicit;
  }
  try {
    const candidate = (globalThis as { readonly localStorage?: Storage })
      .localStorage;
    return candidate ?? null;
  } catch {
    // Accessing localStorage can throw (blocked cookies, sandboxed iframe).
    return null;
  }
}

function safeGet(storage: Storage | null, key: string): string | null {
  if (storage === null) {
    return null;
  }
  try {
    const value = storage.getItem(key);
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

function safeSet(storage: Storage | null, key: string, value: string): void {
  if (storage === null) {
    return;
  }
  try {
    storage.setItem(key, value);
  } catch {
    // Quota/security failures are non-fatal for the in-memory session.
  }
}

function normalizeStoredId(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_STORED_ID_LENGTH) {
    return null;
  }
  return trimmed;
}

/**
 * Parses a persisted recent-project list. Malformed JSON, non-arrays, non-string
 * entries, duplicates and out-of-bound values are all tolerated.
 */
export function parseRecentProjectIds(raw: string | null): string[] {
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
  const result: string[] = [];
  for (const entry of parsed) {
    const id = normalizeStoredId(entry);
    if (id === null || seen.has(id)) {
      continue;
    }
    seen.add(id);
    result.push(id);
    if (result.length >= MAX_RECENT_PROJECTS) {
      break;
    }
  }
  return result;
}

export class ConsoleStorage {
  private readonly storage: Storage | null;
  private recent: string[];

  constructor(explicit?: Storage) {
    this.storage = resolveStorage(explicit);
    this.recent = parseRecentProjectIds(
      safeGet(this.storage, RECENT_PROJECT_IDS_STORAGE_KEY),
    );
  }

  getApiBaseUrl(): string | null {
    const value = safeGet(this.storage, API_BASE_URL_STORAGE_KEY);
    if (value === null) {
      return null;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  setApiBaseUrl(value: string): void {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return;
    }
    safeSet(this.storage, API_BASE_URL_STORAGE_KEY, trimmed);
  }

  getRecentProjectIds(): readonly string[] {
    return [...this.recent];
  }

  /**
   * Moves `projectId` to the front, de-duplicates and keeps the last 10 IDs.
   * The in-memory list is updated even when persistence is unavailable.
   */
  rememberProject(projectId: string): readonly string[] {
    const id = normalizeStoredId(projectId);
    if (id !== null) {
      this.recent = [
        id,
        ...this.recent.filter((entry) => entry !== id),
      ].slice(0, MAX_RECENT_PROJECTS);
      safeSet(
        this.storage,
        RECENT_PROJECT_IDS_STORAGE_KEY,
        JSON.stringify(this.recent),
      );
    }
    return [...this.recent];
  }
}