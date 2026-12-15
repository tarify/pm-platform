// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { renderConsole } from "./render-console.js";
import {
  createActions,
  createDisconnectedModel,
  createReadyModel,
  mountInBody,
} from "./test-support.js";

afterEach(() => {
  document.body.replaceChildren();
});

describe("application shell", () => {
  it("renders the rail, top bar and project identity", () => {
    const { actions } = createActions();
    const host = mountInBody(renderConsole(createReadyModel(), actions));

    expect(host.querySelector('[data-testid="app-shell"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="project-title"]')?.textContent).toBe(
      "PM Platform",
    );
    expect(
      host.querySelector('[data-testid="project-revision"]')?.textContent,
    ).toContain("104");
    expect(host.querySelector('[data-testid="global-refresh"]')).not.toBeNull();
    expect(host.textContent).toContain(
      "From first thought to a deliberate release.",
    );
    expect(host.querySelector('[aria-current="page"]')?.textContent).toContain(
      "概览",
    );
    expect(host.querySelector(".console-root")?.getAttribute("lang")).toBe(
      "zh-CN",
    );
  });

  it("uses stable hash links and reports counts", () => {
    const { actions } = createActions();
    const host = mountInBody(renderConsole(createReadyModel(), actions));

    const briefs = host.querySelector<HTMLAnchorElement>(
      '[data-testid="nav-briefs"]',
    );
    expect(briefs?.getAttribute("href")).toBe(
      "#/projects/prj_fixture01/briefs",
    );
    expect(briefs?.textContent).toContain("03");
    expect(
      host.querySelector('[data-testid="nav-items"]')?.textContent,
    ).toContain("06");
    expect(
      host.querySelector('[data-testid="nav-releases"]')?.textContent,
    ).toContain("02");
    expect(
      host.querySelector('[data-testid="nav-items"]')?.getAttribute("aria-label"),
    ).toContain("6");
  });

  it("navigates through the controller rather than mutating the hash directly", () => {
    const { actions, calls } = createActions();
    const host = mountInBody(renderConsole(createReadyModel(), actions));
    host.querySelector<HTMLAnchorElement>('[data-testid="nav-briefs"]')?.click();
    expect(calls.navigate).toEqual([["#/projects/prj_fixture01/briefs"]]);
  });

  it("refreshes and disconnects from the shell", () => {
    const { actions, calls } = createActions();
    const host = mountInBody(renderConsole(createReadyModel(), actions));
    host.querySelector<HTMLButtonElement>('[data-testid="global-refresh"]')?.click();
    expect(calls.refresh).toHaveLength(1);
    host.querySelector<HTMLButtonElement>('[data-testid="disconnect"]')?.click();
    expect(calls.disconnect).toHaveLength(1);
  });

  it("shows a toast region and dismisses notices", () => {
    const { actions, calls } = createActions();
    const host = mountInBody(
      renderConsole(
        createReadyModel({
          notice: { tone: "success", message: "Release prepared at r105." },
        }),
        actions,
      ),
    );
    const region = host.querySelector('[data-testid="toast-region"]');
    expect(region?.getAttribute("role")).toBe("status");
    expect(region?.getAttribute("aria-live")).toBe("polite");
    expect(region?.textContent).toContain("Release prepared at r105.");
    host.querySelector<HTMLButtonElement>('[data-testid="toast-dismiss"]')?.click();
    expect(calls.dismissFeedback).toHaveLength(1);
  });

  it("renders a skeleton while a connected project loads", () => {
    const { actions } = createActions();
    const host = mountInBody(
      renderConsole(
        createReadyModel({ snapshot: null, routeSection: "overview" }),
        actions,
      ),
    );
    expect(host.querySelector('[data-testid="app-shell"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="page-loading"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="project-title"]')?.textContent).toBe(
      "正在加载项目",
    );
    expect(host.querySelector('[data-testid="global-refresh"]')).not.toBeNull();
  });

  it("renders a recoverable load error with direct retry", () => {
    const { actions, calls } = createActions();
    const host = mountInBody(
      renderConsole(
        createReadyModel({
          snapshot: null,
          phase: "error",
          issue: {
            code: "STORAGE_FAILURE",
            message: "The project could not be read.",
            status: 500,
            requestId: "req_never_rendered",
            expectedRevision: null,
            actualRevision: null,
          },
        }),
        actions,
      ),
    );
    expect(host.textContent).toContain("无法加载项目。");
    expect(host.textContent).not.toContain("req_never_rendered");
    host.querySelector<HTMLButtonElement>('[data-testid="retry-project"]')?.click();
    expect(calls.refresh).toHaveLength(1);
  });

  it("renders the welcome surface when disconnected", () => {
    const { actions } = createActions();
    const host = mountInBody(renderConsole(createDisconnectedModel(), actions));
    expect(host.querySelector('[data-testid="app-shell"]')).toBeNull();
    expect(host.querySelector('[data-testid="connect-form"]')).not.toBeNull();
  });
});

describe("section routing", () => {
  const cases = [
    { section: "overview" as const, marker: "delivery-thread" },
    { section: "briefs" as const, marker: "brief-row-brief_brief01" },
    { section: "items" as const, marker: "item-row-item_item01" },
    { section: "milestones" as const, marker: "milestone-row-milestone_m2" },
    { section: "releases" as const, marker: "release-row-release_rel02" },
  ];

  for (const testCase of cases) {
    it(`routes ${testCase.section} to its page`, () => {
      const { actions } = createActions();
      const host = mountInBody(
        renderConsole(createReadyModel({ routeSection: testCase.section }), actions),
      );
      expect(
        host.querySelector(`[data-testid="${testCase.marker}"]`),
        testCase.marker,
      ).not.toBeNull();
      expect(host.querySelector('[data-testid="project-title"]')?.textContent).toBe(
        "PM Platform",
      );
    });
  }

  it("renders the requested dialog over the shell", () => {
    const { actions } = createActions();
    const host = mountInBody(
      renderConsole(
        createReadyModel({ dialog: { type: "brief-create" } }),
        actions,
      ),
    );
    expect(host.querySelector('[data-testid="brief-form"]')).not.toBeNull();
    expect(host.querySelector('[role="dialog"]')?.getAttribute("aria-modal")).toBe(
      "true",
    );
  });
});