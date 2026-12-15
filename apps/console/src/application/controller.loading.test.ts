// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  ApiAuditEventList,
  ApiAuditEventRecord,
  ApiBrief,
  ApiEntityList,
  ApiEntityRecord,
  ListQuery,
  PmClient,
} from "@pm-platform/sdk";
import { createConsoleController } from "./controller.js";
import type { ConsoleController } from "../contracts.js";
import { MAX_LIST_PAGES } from "./loader.js";

const PROJECT_ID = "prj_1";
const REVISION = 7;
const T0 = "2026-01-01T00:00:00.000Z";

function briefRecord(id: string): ApiEntityRecord<ApiBrief> {
  const data: ApiBrief = {
    id,
    title: `Brief ${id}`,
    statement: `Statement ${id}`,
    summary: null,
    status: "captured",
    expectations: [],
    itemIds: [],
    decisionIds: [],
    milestoneId: null,
    createdAt: T0,
    updatedAt: T0,
  };
  return {
    projectId: PROJECT_ID,
    entityType: "brief",
    entityId: id,
    data,
    createdAt: T0,
    updatedAt: T0,
    version: 1,
  };
}

function auditEvent(sequence: number): ApiAuditEventRecord {
  return {
    sequence,
    eventId: `evt_${sequence}`,
    projectId: PROJECT_ID,
    revision: sequence,
    action: "item.write",
    actor: { actorId: "prin_1", actorKind: "user", onBehalfOf: null },
    entityType: "item",
    entityId: "item_1",
    occurredAt: T0,
  };
}

interface BriefPagesOptions {
  readonly pages: (
    query: ListQuery,
  ) => Promise<ApiEntityList<ApiBrief>>;
  readonly auditPages?: (
    query: ListQuery,
  ) => Promise<ApiAuditEventList>;
  readonly queries?: ListQuery[];
  readonly auditQueries?: ListQuery[];
}

function clientWithBriefPages(options: BriefPagesOptions): PmClient {
  return {
    getProject: () =>
      Promise.resolve({
        project: {
          id: PROJECT_ID,
          tenantId: "tenant_1",
          name: "Project",
          objective: null,
          createdAt: T0,
          updatedAt: T0,
        },
        revision: REVISION,
      }),
    listBriefs: (_projectId: string, query?: ListQuery) => {
      if (query !== undefined) {
        options.queries?.push(query);
      }
      return options.pages(query ?? {});
    },
    listItems: () => Promise.resolve({ items: [], nextCursor: null }),
    listMilestones: () => Promise.resolve({ items: [], nextCursor: null }),
    listReleases: () => Promise.resolve({ items: [], nextCursor: null }),
    listDecisions: () => Promise.resolve({ items: [], nextCursor: null }),
    listAuditEvents: (_projectId: string, query?: ListQuery) => {
      if (query !== undefined) {
        options.auditQueries?.push(query);
      }
      if (options.auditPages !== undefined) {
        return options.auditPages(query ?? {});
      }
      return Promise.resolve({ items: [], nextCursor: null });
    },
    getConsoleSession: () =>
      Promise.resolve({
        principal: { kind: "user", displayName: "Test User" },
        session: { kind: "token", expiresAt: null },
        projects: [],
      }),
  } as unknown as PmClient;
}

let controller: ConsoleController | null = null;

beforeEach(() => {
  window.location.hash = "";
});

afterEach(() => {
  controller?.destroy();
  controller = null;
});

async function openProjectWith(client: PmClient): Promise<void> {
  controller = createConsoleController({
    clientFactory: () => client,
    idGenerator: () => "generated",
    now: () => new Date(T0),
  });
  await controller.actions.connect({
    apiBaseUrl: "https://pm.example.test",
    token: "test-token",
  });
  await controller.actions.openProject(PROJECT_ID);
}

