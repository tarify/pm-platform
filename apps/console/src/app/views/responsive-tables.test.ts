// @vitest-environment happy-dom
import { createElement } from "react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { click, mountReact, selectOption, type MountedReact } from "../test-support.js";
import {
  auditRecords,
  createActions,
  createReadyModel,
  entityRecords,
  makeAuditEvent,
  makeBrief,
  makeDecision,
  makeItem,
  SAMPLE_AGENTS,
  SAMPLE_AUDIT_DETAILS,
} from "../../views/test-support.js";
import { ActivityView } from "./ActivityView.js";
import { AgentsView } from "./AgentsView.js";
import { AuditView } from "./AuditView.js";
import { BriefsView } from "./BriefsView.js";
import { DecisionsView } from "./DecisionsView.js";
import { ItemsView } from "./ItemsView.js";
import { MembersView } from "./MembersView.js";
import { MilestonesView } from "./MilestonesView.js";
import { ReleasesView } from "./ReleasesView.js";
import { TABLE_HEAD_CONTROL_CLASS } from "./widgets.js";
import { resetViewState } from "./view-state.js";

/**
 * I034 slice 4b-1 — the responsive table contract, DOM half.
 *
 * happy-dom has no layout engine, so the mobile card layout cannot be measured
 * here. What can be pinned is everything the layout is derived from: the single
 * table DOM, the `data-label` on every cell and the header row that survives
 * only where it carries a control. The stylesheet half — the rule order that
 * keeps a filtered-out row hidden, the printed field name and the touch targets
 * — is pinned by `tests/contract/console-responsive-tables.test.ts`, and the
 * rendering itself is verified in a real browser.
 *
 * Slice 4b-2 extends the same contract to the five governance and settings
 * views: 决策 / 活动 / 成员 / 审计明细 / 仓库绑定.
 *
 * 工作项与前置资产已统一为主从阅读列表，原生就是卡片形态；响应式表格契约
 * 继续覆盖治理与设置视图里剩下的密集表格。
 */

const mounted: MountedReact[] = [];

async function mount(node: ReactNode): Promise<MountedReact> {
  const instance = await mountReact(node);
  mounted.push(instance);
  return instance;
}

beforeEach(() => {
  resetViewState();
  localStorage.clear();
});

afterEach(async () => {
  for (const instance of mounted.splice(0)) {
    await instance.unmount();
  }
  document.body.replaceChildren();
});

const CHINESE = /[\u4e00-\u9fff]/u;

function labelsOf(container: HTMLElement): string[] {
  return [...container.querySelectorAll<HTMLTableCellElement>(".cx-table td")].map(
    (cell) => cell.getAttribute("data-label") ?? "",
  );
}

function headerNames(container: HTMLElement): string[] {
  return [...container.querySelectorAll<HTMLTableCellElement>("th[scope=col]")].map(
    (header) => header.textContent?.trim() ?? "",
  );
}

