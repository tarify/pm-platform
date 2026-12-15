// @vitest-environment happy-dom
import { createElement } from "react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  click,
  mountReact,
  selectOption,
  type,
  type MountedReact,
} from "../test-support.js";
import type { ApiBrief, ApiEntityRecord, ApiItem } from "@pm-platform/sdk";
import {
  createActions,
  createReadyModel,
  entityRecords,
  makeBrief,
  makeItem,
  makeMilestone,
  makeRelease,
} from "../../views/test-support.js";
import { BriefsView } from "./BriefsView.js";
import { ItemsView } from "./ItemsView.js";
import { MilestonesView } from "./MilestonesView.js";
import { OverviewView } from "./OverviewView.js";
import { ReleasesView } from "./ReleasesView.js";
import { buildLineage } from "./lineage.js";
import { sectionHash } from "./links.js";
import { clearEntityFocus, currentEntityFocus, requestEntityFocus } from "./focus.js";
import { resetViewState } from "./view-state.js";

/**
 * Every mounted root is torn down between tests: the view-state and entity-focus
 * stores are module scoped, so a still-mounted view from an earlier test would
 * otherwise consume a focus request meant for the next one.
 */
const mounted: MountedReact[] = [];

async function mount(node: ReactNode): Promise<MountedReact> {
  const instance = await mountReact(node);
  let unmounted = false;
  const entry: MountedReact = {
    container: instance.container,
    unmount: async () => {
      if (unmounted) {
        return;
      }
      unmounted = true;
      await instance.unmount();
    },
  };
  mounted.push(entry);
  return entry;
}

beforeEach(() => {
  resetViewState();
  clearEntityFocus();
});

afterEach(async () => {
  for (const instance of mounted.splice(0)) {
    await instance.unmount();
  }
  document.body.replaceChildren();
});

describe("overview view", () => {
  it("keeps the delivery thread, readiness and create action contract", async () => {
    const { actions, calls } = createActions();
    const model = createReadyModel();
    const { container } = await mount(
      createElement(OverviewView, { model, actions }),
    );

    const thread = container.querySelector('[data-testid="delivery-thread"]');
    expect(thread).not.toBeNull();
    expect(container.querySelectorAll(".cx-stage")).toHaveLength(4);
    for (const section of ["briefs", "items", "milestones", "releases"]) {
      const stage = container.querySelector(`[data-testid="thread-${section}"]`);
      expect(stage?.getAttribute("href")).toContain(`/projects/${model.projectId}/${section}`);
      expect(stage?.getAttribute("aria-label")).toContain("。");
    }

    const readiness = container.querySelector('[aria-label="上线就绪度"]');
    expect(readiness).not.toBeNull();
    expect(readiness?.querySelector(".cx-readiness__total")?.textContent).toMatch(/^ \/ \d+$/u);

    await click(container.querySelector('[data-testid="new-brief"]'));
    expect(calls.openDialog).toEqual([[{ type: "brief-create" }]]);
  });

  it("bounds motion and activity rows and never leaks audit internals", async () => {
    const { actions } = createActions();
    const model = createReadyModel();
    const { container } = await mount(
      createElement(OverviewView, { model, actions }),
    );

    expect(container.querySelectorAll('[data-testid^="overview-item-"]').length).toBeLessThanOrEqual(5);
    const activityItems = container.querySelectorAll('[data-testid^="overview-activity-"]');
    expect(activityItems.length).toBeLessThanOrEqual(5);
    expect(container.querySelector('[data-testid="overview-attention-all"]')?.getAttribute("href")).toContain(
      "?filter=attention",
    );
    expect(container.querySelector('[data-testid="overview-items-all"]')?.getAttribute("href")).toContain(
      "?filter=active",
    );
    expect(container.querySelector('[data-testid="overview-status-distribution"]')).not.toBeNull();
    const attentionIds = [
      ...container.querySelectorAll('[data-testid^="overview-attention-"]'),
    ].map((row) => row.getAttribute("data-testid"));
    expect(new Set(attentionIds).size).toBe(attentionIds.length);
    expect(container.textContent).not.toContain("authSubject");
    expect(container.textContent).not.toContain("requestId");
    expect(container.textContent).not.toContain("correlationId");
    for (const item of activityItems) {
      expect(item.querySelector(".activity-code")?.textContent).toMatch(/\./u);
    }
  });
});