describe("bounded project data loading", () => {
  it("marks a collection complete only when nextCursor becomes null", async () => {
    const queries: ListQuery[] = [];
    const pages: Readonly<Record<string, ApiEntityList<ApiBrief>>> = {
      start: { items: [briefRecord("b1")], nextCursor: "cursor-1" },
      "cursor-1": { items: [briefRecord("b2")], nextCursor: null },
    };
    const client = clientWithBriefPages({
      queries,
      pages: (query) => {
        const key = query.cursor ?? "start";
        const page = pages[key];
        if (page === undefined) {
          throw new Error(`Unexpected cursor ${key}`);
        }
        return Promise.resolve(page);
      },
    });

    await openProjectWith(client);

    const model = controller?.getModel();
    expect(model?.briefs.complete).toBe(true);
    expect(model?.briefs.records.map((record) => record.data.id)).toEqual([
      "b1",
      "b2",
    ]);
    expect(queries).toEqual([
      { limit: 100 },
      { limit: 100, cursor: "cursor-1" },
    ]);
  });

  it("stops at the page cap and reports complete=false instead of pretending", async () => {
    let served = 0;
    const queries: ListQuery[] = [];
    const client = clientWithBriefPages({
      queries,
      pages: () => {
        served += 1;
        return Promise.resolve({
          items: [briefRecord(`b${served}`)],
          nextCursor: `cursor-${served}`,
        });
      },
    });

    await openProjectWith(client);

    const model = controller?.getModel();
    expect(model?.briefs.complete).toBe(false);
    expect(model?.briefs.records).toHaveLength(MAX_LIST_PAGES);
    expect(served).toBe(MAX_LIST_PAGES);
    expect(queries).toHaveLength(MAX_LIST_PAGES);
    expect(queries.every((query) => query.limit === 100)).toBe(true);
  });

  it("stops on a repeated cursor and leaves the collection incomplete", async () => {
    let served = 0;
    const client = clientWithBriefPages({
      pages: () => {
        served += 1;
        return Promise.resolve({
          items: [briefRecord(`b${served}`)],
          nextCursor: "repeated-cursor",
        });
      },
    });

    await openProjectWith(client);

    const model = controller?.getModel();
    expect(model?.briefs.complete).toBe(false);
    expect(served).toBe(2);
    expect(model?.briefs.records).toHaveLength(2);
  });

  it("loads activity through the same bounded pagination contract", async () => {
    const auditQueries: ListQuery[] = [];
    const pages: Readonly<Record<string, ApiAuditEventList>> = {
      start: { items: [auditEvent(1), auditEvent(2)], nextCursor: "audit-1" },
      "audit-1": { items: [auditEvent(3)], nextCursor: null },
    };
    const client = clientWithBriefPages({
      pages: () => Promise.resolve({ items: [], nextCursor: null }),
      auditQueries,
      auditPages: (query) => {
        const key = query.cursor ?? "start";
        const page = pages[key];
        if (page === undefined) {
          throw new Error(`Unexpected cursor ${key}`);
        }
        return Promise.resolve(page);
      },
    });

    await openProjectWith(client);

    const activity = controller?.getModel().activity;
    expect(activity?.complete).toBe(true);
    expect(activity?.records.map((record) => record.sequence)).toEqual([
      1, 2, 3,
    ]);
    expect(activity?.records[0]?.action).toBe("item.write");
    expect(auditQueries).toEqual([
      { limit: 100 },
      { limit: 100, cursor: "audit-1" },
    ]);
  });

  it("loads all five collections for a project", async () => {
    const calls: string[] = [];
    const client = {
      getProject: () => {
        calls.push("project");
        return Promise.resolve({
          project: {
            id: PROJECT_ID,
            tenantId: "tenant_1",
            name: "Project",
            objective: null,
            createdAt: T0,
            updatedAt: T0,
          },
          revision: REVISION,
        });
      },
      listBriefs: () => {
        calls.push("briefs");
        return Promise.resolve({ items: [], nextCursor: null });
      },
      listItems: () => {
        calls.push("items");
        return Promise.resolve({ items: [], nextCursor: null });
      },
      listMilestones: () => {
        calls.push("milestones");
        return Promise.resolve({ items: [], nextCursor: null });
      },
      listReleases: () => {
        calls.push("releases");
        return Promise.resolve({ items: [], nextCursor: null });
      },
      listDecisions: () => {
        calls.push("decisions");
        return Promise.resolve({ items: [], nextCursor: null });
      },
      listAuditEvents: () => {
        calls.push("activity");
        return Promise.resolve({ items: [], nextCursor: null });
      },
      getConsoleSession: () =>
        Promise.resolve({
          principal: { kind: "user", displayName: "Test User" },
          session: { kind: "token", expiresAt: null },
          projects: [],
        }),
    } as unknown as PmClient;

    await openProjectWith(client);

    expect(new Set(calls)).toEqual(
      new Set([
        "project",
        "briefs",
        "items",
        "milestones",
        "releases",
        "decisions",
        "activity",
      ]),
    );
    const model = controller?.getModel();
    expect(model?.briefs.complete).toBe(true);
    expect(model?.items.complete).toBe(true);
    expect(model?.milestones.complete).toBe(true);
    expect(model?.releases.complete).toBe(true);
    expect(model?.activity.complete).toBe(true);
  });
});