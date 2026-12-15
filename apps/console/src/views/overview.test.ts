// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { renderConsole } from "./render-console.js";
import {
  createActions,
  createReadyModel,
  entityRecords,
  mountInBody,
  PROJECT_FIXTURE,
  SAMPLE_BRIEFS,
  SAMPLE_ITEMS,
  SAMPLE_MILESTONES,
  SAMPLE_RELEASES,
} from "./test-support.js";

afterEach(() => {
  document.body.replaceChildren();
});

function renderOverview(model = createReadyModel()) {
  const recorder = createActions();
  const host = mountInBody(renderConsole(model, recorder.actions));
  return { host, ...recorder };
}

describe("overview delivery thread", () => {
  it("renders four connected stages with counts and next actions", () => {
    const { host } = renderOverview();
    const thread = host.querySelector('[data-testid="delivery-thread"]');
    expect(thread).not.toBeNull();
    const stages = thread?.querySelectorAll(".thread-stage") ?? [];
    expect(stages).toHaveLength(4);
    expect(thread?.textContent).toContain("前置资产");
    expect(thread?.textContent).toContain("工作项");
    expect(thread?.textContent).toContain("里程碑");
    expect(thread?.textContent).toContain("发布");
    expect(thread?.textContent).toContain("3 条前置资产");
    expect(thread?.textContent).toContain("1 条已准备");
    expect(
      thread?.getAttribute("data-progress"),
    ).toBe("100");
    expect(
      thread?.querySelector('[data-testid="thread-briefs"]')?.getAttribute("href"),
    ).toBe("#/projects/prj_fixture01/briefs");
  });

  it("highlights the frontier when the project is empty but keeps the path", () => {
    const { host } = renderOverview(
      createReadyModel({
        briefs: { records: [], complete: true },
        items: { records: [], complete: true },
        milestones: { records: [], complete: true },
        releases: { records: [], complete: true },
      }),
    );
    const thread = host.querySelector('[data-testid="delivery-thread"]');
    expect(thread?.querySelectorAll(".thread-stage")).toHaveLength(4);
    expect(thread?.textContent).toContain("记录第一个想法");
    expect(thread?.querySelector(".thread-stage--current")).not.toBeNull();
  });
});

describe("overview cards", () => {
  it("renders the current milestone and its server-derived progress", () => {
    const { host } = renderOverview();
    expect(host.textContent).toContain("M2 · Console & connectivity");
    expect(host.textContent).toContain("已完成 40%");
    const progress = host.querySelector(
      '[data-testid="overview-milestone-progress"] [role="progressbar"]',
    );
    expect(progress?.getAttribute("aria-valuenow")).toBe("40");
    expect(progress?.getAttribute("aria-valuetext")).toContain("2 / 5");
    expect(host.textContent).toContain("2026年12月18日");
    expect(host.textContent).toContain("Unified console core flow");
  });

  it("renders launch readiness as a view, not a publish action", () => {
    const { host } = renderOverview();
    const readiness = host.querySelector(".readiness");
    expect(readiness?.getAttribute("aria-label")).toBe("上线就绪度");
    expect(readiness?.querySelector(".readiness__done")?.textContent).toBe("2");
    expect(readiness?.querySelector(".readiness__total")?.textContent).toBe(
      " / 6",
    );
    expect(readiness?.textContent).toContain("并不代表获得发布许可");
    expect(readiness?.querySelector("a")?.getAttribute("href")).toBe(
      "#/projects/prj_fixture01/releases",
    );
  });

  it("renders work in motion with status text, priority and blocked state", () => {
    const { host } = renderOverview();
    const item = host.querySelector('[data-testid="overview-item-item_item01"]');
    expect(item).not.toBeNull();
    expect(item?.textContent).toContain("Unified console core flow");
    expect(item?.textContent).toContain("进行中");
    expect(item?.textContent).toContain("高");
    expect(
      host.querySelector('[data-testid="overview-item-item_item06"]')?.textContent,
    ).toContain("已阻塞");
    expect(item?.getAttribute("href")).toBe(
      "#/projects/prj_fixture01/items/item_item01",
    );
  });

  it("renders recent activity with the safe audit projection only", () => {
    const { host } = renderOverview();
    const activity = host.querySelector(".activity-mini");
    expect(activity?.textContent).toContain("release.prepare");
    expect(activity?.textContent).toContain("r104");
    expect(activity?.textContent).toContain("用户");
    expect(host.textContent).not.toContain("prn_lead");
    expect(host.textContent).not.toContain("prn_agent");
    expect(host.textContent).not.toContain("requestId");
    expect(host.textContent).not.toContain("authSubject");
    expect(host.querySelector("script")).toBeNull();
  });

  it("still offers a next step with completely empty data", () => {
    const { host } = renderOverview(
      createReadyModel({
        snapshot: { project: { ...PROJECT_FIXTURE, objective: null }, revision: 104 },
        briefs: { records: [], complete: true },
        items: { records: [], complete: true },
        milestones: { records: [], complete: true },
        releases: { records: [], complete: true },
        activity: { records: [], complete: true },
      }),
    );
    expect(host.textContent).toContain("没有开放的里程碑");
    expect(host.textContent).toContain("没有进行中的工作");
    expect(host.textContent).toContain("暂无审计事件");
    expect(host.textContent).toContain("记录第一个想法");
    expect(host.querySelector('[data-testid="new-brief"]')).not.toBeNull();
    expect(host.textContent).toContain("0 / 0");
  });
});

describe("overview actions", () => {
  it("opens the brief creation drawer from the primary action", () => {
    const { host, actions, calls } = renderOverview();
    host.querySelector<HTMLButtonElement>('[data-testid="new-brief"]')?.click();
    expect(calls.openDialog).toEqual([[{ type: "brief-create" }]]);
    expect(actions).toBeDefined();
  });

  it("keeps every count and sample DTO intact", () => {
    const model = createReadyModel({
      briefs: { records: entityRecords("brief", SAMPLE_BRIEFS), complete: true },
    });
    expect(model.briefs.records).toHaveLength(3);
    expect(SAMPLE_ITEMS).toHaveLength(6);
    expect(SAMPLE_MILESTONES).toHaveLength(3);
    expect(SAMPLE_RELEASES).toHaveLength(2);
  });
});