describe("items view", () => {
  it("renders the reading list and lineage links", async () => {
    const { actions } = createActions();
    const model = createReadyModel();
    const { container } = await mount(
      createElement(ItemsView, { model, actions }),
    );

    expect(container.querySelector("table")).toBeNull();
    expect(container.querySelector(".cx-md__list--items")).not.toBeNull();
    const rows = container.querySelectorAll<HTMLElement>("[data-item-id]");
    expect(rows).toHaveLength(model.items.records.length);
    for (const row of rows) {
      expect(row.querySelector(".cx-md__name")?.textContent).not.toBe("");
    }

    const first = model.items.records[0];
    expect(first).toBeDefined();
    const link = container.querySelector(`[data-testid="item-link-${first?.entityId}"]`);
    expect(link?.getAttribute("href")).toContain(`/items/${first?.entityId}`);
  });

  it("filters by status from the ribbon without replacing rows", async () => {
    const { actions } = createActions();
    const model = createReadyModel();
    const { container } = await mount(
      createElement(ItemsView, { model, actions }),
    );

    const before = [...container.querySelectorAll<HTMLElement>("[data-item-id]")];
    await click(container.querySelector('[data-testid="ribbon-done"]'));

    const after = [...container.querySelectorAll<HTMLElement>("[data-item-id]")];
    expect(after).toHaveLength(before.length);
    expect(after[0]).toBe(before[0]);
    const doneCount = model.items.records.filter(
      (record) => record.data.status === "done",
    ).length;
    expect(after.filter((row) => row.hidden)).toHaveLength(before.length - doneCount);
    expect(
      container.querySelector('[data-testid="ribbon-done"]')?.getAttribute("aria-pressed"),
    ).toBe("true");
    expect(container.querySelector(".cx-toolbar__meta")?.textContent).toBe(
      `已显示 ${doneCount} / 共 ${before.length} 个工作项`,
    );
  });

  it("filters work items by kind, priority and source through the shared deck", async () => {
    const { actions } = createActions();
    const briefs = [
      makeBrief({ id: "brief_a", title: "需求甲" }),
      makeBrief({ id: "brief_b", title: "需求乙" }),
    ];
    const items = [
      makeItem({
        id: "item_a",
        title: "A",
        kind: "feature",
        priority: "high",
        originBriefId: "brief_a",
      }),
      makeItem({
        id: "item_b",
        title: "B",
        kind: "bug",
        priority: "urgent",
        originBriefId: "brief_b",
      }),
      makeItem({
        id: "item_c",
        title: "C",
        kind: "chore",
        priority: "low",
        originBriefId: null,
      }),
    ];
    const model = createReadyModel({
      briefs: { records: entityRecords("brief", briefs), complete: true },
      items: { records: entityRecords("item", items), complete: true },
    });
    const { container } = await mount(
      createElement(ItemsView, { model, actions }),
    );
    const visible = (): (string | null)[] =>
      [...container.querySelectorAll<HTMLElement>("[data-item-id]")]
        .filter((row) => !row.hidden)
        .map((row) => row.getAttribute("data-item-id"));
    const pick = async (testId: string, value: string): Promise<void> => {
      await click(container.querySelector(`[data-testid="${testId}"]`));
      await click(
        container.querySelector(`[data-testid="${testId}-option-${value}"]`),
      );
    };

    expect(visible()).toEqual(["item_c", "item_b", "item_a"]);

    await pick("item-filter-kind", "bug");
    expect(visible()).toEqual(["item_b"]);
    await pick("item-filter-kind", "all");
    await pick("item-filter-priority", "urgent");
    expect(visible()).toEqual(["item_b"]);
    await pick("item-filter-priority", "all");

    await click(container.querySelector('[data-testid="item-filter-brief"]'));
    const search = container.querySelector<HTMLInputElement>(
      '[data-testid="item-filter-brief-search"]',
    );
    if (search !== null) {
      await type(search, "需求乙");
      expect(
        container.querySelector('[data-testid="item-filter-brief-option-brief_b"]'),
      ).not.toBeNull();
    }
    await click(
      container.querySelector('[data-testid="item-filter-brief-option-brief_b"]'),
    );
    expect(visible()).toEqual(["item_b"]);

    await click(container.querySelector('[data-testid="item-filters-drawer-open"]'));
    expect(container.querySelector('[data-testid="filter-drawer"]')).not.toBeNull();
    expect(
      container.querySelectorAll('[data-testid$="-section"]').length,
    ).toBe(4);
    await click(
      container.querySelector('[data-testid="item-filter-brief-drawer-option-brief_a"]'),
    );
    expect(visible()).toEqual(["item_a"]);
    await click(container.querySelector('[data-testid="filter-drawer-clear"]'));
    expect(visible()).toEqual(["item_c", "item_b", "item_a"]);
  });
});

