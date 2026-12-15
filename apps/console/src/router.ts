/**
 * Hash router for the unified console (I012, Console).
 *
 * The URL only ever carries stable entity IDs and the closed-set items-view
 * filter hint: no token, actor, tenant, role or audit context is accepted from
 * any part of the hash. Parsing is total: any malformed deep link falls back to
 * `#/welcome` instead of throwing, so a stale bookmark can never crash the
 * application shell.
 */
import type {
  AdminSection,
  ConsoleRoute,
  ConsoleSection,
  ItemsRouteFilter,
} from "./contracts.js";
import { ADMIN_SECTIONS } from "./contracts.js";
import { AGENT_AUTHORIZE_PATH } from "./app/agent-authorize-state.js";

const ITEMS_ROUTE_FILTERS: readonly ItemsRouteFilter[] = [
  "attention",
  "active",
  "todo",
  "in_progress",
  "done",
  "cancelled",
];

function isItemsRouteFilter(value: string): value is ItemsRouteFilter {
  return (ITEMS_ROUTE_FILTERS as readonly string[]).includes(value);
}

const PROJECT_SECTIONS = [
  "overview",
  "briefs",
  "items",
  "milestones",
  "releases",
  "activity",
  "decisions",
  "members",
  "audit",
  "agents",
] as const;

type ProjectSection = (typeof PROJECT_SECTIONS)[number];

function isProjectSection(value: string): value is ProjectSection {
  return (PROJECT_SECTIONS as readonly string[]).includes(value);
}

function isAdminSection(value: string): value is AdminSection {
  return (ADMIN_SECTIONS as readonly string[]).includes(value);
}

export function adminHash(section: AdminSection): string {
  return `#/admin/${section}`;
}

export const WELCOME_ROUTE: ConsoleRoute = {
  section: "welcome",
  projectId: null,
  itemId: null,
};

function welcome(): ConsoleRoute {
  return WELCOME_ROUTE;
}

/**
 * Builds the canonical hash for a console route.
 *
 * `welcome` ignores any project/item argument. A project section requires a
 * non-empty project ID; without one the caller gets the welcome hash rather
 * than a partially-formed link. An item ID is only meaningful on `items`.
 */
export function consoleHash(
  section: ConsoleSection,
  projectId?: string | null,
  itemId?: string | null,
  filter?: string | null,
): string {
  if (section !== "welcome" && isProjectSection(section)) {
    const project = projectId?.trim() ?? "";
    if (project.length > 0) {
      const base = `#/projects/${encodeURIComponent(project)}/${section}`;
      if (section === "items") {
        const item = itemId?.trim() ?? "";
        if (item.length > 0) {
          return `${base}/${encodeURIComponent(item)}`;
        }
        if (filter !== null && filter !== undefined && isItemsRouteFilter(filter)) {
          return `${base}?filter=${filter}`;
        }
      }
      return base;
    }
  }
  return "#/welcome";
}

/**
 * A route segment must decode to a usable stable ID. Core IDs are opaque
 * strings without surrounding whitespace, so empty, dot-only, whitespace-padded
 * and control-character segments are rejected before they reach the SDK.
 */
function isStableSegment(value: string | undefined): value is string {
  if (value === undefined) {
    return false;
  }
  if (value.length === 0 || value !== value.trim()) {
    return false;
  }
  if (value === "." || value === "..") {
    return false;
  }
  return !/[\u0000-\u001f\u007f]/u.test(value);
}

function splitPath(raw: string): string[] | null {
  if (!raw.startsWith("/")) {
    return null;
  }
  const withoutLeadingSlash = raw.slice(1);
  if (withoutLeadingSlash.length === 0) {
    return null;
  }
  const segments = withoutLeadingSlash.split("/");
  return segments;
}

/**
 * Parses a console hash. Accepts the hash with or without its leading `#`.
 * Anything unknown, ambiguous or malformed becomes the welcome route.
 */
export function parseConsoleRoute(hash: string): ConsoleRoute {
  if (typeof hash !== "string") {
    return welcome();
  }

  const hashIndex = hash.indexOf("#");
  const raw = hashIndex >= 0 ? hash.slice(hashIndex + 1) : hash;

  if (raw.length === 0 || raw === "/") {
    return welcome();
  }
  // Nested fragments are never part of the contract.
  if (raw.includes("#")) {
    return welcome();
  }

  const queryIndex = raw.indexOf("?");
  const path = queryIndex >= 0 ? raw.slice(0, queryIndex) : raw;
  const query = queryIndex >= 0 ? raw.slice(queryIndex + 1) : null;
  // `#/agent-authorize` carries the CLI's OAuth-style request in its query
  // (browser authorization). It is the only route allowed to do so, and its parameters are
  // validated by the authorization page itself before any request is made.
  if (path === AGENT_AUTHORIZE_PATH) {
    return { section: "agent-authorize", projectId: null, itemId: null };
  }
  if (query !== null && !/^filter=[a-z_]+$/u.test(query)) {
    return welcome();
  }

  const segments = splitPath(path);
  if (segments === null) {
    return welcome();
  }

  const decoded: string[] = [];
  for (const segment of segments) {
    if (segment.length === 0) {
      return welcome();
    }
    try {
      decoded.push(decodeURIComponent(segment));
    } catch {
      return welcome();
    }
  }

  const first = decoded[0];
  if (first === "welcome") {
    return welcome();
  }
  if (first === "admin") {
    if (decoded.length !== 2 || query !== null) {
      return welcome();
    }
    const adminSection = decoded[1];
    if (adminSection === undefined || !isAdminSection(adminSection)) {
      return welcome();
    }
    return {
      section: "admin",
      projectId: null,
      itemId: null,
      adminSection,
    };
  }
  if (first !== "projects") {
    return welcome();
  }

  if (decoded.length !== 3 && decoded.length !== 4) {
    return welcome();
  }

  const projectId = decoded[1];
  const section = decoded[2];
  if (!isStableSegment(projectId) || section === undefined) {
    return welcome();
  }
  if (!isProjectSection(section)) {
    return welcome();
  }

  if (query !== null) {
    if (section !== "items" || decoded.length !== 3) {
      return welcome();
    }
    const filter = query.slice("filter=".length);
    if (!isItemsRouteFilter(filter)) {
      return welcome();
    }
    return { section, projectId, itemId: null, filter };
  }

  if (decoded.length === 3) {
    return { section, projectId, itemId: null };
  }

  if (section !== "items") {
    return welcome();
  }

  const itemId = decoded[3];
  if (!isStableSegment(itemId)) {
    return welcome();
  }

  return { section, projectId, itemId };
}

/** Compares two parsed routes field by field. */
export function sameConsoleRoute(
  left: ConsoleRoute,
  right: ConsoleRoute,
): boolean {
  return (
    left.section === right.section &&
    left.projectId === right.projectId &&
    left.itemId === right.itemId &&
    (left.filter ?? null) === (right.filter ?? null) &&
    (left.adminSection ?? null) === (right.adminSection ?? null)
  );
}
