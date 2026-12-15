// @vitest-environment happy-dom
import { createElement, useState } from "react";
import { flushSync } from "react-dom";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  click,
  mountReact,
  selectOption,
  type,
  type MountedReact,
} from "../test-support.js";
import {
  createActions,
  createReadyModel,
  entityRecords,
  makeItem,
} from "../../views/test-support.js";
import { ItemsView } from "./ItemsView.js";
import { resetViewState } from "./view-state.js";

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

function visibleIds(container: HTMLElement): string[] {
  return [...container.querySelectorAll<HTMLElement>("[data-item-id]")]
    .filter((row) => !row.hidden)
    .map((row) => row.getAttribute("data-item-id") ?? "");
}

function selectOf(container: HTMLElement, testId: string): HTMLSelectElement {
  const element = container.querySelector(`[data-testid="${testId}"]`);
  if (!(element instanceof HTMLSelectElement)) {
    throw new Error(`missing select ${testId}`);
  }
  return element;
}

describe("items retrieval (I032)", () => {
  it("keyword filter hides rows in place and the chip restores them", async () => {
    const { actions } = createActions();
    const model = createReadyModel();
    const { container } = await mount(
      createElement(ItemsView, { model, actions }),
    );

    const all = visibleIds(container);
    const target = model.items.records[0]?.data;
    expect(target).toBeDefined();
    const keyword = target?.title.slice(0, 4) ?? "";
    const input = container.querySelector<HTMLInputElement>('[data-testid="item-keyword"]');
    expect(input).not.toBeNull();
    await type(input as HTMLInputElement, keyword);

    const matched = model.items.records.filter((record) =>
      record.data.title.toLowerCase().includes(keyword.toLowerCase()),
    );
    expect(visibleIds(container)).toEqual(
      matched.map((record) => record.data.id).sort((left, right) => right.localeCompare(left)),
    );
    expect(container.textContent).toContain(
      `已显示 ${matched.length} / 共 ${model.items.records.length} 个工作项`,
    );

    const chip = container.querySelector('[data-testid="item-chip-keyword"]');
    expect(chip?.textContent).toContain("关键词");
    await click(chip);
    expect(visibleIds(container)).toEqual(all);
    expect(container.querySelector('[data-testid="item-chips"]')).toBeNull();
  });

  it("derived markers filter without inventing tag data", async () => {
    const { actions } = createActions();
    const blocked = makeItem({ id: "itm_blocked_a", title: "被阻塞甲", blocked: true });
    const plain = makeItem({ id: "itm_plain_a", title: "普通乙" });
    const model = createReadyModel({
      items: { records: entityRecords("item", [blocked, plain]), complete: true },
    });
    const { container } = await mount(
      createElement(ItemsView, { model, actions }),
    );

    await click(container.querySelector('[data-testid="item-marker-blocked"]'));
    expect(visibleIds(container)).toEqual(["itm_blocked_a"]);
    expect(container.querySelector('[data-testid="item-chip-marker:blocked"]')).not.toBeNull();

    await click(container.querySelector('[data-testid="item-marker-blocked"]'));
    expect(visibleIds(container)).toHaveLength(2);
  });

  it("sorts by title and reverses direction without dropping rows", async () => {
    const { actions } = createActions();
    const model = createReadyModel();
    const { container } = await mount(
      createElement(ItemsView, { model, actions }),
    );

    await selectOption(selectOf(container, "item-sort"), "title");
    // The view opens in descending direction, so a new field keeps that order.
    const descending = [...model.items.records]
      .map((record) => record.data)
      .sort((left, right) => right.title.localeCompare(left.title, "zh-CN"))
      .map((item) => item.id);
    expect(visibleIds(container)).toEqual(descending);

    await click(container.querySelector('[data-testid="item-dir"]'));
    expect(visibleIds(container)).toEqual([...descending].reverse());
    expect(container.querySelectorAll("[data-item-id]")).toHaveLength(
      model.items.records.length,
    );
  });

  it("sorts canonical ids numerically and keeps legacy ids behind them when descending", async () => {
    const { actions } = createActions();
    const records = entityRecords("item", [
      makeItem({ id: "itm_desktop_settings_page_polish", title: "legacy-polish" }),
      makeItem({ id: "I9", title: "nine" }),
      makeItem({ id: "itm_local_settings_rejection_reason", title: "legacy-reason" }),
      makeItem({ id: "I151", title: "one-fifty-one" }),
      makeItem({ id: "I10", title: "ten" }),
    ]);
    const model = createReadyModel({ items: { records, complete: true } });
    const { container } = await mount(
      createElement(ItemsView, { model, actions }),
    );

    // Default is 编号 + descending: canonical ids sort by numeric value first
    // (I151 > I10 > I9); legacy itm_ ids never float above canonical ones.
    expect(visibleIds(container)).toEqual([
      "I151",
      "I10",
      "I9",
      "itm_local_settings_rejection_reason",
      "itm_desktop_settings_page_polish",
    ]);

    await click(container.querySelector('[data-testid="item-dir"]'));
    // Ascending puts legacy ids first, then canonical ids in value order.
    expect(visibleIds(container)).toEqual([
      "itm_desktop_settings_page_polish",
      "itm_local_settings_rejection_reason",
      "I9",
      "I10",
      "I151",
    ]);
  });

  it("groups rows under status headers while keeping every row mounted", async () => {
    const { actions } = createActions();
    const model = createReadyModel();
    const { container } = await mount(
      createElement(ItemsView, { model, actions }),
    );

    await selectOption(selectOf(container, "item-group"), "status");
    const groups = container.querySelectorAll(".cx-md__group");
    const statuses = new Set(model.items.records.map((record) => record.data.status));
    expect(groups).toHaveLength(statuses.size);
    expect(container.querySelectorAll("[data-item-id]")).toHaveLength(
      model.items.records.length,
    );
    for (const group of groups) {
      expect(group.textContent).toMatch(/· \d+ 项/u);
    }

    await click(container.querySelector('[data-testid="ribbon-done"]'));
    const doneCount = model.items.records.filter(
      (record) => record.data.status === "done",
    ).length;
    expect(visibleIds(container)).toHaveLength(doneCount);
    expect(container.querySelectorAll("[data-item-id]")).toHaveLength(
      model.items.records.length,
    );
  });

  it("applies presets, saves, re-applies and deletes user views", async () => {
    const { actions } = createActions();
    const blocked = makeItem({ id: "itm_sv_blocked", title: "阻塞项", blocked: true });
    const plain = makeItem({ id: "itm_sv_plain", title: "普通项" });
    const model = createReadyModel({
      items: { records: entityRecords("item", [blocked, plain]), complete: true },
    });
    const { container } = await mount(
      createElement(ItemsView, { model, actions }),
    );

    await selectOption(selectOf(container, "item-saved-views"), "preset-blocked");
    expect(visibleIds(container)).toEqual(["itm_sv_blocked"]);

    await click(container.querySelector('[data-testid="item-save-view"]'));
    const nameInput = container.querySelector<HTMLInputElement>('[data-testid="item-save-name"]');
    expect(nameInput).not.toBeNull();
    await type(nameInput as HTMLInputElement, "我的阻塞视图");
    await click(container.querySelector('[data-testid="item-save-confirm"]'));

    const stored = JSON.parse(
      localStorage.getItem(`pm-console-saved-views:${model.projectId ?? ""}`) ?? "[]",
    ) as { id: string; name: string }[];
    expect(stored).toHaveLength(1);
    expect(stored[0]?.name).toBe("我的阻塞视图");
    const savedId = stored[0]?.id ?? "";
    expect(
      selectOf(container, "item-saved-views").querySelector(`option[value="${savedId}"]`)
        ?.textContent,
    ).toBe("我的 · 我的阻塞视图");

    await click(container.querySelector('[data-testid="item-clear"]'));
    expect(visibleIds(container)).toHaveLength(2);
    await selectOption(selectOf(container, "item-saved-views"), savedId);
    expect(visibleIds(container)).toEqual(["itm_sv_blocked"]);

    await click(container.querySelector(`[data-testid="item-drop-view-${savedId}"]`));
    expect(
      selectOf(container, "item-saved-views").querySelector(`option[value="${savedId}"]`),
    ).toBeNull();
    expect(
      JSON.parse(
        localStorage.getItem(`pm-console-saved-views:${model.projectId ?? ""}`) ?? "[]",
      ),
    ).toEqual([]);
  });

  it("bulk transition arms before confirming and clears selection afterwards", async () => {
    const { actions, calls } = createActions();
    const first = makeItem({ id: "itm_bulk_a", title: "批量甲" });
    const second = makeItem({ id: "itm_bulk_b", title: "批量乙" });
    const done = makeItem({ id: "itm_bulk_c", title: "已完成丙", status: "done" });
    const model = createReadyModel({
      items: { records: entityRecords("item", [first, second, done]), complete: true },
    });
    const { container } = await mount(
      createElement(ItemsView, { model, actions }),
    );

    await click(container.querySelector('[data-testid="item-select-itm_bulk_a"]'));
    await click(container.querySelector('[data-testid="item-select-itm_bulk_b"]'));
    const bar = container.querySelector('[data-testid="item-bulk-bar"]');
    expect(bar?.textContent).toContain("已选 2 项");

    await click(container.querySelector('[data-testid="item-bulk-progress"]'));
    expect(calls.transitionItem).toEqual([]);
    expect(
      container.querySelector('[data-testid="item-bulk-progress"]')?.textContent,
    ).toContain("确认推进 2 项");

    await click(container.querySelector('[data-testid="item-bulk-progress"]'));
    expect(calls.transitionItem).toEqual([
      ["itm_bulk_a", "in_progress"],
      ["itm_bulk_b", "in_progress"],
    ]);
    expect(container.querySelector('[data-testid="item-bulk-bar"]')).toBeNull();
  });

  it("stops a bulk run and keeps the selection when a write conflicts", async () => {
    const { actions: base, calls } = createActions();
    const first = makeItem({ id: "itm_conflict_a", title: "冲突甲" });
    const second = makeItem({ id: "itm_conflict_b", title: "冲突乙" });
    const ready = createReadyModel({
      items: { records: entityRecords("item", [first, second]), complete: true },
    });
    const conflicted = {
      ...ready,
      conflict: {
        code: "revision_conflict",
        message: "修订已变化",
        status: 409,
        requestId: null,
        expectedRevision: 1,
        actualRevision: 2,
      },
    };
    let raiseConflict: (() => void) | null = null;
    const actions = {
      ...base,
      transitionItem: (
        id: string,
        to: "todo" | "in_progress" | "cancelled",
      ): Promise<void> => {
        calls.transitionItem.push([id, to]);
        // The controller notifies with flushSync, so the conflict is visible to
        // the view before the loop asks for the next write.
        raiseConflict?.();
        return Promise.resolve();
      },
    };

    function Harness(): ReactNode {
      const [conflict, setConflict] = useState(false);
      raiseConflict = () => {
        flushSync(() => {
          setConflict(true);
        });
      };
      return createElement(ItemsView, {
        model: conflict ? conflicted : ready,
        actions,
      });
    }

    const { container } = await mount(createElement(Harness));
    await click(container.querySelector('[data-testid="item-select-itm_conflict_a"]'));
    await click(container.querySelector('[data-testid="item-select-itm_conflict_b"]'));
    await click(container.querySelector('[data-testid="item-bulk-progress"]'));
    await click(container.querySelector('[data-testid="item-bulk-progress"]'));

    // The second target is never submitted against the stale revision, and the
    // selection survives so the user can refresh and re-run deliberately.
    expect(calls.transitionItem).toEqual([["itm_conflict_a", "in_progress"]]);
    expect(container.querySelector('[data-testid="item-bulk-bar"]')?.textContent).toContain(
      "已选 2 项",
    );
    expect(
      container.querySelector<HTMLButtonElement>('[data-testid="item-bulk-progress"]')
        ?.disabled,
    ).toBe(true);
  });

  it("paginates large collections while keeping all rows mounted", async () => {
    const { actions } = createActions();
    const many = Array.from({ length: 60 }, (_, index) =>
      makeItem({
        id: `itm_page_${String(index).padStart(2, "0")}`,
        title: `分页工作项 ${index}`,
      }),
    );
    const model = createReadyModel({
      items: { records: entityRecords("item", many), complete: true },
    });
    const { container } = await mount(
      createElement(ItemsView, { model, actions }),
    );

    expect(container.querySelectorAll("[data-item-id]")).toHaveLength(60);
    expect(visibleIds(container)).toHaveLength(50);
    expect(container.textContent).toContain("第 1 / 2 页 · 共 60 条");
    expect(
      container.querySelector<HTMLButtonElement>('[data-testid="item-prev"]')?.disabled,
    ).toBe(true);

    await click(container.querySelector('[data-testid="item-next"]'));
    expect(visibleIds(container)).toHaveLength(10);
    expect(visibleIds(container)[0]).toBe("itm_page_09");
    expect(container.textContent).toContain("第 2 / 2 页 · 共 60 条");

    await click(container.querySelector('[data-testid="item-prev"]'));
    expect(visibleIds(container)).toHaveLength(50);
    expect(visibleIds(container)[0]).toBe("itm_page_59");
  });
});