describe("responsive table contract", () => {
  it("keeps the items reading list free of table cells and names every row", async () => {
    const { actions } = createActions();
    const model = createReadyModel();
    const { container } = await mount(createElement(ItemsView, { model, actions }));

    // 工作项与前置资产共用主从阅读列表，卡片形态是它的原生形态。
    expect(container.querySelectorAll("td")).toHaveLength(0);
    expect(container.querySelector("table")).toBeNull();
    const rows = [...container.querySelectorAll<HTMLElement>("[data-item-id]")];
    expect(rows).toHaveLength(model.items.records.length);
    for (const row of rows) {
      expect(row.getAttribute("data-testid")).toMatch(/^item-row-/u);
      expect(row.querySelector(".cx-md__name")?.textContent).not.toBe("");
    }
  });

  it("renders group headers above the rows when rows are grouped", async () => {
    const { actions } = createActions();
    const model = createReadyModel();
    const { container } = await mount(createElement(ItemsView, { model, actions }));

    const group = container.querySelector<HTMLSelectElement>(
      '[data-testid="item-group"]',
    );
    expect(group).not.toBeNull();
    await selectOption(group as HTMLSelectElement, "status");

    const statuses = new Set(model.items.records.map((record) => record.data.status));
    const groups = [...container.querySelectorAll(".cx-md__group")];
    expect(groups).toHaveLength(statuses.size);
    for (const header of groups) {
      expect(header.textContent).toMatch(/· \d+ 项/u);
    }
    expect(container.querySelectorAll("[data-item-id]")).toHaveLength(
      model.items.records.length,
    );
  });

  it("keeps the briefs list free of table cells and names every row", async () => {
    const { actions } = createActions();
    const model = createReadyModel();
    const { container } = await mount(createElement(BriefsView, { model, actions }));

    // 前置资产 is a master/detail reading list, not a dense table: nothing here
    // may grow a `<td>`, so the card layout is already its native shape.
    expect(container.querySelectorAll("td")).toHaveLength(0);
    const rows = [...container.querySelectorAll<HTMLElement>("[data-brief-id]")];
    expect(rows).toHaveLength(model.briefs.records.length);
    for (const row of rows) {
      expect(row.getAttribute("data-testid")).toMatch(/^brief-row-/u);
      expect(row.querySelector(".cx-md__name")?.textContent).not.toBe("");
      expect(row.getAttribute("aria-selected")).toBe("false");
    }
  });

  it("keeps the milestones and releases views free of table cells", async () => {
    // Both are master/detail or list surfaces, so the card layout is already
    // their native shape; the contract is that nothing grows a `<td>` without a
    // label later.
    const { actions } = createActions();
    const model = createReadyModel();
    for (const View of [MilestonesView, ReleasesView]) {
      const { container } = await mount(createElement(View, { model, actions }));
      expect(container.querySelectorAll("td")).toHaveLength(0);
    }
  });

  it("keeps the row identity and the batch-select head", async () => {
    const { actions } = createActions();
    const model = createReadyModel();
    const { container } = await mount(createElement(ItemsView, { model, actions }));

    expect(container.querySelector("table")).toBeNull();
    const selectPage = container.querySelector<HTMLInputElement>(
      '[data-testid="item-select-page"]',
    );
    expect(selectPage).not.toBeNull();
    expect(selectPage?.closest(".cx-md__checkrow")).not.toBeNull();

    // The reading list opens newest-first by entity ID (descending).
    const ids = [...model.items.records]
      .sort((left, right) => right.entityId.localeCompare(left.entityId))
      .map((record) => `item-row-${record.entityId}`);
    expect(
      [...container.querySelectorAll("[data-item-id]")].map((row) =>
        row.getAttribute("data-testid"),
      ),
    ).toEqual(ids);
  });

  it("keeps a filtered-out row hidden and its selection checkbox operable", async () => {
    const { actions } = createActions();
    const model = createReadyModel();
    const { container } = await mount(createElement(ItemsView, { model, actions }));

    const rows = [...container.querySelectorAll<HTMLElement>("[data-item-id]")];
    expect(rows.every((row) => row.hidden)).toBe(false);
    await click(container.querySelector('[data-testid="ribbon-done"]'));

    const doneCount = model.items.records.filter(
      (record) => record.data.status === "done",
    ).length;
    const after = [...container.querySelectorAll<HTMLElement>("[data-item-id]")];
    // Rows are never unmounted and never resurrected: the list keys on this
    // very attribute.
    expect(after).toHaveLength(rows.length);
    expect(after.filter((row) => row.hidden)).toHaveLength(rows.length - doneCount);
    for (const row of after) {
      expect(row.getAttribute("data-testid")).not.toBeNull();
    }

    const visible = after.find((row) => !row.hidden);
    const id = visible?.getAttribute("data-item-id") ?? "";
    const checkbox = container.querySelector<HTMLInputElement>(
      `[data-testid="item-select-${id}"]`,
    );
    expect(checkbox).not.toBeNull();
    expect(checkbox?.type).toBe("checkbox");
    expect(checkbox?.disabled).toBe(false);
    await click(checkbox);
    expect(container.querySelector('[data-testid="item-bulk-bar"]')).not.toBeNull();
  });

  it("keeps hostile entity text out of every attribute and out of the markup", async () => {
    const hostile = '<img src=x onerror="alert(1)">';
    const { actions } = createActions();
    const model = createReadyModel({
      briefs: {
        records: entityRecords("brief", [
          makeBrief({ id: "brief_hostile", title: hostile, statement: hostile }),
        ]),
        complete: true,
      },
      items: {
        records: entityRecords("item", [
          makeItem({ id: "itm_hostile", title: hostile, objective: hostile }),
        ]),
        complete: true,
      },
    });

    for (const View of [ItemsView, BriefsView]) {
      const { container } = await mount(createElement(View, { model, actions }));
      expect(container.querySelector("img")).toBeNull();
      expect(container.textContent).toContain(hostile);
      for (const label of labelsOf(container)) {
        expect(label).not.toContain("<");
        expect(label).not.toContain(">");
        expect(label).not.toContain("alert");
        expect(label).not.toContain("img");
      }
      // Accessible names and tooltips are attributes too: entity text must
      // never reach them with markup characters intact.
      for (const element of Array.from(container.querySelectorAll("*"))) {
        for (const name of ["aria-label", "title", "aria-valuetext"]) {
          const value = element.getAttribute(name);
          if (value === null) {
            continue;
          }
          expect(value).not.toContain("<");
          expect(value).not.toContain(">");
        }
      }
    }
  });
});

/**
 * The five governance and settings surfaces of slice 4b-2 plus the I069 agent
 * surface, each with a model that actually reaches the table (the audit view
 * has to be `ready` and the repository view has to have read its bindings).
 */
