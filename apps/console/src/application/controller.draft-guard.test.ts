// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  ApiBrief,
  ApiEntityRecord,
  ApiItem,
  ApiMilestone,
  ApiProjectSnapshot,
  ListQuery,
  PmClient,
} from "@pm-platform/sdk";
import { createConsoleController } from "./controller.js";
import type { ConsoleController } from "../contracts.js";

const PROJECT_ID = "prj_1";
const OTHER_PROJECT_ID = "prj_2";
const T0 = "2026-01-01T00:00:00.000Z";

function snapshot(projectId: string, revision: number): ApiProjectSnapshot {
  return {
    project: {
      id: projectId,
      tenantId: "tenant_1",
      name: `Project ${projectId}`,
      objective: null,
      createdAt: T0,
      updatedAt: T0,
    },
    revision,
  };
}

function item(
  id: string,
  milestoneId: string,
  status: ApiItem["status"],
): ApiItem {
  return {
    id,
    kind: "feature",
    status,
    priority: "medium",
    title: `Item ${id}`,
    objective: null,
    parentId: null,
    originBriefId: `brief_${id}`,
    dependencies: [],
    milestoneId,
    branch: null,
    acceptance: [],
    blocked: false,
    blockReason: null,
    completion: null,
    createdAt: T0,
    updatedAt: T0,
  };
}

function milestone(id: string): ApiMilestone {
  return {
    id,
    name: `Milestone ${id}`,
    objective: null,
    targetDate: null,
    status: "open",
    createdAt: T0,
    updatedAt: T0,
  };
}

function entityRecord<T>(
  entityType: "brief" | "item" | "milestone",
  data: T & { readonly id: string },
): ApiEntityRecord<T> {
  return {
    projectId: PROJECT_ID,
    entityType,
    entityId: data.id,
    data,
    createdAt: T0,
    updatedAt: T0,
    version: 1,
  };
}

interface MockOptions {
  readonly items?: readonly ApiItem[];
  readonly milestones?: readonly ApiMilestone[];
  readonly revisions?: Readonly<Record<string, number>>;
}

function createMock(options: MockOptions = {}): PmClient {
  const revisions = options.revisions ?? {};
  const items = (options.items ?? []).map((entry) =>
    entityRecord("item", entry),
  );
  const milestones = (options.milestones ?? []).map((entry) =>
    entityRecord("milestone", entry),
  );
  return {
    getProject: (projectId: string) =>
      Promise.resolve(
        snapshot(projectId, revisions[projectId] ?? 3),
      ),
    listBriefs: (_projectId: string, query?: ListQuery) => {
      void query;
      const briefs = new Map<string, ApiBrief>();
      for (const entry of options.items ?? []) {
        if (entry.originBriefId === null) {
          continue;
        }
        briefs.set(entry.originBriefId, {
          id: entry.originBriefId,
          title: `Brief ${entry.originBriefId}`,
          statement: "The original words.",
          summary: null,
          status: "shaped",
          expectations: [],
          itemIds: [entry.id],
          decisionIds: [],
          milestoneId: entry.milestoneId,
          createdAt: T0,
          updatedAt: T0,
        });
      }
      return Promise.resolve({
        items: [...briefs.values()].map((entry) =>
          entityRecord("brief", entry),
        ),
        nextCursor: null,
      });
    },
    listItems: () => Promise.resolve({ items, nextCursor: null }),
    listMilestones: () =>
      Promise.resolve({ items: milestones, nextCursor: null }),
    listReleases: () => Promise.resolve({ items: [], nextCursor: null }),
    listDecisions: () => Promise.resolve({ items: [], nextCursor: null }),
    listAuditEvents: () =>
      Promise.resolve({ items: [], nextCursor: null }),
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
  window.localStorage.clear();
});

afterEach(() => {
  controller?.destroy();
  controller = null;
});

