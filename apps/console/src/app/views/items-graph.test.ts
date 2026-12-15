// @vitest-environment happy-dom
import { act, createElement } from "react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  click,
  mountReact,
  selectOption,
  type MountedReact,
} from "../test-support.js";
import {
  createActions,
  createReadyModel,
  entityRecords,
  makeItem,
  makeMilestone,
} from "../../views/test-support.js";
import { ItemsView } from "./ItemsView.js";
import { itemHash } from "./links.js";
import { resetViewState } from "./view-state.js";

/**
 * I034 slice 1: the view-mode switch and the milestone-scoped dependency
 * graph. The table contract is asserted alongside every graph assertion,
 * because the graph is an alternative rendering of the same view state.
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

const MILESTONES = {
  records: entityRecords("milestone", [
    makeMilestone({ id: "ms_open", name: "开放里程碑", status: "open" }),
    makeMilestone({ id: "ms_other", name: "另一里程碑", status: "open" }),
    makeMilestone({ id: "ms_closed", name: "已发布里程碑", status: "released" }),
  ]),
  complete: true as const,
};

const LAYERED = [
  makeItem({ id: "itm_a", title: "基础层", milestoneId: "ms_open" }),
  makeItem({
    id: "itm_b",
    title: "中间层",
    milestoneId: "ms_open",
    status: "in_progress",
    dependencies: ["itm_a"],
  }),
  makeItem({
    id: "itm_c",
    title: "顶层",
    milestoneId: "ms_open",
    blocked: true,
    dependencies: ["itm_b"],
  }),
  makeItem({
    id: "itm_d",
    title: "旁支",
    milestoneId: "ms_open",
    dependencies: ["itm_a"],
  }),
  makeItem({
    id: "itm_cross",
    title: "跨范围",
    milestoneId: "ms_open",
    dependencies: ["itm_out"],
  }),
  makeItem({ id: "itm_out", title: "范围外依赖", milestoneId: "ms_other" }),
  makeItem({ id: "itm_free", title: "未排期项", milestoneId: null }),
];

function layeredModel() {
  return createReadyModel({
    milestones: MILESTONES,
    items: { records: entityRecords("item", LAYERED), complete: true },
  });
}

function node(container: HTMLElement, id: string): HTMLElement {
  const element = container.querySelector<HTMLElement>(`[data-testid="graph-node-${id}"]`);
  if (element === null) {
    throw new Error(`missing graph node ${id}`);
  }
  return element;
}

function columnOf(container: HTMLElement, id: string): number {
  return Number(node(container, id).getAttribute("data-col"));
}

function relationOf(container: HTMLElement, id: string): string {
  return node(container, id).getAttribute("data-rel") ?? "";
}

function topOf(container: HTMLElement, id: string): number {
  const slot = node(container, id).closest<HTMLElement>(".cx-graph__slot");
  return Number((slot?.style.top ?? "0").replace("px", ""));
}

async function doubleClick(element: Element | null): Promise<void> {
  if (element === null) {
    throw new Error("double-click target is missing.");
  }
  await act(async () => {
    element.dispatchEvent(
      new MouseEvent("dblclick", { bubbles: true, cancelable: true }),
    );
    await Promise.resolve();
  });
}

describe("items view mode (I034 slice 1)", () => {
  it("defaults to the table and keeps the table contract", async () => {
    const { actions } = createActions();
    const model = layeredModel();
    const { container } = await mount(createElement(ItemsView, { model, actions }));

    expect(
      container.querySelector('[data-testid="item-mode-table"]')?.getAttribute("aria-pressed"),
    ).toBe("true");
    expect(
      container.querySelector('[data-testid="item-mode-graph"]')?.getAttribute("aria-pressed"),
    ).toBe("false");
    expect(container.querySelector('[data-testid="graph"]')).toBeNull();
    expect(container.querySelector("table")).toBeNull();
    expect(container.querySelector(".cx-md__list--items")).not.toBeNull();
    expect(container.querySelectorAll("[data-item-id]")).toHaveLength(
      model.items.records.length,
    );
    expect(
      container.querySelector('[data-testid="item-dependency-link-itm_b-itm_a"]'),
    ).not.toBeNull();
  });

  it("layers one node per in-scope item by dependency depth", async () => {
    const { actions } = createActions();
    const model = layeredModel();
    const { container } = await mount(createElement(ItemsView, { model, actions }));
    await click(container.querySelector('[data-testid="item-mode-graph"]'));

    // 5 of the 7 fixtures sit in ms_open, the first open milestone.
    expect(container.querySelectorAll("button.cx-node")).toHaveLength(5);
    expect(container.querySelector('[data-testid="graph-node-itm_out"]')).toBeNull();
    expect(container.querySelector('[data-testid="graph-node-itm_free"]')).toBeNull();

    expect(columnOf(container, "itm_a")).toBe(0);
    expect(columnOf(container, "itm_b")).toBeGreaterThan(columnOf(container, "itm_a"));
    expect(columnOf(container, "itm_d")).toBeGreaterThan(columnOf(container, "itm_a"));
    expect(columnOf(container, "itm_c")).toBeGreaterThan(columnOf(container, "itm_b"));

    // The graph grows downwards: a deeper dependent sits below its dependency,
    // so the page scrolls vertically instead of running off the right edge.
    expect(topOf(container, "itm_b")).toBeGreaterThan(topOf(container, "itm_a"));
    expect(topOf(container, "itm_d")).toBeGreaterThan(topOf(container, "itm_a"));
    expect(topOf(container, "itm_c")).toBeGreaterThan(topOf(container, "itm_b"));

    // The table is replaced, not stacked under the graph.
    expect(container.querySelector("table")).toBeNull();
    expect(container.querySelector('[data-testid="item-keyword"]')).toBeNull();
  });

  it("draws an out-of-scope dependency as an external node that still links", async () => {
    const { actions, calls } = createActions();
    const model = layeredModel();
    const projectId = model.projectId ?? "";
    const { container } = await mount(createElement(ItemsView, { model, actions }));
    await click(container.querySelector('[data-testid="item-mode-graph"]'));

    const external = container.querySelector('[data-testid="graph-external-itm_out"]');
    expect(external).not.toBeNull();
    expect(external?.textContent).toContain("外部");
    expect(external?.textContent).toContain("范围外依赖");
    expect(external?.getAttribute("href")).toBe(itemHash(projectId, "itm_out"));
    expect(
      container.querySelector('[data-testid="graph-edge-itm_out-itm_cross"]'),
    ).not.toBeNull();

    await click(external);
    expect(calls.navigate).toEqual([[itemHash(projectId, "itm_out")]]);
  });

  it("highlights the full upstream and downstream chain of the selected node", async () => {
    const { actions } = createActions();
    const model = layeredModel();
    const { container } = await mount(createElement(ItemsView, { model, actions }));
    await click(container.querySelector('[data-testid="item-mode-graph"]'));

    expect(container.querySelector('[data-testid="graph-footer"]')?.textContent).toBe(
      "未选中节点",
    );
    expect(container.querySelector('[data-testid="graph-open-detail"]')).toBeNull();

    await click(node(container, "itm_b"));
    expect(relationOf(container, "itm_b")).toBe("self");
    expect(relationOf(container, "itm_a")).toBe("upstream");
    expect(relationOf(container, "itm_c")).toBe("downstream");
    expect(relationOf(container, "itm_d")).toBe("");
    expect(relationOf(container, "itm_cross")).toBe("");
    expect(node(container, "itm_b").className).toContain("is-hot");
    expect(node(container, "itm_c").className).toContain("is-blocked");
    expect(
      container.querySelector('[data-testid="graph-footer"]')?.textContent,
    ).toContain("上游 1 · 下游 1");

    // Toggling the same node clears the highlight.
    await click(node(container, "itm_b"));
    expect(relationOf(container, "itm_b")).toBe("");
    expect(container.querySelector('[data-testid="graph-footer"]')?.textContent).toBe(
      "未选中节点",
    );
  });

  it("opens the shared reading panel from the graph action", async () => {
    const { actions, calls } = createActions();
    const model = layeredModel();
    const { container } = await mount(createElement(ItemsView, { model, actions }));
    await click(container.querySelector('[data-testid="item-mode-graph"]'));
    await click(node(container, "itm_c"));

    // The graph keeps the master/detail frame the list uses.
    expect(container.querySelector(".cx-md--graph")).not.toBeNull();
    expect(
      container.querySelector('.cx-md__master [data-testid="graph"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-testid="item-detail"]')).toBeNull();

    const open = container.querySelector('[data-testid="graph-open-detail"]');
    expect(open?.textContent).toBe("打开详情");

    await click(open);
    const panel = container.querySelector('[data-testid="item-detail"]');
    expect(panel).not.toBeNull();
    expect(panel?.textContent).toContain("顶层");
    // Opening the panel is view state, not navigation.
    expect(calls.navigate).toEqual([]);

    await click(container.querySelector('[data-testid="item-detail-close"]'));
    expect(container.querySelector('[data-testid="item-detail"]')).toBeNull();
    expect(container.querySelector('[data-testid="graph"]')).not.toBeNull();
  });

  it("opens the item detail on the right when a node is double-clicked", async () => {
    const { actions } = createActions();
    const model = layeredModel();
    const { container } = await mount(createElement(ItemsView, { model, actions }));
    await click(container.querySelector('[data-testid="item-mode-graph"]'));

    // The solo board takes the whole row; the detail column only appears
    // once a node is opened.
    expect(container.querySelector(".cx-md--graph.is-solo")).not.toBeNull();
    expect(container.querySelector(".cx-md__aside")).toBeNull();
    expect(
      container.querySelector(".cx-graph__hint")?.textContent,
    ).toContain("双击打开详情");

    // A single click only highlights; it never opens the panel.
    await click(node(container, "itm_c"));
    expect(container.querySelector('[data-testid="item-detail"]')).toBeNull();

    await doubleClick(node(container, "itm_c"));
    const panel = container.querySelector('[data-testid="item-detail"]');
    expect(panel).not.toBeNull();
    expect(panel?.textContent).toContain("顶层");
    expect(panel?.getAttribute("data-status")).toBe("todo");
    expect(panel?.getAttribute("data-blocked")).toBe("true");
    expect(container.querySelector(".cx-md--graph.is-solo")).toBeNull();
    expect(node(container, "itm_c").className).toContain("is-open");
    expect(node(container, "itm_c").className).toContain("is-hot");
    expect(container.querySelector('[data-testid="graph-reset"]')).not.toBeNull();
  });

  it("renders hostile entity text as inert text", async () => {
    const { actions } = createActions();
    const hostile = '<script>alert(1)</script>';
    const model = createReadyModel({
      milestones: MILESTONES,
      items: {
        records: entityRecords("item", [
          makeItem({ id: "itm_xss", title: hostile, milestoneId: "ms_open" }),
        ]),
        complete: true,
      },
    });
    const { container } = await mount(createElement(ItemsView, { model, actions }));
    await click(container.querySelector('[data-testid="item-mode-graph"]'));

    const target = node(container, "itm_xss");
    expect(target.textContent).toContain(hostile);
    expect(container.querySelector("script")).toBeNull();
    expect(document.body.innerHTML).not.toContain("<script>");
    // The accessible name drops markup characters instead of serialising them.
    expect(target.getAttribute("aria-label")).not.toContain("<");
  });

  it("keeps the mode across a remount", async () => {
    const { actions } = createActions();
    const model = layeredModel();
    const first = await mount(createElement(ItemsView, { model, actions }));
    await click(first.container.querySelector('[data-testid="item-mode-graph"]'));
    await first.unmount();

    const second = await mount(createElement(ItemsView, { model, actions }));
    expect(
      second.container
        .querySelector('[data-testid="item-mode-graph"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");
    expect(second.container.querySelector('[data-testid="graph"]')).not.toBeNull();
    expect(second.container.querySelector("table")).toBeNull();
  });

  it("resolves a dependency cycle instead of hanging", async () => {
    const { actions } = createActions();
    const model = createReadyModel({
      milestones: MILESTONES,
      items: {
        records: entityRecords("item", [
          makeItem({
            id: "itm_ring_a",
            title: "环甲",
            milestoneId: "ms_open",
            dependencies: ["itm_ring_b"],
          }),
          makeItem({
            id: "itm_ring_b",
            title: "环乙",
            milestoneId: "ms_open",
            dependencies: ["itm_ring_a", "itm_ring_c"],
          }),
          makeItem({
            id: "itm_ring_c",
            title: "环丙",
            milestoneId: "ms_open",
            dependencies: ["itm_ring_a"],
          }),
        ]),
        complete: true,
      },
    });
    const { container } = await mount(createElement(ItemsView, { model, actions }));
    await click(container.querySelector('[data-testid="item-mode-graph"]'));

    expect(container.querySelectorAll("button.cx-node")).toHaveLength(3);
    // Every edge of the cycle is still drawn.
    expect(
      container.querySelector('[data-testid="graph-edge-itm_ring_b-itm_ring_a"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="graph-edge-itm_ring_a-itm_ring_b"]'),
    ).not.toBeNull();

    await click(node(container, "itm_ring_a"));
    expect(relationOf(container, "itm_ring_b")).toBe("upstream");
    expect(relationOf(container, "itm_ring_c")).toBe("upstream");
  });

  it("scopes the graph to a chosen milestone or to unscheduled items", async () => {
    const { actions } = createActions();
    const model = layeredModel();
    const { container } = await mount(createElement(ItemsView, { model, actions }));
    await click(container.querySelector('[data-testid="item-mode-graph"]'));

    const scope = container.querySelector<HTMLSelectElement>('[data-testid="graph-scope"]');
    expect(scope).not.toBeNull();
    expect(scope?.value).toBe("ms_open");

    await selectOption(scope as HTMLSelectElement, "ms_other");
    expect(container.querySelectorAll("button.cx-node")).toHaveLength(1);
    expect(container.querySelector('[data-testid="graph-node-itm_out"]')).not.toBeNull();

    await selectOption(scope as HTMLSelectElement, "none");
    expect(container.querySelectorAll("button.cx-node")).toHaveLength(1);
    expect(container.querySelector('[data-testid="graph-node-itm_free"]')).not.toBeNull();
  });

  it("states plainly when a scope exceeds the render cap", async () => {
    const { actions } = createActions();
    const chain = Array.from({ length: 85 }, (_, index) =>
      makeItem({
        id: `itm_chain_${String(index).padStart(2, "0")}`,
        title: `链路 ${index}`,
        milestoneId: "ms_open",
        dependencies: index === 0 ? [] : [`itm_chain_${String(index - 1).padStart(2, "0")}`],
      }),
    );
    const model = createReadyModel({
      milestones: MILESTONES,
      items: { records: entityRecords("item", chain), complete: true },
    });
    const { container } = await mount(createElement(ItemsView, { model, actions }));
    await click(container.querySelector('[data-testid="item-mode-graph"]'));

    expect(container.querySelectorAll("button.cx-node")).toHaveLength(80);
    const note = container.querySelector('[data-testid="graph-omitted"]');
    expect(note?.textContent).toContain("共 85 个工作项");
    expect(note?.textContent).toContain("其余 5 个未显示");
    expect(note?.textContent).toContain("切回列表");
  });
});
