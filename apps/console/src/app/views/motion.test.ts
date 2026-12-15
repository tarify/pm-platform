// @vitest-environment happy-dom
import { act, createElement } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { click } from "../test-support.js";
import {
  createActions,
  createReadyModel,
  entityRecords,
  makeItem,
  makeMilestone,
  makeRelease,
} from "../../views/test-support.js";
import type { ApiItem } from "@pm-platform/sdk";
import { BriefsView } from "./BriefsView.js";
import { ItemsGraph } from "./ItemsGraph.js";
import { ItemsView } from "./ItemsView.js";
import { LineageBar } from "./LineageBar.js";
import { OverviewView } from "./OverviewView.js";
import { ReleasesView } from "./ReleasesView.js";
import { buildLineage } from "./lineage.js";
import { clearEntityFocus } from "./focus.js";
import {
  REDUCED_MOTION_QUERY,
  shouldAnimate,
  useMotionEnabled,
  useReducedMotion,
} from "./motion.js";
import { resetViewState } from "./view-state.js";

/**
 * I034 slice 3: the motion system. Every assertion here is about one rule —
 * motion runs only while the system allows it, and nothing depends on an
 * animation finishing for the UI to be usable.
 */

interface Mounted {
  readonly container: HTMLElement;
  readonly render: (node: ReactNode) => Promise<void>;
  readonly unmount: () => Promise<void>;
}

const mounted: Mounted[] = [];

async function mount(node: ReactNode): Promise<Mounted> {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
  const container = document.createElement("div");
  document.body.append(container);
  const root: Root = createRoot(container);
  const entry: Mounted = {
    container,
    render: async (next) => {
      await act(async () => {
        root.render(next);
        await Promise.resolve();
      });
    },
    unmount: async () => {
      await act(async () => {
        root.unmount();
        await Promise.resolve();
      });
      container.remove();
    },
  };
  mounted.push(entry);
  await entry.render(node);
  return entry;
}

interface MediaStub {
  readonly set: (next: boolean) => void;
  readonly listeners: () => number;
}

function stubMatchMedia(initial: boolean): MediaStub {
  const handlers = new Set<(event: MediaQueryListEvent) => void>();
  const list = {
    matches: initial,
    media: REDUCED_MOTION_QUERY,
    onchange: null,
    addEventListener: (
      _type: string,
      handler: (event: MediaQueryListEvent) => void,
    ) => {
      handlers.add(handler);
    },
    removeEventListener: (
      _type: string,
      handler: (event: MediaQueryListEvent) => void,
    ) => {
      handlers.delete(handler);
    },
    dispatchEvent: () => true,
  };
  Object.defineProperty(window, "matchMedia", {
    value: () => list,
    configurable: true,
    writable: true,
  });
  return {
    set: (next) => {
      list.matches = next;
      for (const handler of [...handlers]) {
        handler({ matches: next } as MediaQueryListEvent);
      }
    },
    listeners: () => handlers.size,
  };
}

const originalMatchMedia = window.matchMedia.bind(window);

beforeEach(() => {
  resetViewState();
  clearEntityFocus();
  localStorage.clear();
});

afterEach(async () => {
  for (const entry of mounted.splice(0)) {
    await entry.unmount();
  }
  document.body.replaceChildren();
  Object.defineProperty(window, "matchMedia", {
    value: originalMatchMedia,
    configurable: true,
    writable: true,
  });
});

function MotionProbe() {
  const reduced = useReducedMotion();
  const enabled = useMotionEnabled();
  return createElement("div", {
    "data-testid": "probe",
    "data-reduced": String(reduced),
    "data-enabled": String(enabled),
    className: enabled ? "is-animated" : "",
  });
}

const MOTION_ACTIONS = createActions().actions;