async function connectReady(
  client: PmClient,
  projectId = PROJECT_ID,
): Promise<void> {
  controller = createConsoleController({
    clientFactory: () => client,
    idGenerator: (() => {
      let sequence = 0;
      return () => {
        sequence += 1;
        return `gen-${sequence}`;
      };
    })(),
    now: () => new Date(T0),
  });
  await controller.actions.connect({
    apiBaseUrl: "https://pm.example.test",
    token: "test-token",
  });
  await controller.actions.openProject(projectId);
}

function dirtyBrief(title = "Unsaved title"): void {
  controller?.actions.openDialog({ type: "brief-create" });
  controller?.actions.updateDraft("brief", {
    title,
    statement: "Unsaved statement.",
  });
}

async function simulateHashChange(hash: string): Promise<void> {
  window.location.hash = hash;
  window.dispatchEvent(new Event("hashchange"));
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

describe("dirty-draft project leave guard", () => {
  it("blocks browser Back to welcome and restores the canonical project hash", async () => {
    await connectReady(createMock());
    dirtyBrief();

    await simulateHashChange("#/welcome");

    const model = controller?.getModel();
    expect(model?.projectId).toBe(PROJECT_ID);
    expect(model?.route).toEqual({
      section: "overview",
      projectId: PROJECT_ID,
      itemId: null,
    });
    expect(model?.dialog).toEqual({ type: "brief-create" });
    expect(model?.drafts.brief.title).toBe("Unsaved title");
    expect(model?.issue?.code).toBe("UNSAVED_DRAFT");
    expect(model?.issue?.message).toBe(
      "草稿有未保存的更改。离开该项目前，请先在抽屉中取消。",
    );
    expect(window.location.hash).toBe(
      `#/projects/${PROJECT_ID}/overview`,
    );

    controller?.actions.closeDialog();
    expect(controller?.getModel().issue).toBeNull();
    expect(controller?.getModel().drafts.brief.title).toBe("");

    await simulateHashChange("#/welcome");
    expect(controller?.getModel().projectId).toBeNull();
    expect(controller?.getModel().dialog).toBeNull();
  });

  it("blocks navigate and openProject from leaving a dirty project", async () => {
    await connectReady(createMock());
    dirtyBrief();

    await simulateHashChange(
      `#/projects/${OTHER_PROJECT_ID}/overview`,
    );
    expect(controller?.getModel().projectId).toBe(PROJECT_ID);
    expect(controller?.getModel().dialog?.type).toBe("brief-create");
    expect(controller?.getModel().drafts.brief.title).toBe("Unsaved title");
    expect(controller?.getModel().issue?.code).toBe("UNSAVED_DRAFT");
    expect(window.location.hash).toBe(
      `#/projects/${PROJECT_ID}/overview`,
    );

    controller?.actions.navigate(
      `#/projects/${OTHER_PROJECT_ID}/overview`,
    );

    const blocked = controller?.getModel();
    expect(blocked?.projectId).toBe(PROJECT_ID);
    expect(blocked?.route.projectId).toBe(PROJECT_ID);
    expect(blocked?.dialog?.type).toBe("brief-create");
    expect(blocked?.drafts.brief.title).toBe("Unsaved title");
    expect(blocked?.issue?.code).toBe("UNSAVED_DRAFT");
    expect(window.location.hash).toBe(
      `#/projects/${PROJECT_ID}/overview`,
    );

    await controller?.actions.openProject(OTHER_PROJECT_ID);
    expect(controller?.getModel().projectId).toBe(PROJECT_ID);
    expect(controller?.getModel().dialog?.type).toBe("brief-create");
    expect(controller?.getModel().drafts.brief.title).toBe("Unsaved title");

    controller?.actions.closeDialog();
    await controller?.actions.openProject(OTHER_PROJECT_ID);
    expect(controller?.getModel().projectId).toBe(OTHER_PROJECT_ID);
    expect(controller?.getModel().route.projectId).toBe(
      OTHER_PROJECT_ID,
    );
  });

  it("does not block a same-project section switch and keeps the draft", async () => {
    await connectReady(createMock());
    dirtyBrief();

    controller?.actions.navigate(`#/projects/${PROJECT_ID}/items`);

    const model = controller?.getModel();
    expect(model?.projectId).toBe(PROJECT_ID);
    expect(model?.route).toEqual({
      section: "items",
      projectId: PROJECT_ID,
      itemId: null,
    });
    expect(model?.dialog).toEqual({ type: "brief-create" });
    expect(model?.drafts.brief.title).toBe("Unsaved title");
    expect(model?.issue).toBeNull();

    controller?.actions.navigate(`#/projects/${PROJECT_ID}/overview`);
    expect(controller?.getModel().dialog?.type).toBe("brief-create");
    expect(controller?.getModel().drafts.brief.title).toBe("Unsaved title");
  });

  it("allows leaving with an untouched default brief dialog", async () => {
    await connectReady(createMock());
    controller?.actions.openDialog({ type: "brief-create" });

    expect(controller?.getModel().drafts.brief.title).toBe("");
    controller?.actions.navigate("#/welcome");

    expect(controller?.getModel().projectId).toBeNull();
    expect(controller?.getModel().dialog).toBeNull();
    expect(controller?.getModel().issue).toBeNull();
  });

  it("allows leaving with an untouched default release partition", async () => {
    await connectReady(
      createMock({
        items: [
          item("item_1", "milestone_1", "done"),
          item("item_2", "milestone_1", "todo"),
        ],
        milestones: [milestone("milestone_1")],
      }),
    );
    controller?.actions.openDialog({
      type: "release-prepare",
      milestoneId: "milestone_1",
    });
    expect(controller?.getModel().drafts.release.briefDecisions).toEqual({
      brief_item_1: { disposition: "include", reason: "" },
      brief_item_2: { disposition: "exclude", reason: "" },
    });

    controller?.actions.navigate("#/welcome");
    expect(controller?.getModel().projectId).toBeNull();
    expect(controller?.getModel().dialog).toBeNull();
  });

  it("blocks leaving after a release decision changes, then allows explicit cancel", async () => {
    const client = createMock({
      items: [
        item("item_1", "milestone_1", "done"),
        item("item_2", "milestone_1", "todo"),
      ],
      milestones: [milestone("milestone_1")],
    });
    await connectReady(client);
    controller?.actions.openDialog({
      type: "release-prepare",
      milestoneId: "milestone_1",
    });
    controller?.actions.updateDraft("release", {
      briefDecisions: {
        brief_item_1: { disposition: "exclude", reason: "Not in this slice." },
        brief_item_2: { disposition: "exclude", reason: "Deferred." },
      },
    });

    controller?.actions.navigate("#/welcome");

    const blocked = controller?.getModel();
    expect(blocked?.projectId).toBe(PROJECT_ID);
    expect(blocked?.dialog?.type).toBe("release-prepare");
    expect(blocked?.drafts.release.briefDecisions.brief_item_1).toEqual({
      disposition: "exclude",
      reason: "Not in this slice.",
    });
    expect(blocked?.issue?.code).toBe("UNSAVED_DRAFT");

    controller?.actions.closeDialog();
    controller?.actions.navigate("#/welcome");
    expect(controller?.getModel().projectId).toBeNull();
  });

  it("does not block openProject with the same project and keeps the draft", async () => {
    await connectReady(createMock());
    dirtyBrief();

    await controller?.actions.openProject(PROJECT_ID);

    const model = controller?.getModel();
    expect(model?.projectId).toBe(PROJECT_ID);
    expect(model?.dialog?.type).toBe("brief-create");
    expect(model?.drafts.brief.title).toBe("Unsaved title");
    expect(model?.issue).toBeNull();
  });

  it("lets explicit disconnect discard a dirty draft", async () => {
    await connectReady(createMock());
    dirtyBrief();

    controller?.actions.disconnect();

    const model = controller?.getModel();
    expect(model?.connected).toBe(false);
    expect(model?.projectId).toBeNull();
    expect(model?.dialog).toBeNull();
    expect(model?.drafts.brief.title).toBe("");
  });
});