// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { renderConsole } from "./render-console.js";
import { resetFocusMemory } from "../ui/drawer.js";
import { createActions, createReadyModel, mountInBody } from "./test-support.js";
import { resetBriefSelection } from "./briefs.js";

afterEach(() => {
  document.body.replaceChildren();
  resetBriefSelection();
  resetFocusMemory();
});

describe("briefs view", () => {
  it("selects a brief locally without changing project facts", () => {
    const recorder = createActions();
    const host = mountInBody(renderConsole(createReadyModel({ routeSection: "briefs" }), recorder.actions));
    expect(host.textContent).toContain("A reliable delivery stream");
    host
      .querySelector<HTMLButtonElement>('[data-testid="brief-row-brief_brief02"]')
      ?.click();
    expect(host.textContent).toContain("Conflict without panic");
    expect(
      host
        .querySelector('[data-testid="brief-row-brief_brief02"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");
    expect(recorder.calls.navigate).toHaveLength(0);
  });

  it("exposes legal transitions", () => {
    const recorder = createActions();
    const host = mountInBody(renderConsole(createReadyModel({ routeSection: "briefs" }), recorder.actions));

    host
      .querySelector<HTMLButtonElement>(
        '[data-testid="brief-transition-brief_brief01-adopted"]',
      )
      ?.click();
    expect(recorder.calls.transitionBrief).toEqual([
      ["brief_brief01", "adopted"],
    ]);
  });

  it("reopens an adopted brief instead of closing it", () => {
    const recorder = createActions();
    const host = mountInBody(renderConsole(createReadyModel({ routeSection: "briefs" }), recorder.actions));
    host
      .querySelector<HTMLButtonElement>('[data-testid="brief-row-brief_brief03"]')
      ?.click();
    // B072：采纳是评审结论，不是墓碑——仍可退回讨论、成形或搁置，但不能再次采纳或被拒绝。
    for (const target of ["discussing", "shaped", "parked"]) {
      expect(
        host.querySelector(`[data-testid="brief-transition-brief_brief03-${target}"]`),
      ).not.toBeNull();
    }
    expect(
      host.querySelector('[data-testid="brief-transition-brief_brief03-adopted"]'),
    ).toBeNull();
    expect(
      host.querySelector('[data-testid="brief-transition-brief_brief03-rejected"]'),
    ).toBeNull();
    host
      .querySelector<HTMLButtonElement>(
        '[data-testid="brief-transition-brief_brief03-discussing"]',
      )
      ?.click();
    expect(recorder.calls.transitionBrief).toEqual([
      ["brief_brief03", "discussing"],
    ]);
  });
});

describe("items view", () => {
  it("filters statuses locally and reports visible counts", () => {
    const recorder = createActions();
    const host = mountInBody(renderConsole(createReadyModel({ routeSection: "items" }), recorder.actions));
    const rows = Array.from(host.querySelectorAll<HTMLTableRowElement>("tr[data-status]"));
    expect(rows).toHaveLength(6);

    host.querySelector<HTMLButtonElement>('[data-testid="item-filter-done"]')?.click();
    const visible = rows.filter((row) => !row.hidden);
    expect(visible).toHaveLength(2);
    expect(visible.every((row) => row.getAttribute("data-status") === "done")).toBe(
      true,
    );
    expect(host.textContent).toContain("已显示 2 / 共 6 个工作项");
    expect(
      host
        .querySelector('[data-testid="item-filter-done"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("keeps rows deep-linkable and descriptive", () => {
    const recorder = createActions();
    const host = mountInBody(renderConsole(createReadyModel({ routeSection: "items" }), recorder.actions));
    const row = host.querySelector('[data-testid="item-row-item_item01"]');
    expect(row).not.toBeNull();
    const link = row?.querySelector("a.item-link");
    expect(link?.getAttribute("href")).toBe(
      "#/projects/prj_fixture01/items/item_item01",
    );
    expect(link?.textContent).toContain("Unified console core flow");
    expect(host.querySelectorAll("th[scope=col]").length).toBe(6);
    expect(host.textContent).toContain("进行中");
    expect(host.textContent).toContain("已阻塞");
  });

  it("navigates from a row click outside interactive elements", () => {
    const recorder = createActions();
    const host = mountInBody(renderConsole(createReadyModel({ routeSection: "items" }), recorder.actions));
    host.querySelector<HTMLTableRowElement>('[data-testid="item-row-item_item02"]')?.click();
    expect(recorder.calls.navigate).toEqual([
      ["#/projects/prj_fixture01/items/item_item02"],
    ]);
  });
});

describe("milestones view", () => {
  it("renders the route in order with dates, progress and item links", () => {
    const recorder = createActions();
    const host = mountInBody(renderConsole(createReadyModel({ routeSection: "milestones" }), recorder.actions));
    const cards = host.querySelectorAll(".route-card");
    expect(cards).toHaveLength(3);
    expect(cards[0]?.textContent).toContain("M2 · Console & connectivity");
    expect(host.textContent).toContain("2026年12月18日");
    expect(
      host.querySelector('[data-testid="milestone-progress-milestone_m2"] [role="progressbar"]')
        ?.getAttribute("aria-valuenow"),
    ).toBe("40");
    expect(
      host.querySelector('[data-testid="milestone-row-milestone_m2"] a.route-item')
        ?.getAttribute("href"),
    ).toBe("#/projects/prj_fixture01/items/item_item01");
    expect(host.textContent).toContain("M1 · Delivery core");
    expect(host.textContent).toContain("已发布");
  });

  it("opens the milestone creation drawer", () => {
    const recorder = createActions();
    const host = mountInBody(renderConsole(createReadyModel({ routeSection: "milestones" }), recorder.actions));
    host.querySelector<HTMLButtonElement>('[data-testid="new-milestone"]')?.click();
    expect(recorder.calls.openDialog).toEqual([[{ type: "milestone-create" }]]);
  });
});

describe("releases view", () => {
  it("groups prepared and published history", () => {
    const recorder = createActions();
    const host = mountInBody(renderConsole(createReadyModel({ routeSection: "releases" }), recorder.actions));
    expect(host.textContent).toContain("已准备");
    expect(host.textContent).toContain("已发布");
    expect(host.querySelector('[data-testid="release-group-prepared"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="release-group-published"]')).not.toBeNull();
    expect(
      host.querySelector('[data-testid="release-row-release_rel02"]')?.textContent,
    ).toContain("1.1.0");
    expect(host.textContent).toContain("Console verification is still in progress.");
  });

  it("opens release preparation from the legacy projection", () => {
    const recorder = createActions();
    const host = mountInBody(renderConsole(createReadyModel({ routeSection: "releases" }), recorder.actions));
    host.querySelector<HTMLButtonElement>('[data-testid="prepare-release"]')?.click();
    expect(recorder.calls.openDialog).toEqual([[{ type: "release-prepare" }]]);
  });
});