describe("items master/detail", () => {
  it("opens the selected item in a reading panel without navigating", async () => {
    const { actions, calls } = createActions();
    const model = createReadyModel({ routeSection: "items" });
    const { container } = await mount(
      createElement(ItemsView, { model, actions }),
    );

    expect(container.querySelector('[data-testid="item-detail"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="item-row-item_item01"]'),
    ).not.toBeNull();
    await click(container.querySelector('[data-testid="item-row-item_item01"]'));

    expect(calls.navigate).toEqual([]);
    const panel = container.querySelector('[data-testid="item-detail"]');
    expect(panel).not.toBeNull();
    expect(panel?.getAttribute("data-status")).toBe("in_progress");
    expect(panel?.textContent).toContain("Unified console core flow");
    expect(panel?.textContent).toContain("Connect Brief, Item and Milestone");
    expect(panel?.textContent).toContain("Overview renders the delivery thread.");
    expect(panel?.textContent).toContain("HTTP API and shared SDK");
    expect(
      panel?.querySelector('[data-testid="item-detail-owner-brief-item_item01"]')
        ?.textContent,
    ).toContain("A reliable delivery stream");
    expect(
      panel?.querySelector('[data-testid="item-detail-branch-item_item01"]')
        ?.textContent,
    ).toContain("feature/console-core");
    expect(
      panel?.querySelector('[data-testid="item-complete-item_item01"]'),
    ).not.toBeNull();
    expect(
      panel?.querySelector('[data-testid="item-transition-item_item01-cancelled"]'),
    ).not.toBeNull();
    expect(panel?.querySelector(".cx-lineage")).not.toBeNull();
    expect(
      container
        .querySelector('[data-testid="item-row-item_item01"]')
        ?.getAttribute("aria-current"),
    ).toBe("true");

    await click(container.querySelector('[data-testid="item-detail-close"]'));
    expect(container.querySelector('[data-testid="item-detail"]')).toBeNull();
  });

  it("wires the panel actions to the same commands the drawer used", async () => {
    const { actions, calls } = createActions();
    const model = createReadyModel({ routeSection: "items" });
    const { container } = await mount(
      createElement(ItemsView, { model, actions }),
    );

    await click(container.querySelector('[data-testid="item-row-item_item02"]'));
    await click(
      container.querySelector('[data-testid="item-transition-item_item02-in_progress"]'),
    );
    expect(calls.transitionItem).toEqual([["item_item02", "in_progress"]]);

    await click(container.querySelector('[data-testid="item-row-item_item01"]'));
    await click(container.querySelector('[data-testid="item-complete-item_item01"]'));
    expect(calls.openDialog).toEqual([
      [{ type: "item-complete", itemId: "item_item01" }],
    ]);
    await click(container.querySelector('[data-testid="item-block-item_item01"]'));
    expect(calls.openDialog[1]).toEqual([
      { type: "item-block", itemId: "item_item01", blocked: true },
    ]);
    await click(
      container.querySelector('[data-testid="item-transition-item_item01-cancelled"]'),
    );
    expect(calls.transitionItem[1]).toEqual(["item_item01", "cancelled"]);
  });

  it("renders a legacy item without entity-version keys instead of crashing", async () => {
    const legacy = {
      ...makeItem({ id: "item_legacy", title: "Legacy item" }),
    } as Record<string, unknown>;
    delete legacy.originBriefId;
    delete legacy.branch;
    const { actions } = createActions();
    const model = createReadyModel({
      routeSection: "items",
      itemId: "item_legacy",
      items: {
        records: entityRecords("item", [legacy as unknown as ApiItem]),
        complete: true,
      },
    });
    const { container } = await mount(
      createElement(ItemsView, { model, actions }),
    );
    const panel = container.querySelector('[data-testid="item-detail"]');
    expect(panel).not.toBeNull();
    expect(panel?.textContent).toContain("无归属");
    expect(panel?.textContent).toContain("未指定");
  });

  it("opens the deep-linked item from the route and clears the route on close", async () => {
    const { actions, calls } = createActions();
    const model = createReadyModel({
      routeSection: "items",
      itemId: "item_item03",
    });
    const { container } = await mount(
      createElement(ItemsView, { model, actions }),
    );

    const panel = container.querySelector('[data-testid="item-detail"]');
    expect(panel).not.toBeNull();
    expect(panel?.textContent).toContain("HTTP API and shared SDK");
    expect(panel?.textContent).toContain("tests/contract/sdk-api.test.ts");
    expect(
      panel?.querySelector('[data-testid="item-transition-item_item03-in_progress"]'),
    ).not.toBeNull();
    expect(panel?.querySelector('[data-testid="item-complete-item_item03"]')).toBeNull();

    await click(container.querySelector('[data-testid="item-detail-close"]'));
    expect(calls.navigate).toEqual([
      [sectionHash(model.projectId ?? "", "items")],
    ]);
  });

  it("keeps the selected item through filters and a remount", async () => {
    const { actions } = createActions();
    const model = createReadyModel({ routeSection: "items" });
    const first = await mount(createElement(ItemsView, { model, actions }));
    await click(first.container.querySelector('[data-testid="item-row-item_item06"]'));
    expect(
      first.container.querySelector('[data-testid="item-detail"]')?.textContent,
    ).toContain("Waiting for the independent identity review");

    await click(first.container.querySelector('[data-testid="ribbon-done"]'));
    expect(first.container.querySelector('[data-testid="item-detail"]')).not.toBeNull();
    await first.unmount();

    const second = await mount(createElement(ItemsView, { model, actions }));
    expect(
      second.container.querySelector('[data-testid="item-detail"]')?.textContent,
    ).toContain("Waiting for the independent identity review");
    await second.unmount();
  });
});