describe("motion gate", () => {
  it("reports motion enabled and applies the animated hooks by default", async () => {
    stubMatchMedia(false);
    const { container } = await mount(createElement(MotionProbe));

    const probe = container.querySelector('[data-testid="probe"]');
    expect(probe?.getAttribute("data-reduced")).toBe("false");
    expect(probe?.getAttribute("data-enabled")).toBe("true");
    expect(probe?.className).toBe("is-animated");
    expect(shouldAnimate()).toBe(true);
  });

  it("reports motion disabled and adds no animation class under reduced motion", async () => {
    stubMatchMedia(true);
    const { container } = await mount(createElement(MotionProbe));

    const probe = container.querySelector('[data-testid="probe"]');
    expect(probe?.getAttribute("data-reduced")).toBe("true");
    expect(probe?.getAttribute("data-enabled")).toBe("false");
    expect(probe?.className).toBe("");
    expect(shouldAnimate()).toBe(false);
  });

  it("flips at runtime when the media query changes, without a remount", async () => {
    const media = stubMatchMedia(false);
    const { container } = await mount(createElement(MotionProbe));
    const probe = container.querySelector('[data-testid="probe"]');
    expect(probe?.getAttribute("data-enabled")).toBe("true");

    await act(async () => {
      media.set(true);
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="probe"]')).toBe(probe);
    expect(probe?.getAttribute("data-enabled")).toBe("false");
    expect(probe?.className).toBe("");

    await act(async () => {
      media.set(false);
      await Promise.resolve();
    });
    expect(probe?.getAttribute("data-enabled")).toBe("true");
    expect(probe?.className).toBe("is-animated");
  });

  it("keeps a single subscription for the whole tree", async () => {
    const media = stubMatchMedia(false);
    const { unmount } = await mount(
      createElement(
        "div",
        null,
        createElement(MotionProbe),
        createElement(MotionProbe),
      ),
    );
    expect(media.listeners()).toBe(1);
    await unmount();
    expect(media.listeners()).toBe(0);
  });
});

/** One release whose 里程碑 holds a single item that can be blocked or not. */
function checkModel(blocked: boolean) {
  return createReadyModel({
    milestones: {
      records: entityRecords("milestone", [
        makeMilestone({ id: "milestone_m2", name: "M2", status: "open" }),
      ]),
      complete: true,
    },
    items: {
      records: entityRecords("item", [
        makeItem({
          id: "item_done",
          title: "已完成",
          status: "done",
          milestoneId: "milestone_m2",
        }),
        makeItem({
          id: "item_open",
          title: "未完成",
          milestoneId: "milestone_m2",
          blocked,
          blockReason: blocked ? "等待评审" : null,
        }),
      ]),
      complete: true,
    },
    releases: {
      records: entityRecords("release", [
        makeRelease({
          id: "release_motion",
          milestoneId: "milestone_m2",
          version: "2.0.0",
          includedItemIds: ["item_done"],
        }),
      ]),
      complete: true,
    },
  });
}

describe("graph, lineage and release checks", () => {
  const GRAPH_ITEMS: readonly ApiItem[] = [
    makeItem({ id: "itm_base", title: "基础", milestoneId: "ms_one" }),
    makeItem({
      id: "itm_doing",
      title: "进行中",
      milestoneId: "ms_one",
      status: "in_progress",
      dependencies: ["itm_base"],
    }),
    makeItem({
      id: "itm_blocked",
      title: "被阻塞",
      milestoneId: "ms_one",
      blocked: true,
      dependencies: ["itm_doing"],
    }),
  ];

  function graphNode() {
    return createElement(ItemsGraph, {
      projectId: "prj_motion",
      items: GRAPH_ITEMS,
      milestones: [
        makeMilestone({ id: "ms_one", name: "里程碑", status: "open" }),
      ],
      scope: "ms_one",
      actions: MOTION_ACTIONS,
      onScopeChange: () => {},
    });
  }

  it("gates the edge loops on the motion switch", async () => {
    stubMatchMedia(false);
    const animated = await mount(graphNode());
    expect(
      animated.container.querySelector('[data-testid="graph"]')?.className,
    ).toContain("is-animated");
    // The state itself is in the markup, not in the animation.
    expect(
      animated.container.querySelector('[data-testid="graph-edge-itm_base-itm_doing"]')
        ?.className,
    ).toContain("cx-edge--active");
    expect(
      animated.container.querySelector('[data-testid="graph-edge-itm_doing-itm_blocked"]')
        ?.className,
    ).toContain("cx-edge--blocked");
    await animated.unmount();

    stubMatchMedia(true);
    const still = await mount(graphNode());
    expect(
      still.container.querySelector('[data-testid="graph"]')?.className,
    ).not.toContain("is-animated");
    expect(
      still.container.querySelector('[data-testid="graph"]')?.getAttribute(
        "data-animated",
      ),
    ).toBe("false");
    expect(
      still.container.querySelectorAll("button.cx-node"),
    ).toHaveLength(3);
  });

  it("reveals the lineage only while motion is allowed", async () => {
    const model = createReadyModel();
    const segments = buildLineage(model, { type: "item", id: "item_item01" });

    stubMatchMedia(false);
    const animated = await mount(
      createElement(LineageBar, { segments, actions: MOTION_ACTIONS }),
    );
    expect(
      animated.container.querySelector(".cx-lineage")?.className,
    ).toContain("is-revealing");
    expect(
      animated.container.querySelectorAll(".cx-lineage__node"),
    ).toHaveLength(4);
    await animated.unmount();

    stubMatchMedia(true);
    const still = await mount(
      createElement(LineageBar, { segments, actions: MOTION_ACTIONS }),
    );
    expect(
      still.container.querySelector(".cx-lineage")?.className,
    ).not.toContain("is-revealing");
    // Every segment is present and readable without the reveal.
    expect(
      still.container.querySelectorAll(".cx-lineage__node"),
    ).toHaveLength(4);
    expect(still.container.textContent).toContain("来源前置资产");
  });

  it("confirms a check that just became satisfied, once", async () => {
    stubMatchMedia(false);
    const { actions } = createActions();
    const first = await mount(
      createElement(ReleasesView, { model: checkModel(true), actions }),
    );
    // Nothing animates on the first paint: no state changed yet.
    expect(
      first.container.querySelector('[data-testid="release-check-blocked"]')
        ?.className,
    ).not.toContain("is-just");
    expect(
      first.container.querySelector('[data-testid="release-check-blocked"]')
        ?.getAttribute("data-state"),
    ).toBe("fail");

    await first.render(
      createElement(ReleasesView, { model: checkModel(false), actions }),
    );
    expect(
      first.container.querySelector('[data-testid="release-check-blocked"]')
        ?.className,
    ).toContain("is-just-ok");
    expect(
      first.container.querySelector('[data-testid="release-check-blocked"]')
        ?.getAttribute("data-state"),
    ).toBe("ok");
    expect(
      first.container
        .querySelector('[data-testid="release-check-progress"]')
        ?.getAttribute("aria-valuenow"),
    ).toBe("100");
    // A check that did not change stays quiet.
    expect(
      first.container.querySelector('[data-testid="release-check-tag"]')?.className,
    ).not.toContain("is-just");
  });

  it("marks a check that just started failing", async () => {
    stubMatchMedia(false);
    const { actions } = createActions();
    const first = await mount(
      createElement(ReleasesView, { model: checkModel(false), actions }),
    );
    await first.render(
      createElement(ReleasesView, { model: checkModel(true), actions }),
    );
    expect(
      first.container.querySelector('[data-testid="release-check-blocked"]')
        ?.className,
    ).toContain("is-just-failed");
  });

  it("adds no feedback class under reduced motion", async () => {
    stubMatchMedia(true);
    const { actions } = createActions();
    const first = await mount(
      createElement(ReleasesView, { model: checkModel(true), actions }),
    );
    await first.render(
      createElement(ReleasesView, { model: checkModel(false), actions }),
    );
    const row = first.container.querySelector(
      '[data-testid="release-check-blocked"]',
    );
    expect(row?.className).not.toContain("is-just");
    expect(row?.getAttribute("data-state")).toBe("ok");
    expect(row?.textContent).toContain("已满足");
  });
});

/* Cross-surface contract --------------------------------------------------- */

/**
 * Every animated hook this slice can emit. The stylesheet owns what each one
 * does; this list owns the promise that none of them ever appears while the
 * system asks for reduced motion, which is what makes the stylesheet's
 * `prefers-reduced-motion` block a second line of defence rather than the only
 * one.
 *
 * The stylesheet itself is not asserted from here on purpose: `apps/console/src`
 * may not import Node builtins (eslint `no-restricted-imports`), and vitest
 * replaces every CSS module with an empty string, so a unit test in this tree
 * cannot read `console.css`. The stylesheet is verified against the built
 * bundle instead — see the handoff.
 */
const ANIMATED_HOOKS = [
  "is-animated",
  "is-revealing",
  "is-just-ok",
  "is-just-failed",
] as const;

function hooksIn(root: HTMLElement): readonly string[] {
  return ANIMATED_HOOKS.filter((hook) =>
    root.querySelector(`.${hook}`) !== null,
  );
}

describe("motion contract across the animated surfaces", () => {
  const graphItems: readonly ApiItem[] = [
    makeItem({ id: "itm_a", title: "甲", milestoneId: "ms_one" }),
    makeItem({
      id: "itm_b",
      title: "乙",
      milestoneId: "ms_one",
      dependencies: ["itm_a"],
    }),
  ];
  const graphNode = (actions: ReturnType<typeof createActions>["actions"]) =>
    createElement(ItemsGraph, {
      projectId: "prj_motion",
      items: graphItems,
      milestones: [
        makeMilestone({ id: "ms_one", name: "里程碑", status: "open" }),
      ],
      scope: "ms_one",
      actions,
      onScopeChange: () => {},
    });

  it("carries every animated hook while motion is allowed", async () => {
    stubMatchMedia(false);
    const { actions } = createActions();
    const found = new Set<string>();

    const graph = await mount(graphNode(actions));
    for (const hook of hooksIn(graph.container)) {
      found.add(hook);
    }

    const lineage = await mount(
      createElement(LineageBar, {
        segments: buildLineage(createReadyModel(), {
          type: "item",
          id: "item_item01",
        }),
        actions,
      }),
    );
    for (const hook of hooksIn(lineage.container)) {
      found.add(hook);
    }

    // Release checks: one check resolves, then fails again.
    const releases = await mount(
      createElement(ReleasesView, { model: checkModel(true), actions }),
    );
    await releases.render(
      createElement(ReleasesView, { model: checkModel(false), actions }),
    );
    for (const hook of hooksIn(releases.container)) {
      found.add(hook);
    }
    await releases.render(
      createElement(ReleasesView, { model: checkModel(true), actions }),
    );
    for (const hook of hooksIn(releases.container)) {
      found.add(hook);
    }

    expect([...found].sort()).toEqual([...ANIMATED_HOOKS].sort());
  });

  it("carries none of them under reduced motion", async () => {
    stubMatchMedia(true);
    const { actions } = createActions();
    const graph = await mount(graphNode(actions));
    const lineage = await mount(
      createElement(LineageBar, {
        segments: buildLineage(createReadyModel(), {
          type: "item",
          id: "item_item01",
        }),
        actions,
      }),
    );
    const releases = await mount(
      createElement(ReleasesView, { model: checkModel(true), actions }),
    );
    await releases.render(
      createElement(ReleasesView, { model: checkModel(false), actions }),
    );

    expect(hooksIn(graph.container)).toEqual([]);
    expect(hooksIn(lineage.container)).toEqual([]);
    expect(hooksIn(releases.container)).toEqual([]);
    expect(shouldAnimate()).toBe(false);
  });
});

/**
 * The overview's own hooks: the entrance stagger, the bars that grow, the ring
 * that sweeps and the hero glow. They are applied from JS, so a reduced-motion
 * session carries none of them and the resting state is the only state.
 */
describe("overview motion hooks", () => {
  const OVERVIEW_HOOKS = ["cx-rise", "cx-grow-x", "cx-sweep", "is-motion"] as const;

  function hooksOf(container: HTMLElement): readonly string[] {
    return OVERVIEW_HOOKS.filter(
      (hook) => container.querySelector(`.${hook}`) !== null,
    );
  }

  it("carries every hook while motion is allowed", async () => {
    stubMatchMedia(false);
    const { actions } = createActions();
    const view = await mount(
      createElement(OverviewView, { model: createReadyModel(), actions }),
    );
    expect([...hooksOf(view.container)].sort()).toEqual([...OVERVIEW_HOOKS].sort());
  });

  it("carries none of them under reduced motion", async () => {
    stubMatchMedia(true);
    const { actions } = createActions();
    const view = await mount(
      createElement(OverviewView, { model: createReadyModel(), actions }),
    );
    expect(hooksOf(view.container)).toEqual([]);
  });
});

describe("items and briefs motion hooks", () => {
  const LIST_HOOKS = ["cx-rise", "cx-grow-x"] as const;

  function hooksOf(container: HTMLElement): readonly string[] {
    return LIST_HOOKS.filter(
      (hook) => container.querySelector(`.${hook}`) !== null,
    );
  }

  it("carries the distribution and panel hooks while motion is allowed", async () => {
    stubMatchMedia(false);
    const { actions } = createActions();

    const items = await mount(
      createElement(ItemsView, {
        model: createReadyModel({ routeSection: "items", itemId: "item_item01" }),
        actions,
      }),
    );
    expect([...hooksOf(items.container)].sort()).toEqual([...LIST_HOOKS].sort());
    expect(
      items.container.querySelector('[data-testid="item-detail"]')?.className,
    ).toContain("cx-rise");

    const briefs = await mount(createElement(BriefsView, { model: createReadyModel(), actions }));
    await click(briefs.container.querySelector("[data-brief-id]"));
    expect([...hooksOf(briefs.container)].sort()).toEqual([...LIST_HOOKS].sort());
    expect(
      briefs.container.querySelector('[data-testid="brief-detail"]')?.className,
    ).toContain("cx-rise");
  });

  it("carries none of them under reduced motion", async () => {
    stubMatchMedia(true);
    const { actions } = createActions();

    const items = await mount(
      createElement(ItemsView, {
        model: createReadyModel({ routeSection: "items", itemId: "item_item01" }),
        actions,
      }),
    );
    const briefs = await mount(createElement(BriefsView, { model: createReadyModel(), actions }));
    await click(briefs.container.querySelector("[data-brief-id]"));

    expect(hooksOf(items.container)).toEqual([]);
    expect(hooksOf(briefs.container)).toEqual([]);
    expect(
      items.container.querySelector('[data-testid="item-detail"]')?.textContent,
    ).toContain("Unified console core flow");
    expect(
      briefs.container.querySelector('[data-testid="brief-detail"]'),
    ).not.toBeNull();
  });
});
