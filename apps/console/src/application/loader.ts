/**
 * Bounded project data loading for the console (Console).
 *
 * Every collection is read with explicit `limit=100` pages and a hard page cap.
 * A collection is only `complete` when the server reports `nextCursor: null`
 * within the cap; hitting the cap or a malformed/repeated cursor yields
 * `complete: false` instead of pretending the partial snapshot is complete.
 *
 * All passes share an `isCurrent` guard owned by the controller. When a project
 * switch, refresh or destroy supersedes a load, the loader stops early and
 * throws `StaleProjectLoad` so no stale page can reach the model.
 */
import { PmApiError } from "@pm-platform/sdk";
import type {
  ApiAuditEventRecord,
  ApiBrief,
  ApiDecision,
  ApiEntityList,
  ApiItem,
  ApiMembershipListItem,
  ApiMilestone,
  ApiProjectCapabilities,
  ApiProjectSnapshot,
  ApiRelease,
  ListQuery,
  PmClient,
} from "@pm-platform/sdk";
import type {
  AuditCollection,
  EntityCollection,
  MembershipCollection,
} from "../contracts.js";

export const LIST_PAGE_SIZE = 100;
export const MAX_LIST_PAGES = 20;

/** Thrown when a controller-owned load generation has been superseded. */
export class StaleProjectLoad extends Error {
  constructor() {
    super("The project load was superseded.");
    this.name = "StaleProjectLoad";
  }
}

/**
 * Outcome of the membership read. It is deliberately not an error: reading
 * memberships only needs `project.read`, and a failure here must never take the
 * whole project view down with it.
 */
export type MembershipRead = "ok" | "forbidden" | "failed";

/**
 * The capabilities read is advisory UI evidence (button visibility), never an
 * authorization decision: every write is re-authorized server-side. A failure
 * therefore degrades to `failed`/null instead of failing the whole load.
 */
export type CapabilitiesRead = "ok" | "failed";

export interface ProjectData {
  readonly snapshot: ApiProjectSnapshot;
  readonly briefs: EntityCollection<ApiBrief>;
  readonly items: EntityCollection<ApiItem>;
  readonly milestones: EntityCollection<ApiMilestone>;
  readonly releases: EntityCollection<ApiRelease>;
  readonly decisions: EntityCollection<ApiDecision>;
  readonly activity: AuditCollection;
  readonly memberships: MembershipCollection;
  readonly membershipRead: MembershipRead;
  readonly capabilities: ApiProjectCapabilities | null;
  readonly capabilitiesRead: CapabilitiesRead;
}

interface Page<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}

function assertCurrent(isCurrent: () => boolean): void {
  if (!isCurrent()) {
    throw new StaleProjectLoad();
  }
}

/**
 * Reads every page until `nextCursor` is null or the page cap is reached.
 * Cursor strings are treated as opaque; a repeated cursor terminates the scan
 * so a misbehaving server cannot trap the console in an infinite loop.
 */
async function loadBounded<T>(
  fetchPage: (query: ListQuery) => Promise<Page<T>>,
  isCurrent: () => boolean,
): Promise<{ readonly records: T[]; readonly complete: boolean }> {
  const records: T[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  let complete = false;

  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    assertCurrent(isCurrent);
    const query: ListQuery =
      cursor === null ? { limit: LIST_PAGE_SIZE } : { limit: LIST_PAGE_SIZE, cursor };
    const result = await fetchPage(query);
    assertCurrent(isCurrent);

    if (!Array.isArray(result.items)) {
      return { records, complete: false };
    }
    for (const entry of result.items as readonly T[]) {
      records.push(entry);
    }

    const next = result.nextCursor;
    if (next === null) {
      complete = true;
      break;
    }
    if (typeof next !== "string" || next.length === 0) {
      break;
    }
    if (seenCursors.has(next)) {
      break;
    }
    seenCursors.add(next);
    cursor = next;
  }

  return { records, complete };
}