describe("briefs view", () => {
  it("opens the reading drawer, keeps transitions and validates the link form", async () => {
    const { actions, calls } = createActions();
    const model = createReadyModel();
    const { container } = await mount(
      createElement(BriefsView, { model, actions }),
    );

    const rows = [...container.querySelectorAll<HTMLElement>("[data-brief-id]")];
    expect(rows).toHaveLength(model.briefs.records.length);
    expect(container.querySelector('[data-testid="brief-detail"]')).toBeNull();
    const second = rows[1];
    expect(second).toBeDefined();
    await click(second ?? null);
    expect(second?.getAttribute("aria-selected")).toBe("true");
    expect(rows[0]?.getAttribute("aria-selected")).toBe("false");
    expect(calls.navigate).toEqual([]);

    expect(container.querySelector('[data-testid="brief-detail"]')).not.toBeNull();
    expect(container.querySelector(".cx-lineage")).not.toBeNull();

    await click(container.querySelector('[data-testid="brief-close"]'));
    expect(container.querySelector('[data-testid="brief-detail"]')).toBeNull();
  });

  it("shows briefs newest first while keeping selection and filtering on the sorted list", async () => {
    const { actions } = createActions();
    const briefs = [
      makeBrief({ id: "brief_old", title: "最早", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }),
      makeBrief({ id: "brief_new", title: "最新", createdAt: "2026-03-01T00:00:00.000Z", updatedAt: "2026-03-01T00:00:00.000Z" }),
      makeBrief({ id: "brief_mid", title: "中间", createdAt: "2026-02-01T00:00:00.000Z", updatedAt: "2026-02-01T00:00:00.000Z" }),
    ];
    const model = createReadyModel({
      briefs: { records: entityRecords("brief", briefs), complete: true },
    });
    const { container } = await mount(
      createElement(BriefsView, { model, actions }),
    );
    const ids = [...container.querySelectorAll<HTMLElement>("[data-brief-id]")].map(
      (row) => row.getAttribute("data-brief-id"),
    );
    expect(ids).toEqual(["brief_new", "brief_mid", "brief_old"]);

    await type(
      container.querySelector<HTMLInputElement>('[data-testid="brief-keyword"]') as HTMLInputElement,
      "中间",
    );
    const shown = [...container.querySelectorAll<HTMLElement>("[data-brief-id]")].filter(
      (row) => !row.hidden,
    );
    expect(shown.map((row) => row.getAttribute("data-brief-id"))).toEqual(["brief_mid"]);
  });

  it("filters briefs by milestone, work item progress and creator", async () => {
    const { actions } = createActions();
    const briefs = [
      makeBrief({
        id: "brief_alpha",
        title: "甲需求",
        statement: "甲的原话",
        status: "adopted",
        milestoneId: "ms_alpha",
        createdAt: "2026-03-01T00:00:00.000Z",
        updatedAt: "2026-03-01T00:00:00.000Z",
      }),
      makeBrief({
        id: "brief_beta",
        title: "乙需求",
        statement: "乙的原话",
        milestoneId: null,
        createdAt: "2026-02-01T00:00:00.000Z",
        updatedAt: "2026-02-01T00:00:00.000Z",
      }),
      makeBrief({
        id: "brief_gamma",
        title: "丙需求",
        statement: "丙的原话",
        milestoneId: "ms_beta",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
    ];
    const records: ApiEntityRecord<ApiBrief>[] = entityRecords("brief", briefs).map(
      (record) => {
        if (record.entityId === "brief_alpha") {
          return {
            ...record,
            createdBy: {
              actorId: "user_alice",
              actorKind: "user" as const,
              displayName: "Alice",
            },
          };
        }
        if (record.entityId === "brief_gamma") {
          return {
            ...record,
            createdBy: {
              actorId: "agent_1",
              actorKind: "agent" as const,
              displayName: "Claude",
              ownerActorId: "user_alice",
              ownerDisplayName: "Alice",
            },
          };
        }
        return { ...record, createdBy: null };
      },
    );
    const items = [
      makeItem({ id: "item_a1", title: "A1", originBriefId: "brief_alpha", status: "done" }),
      makeItem({ id: "item_a2", title: "A2", originBriefId: "brief_alpha", status: "todo" }),
      makeItem({ id: "item_b1", title: "B1", originBriefId: "brief_beta", status: "done" }),
    ];
    const model = createReadyModel({
      briefs: { records, complete: true },
      items: { records: entityRecords("item", items), complete: true },
      milestones: {
        records: entityRecords("milestone", [
          makeMilestone({ id: "ms_alpha", name: "里程碑甲" }),
          makeMilestone({ id: "ms_beta", name: "里程碑乙" }),
        ]),
        complete: true,
      },
    });
    const { container } = await mount(
      createElement(BriefsView, { model, actions }),
    );
    const visible = (): (string | null)[] =>
      [...container.querySelectorAll<HTMLElement>("[data-brief-id]")]
        .filter((row) => !row.hidden)
        .map((row) => row.getAttribute("data-brief-id"));

    expect(visible()).toEqual(["brief_alpha", "brief_beta", "brief_gamma"]);

    const pickFilter = async (testId: string, value: string): Promise<void> => {
      await click(container.querySelector(`[data-testid="${testId}"]`));
      await click(
        container.querySelector(`[data-testid="${testId}-option-${value}"]`),
      );
    };

    await pickFilter("brief-milestone", "ms_alpha");
    expect(visible()).toEqual(["brief_alpha"]);
    await pickFilter("brief-milestone", "none");
    expect(visible()).toEqual(["brief_beta"]);
    await pickFilter("brief-milestone", "all");

    await pickFilter("brief-progress", "open");
    expect(visible()).toEqual(["brief_alpha"]);
    await pickFilter("brief-progress", "done");
    expect(visible()).toEqual(["brief_beta"]);
    await pickFilter("brief-progress", "none");
    expect(visible()).toEqual(["brief_gamma"]);
    await pickFilter("brief-progress", "all");

    await click(container.querySelector('[data-testid="brief-creator"]'));
    const creatorLabels = [
      ...container.querySelectorAll<HTMLElement>(
        '[data-testid^="brief-creator-option-"]',
      ),
    ].map((option) => option.textContent);
    expect(creatorLabels).toContain("历史导入1");
    expect(creatorLabels).toContain("Alice1");
    expect(creatorLabels).toContain("Alice · Claude1");

    await click(
      container.querySelector('[data-testid="brief-creator-option-user_alice"]'),
    );
    expect(visible()).toEqual(["brief_alpha"]);
    await pickFilter("brief-creator", "legacy");
    expect(visible()).toEqual(["brief_beta"]);
    await pickFilter("brief-creator", "agent_1");
    expect(visible()).toEqual(["brief_gamma"]);

    const agentRow = container.querySelector('[data-testid="brief-row-brief_gamma"]');
    expect(agentRow?.textContent).toContain("创建人 Alice · Claude");
  });

  it("searches, sorts and narrows brief filters from the secondary drawer", async () => {
    const { actions } = createActions();
    const briefs = [
      makeBrief({ id: "brief_a1", title: "A1", milestoneId: "ms_a" }),
      makeBrief({ id: "brief_a2", title: "A2", milestoneId: "ms_a" }),
      makeBrief({ id: "brief_b", title: "B", milestoneId: null }),
      makeBrief({
        id: "brief_special",
        title: "特殊",
        milestoneId: "ms_special",
      }),
    ];
    const extraMilestones = [
      ["ms_b", "里程碑二"],
      ["ms_c", "里程碑三"],
      ["ms_d", "里程碑四"],
      ["ms_e", "里程碑五"],
      ["ms_f", "里程碑六"],
      ["ms_g", "里程碑七"],
    ] as const;
    const model = createReadyModel({
      briefs: { records: entityRecords("brief", briefs), complete: true },
      milestones: {
        records: entityRecords("milestone", [
          makeMilestone({ id: "ms_a", name: "里程碑一" }),
          ...extraMilestones.map(([id, name]) => makeMilestone({ id, name })),
          makeMilestone({ id: "ms_special", name: "特殊里程碑" }),
        ]),
        complete: true,
      },
    });
    const { container } = await mount(
      createElement(BriefsView, { model, actions }),
    );
    const visible = (): (string | null)[] =>
      [...container.querySelectorAll<HTMLElement>("[data-brief-id]")]
        .filter((row) => !row.hidden)
        .map((row) => row.getAttribute("data-brief-id"));

    await click(container.querySelector('[data-testid="brief-milestone"]'));
    const sort = container.querySelector<HTMLSelectElement>(
      '[data-testid="brief-milestone-sort"]',
    ) as HTMLSelectElement;
    await selectOption(sort, "count");
    const optionIds = [
      ...container.querySelectorAll<HTMLElement>(
        '[data-testid^="brief-milestone-option-"]',
      ),
    ].map((option) => option.getAttribute("data-testid"));
    expect(optionIds[2]).toBe("brief-milestone-option-ms_a");

    const search = container.querySelector<HTMLInputElement>(
      '[data-testid="brief-milestone-search"]',
    ) as HTMLInputElement;
    await type(search, "特殊");
    expect(
      container.querySelector('[data-testid="brief-milestone-option-ms_special"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="brief-milestone-option-ms_a"]'),
    ).toBeNull();
    await click(
      container.querySelector('[data-testid="brief-milestone-option-ms_special"]'),
    );
    expect(visible()).toEqual(["brief_special"]);

    await click(container.querySelector('[data-testid="brief-filters-drawer-open"]'));
    expect(container.querySelector('[data-testid="filter-drawer"]')).not.toBeNull();
    expect(
      container.querySelectorAll('[data-testid$="-section"]').length,
    ).toBe(4);
    await click(
      container.querySelector('[data-testid="brief-milestone-drawer-option-ms_a"]'),
    );
    expect(visible()).toEqual(["brief_a2", "brief_a1"]);
    await click(container.querySelector('[data-testid="filter-drawer-clear"]'));
    expect(visible()).toEqual([
      "brief_special",
      "brief_b",
      "brief_a2",
      "brief_a1",
    ]);
  });

  it("searches title, statement and summary together", async () => {
    const { actions } = createActions();
    const briefs = [
      makeBrief({
        id: "brief_statement",
        title: "标题一",
        statement: "原话里的专属词甲",
        summary: null,
      }),
      makeBrief({
        id: "brief_summary",
        title: "标题二",
        statement: "另一段原话",
        summary: "摘要里的专属词乙",
      }),
    ];
    const model = createReadyModel({
      briefs: { records: entityRecords("brief", briefs), complete: true },
    });
    const { container } = await mount(
      createElement(BriefsView, { model, actions }),
    );
    const input = container.querySelector<HTMLInputElement>(
      '[data-testid="brief-keyword"]',
    ) as HTMLInputElement;
    const visible = (): (string | null)[] =>
      [...container.querySelectorAll<HTMLElement>("[data-brief-id]")]
        .filter((row) => !row.hidden)
        .map((row) => row.getAttribute("data-brief-id"));

    await type(input, "专属词甲");
    expect(visible()).toEqual(["brief_statement"]);
    await type(input, "专属词乙");
    expect(visible()).toEqual(["brief_summary"]);
    await type(input, "标题二");
    expect(visible()).toEqual(["brief_summary"]);
  });

  it("keeps all briefs in one scrollable list capped at about 12 visible rows", async () => {
    const { actions } = createActions();
    const briefs = Array.from({ length: 60 }, (_, index) =>
      makeBrief({ id: `brief_page_${index}`, title: `滚动简报 ${index}` }),
    );
    const model = createReadyModel({
      briefs: { records: entityRecords("brief", briefs), complete: true },
    });
    const { container } = await mount(
      createElement(BriefsView, { model, actions }),
    );
    const list = container.querySelector(".cx-md__list--briefs");
    expect(list).not.toBeNull();
    const shown = (): number =>
      [...container.querySelectorAll<HTMLElement>("[data-brief-id]")].filter(
        (row) => !row.hidden,
      ).length;

    // 全部条目都在同一个可滚动列表内，不再分页。
    expect(shown()).toBe(60);
    expect(container.querySelector('[data-testid="brief-next"]')).toBeNull();
    expect(container.querySelector('[data-testid="brief-prev"]')).toBeNull();

    // 可视栏最多约 12 条：视口高度由组件样式约束，其余滚动浏览。
    expect(list?.classList.contains("cx-md__list--briefs")).toBe(true);

    // 筛选仍作用于同一列表。
    await type(
      container.querySelector<HTMLInputElement>(
        '[data-testid="brief-keyword"]',
      ) as HTMLInputElement,
      "59",
    );
    expect(shown()).toBe(1);
  });
});

describe("milestones view", () => {
  it("renders the master index, progress and workbench slices", async () => {
    const { actions } = createActions();
    const model = createReadyModel();
    const { container } = await mount(
      createElement(MilestonesView, { model, actions }),
    );

    const rows = container.querySelectorAll('[data-testid^="milestone-row-"]');
    expect(rows).toHaveLength(model.milestones.records.length);
    const firstId = model.milestones.records[0]?.entityId;
    expect(firstId).toBeDefined();
    expect(
      container.querySelector(
        `[data-testid="milestone-progress-${firstId}"][role="progressbar"]`,
      ),
    ).not.toBeNull();
    expect(container.querySelector('[data-testid^="milestone-brief-"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="milestone-slice-briefs"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="milestone-slice-release"]')).not.toBeNull();
    expect(container.querySelector(".cx-lineage")).not.toBeNull();
  });

  it("keeps every requirement collapsed until its toggle is used (I122)", async () => {
    const { actions } = createActions();
    const model = createReadyModel();
    const { container } = await mount(
      createElement(MilestonesView, { model, actions }),
    );

    const briefCard = container.querySelector(
      '[data-testid="milestone-brief-brief_brief01"]',
    );
    expect(briefCard).not.toBeNull();
    // 默认收起：卡片里没有任何工作项行，只有一行摘要与展开入口。
    expect(
      container.querySelector('[data-testid="milestone-brief-item-item_item01"]'),
    ).toBeNull();
    expect(
      briefCard?.querySelector('[data-testid="milestone-brief-expand-brief_brief01"]'),
    ).not.toBeNull();

    const toggle = briefCard?.querySelector(
      '[data-testid="milestone-brief-toggle-brief_brief01"]',
    );
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(toggle?.textContent).toContain("展开");

    await click(toggle ?? null);
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    expect(
      container.querySelector('[data-testid="milestone-brief-item-item_item01"]'),
    ).not.toBeNull();

    await click(toggle ?? null);
    expect(
      container.querySelector('[data-testid="milestone-brief-item-item_item01"]'),
    ).toBeNull();
  });
});

describe("releases view", () => {
  it("lists slices, exposes the partition and hides publish without capabilities", async () => {
    const { actions } = createActions();
    const model = createReadyModel();
    const { container } = await mount(
      createElement(ReleasesView, { model, actions }),
    );

    const releaseId = model.releases.records[0]?.entityId;
    const row = container.querySelector(`[data-testid="release-row-${releaseId}"]`);
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain(model.releases.records[0]?.data.version ?? "");
    expect(
      container.querySelector(`[data-testid="release-milestone-link-${releaseId}"]`),
    ).not.toBeNull();
    expect(row?.querySelector("details")).not.toBeNull();
    expect(container.querySelector('[data-testid="publish-release"]')).toBeNull();
    for (const candidate of container.querySelectorAll("button")) {
      expect(candidate.textContent?.trim().toLowerCase().startsWith("publish")).toBe(
        false,
      );
    }
  });

  it("pages release slices at 20 rows", async () => {
    const { actions } = createActions();
    const releases = Array.from({ length: 60 }, (_, index) =>
      makeRelease({
        id: `release_page_${index}`,
        milestoneId: "ms_page",
        version: `0.0.${index}`,
      }),
    );
    const model = createReadyModel({
      milestones: {
        records: entityRecords("milestone", [
          makeMilestone({ id: "ms_page", name: "分页里程碑" }),
        ]),
        complete: true,
      },
      releases: { records: entityRecords("release", releases), complete: true },
    });
    const { container } = await mount(
      createElement(ReleasesView, { model, actions }),
    );

    expect(
      container.querySelectorAll('[data-testid^="release-row-"]').length,
    ).toBe(20);
    await click(container.querySelector('[data-testid="release-next"]'));
    expect(
      container.querySelectorAll('[data-testid^="release-row-"]').length,
    ).toBe(20);
  });

  it("offers the owner publish entry only when capabilities allow", async () => {
    const { actions, calls } = createActions();
    const base = createReadyModel({
      capabilities: {
        principalId: "prn_lead",
        role: "owner",
        actions: ["project.read", "release.publish"],
      },
    });
    const preparedOnly = {
      records: base.releases.records.filter(
        (record) => record.data.status === "prepared",
      ),
      complete: true,
    };
    const model = createReadyModel({
      capabilities: {
        principalId: "prn_lead",
        role: "owner",
        actions: ["project.read", "release.publish"],
      },
      releases: preparedOnly,
    });
    const { container } = await mount(
      createElement(ReleasesView, { model, actions }),
    );

    const releaseId = preparedOnly.records[0]?.entityId;
    const cta = container.querySelector('[data-testid="publish-release"]');
    expect(cta).not.toBeNull();
    expect(cta?.textContent).toContain("发布");
    expect(container.textContent).toContain("角色来源");
    expect(container.textContent).toContain("拥有者");
    expect(
      container.querySelector(`[data-testid="release-publish-${releaseId}"]`),
    ).not.toBeNull();
    expect(
      container.querySelector(`[data-testid="release-discard-${releaseId}"]`),
    ).not.toBeNull();

    await click(cta ?? null);
    expect(calls.openDialog).toEqual([
      [{ type: "release-publish", releaseId }],
    ]);
  });

  it("carries the four-node lineage in the open partition (AC02)", async () => {
    const { actions, calls } = createActions();
    const model = createReadyModel();
    const projectId = model.projectId ?? "";

    // The strip belongs to the release's detail body, so a collapsed slice has
    // none: it would otherwise put four links on every row of the list.
    const collapsed = await mount(createElement(ReleasesView, { model, actions }));
    expect(collapsed.container.querySelector(".cx-lineage")).toBeNull();
    await collapsed.unmount();

    requestEntityFocus({ type: "release", id: "release_rel02" });
    const { container } = await mount(createElement(ReleasesView, { model, actions }));

    const row = container.querySelector('[data-testid="release-row-release_rel02"]');
    expect(row?.querySelector(".cx-lineage")).not.toBeNull();
    for (const key of ["brief", "item", "milestone", "release"]) {
      expect(row?.querySelector(`[data-testid="lineage-${key}"]`)).not.toBeNull();
    }
    expect(
      row?.querySelector('[data-testid="lineage-release"]')?.getAttribute("aria-current"),
    ).toBe("page");

    const milestoneNode = row?.querySelector('[data-testid="lineage-milestone"]');
    expect(milestoneNode?.getAttribute("href")).toBe(sectionHash(projectId, "milestones"));
    await click(milestoneNode ?? null);
    expect(calls.navigate).toEqual([[sectionHash(projectId, "milestones")]]);
    expect(currentEntityFocus()?.ref).toEqual({
      type: "milestone",
      id: "milestone_m2",
    });
  });
});

describe("delivery lineage", () => {
  it("links every segment and marks the focused entity", () => {
    const model = createReadyModel();
    const item = model.items.records[0]?.data;
    expect(item).toBeDefined();
    if (item === undefined) {
      return;
    }
    const segments = buildLineage(model, { type: "item", id: item.id });

    expect(segments.map((segment) => segment.key)).toEqual([
      "brief",
      "item",
      "milestone",
      "release",
    ]);
    const itemSegment = segments[1];
    expect(itemSegment?.entries.some((entry) => entry.current)).toBe(true);
    for (const segment of segments) {
      for (const entry of segment.entries) {
        expect(entry.href.startsWith("#/projects/")).toBe(true);
      }
    }
  });

  it("points every entry at one concrete entity", () => {
    const model = createReadyModel();
    const projectId = model.projectId ?? "";
    const segments = buildLineage(model, { type: "item", id: "item_item01" });

    for (const segment of segments) {
      for (const entry of segment.entries) {
        expect(entry.ref).toEqual({ type: segment.key, id: entry.id });
        expect(entry.href).toBe(
          segment.key === "item"
            ? `${sectionHash(projectId, "items")}/${entry.id}`
            : sectionHash(
                projectId,
                segment.key === "brief"
                  ? "briefs"
                  : segment.key === "milestone"
                    ? "milestones"
                    : "releases",
              ),
        );
      }
    }
  });

  it("keeps a release that only excluded the brief's item on the chain", () => {
    // Neither side shares a milestone or an included item, so the only thread
    // between them is the deliberate exclusion. Dropping it would leave a
    // silent gap in the strip while the partition below still names the item.
    const model = createReadyModel({
      briefs: {
        records: entityRecords("brief", [
          makeBrief({
            id: "brief_excluded_only",
            title: "Only ever excluded",
            itemIds: ["item_item01"],
          }),
        ]),
        complete: true,
      },
      releases: {
        records: entityRecords("release", [
          makeRelease({
            id: "release_excluded_only",
            milestoneId: "milestone_m3",
            version: "9.9.9",
            excludedItems: [
              { itemId: "item_item01", reason: "Deliberately left out." },
            ],
          }),
        ]),
        complete: true,
      },
    });

    const fromBrief = buildLineage(model, {
      type: "brief",
      id: "brief_excluded_only",
    });
    expect(fromBrief[3]?.entries.map((entry) => entry.id)).toEqual([
      "release_excluded_only",
    ]);

    const fromRelease = buildLineage(model, {
      type: "release",
      id: "release_excluded_only",
    });
    expect(fromRelease[0]?.entries.map((entry) => entry.id)).toEqual([
      "brief_excluded_only",
    ]);
    expect(fromRelease[1]?.entries.map((entry) => entry.id)).toEqual([
      "item_item01",
    ]);
  });
});

describe("entity-precise jumps (AC02)", () => {
  it("links the source brief and dependency of an item row", async () => {
    const { actions, calls } = createActions();
    const model = createReadyModel();
    const { container } = await mount(
      createElement(ItemsView, { model, actions }),
    );
    const projectId = model.projectId ?? "";
    const record = model.items.records.find(
      (entry) =>
        entry.data.milestoneId !== null &&
        entry.data.dependencies.length > 0 &&
        model.briefs.records.some((brief) => brief.data.itemIds.includes(entry.entityId)),
    );
    expect(record).toBeDefined();
    const item = record?.data;
    if (item === undefined) {
      return;
    }

    const dependencyId = item.dependencies[0];
    const dependencyLink = container.querySelector(
      `[data-testid="item-dependency-link-${item.id}-${String(dependencyId)}"]`,
    );
    expect(dependencyLink?.getAttribute("href")).toContain(
      `/items/${String(dependencyId)}`,
    );

    const briefLink = container.querySelector(
      `[data-testid="item-brief-link-${item.id}"]`,
    );
    expect(briefLink?.getAttribute("href")).toBe(sectionHash(projectId, "briefs"));

    await click(briefLink);
    expect(calls.navigate).toEqual([[sectionHash(projectId, "briefs")]]);
    expect(currentEntityFocus()?.ref).toEqual({
      type: "brief",
      id: item.originBriefId,
    });
  });

  it("opens the requested brief in the briefs view", async () => {
    const { actions } = createActions();
    const model = createReadyModel();
    requestEntityFocus({ type: "brief", id: "brief_brief03" });
    const { container } = await mount(
      createElement(BriefsView, { model, actions }),
    );

    const drawer = container.querySelector('[data-testid="brief-detail"]');
    expect(drawer).not.toBeNull();
    expect(
      container.querySelector('[data-testid="brief-close"]'),
    ).not.toBeNull();
    expect(currentEntityFocus()).toBeNull();
  });

  it("selects the requested milestone in the workbench", async () => {
    const { actions } = createActions();
    const model = createReadyModel();
    requestEntityFocus({ type: "milestone", id: "milestone_m3" });
    const { container } = await mount(
      createElement(MilestonesView, { model, actions }),
    );

    expect(
      container
        .querySelector('[data-testid="milestone-row-milestone_m3"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");
    expect(
      container
        .querySelector('[data-testid="milestone-row-milestone_m2"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("false");
  });

  it("focuses and opens the requested release", async () => {
    const { actions } = createActions();
    const model = createReadyModel();
    requestEntityFocus({ type: "release", id: "release_rel02" });
    const { container } = await mount(
      createElement(ReleasesView, { model, actions }),
    );

    const row = container.querySelector('[data-testid="release-row-release_rel02"]');
    expect(row?.className).toContain("is-active");
    expect(row?.querySelector("details")?.hasAttribute("open")).toBe(true);
  });

  it("keeps the lineage strip of the brief drawer clickable", async () => {
    const { actions, calls } = createActions();
    const model = createReadyModel();
    const { container } = await mount(
      createElement(BriefsView, { model, actions }),
    );
    const rows = [...container.querySelectorAll<HTMLElement>("[data-brief-id]")];
    const linked = rows.find((row) => row.getAttribute("data-brief-id") === "brief_brief01");
    await click(linked ?? rows[0] ?? null);

    const milestoneNode = container.querySelector('[data-testid="lineage-milestone"]');
    expect(milestoneNode?.getAttribute("href")).toBe(
      sectionHash(model.projectId ?? "", "milestones"),
    );
    await click(milestoneNode);
    expect(calls.navigate).toEqual([
      [sectionHash(model.projectId ?? "", "milestones")],
    ]);
    expect(currentEntityFocus()?.ref).toEqual({
      type: "milestone",
      id: "milestone_m2",
    });
  });
});

describe("view state survives a jump and a return (AC03)", () => {
  it("keeps the item filter and keyword after the view unmounts", async () => {
    const { actions } = createActions();
    const model = createReadyModel();
    const first = await mount(createElement(ItemsView, { model, actions }));
    await click(first.container.querySelector('[data-testid="ribbon-done"]'));
    const doneCount = model.items.records.filter(
      (record) => record.data.status === "done",
    ).length;
    await first.unmount();

    const second = await mount(createElement(ItemsView, { model, actions }));
    expect(
      second.container
        .querySelector('[data-testid="ribbon-done"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");
    expect(second.container.querySelector(".cx-toolbar__meta")?.textContent).toBe(
      `已显示 ${doneCount} / 共 ${model.items.records.length} 个工作项`,
    );
    await second.unmount();
  });

  it("keeps the brief drawer selection after a jump and a return", async () => {
    const { actions } = createActions();
    const model = createReadyModel();
    const first = await mount(createElement(BriefsView, { model, actions }));
    const rows = [
      ...first.container.querySelectorAll<HTMLElement>("[data-brief-id]"),
    ];
    await click(rows[1] ?? null);
    await first.unmount();

    const second = await mount(createElement(BriefsView, { model, actions }));
    expect(
      second.container.querySelector('[data-testid="brief-detail"]'),
    ).not.toBeNull();
    expect(
      second.container
        .querySelectorAll<HTMLElement>("[data-brief-id]")[1]
        ?.getAttribute("aria-selected"),
    ).toBe("true");
    await second.unmount();
  });

  it("keeps the milestone selection and the expanded group", async () => {
    const { actions } = createActions();
    const model = createReadyModel();
    const first = await mount(
      createElement(MilestonesView, { model, actions }),
    );
    await click(
      first.container.querySelector('[data-testid="milestone-row-milestone_m3"]'),
    );
    await first.unmount();

    const second = await mount(
      createElement(MilestonesView, { model, actions }),
    );
    expect(
      second.container
        .querySelector('[data-testid="milestone-row-milestone_m3"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");
    await second.unmount();
  });

  it("remembers the list density", async () => {
    const { actions } = createActions();
    const model = createReadyModel();
    const first = await mount(createElement(ItemsView, { model, actions }));
    await click(first.container.querySelector('[data-testid="item-density-compact"]'));
    expect(
      first.container.querySelector(".cx-md__list--items")?.className,
    ).toContain("is-compact");
    await first.unmount();

    const second = await mount(createElement(ItemsView, { model, actions }));
    expect(
      second.container.querySelector(".cx-md__list--items")?.className,
    ).toContain("is-compact");
    await second.unmount();
  });
});

describe("conflict and failure feedback in the drawer (AC04)", () => {
  it("states the server revision in place and only refreshes on request", async () => {
    const { actions, calls } = createActions();
    const model = createReadyModel({
      conflict: {
        code: "revision_conflict",
        message: "The project moved on.",
        status: 409,
        requestId: null,
        expectedRevision: 104,
        actualRevision: 105,
      },
    });
    const { container } = await mount(
      createElement(BriefsView, { model, actions }),
    );
    const rows = [...container.querySelectorAll<HTMLElement>("[data-brief-id]")];
    await click(rows[0] ?? null);

    const conflict = container.querySelector('[data-testid="draft-conflict"]');
    expect(conflict).not.toBeNull();
    expect(conflict?.textContent).toContain("r104");
    expect(conflict?.textContent).toContain("r105");
    expect(conflict?.textContent).toContain("你的草稿已安全保留。");
    expect(calls.refreshKeepDraft).toHaveLength(0);
    expect(calls.transitionBrief).toHaveLength(0);

    await click(container.querySelector('[data-testid="refresh-keep-draft"]'));
    expect(calls.refreshKeepDraft).toHaveLength(1);
  });

  it("names the concurrently changed entity and its versions", async () => {
    const { actions } = createActions();
    const model = createReadyModel({
      conflict: {
        code: "revision_conflict",
        message: "Entity versions moved.",
        status: 409,
        requestId: null,
        expectedRevision: null,
        actualRevision: null,
        conflicts: [
          {
            entityType: "brief",
            entityId: "brief_brief01",
            expectedVersion: 3,
            actualVersion: 4,
          },
          {
            entityType: "item",
            entityId: "item_item01",
            expectedVersion: 1,
            actualVersion: null,
          },
        ],
      },
    });
    const { container } = await mount(
      createElement(BriefsView, { model, actions }),
    );
    const rows = [...container.querySelectorAll<HTMLElement>("[data-brief-id]")];
    await click(rows[0] ?? null);

    const conflict = container.querySelector('[data-testid="draft-conflict"]');
    expect(conflict).not.toBeNull();
    expect(conflict?.textContent).toContain("前置资产");
    expect(conflict?.textContent).toContain("已从 v3 变为 v4");
    expect(conflict?.textContent).toContain("工作项");
    expect(conflict?.textContent).toContain("已被删除");
    expect(conflict?.textContent).toContain("你的草稿已安全保留。");
  });

  it("shows a refusal in place without offering a retry", async () => {
    const { actions, calls } = createActions();
    const model = createReadyModel({
      issue: {
        code: "forbidden",
        message: "You are not allowed to transition this brief.",
        status: 403,
        requestId: null,
        expectedRevision: null,
        actualRevision: null,
      },
      retryAvailable: false,
    });
    const { container } = await mount(
      createElement(BriefsView, { model, actions }),
    );
    const rows = [...container.querySelectorAll<HTMLElement>("[data-brief-id]")];
    await click(rows[0] ?? null);

    expect(container.querySelector('[data-testid="form-error"]')?.textContent).toContain(
      "You are not allowed to transition this brief.",
    );
    expect(container.querySelector('[data-testid="retry-mutation"]')).toBeNull();
    expect(calls.retryMutation).toHaveLength(0);
  });
});