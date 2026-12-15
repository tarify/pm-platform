import type { ItemsFilterState, Marker } from "./ItemsView.js";

export type SavedFilters = Pick<
  ItemsFilterState,
  | "keyword"
  | "status"
  | "kind"
  | "priority"
  | "milestone"
  | "brief"
  | "markers"
  | "sort"
  | "dir"
  | "group"
>;

export interface SavedView {
  readonly id: string;
  readonly name: string;
  readonly filters: SavedFilters;
}

const BASE: SavedFilters = {
  keyword: "",
  status: "all",
  kind: "all",
  priority: "all",
  milestone: "all",
  brief: "all",
  markers: [],
  sort: "id",
  dir: "desc",
  group: "none",
};

/** Presets mirroring the confirmed prototype; markers stand in for tags. */
export const PRESET_VIEWS: readonly SavedView[] = [
  { id: "preset-blocked", name: "被阻塞", filters: { ...BASE, markers: ["blocked"] } },
  {
    id: "preset-urgent-open",
    name: "紧急且未完成",
    filters: { ...BASE, priority: "urgent", markers: ["open"] },
  },
  { id: "preset-progress", name: "进行中", filters: { ...BASE, status: "in_progress" } },
  { id: "preset-unscheduled", name: "未排期", filters: { ...BASE, milestone: "none" } },
  { id: "preset-open-deps", name: "有未完成依赖", filters: { ...BASE, markers: ["deps"] } },
  { id: "preset-done", name: "已完成", filters: { ...BASE, status: "done" } },
];

function storageKey(projectId: string): string {
  return `pm-console-saved-views:${projectId}`;
}

function isMarker(value: unknown): value is Marker {
  return (
    value === "blocked" ||
    value === "deps" ||
    value === "unscheduled" ||
    value === "open"
  );
}

function parseFilters(value: unknown): SavedFilters | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const markers = Array.isArray(record["markers"])
    ? record["markers"].filter(isMarker)
    : [];
  const text = (key: string, fallback: string): string =>
    typeof record[key] === "string" ? record[key] : fallback;
  return {
    keyword: text("keyword", ""),
    status: text("status", "all"),
    kind: text("kind", "all"),
    priority: text("priority", "all"),
    milestone: text("milestone", "all"),
    brief: text("brief", "all"),
    markers,
    sort: (["id", "title", "priority", "status", "updated"] as const).includes(
      record["sort"] as never,
    )
      ? (record["sort"] as SavedFilters["sort"])
      : "id",
    dir: record["dir"] === "asc" ? "asc" : "desc",
    group: (["none", "status", "milestone", "priority", "kind"] as const).includes(
      record["group"] as never,
    )
      ? (record["group"] as SavedFilters["group"])
      : "none",
  };
}

/** Saved views are pure view state: localStorage, never the server, no secrets. */
export function loadSavedViews(projectId: string): readonly SavedView[] {
  if (projectId === "") {
    return [];
  }
  try {
    const raw = globalThis.localStorage?.getItem(storageKey(projectId));
    if (raw === null || raw === undefined) {
      return [];
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const views: SavedView[] = [];
    for (const entry of parsed) {
      if (typeof entry !== "object" || entry === null) {
        continue;
      }
      const record = entry as Record<string, unknown>;
      const filters = parseFilters(record["filters"]);
      if (
        typeof record["id"] === "string" &&
        typeof record["name"] === "string" &&
        filters !== null
      ) {
        views.push({ id: record["id"], name: record["name"], filters });
      }
    }
    return views.slice(-12);
  } catch {
    return [];
  }
}

export function persistSavedViews(
  projectId: string,
  views: readonly SavedView[],
): void {
  if (projectId === "") {
    return;
  }
  try {
    globalThis.localStorage?.setItem(storageKey(projectId), JSON.stringify(views));
  } catch {
    // Storage may be unavailable (private mode); saved views stay in memory.
  }
}