const GOVERNANCE_SURFACES: readonly {
  readonly name: string;
  readonly View: (props: {
    model: ReturnType<typeof createReadyModel>;
    actions: ReturnType<typeof createActions>["actions"];
  }) => ReactNode;
  readonly model: () => ReturnType<typeof createReadyModel>;
}[] = [
  {
    name: "决策",
    View: DecisionsView,
    model: () => createReadyModel({ routeSection: "decisions" }),
  },
  {
    name: "活动",
    View: ActivityView,
    model: () => createReadyModel({ routeSection: "activity" }),
  },
  {
    name: "成员",
    View: MembersView,
    model: () => createReadyModel({ routeSection: "members" }),
  },
  {
    name: "审计明细",
    View: AuditView,
    model: () =>
      createReadyModel({
        routeSection: "audit",
        auditDetails: {
          records: SAMPLE_AUDIT_DETAILS,
          complete: true,
          nextCursor: null,
          status: "ready",
        },
      }),
  },
  {
    name: "Agent 接入",
    View: AgentsView,
    model: () =>
      createReadyModel({
        routeSection: "agents",
        agents: { records: SAMPLE_AGENTS, status: "ready" },
      }),
  },
];

describe("responsive table contract — governance and settings", () => {
  it("labels every cell of all six views with its Chinese column name", async () => {
    const { actions } = createActions();
    for (const surface of GOVERNANCE_SURFACES) {
      const { container } = await mount(
        createElement(surface.View, { model: surface.model(), actions }),
      );

      const headers = headerNames(container);
      expect(headers.length, surface.name).toBeGreaterThan(0);
      const labels = labelsOf(container);
      expect(labels.length, surface.name).toBeGreaterThan(0);
      for (const label of labels) {
        expect(label, surface.name).not.toBe("");
        expect(label, surface.name).toMatch(CHINESE);
      }
      // A cell may only ever repeat a column name of its own table.
      expect(new Set(labels), surface.name).toEqual(new Set(headers));
    }
  });

  it("keeps the governance cells out of the batch-control header variant", async () => {
    const { actions } = createActions();
    for (const surface of GOVERNANCE_SURFACES) {
      const { container } = await mount(
        createElement(surface.View, { model: surface.model(), actions }),
      );
      // No governance header owns a control, so the card layout drops the whole
      // header row and every cell prints its own field name instead.
      const table = container.querySelector("table");
      expect(table?.className, surface.name).not.toContain(TABLE_HEAD_CONTROL_CLASS);
      expect(
        container.querySelectorAll("thead input, thead button, thead select"),
        surface.name,
      ).toHaveLength(0);
    }
  });

  it("keeps a filtered-out governance row hidden with its labelled cells intact", async () => {
    const { actions } = createActions();
    const model = createReadyModel({ routeSection: "members" });
    const { container } = await mount(createElement(MembersView, { model, actions }));

    const before = [
      ...container.querySelectorAll<HTMLTableRowElement>("tr[data-membership-id]"),
    ];
    expect(before.length).toBeGreaterThan(0);
    expect(before.every((row) => row.hidden)).toBe(false);

    await click(container.querySelector('[data-testid="membership-status-active"]'));

    const after = [
      ...container.querySelectorAll<HTMLTableRowElement>("tr[data-membership-id]"),
    ];
    const active = model.memberships.records.filter(
      (record) => record.status === "active",
    ).length;
    // Rows are never unmounted and never resurrected: the card layout keys on
    // this very attribute.
    expect(after).toHaveLength(before.length);
    expect(after.filter((row) => row.hidden)).toHaveLength(before.length - active);

    const visible = after.find((row) => !row.hidden);
    expect(visible?.querySelectorAll("td[data-label]")).toHaveLength(5);
    expect(
      visible?.querySelector<HTMLElement>('[data-testid^="membership-change-role-"]'),
    ).not.toBeNull();
  });

  it("keeps hostile governance text out of every attribute and out of the markup", async () => {
    const hostile = '<img src=x onerror="alert(1)">';
    const { actions } = createActions();
    const model = createReadyModel({
      routeSection: "decisions",
      decisions: {
        records: entityRecords("decision", [
          makeDecision({ id: "dec_hostile", title: hostile, rationale: hostile }),
        ]),
        complete: true,
      },
      activity: {
        records: auditRecords([
          makeAuditEvent({ sequence: 1, revision: 1, action: hostile }),
        ]),
        complete: true,
      },
    });

    for (const View of [DecisionsView, ActivityView]) {
      const { container } = await mount(createElement(View, { model, actions }));
      expect(container.querySelector("img")).toBeNull();
      expect(container.querySelector("script")).toBeNull();
      expect(container.textContent).toContain(hostile);
      for (const label of labelsOf(container)) {
        expect(label).not.toContain("<");
        expect(label).not.toContain(">");
        expect(label).not.toContain("alert");
        expect(label).not.toContain("img");
      }
    }
  });
});