async function loadEntities<T>(
  fetchPage: (query: ListQuery) => Promise<ApiEntityList<T>>,
  isCurrent: () => boolean,
): Promise<EntityCollection<T>> {
  const page = await loadBounded(
    (query) => fetchPage(query),
    isCurrent,
  );
  return {
    records: page.records,
    complete: page.complete,
  };
}

/**
 * Bounded membership read that never fails the project load.
 *
 * Listing memberships only requires `project.read`, so a 403 here is proof that
 * the caller cannot even see the roster, and any other failure is reported as
 * `failed` rather than being flattened into an empty list that would read as
 * "this project has no members".
 */
async function loadMemberships(
  client: PmClient,
  projectId: string,
  isCurrent: () => boolean,
): Promise<{
  readonly memberships: MembershipCollection;
  readonly read: MembershipRead;
}> {
  try {
    const page = await loadBounded<ApiMembershipListItem>(
      (query) => client.listMemberships(projectId, query),
      isCurrent,
    );
    return {
      memberships: { records: page.records, complete: page.complete },
      read: "ok",
    };
  } catch (error) {
    if (error instanceof StaleProjectLoad) {
      throw error;
    }
    // A superseded load must still not resolve with a stale verdict.
    assertCurrent(isCurrent);
    return {
      memberships: { records: [], complete: true },
      read:
        error instanceof PmApiError && error.status === 403
          ? "forbidden"
          : "failed",
    };
  }
}

async function loadCapabilities(
  client: PmClient,
  projectId: string,
  isCurrent: () => boolean,
): Promise<{
  readonly capabilities: ApiProjectCapabilities | null;
  readonly read: CapabilitiesRead;
}> {
  try {
    const capabilities = await client.getCapabilities(projectId);
    assertCurrent(isCurrent);
    return { capabilities, read: "ok" };
  } catch (error) {
    if (error instanceof StaleProjectLoad) {
      throw error;
    }
    assertCurrent(isCurrent);
    return { capabilities: null, read: "failed" };
  }
}

export async function loadProjectData(
  client: PmClient,
  projectId: string,
  isCurrent: () => boolean,
): Promise<ProjectData> {
  const snapshotPromise = client.getProject(projectId);
  const briefsPromise = loadEntities<ApiBrief>(
    (query) => client.listBriefs(projectId, query),
    isCurrent,
  );
  const itemsPromise = loadEntities<ApiItem>(
    (query) => client.listItems(projectId, query),
    isCurrent,
  );
  const milestonesPromise = loadEntities<ApiMilestone>(
    (query) => client.listMilestones(projectId, query),
    isCurrent,
  );
  const releasesPromise = loadEntities<ApiRelease>(
    (query) => client.listReleases(projectId, query),
    isCurrent,
  );
  const decisionsPromise = loadEntities<ApiDecision>(
    (query) => client.listDecisions(projectId, query),
    isCurrent,
  );
  const activityPromise = loadBounded<ApiAuditEventRecord>(
    (query) => client.listAuditEvents(projectId, query),
    isCurrent,
  );
  const membershipsPromise = loadMemberships(client, projectId, isCurrent);
  const capabilitiesPromise = loadCapabilities(client, projectId, isCurrent);

  // Attach handlers to every request at once: if the project read fails, no
  // page promise is left orphaned as an unhandled rejection.
  const [
    snapshot,
    briefs,
    items,
    milestones,
    releases,
    decisions,
    activity,
    membershipLoad,
    capabilityLoad,
  ] = await Promise.all([
    snapshotPromise,
    briefsPromise,
    itemsPromise,
    milestonesPromise,
    releasesPromise,
    decisionsPromise,
    activityPromise,
    membershipsPromise,
    capabilitiesPromise,
  ]);
  assertCurrent(isCurrent);

  return {
    snapshot,
    briefs,
    items,
    milestones,
    releases,
    decisions,
    activity: {
      records: activity.records,
      complete: activity.complete,
    },
    memberships: membershipLoad.memberships,
    membershipRead: membershipLoad.read,
    capabilities: capabilityLoad.capabilities,
    capabilitiesRead: capabilityLoad.read,
  };
}