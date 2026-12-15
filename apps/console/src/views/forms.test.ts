// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import type {
  ConsoleDrafts,
  ConsoleIssue,
  ReleaseItemDecision,
} from "../contracts.js";
import { renderConsole } from "./render-console.js";
import {
  createActions,
  createReadyModel,
  entityRecords,
  makeBrief,
  makeItem,
  makeMilestone,
  makeRelease,
  mountInBody,
  sampleDrafts,
  type ActionCallLog,
  type ReadyModelOptions,
} from "./test-support.js";

afterEach(() => {
  document.body.replaceChildren();
});

function byTestId<T extends HTMLElement>(host: HTMLElement, testId: string): T {
  const node = host.querySelector<T>(`[data-testid="${testId}"]`);
  if (node === null) {
    throw new Error(`Missing test id ${testId}`);
  }
  return node;
}

function typeInto(
  host: HTMLElement,
  testId: string,
  value: string,
): void {
  const input = byTestId<HTMLInputElement | HTMLTextAreaElement>(host, testId);
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function choose(host: HTMLElement, testId: string, value: string): void {
  const select = byTestId<HTMLSelectElement>(host, testId);
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

function submit(host: HTMLElement, formTestId: string): void {
  byTestId(host, formTestId).dispatchEvent(
    new Event("submit", { bubbles: true, cancelable: true }),
  );
}

function lastDraft(
  calls: ActionCallLog,
): { kind: string; patch: Record<string, unknown> } | undefined {
  return calls.updateDraft[calls.updateDraft.length - 1];
}

function renderDialog(
  dialog: NonNullable<ReadyModelOptions["dialog"]>,
  overrides: ReadyModelOptions = {},
) {
  const recorder = createActions();
  const host = mountInBody(
    renderConsole(
      createReadyModel({ ...overrides, dialog }),
      recorder.actions,
    ),
  );
  return { host, ...recorder };
}

describe("brief form", () => {
  it("exists with its stable anchors", () => {
    const { host } = renderDialog({ type: "brief-create" });
    for (const testId of [
      "brief-form",
      "brief-title",
      "brief-statement",
      "brief-summary",
      "brief-submit",
    ]) {
      expect(host.querySelector(`[data-testid="${testId}"]`), testId).not.toBeNull();
    }
  });

  it("syncs each field to the brief draft as it is typed", () => {
    const { host, calls } = renderDialog({ type: "brief-create" });
    typeInto(host, "brief-title", "A slower release");
    expect(lastDraft(calls)).toEqual({
      kind: "brief",
      patch: { title: "A slower release" },
    });
    typeInto(host, "brief-statement", "We release when the slice is understood.");
    expect(lastDraft(calls)).toEqual({
      kind: "brief",
      patch: { statement: "We release when the slice is understood." },
    });
    typeInto(host, "brief-summary", "Deliberate over fast.");
    expect(lastDraft(calls)).toEqual({
      kind: "brief",
      patch: { summary: "Deliberate over fast." },
    });
    expect(calls.submitBrief).toHaveLength(0);
  });

  it("submits through a real click on the submit control", () => {
    const { host, calls } = renderDialog({ type: "brief-create" });
    typeInto(host, "brief-title", "Clicked title");
    typeInto(host, "brief-statement", "Clicked statement");
    byTestId<HTMLButtonElement>(host, "brief-submit").click();
    expect(calls.submitBrief).toHaveLength(1);
  });

  it("blocks invalid submit and calls submitBrief when valid", () => {
    const { host, calls } = renderDialog({ type: "brief-create" });
    submit(host, "brief-form");
    expect(calls.submitBrief).toHaveLength(0);
    expect(host.textContent).toContain("前置资产需要标题");
    const summary = host.querySelector<HTMLElement>('[data-testid="form-error"]');
    expect(summary?.hasAttribute("hidden")).toBe(false);
    expect(summary?.textContent).toContain("请检查标题和陈述");

    typeInto(host, "brief-title", "A clear title");
    typeInto(host, "brief-statement", "The original words.");
    submit(host, "brief-form");
    expect(calls.submitBrief).toHaveLength(1);
  });
});

describe("item form", () => {
  it("syncs title, kind, priority, requirement, branch and acceptance", () => {
    const { host, calls } = renderDialog({ type: "item-create" });
    for (const testId of [
      "item-form",
      "item-title",
      "item-brief",
      "item-branch",
      "item-objective",
      "item-acceptance",
      "item-submit",
    ]) {
      expect(host.querySelector(`[data-testid="${testId}"]`), testId).not.toBeNull();
    }
    typeInto(host, "item-title", "Write the drawer");
    expect(lastDraft(calls)?.kind).toBe("item");
    expect(lastDraft(calls)?.patch).toEqual({ title: "Write the drawer" });
    choose(host, "item-kind", "bug");
    expect(lastDraft(calls)?.patch).toEqual({ kind: "bug" });
    choose(host, "item-priority", "urgent");
    expect(lastDraft(calls)?.patch).toEqual({ priority: "urgent" });
    choose(host, "item-brief", "brief_brief01");
    expect(lastDraft(calls)?.patch).toEqual({ originBriefId: "brief_brief01" });
    typeInto(host, "item-branch", "feature/drawer");
    expect(lastDraft(calls)?.patch).toEqual({ branch: "feature/drawer" });
    typeInto(host, "item-acceptance", "One criterion\nAnother criterion");
    expect(lastDraft(calls)?.patch).toEqual({
      acceptanceText: "One criterion\nAnother criterion",
    });
    expect(calls.submitItem).toHaveLength(0);
  });

  it("requires a title and a reviewed requirement before submitting", () => {
    const { host, calls } = renderDialog({ type: "item-create" });
    submit(host, "item-form");
    expect(calls.submitItem).toHaveLength(0);
    typeInto(host, "item-title", "Valid item");
    submit(host, "item-form");
    expect(calls.submitItem).toHaveLength(0);
    expect(host.textContent).toContain("创建工作项前请选择所属需求");
    choose(host, "item-brief", "brief_brief01");
    submit(host, "item-form");
    expect(calls.submitItem).toHaveLength(1);
  });
});

describe("milestone form", () => {
  it("syncs name, objective and target date and submits", () => {
    const { host, calls } = renderDialog({ type: "milestone-create" });
    for (const testId of [
      "milestone-form",
      "milestone-name",
      "milestone-objective",
      "milestone-target-date",
      "milestone-submit",
    ]) {
      expect(host.querySelector(`[data-testid="${testId}"]`), testId).not.toBeNull();
    }
    typeInto(host, "milestone-name", "M4 · Verification");
    expect(lastDraft(calls)).toEqual({
      kind: "milestone",
      patch: { name: "M4 · Verification" },
    });
    typeInto(host, "milestone-objective", "Make the boundary explicit.");
    typeInto(host, "milestone-target-date", "2027-01-15");
    expect(lastDraft(calls)).toEqual({
      kind: "milestone",
      patch: { targetDate: "2027-01-15" },
    });
    submit(host, "milestone-form");
    expect(calls.submitMilestone).toHaveLength(1);
  });

  it("does not submit an unnamed milestone", () => {
    const { host, calls } = renderDialog({ type: "milestone-create" });
    submit(host, "milestone-form");
    expect(calls.submitMilestone).toHaveLength(0);
  });
});

describe("completion form", () => {
  it("collects resolution, evidence and duplicate reference", () => {
    const { host, calls } = renderDialog({
      type: "item-complete",
      itemId: "item_item01",
    });
    for (const testId of [
      "completion-form",
      "completion-resolution",
      "completion-evidence",
      "completion-duplicate",
      "completion-submit",
    ]) {
      expect(host.querySelector(`[data-testid="${testId}"]`), testId).not.toBeNull();
    }
    const duplicate = byTestId<HTMLInputElement>(host, "completion-duplicate");
    expect(duplicate.disabled).toBe(true);
    choose(host, "completion-resolution", "duplicate");
    expect(lastDraft(calls)?.patch).toEqual({ resolution: "duplicate" });
    expect(duplicate.disabled).toBe(false);
    typeInto(host, "completion-duplicate", "item_item03");
    expect(lastDraft(calls)?.patch).toEqual({ duplicateOf: "item_item03" });
    choose(host, "completion-resolution", "completed");
    expect(lastDraft(calls)?.patch).toEqual({ duplicateOf: "" });
    typeInto(host, "completion-evidence", "tests/a.test.ts\ntests/b.test.ts");
    expect(lastDraft(calls)).toEqual({
      kind: "completion",
      patch: { evidenceText: "tests/a.test.ts\ntests/b.test.ts" },
    });
    submit(host, "completion-form");
    expect(calls.updateDraft.some((entry) => entry.patch["itemId"] === "item_item01")).toBe(
      true,
    );
    expect(calls.submitCompletion).toHaveLength(1);
  });

  it("requires evidence for completed and a target for duplicate", () => {
    const { host, calls } = renderDialog({
      type: "item-complete",
      itemId: "item_item01",
    });
    submit(host, "completion-form");
    expect(calls.submitCompletion).toHaveLength(0);
    expect(host.textContent).toContain("至少需要一条证据引用");

    choose(host, "completion-resolution", "duplicate");
    submit(host, "completion-form");
    expect(calls.submitCompletion).toHaveLength(0);
    expect(host.textContent).toContain("需要原始工作项 ID");
  });
});

describe("block form", () => {
  it("requires a reason for blocking", () => {
    const { host, calls } = renderDialog({
      type: "item-block",
      itemId: "item_item01",
      blocked: true,
    });
    expect(host.querySelector('[data-testid="block-form"]')).not.toBeNull();
    submit(host, "block-form");
    expect(calls.submitBlock).toHaveLength(0);
    typeInto(host, "block-reason", "Waiting for review.");
    expect(lastDraft(calls)).toEqual({
      kind: "block",
      patch: { reason: "Waiting for review." },
    });
    submit(host, "block-form");
    expect(calls.updateDraft.some((entry) => entry.patch["blocked"] === true)).toBe(
      true,
    );
    expect(calls.submitBlock).toHaveLength(1);
  });

  it("submits an unblock with no reason while keeping the field visible", () => {
    const { host, calls } = renderDialog({
      type: "item-block",
      itemId: "item_item06",
      blocked: false,
    });
    const reason = byTestId<HTMLTextAreaElement>(host, "block-reason");
    expect(reason.disabled).toBe(true);
    submit(host, "block-form");
    expect(calls.submitBlock).toHaveLength(1);
    const patch = calls.updateDraft[calls.updateDraft.length - 1]?.patch;
    expect(patch).toEqual({
      itemId: "item_item06",
      blocked: false,
      reason: "",
    });
  });
});

describe("release prepare form", () => {
  const RELEASE_ITEMS = [
    makeItem({
      id: "item_done",
      title: "Finished slice",
      status: "done",
      milestoneId: "milestone_m2",
    }),
    makeItem({
      id: "item_todo",
      title: "Unfinished slice",
      status: "todo",
      milestoneId: "milestone_m2",
    }),
  ];

  function renderRelease(
    overrides: ReadyModelOptions = {},
    items = RELEASE_ITEMS,
  ) {
    const linked = items.map((item) => ({
      ...item,
      originBriefId: item.id,
    }));
    return renderDialog(
      { type: "release-prepare", milestoneId: "milestone_m2" },
      {
        // The default fixture already has a slice for milestone_m2. These
        // tests exercise the wizard itself, so start from no slices at all.
        releases: { records: [], complete: true },
        briefs: {
          records: entityRecords(
            "brief",
            linked.map((item) =>
              makeBrief({
                id: item.id,
                title: `Brief for ${item.id}`,
                milestoneId: item.milestoneId,
                itemIds: [item.id],
              }),
            ),
          ),
          complete: true,
        },
        items: { records: entityRecords("item", linked), complete: true },
        ...overrides,
      },
    );
  }

  const CONFLICT: ConsoleIssue = {
    code: "REVISION_CONFLICT",
    message: "The project changed while the draft was open.",
    status: 409,
    requestId: null,
    expectedRevision: 4,
    actualRevision: 5,
  };

  function releaseDrafts(
    overrides: Partial<ConsoleDrafts["release"]> = {},
  ): ConsoleDrafts {
    const base = sampleDrafts();
    return {
      ...base,
      release: {
        ...base.release,
        ...overrides,
      },
    };
  }

  function defaultReleaseDecisions(): Record<string, ReleaseItemDecision> {
    const decisions = Object.create(null) as Record<
      string,
      ReleaseItemDecision
    >;
    decisions["item_done"] = { disposition: "include", reason: "" };
    decisions["item_todo"] = { disposition: "exclude", reason: "" };
    return decisions;
  }

  function pressEscape(host: HTMLElement): void {
    host
      .querySelector<HTMLElement>('[role="dialog"]')
      ?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
  }

  function confirmRegion(host: HTMLElement): HTMLElement | null {
    return host.querySelector<HTMLElement>(".drawer__confirm");
  }

  it("renders the full partition with include/exclude radios and reasons", () => {
    const { host } = renderRelease();
    for (const testId of [
      "release-form",
      "release-milestone",
      "release-version",
      "release-tag",
      "release-notes",
      "release-submit",
      "release-include-item_done",
      "release-exclude-item_done",
      "release-include-item_todo",
      "release-exclude-item_todo",
      "release-exclusion-reason-item_done",
      "release-exclusion-reason-item_todo",
    ]) {
      expect(host.querySelector(`[data-testid="${testId}"]`), testId).not.toBeNull();
    }
    expect(byTestId<HTMLInputElement>(host, "release-include-item_done").checked).toBe(
      true,
    );
    expect(byTestId<HTMLInputElement>(host, "release-exclude-item_todo").checked).toBe(
      true,
    );
    expect(
      byTestId<HTMLInputElement>(host, "release-exclusion-reason-item_todo").disabled,
    ).toBe(false);
    expect(
      byTestId<HTMLInputElement>(host, "release-exclusion-reason-item_done").disabled,
    ).toBe(true);
    expect(host.textContent).toContain("2 个需求 · 包含 1 个 · 排除 1 个");
    // Publishing is never a button inside the prepare drawer; it has its own
    // owner confirmation dialog.
    expect(host.querySelector('[data-testid="publish-submit"]')).toBeNull();
  });

  it("does not flag a freshly opened release as dirty and closes on Escape", () => {
    const { host, calls } = renderRelease();
    pressEscape(host);
    expect(calls.closeDialog).toHaveLength(1);
    expect(confirmRegion(host)?.hidden).toBe(true);
  });

  it("does not treat controller defaults as dirty after a repaint", () => {
    const { host, calls } = renderRelease({
      drafts: releaseDrafts({
        milestoneId: "milestone_m2",
        briefDecisions: defaultReleaseDecisions(),
      }),
      conflict: CONFLICT,
    });
    pressEscape(host);
    expect(calls.closeDialog).toHaveLength(1);
    expect(confirmRegion(host)?.hidden).toBe(true);
  });

  it("matches the controller's load-order fallback for a fresh release", () => {
    const loadOrder = [
      makeMilestone({
        id: "milestone_load_first",
        name: "Loaded first, sorted last",
        status: "open",
        targetDate: "2027-12-31",
      }),
      makeMilestone({
        id: "milestone_m2",
        name: "Sorted first, loaded last",
        status: "open",
        targetDate: "2026-01-01",
      }),
    ];
    const decisions = Object.create(null) as Record<
      string,
      ReleaseItemDecision
    >;
    decisions["item_load_first"] = {
      disposition: "exclude",
      reason: "",
    };
    const { host, calls } = renderDialog(
      { type: "release-prepare" },
      {
        releases: { records: [], complete: true },
        milestones: {
          records: entityRecords("milestone", loadOrder),
          complete: true,
        },
        items: {
          records: entityRecords("item", [
            makeItem({
              id: "item_load_first",
              title: "Item in the load-order fallback",
              status: "todo",
              milestoneId: "milestone_load_first",
              originBriefId: "item_load_first",
            }),
          ]),
          complete: true,
        },
        briefs: {
          records: entityRecords("brief", [
            makeBrief({
              id: "item_load_first",
              title: "Brief in the load-order fallback",
              milestoneId: "milestone_load_first",
              itemIds: ["item_load_first"],
            }),
          ]),
          complete: true,
        },
        drafts: releaseDrafts({
          milestoneId: "milestone_load_first",
          briefDecisions: decisions,
        }),
      },
    );
    expect(
      byTestId<HTMLSelectElement>(host, "release-milestone").value,
    ).toBe("milestone_load_first");
    pressEscape(host);
    expect(calls.closeDialog).toHaveLength(1);
    expect(confirmRegion(host)?.hidden).toBe(true);
  });

  it("asks before X discards version, tag and notes after a repaint", () => {
    const { host, calls } = renderRelease({
      drafts: releaseDrafts({
        milestoneId: "milestone_m2",
        version: "1.2.3",
        tag: "v1.2.3",
        notes: "Edited before the conflict.",
      }),
      conflict: CONFLICT,
    });
    byTestId<HTMLButtonElement>(host, "dialog-close").click();
    expect(calls.closeDialog).toHaveLength(0);
    expect(confirmRegion(host)?.hidden).toBe(false);
    expect(confirmRegion(host)?.textContent).toContain("丢弃此草稿");
  });

  it.each<[string, Partial<ConsoleDrafts["release"]>]>([
    ["version", { version: "1.2.3" }],
    ["tag", { tag: "v1.2.3" }],
    ["notes", { notes: "Edited before the conflict." }],
  ])(
    "treats a %s edit alone as dirty after a repaint",
    (_label, overrides) => {
      const { host, calls } = renderRelease({
        drafts: releaseDrafts({
          milestoneId: "milestone_m2",
          briefDecisions: defaultReleaseDecisions(),
          ...overrides,
        }),
        conflict: CONFLICT,
      });
      pressEscape(host);
      expect(calls.closeDialog).toHaveLength(0);
      expect(confirmRegion(host)?.hidden).toBe(false);
    },
  );

  it("asks before Escape discards an edited exclusion reason after a repaint", () => {
    const decisions = defaultReleaseDecisions();
    decisions["item_todo"] = {
      disposition: "exclude",
      reason: "Still waiting on acceptance.",
    };
    const { host, calls } = renderRelease({
      drafts: releaseDrafts({
        milestoneId: "milestone_m2",
        briefDecisions: decisions,
      }),
      conflict: CONFLICT,
    });
    pressEscape(host);
    expect(calls.closeDialog).toHaveLength(0);
    expect(confirmRegion(host)?.hidden).toBe(false);
    const discard = Array.from(
      host.querySelectorAll<HTMLButtonElement>("button"),
    ).find((candidate) => candidate.textContent === "丢弃草稿");
    discard?.click();
    expect(calls.closeDialog).toHaveLength(1);
  });

  it("asks before Escape discards an include/exclude change after a repaint", () => {
    const decisions = defaultReleaseDecisions();
    decisions["item_done"] = { disposition: "exclude", reason: "" };
    const { host, calls } = renderRelease({
      drafts: releaseDrafts({
        milestoneId: "milestone_m2",
        briefDecisions: decisions,
      }),
      conflict: CONFLICT,
    });
    pressEscape(host);
    expect(calls.closeDialog).toHaveLength(0);
    expect(confirmRegion(host)?.hidden).toBe(false);
  });

  it("asks before X discards a milestone change after a repaint", () => {
    const { host, calls } = renderRelease({
      drafts: releaseDrafts({
        milestoneId: "milestone_m3",
        briefDecisions: Object.create(null) as Record<
          string,
          ReleaseItemDecision
        >,
      }),
      conflict: CONFLICT,
    });
    expect(
      byTestId<HTMLSelectElement>(host, "release-milestone").value,
    ).toBe("milestone_m3");
    byTestId<HTMLButtonElement>(host, "dialog-close").click();
    expect(calls.closeDialog).toHaveLength(0);
    expect(confirmRegion(host)?.hidden).toBe(false);
  });

  it("preserves other item decisions while editing one", () => {
    const { host, calls } = renderRelease();
    typeInto(
      host,
      "release-exclusion-reason-item_todo",
      "Not done yet.",
    );
    byTestId<HTMLInputElement>(host, "release-exclude-item_done").click();
    byTestId<HTMLInputElement>(host, "release-include-item_done").click();
    typeInto(host, "release-version", "1.2.0");
    typeInto(host, "release-tag", "v1.2.0");
    typeInto(host, "release-notes", "Console candidate.");
    choose(host, "release-milestone", "milestone_m3");
    choose(host, "release-milestone", "milestone_m2");
    const reason = byTestId<HTMLInputElement>(
      host,
      "release-exclusion-reason-item_todo",
    );
    expect(reason.value).toBe("Not done yet.");

    submit(host, "release-form");
    expect(calls.submitRelease).toHaveLength(1);
    const patch = calls.updateDraft[calls.updateDraft.length - 1]?.patch;
    expect(patch?.["milestoneId"]).toBe("milestone_m2");
    expect(patch?.["version"]).toBe("1.2.0");
    expect(patch?.["tag"]).toBe("v1.2.0");
    expect(patch?.["notes"]).toBe("Console candidate.");
    const decisions = patch?.["briefDecisions"] as Record<
      string,
      ReleaseItemDecision
    >;
    expect(decisions["item_done"]).toEqual({
      disposition: "include",
      reason: "",
    });
    expect(decisions["item_todo"]).toEqual({
      disposition: "exclude",
      reason: "Not done yet.",
    });
  });

  it("orders decisions around a milestone change without losing edits", () => {
    const { host, calls } = renderRelease();
    choose(host, "release-milestone", "milestone_m3");
    expect(
      calls.updateDraft.some(
        (entry) => entry.patch["milestoneId"] === "milestone_m3",
      ),
    ).toBe(true);
    expect(host.textContent).toContain("此里程碑中没有需求");
    choose(host, "release-milestone", "milestone_m2");
    expect(host.querySelectorAll(".decision")).toHaveLength(2);
  });

  it("disables submit with an explanation when the item snapshot is incomplete", () => {
    const { host, calls } = renderRelease({
      items: {
        records: entityRecords("item", RELEASE_ITEMS),
        complete: false,
      },
    });
    expect(host.querySelector('[data-testid="release-snapshot-incomplete"]')).not.toBeNull();
    expect(byTestId<HTMLButtonElement>(host, "release-submit").disabled).toBe(true);
    submit(host, "release-form");
    expect(calls.submitRelease).toHaveLength(0);
    expect(host.textContent).toContain("无法证明");
  });

  it("blocks an incomplete partition with a field-level error", () => {
    const { host, calls } = renderRelease();
    const reason = byTestId<HTMLInputElement>(
      host,
      "release-exclusion-reason-item_todo",
    );
    reason.value = "";
    submit(host, "release-form");
    expect(calls.submitRelease).toHaveLength(0);
    expect(host.textContent).toContain("每个包含需求下的工作项都必须已完成");
    expect(reason.getAttribute("aria-invalid")).toBe("true");
    const summary = host.querySelector<HTMLElement>(
      '[data-testid="release-decision-error"]',
    );
    expect(summary?.hasAttribute("hidden")).toBe(false);
    expect(summary?.textContent).toContain("每个包含需求下的工作项都必须已完成");
  });

  it("rejects invalid SemVer before calling the controller", () => {
    const { host, calls } = renderRelease();
    typeInto(host, "release-exclusion-reason-item_todo", "Not done yet.");
    typeInto(host, "release-version", "v1.2");
    submit(host, "release-form");
    expect(calls.submitRelease).toHaveLength(0);
    expect(host.textContent).toContain("请使用不带 v 前缀的 SemVer");
  });

  it("keeps __proto__ and constructor item ids as own partition keys", () => {
    const specialItems = [
      makeItem({
        id: "__proto__",
        title: "Proto item",
        status: "todo",
        milestoneId: "milestone_m2",
      }),
      makeItem({
        id: "constructor",
        title: "Constructor item",
        status: "done",
        milestoneId: "milestone_m2",
      }),
      makeItem({
        id: "toString",
        title: "M3 string item",
        status: "todo",
        milestoneId: "milestone_m3",
      }),
    ];
    const { host, calls } = renderRelease({}, specialItems);
    expect(
      byTestId<HTMLInputElement>(host, "release-exclude-__proto__").checked,
    ).toBe(true);
    expect(
      byTestId<HTMLInputElement>(host, "release-include-constructor").checked,
    ).toBe(true);

    typeInto(
      host,
      "release-exclusion-reason-__proto__",
      "Proto stays excluded.",
    );
    choose(host, "release-milestone", "milestone_m3");
    expect(host.querySelector('[data-testid="release-include-__proto__"]')).toBeNull();
    expect(
      host.querySelector('[data-testid="release-exclusion-reason-toString"]'),
    ).not.toBeNull();
    choose(host, "release-milestone", "milestone_m2");
    expect(
      byTestId<HTMLInputElement>(
        host,
        "release-exclusion-reason-__proto__",
      ).value,
    ).toBe("Proto stays excluded.");

    submit(host, "release-form");
    expect(calls.submitRelease).toHaveLength(1);
    const decisions = lastDraft(calls)?.patch["briefDecisions"] as
      | Record<string, ReleaseItemDecision>
      | undefined;
    expect(decisions).toBeDefined();
    if (decisions === undefined) {
      return;
    }
    expect(Object.prototype.hasOwnProperty.call(decisions, "__proto__")).toBe(
      true,
    );
    expect(
      Object.getOwnPropertyDescriptor(decisions, "__proto__")?.value,
    ).toEqual({
      disposition: "exclude",
      reason: "Proto stays excluded.",
    });
    expect(Object.keys(decisions).sort()).toEqual(
      ["__proto__", "constructor"].sort(),
    );
    expect(decisions["constructor"]).toEqual({
      disposition: "include",
      reason: "",
    });
    expect(
      Object.prototype.hasOwnProperty.call(decisions, "toString"),
    ).toBe(false);
  });

  it("reads existing decided partitions with special own keys", () => {
    const existing = Object.create(null) as Record<
      string,
      ReleaseItemDecision
    >;
    existing["__proto__"] = { disposition: "include", reason: "" };
    existing["constructor"] = {
      disposition: "exclude",
      reason: "Legacy reason.",
    };
    const specialItems = [
      makeItem({
        id: "__proto__",
        title: "Proto item",
        status: "todo",
        milestoneId: "milestone_m2",
      }),
      makeItem({
        id: "constructor",
        title: "Constructor item",
        status: "done",
        milestoneId: "milestone_m2",
      }),
    ];
    const { host } = renderRelease(
      {
        drafts: releaseDrafts({
          milestoneId: "milestone_m2",
          briefDecisions: existing,
        }),
      },
      specialItems,
    );
    expect(
      byTestId<HTMLInputElement>(host, "release-include-__proto__").checked,
    ).toBe(true);
    expect(
      byTestId<HTMLInputElement>(host, "release-exclude-constructor").checked,
    ).toBe(true);
    expect(
      byTestId<HTMLInputElement>(
        host,
        "release-exclusion-reason-constructor",
      ).value,
    ).toBe("Legacy reason.");
    expect(host.textContent).toContain("2 个需求 · 包含 1 个 · 排除 1 个");
  });

  it("skips a milestone that already has a slice and disables its option", () => {
    const { host } = renderRelease({
      releases: {
        records: entityRecords("release", [
          makeRelease({
            id: "release_existing",
            milestoneId: "milestone_m2",
            version: "1.1.0",
          }),
        ]),
        complete: true,
      },
    });
    const select = byTestId<HTMLSelectElement>(host, "release-milestone");
    expect(select.value).toBe("milestone_m3");
    const options = Array.from(select.querySelectorAll("option"));
    const m2 = options.find((option) => option.value === "milestone_m2");
    expect(m2?.disabled).toBe(true);
    expect(m2?.textContent).toContain("已有发布 1.1.0");
  });

  it("explains and disables prepare when every open milestone has a slice", () => {
    const { host, calls } = renderRelease({
      releases: {
        records: entityRecords("release", [
          makeRelease({
            id: "release_m2",
            milestoneId: "milestone_m2",
            version: "1.1.0",
          }),
          makeRelease({
            id: "release_m3",
            milestoneId: "milestone_m3",
            version: "1.2.0",
          }),
        ]),
        complete: true,
      },
    });
    expect(
      byTestId<HTMLButtonElement>(host, "release-submit").disabled,
    ).toBe(true);
    expect(
      host.querySelector('[data-testid="release-no-target"]'),
    ).not.toBeNull();
    expect(host.textContent).toContain("没有可准备的里程碑");
    submit(host, "release-form");
    expect(calls.submitRelease).toHaveLength(0);
  });

  it("lets a milestone be prepared again after its slice was discarded", () => {
    const { host } = renderRelease({
      releases: {
        records: entityRecords("release", [
          makeRelease({
            id: "release_discarded",
            milestoneId: "milestone_m2",
            version: "1.1.0",
            tag: "v1.1.0",
            status: "discarded",
          }),
        ]),
        complete: true,
      },
    });
    const select = byTestId<HTMLSelectElement>(host, "release-milestone");
    const option = Array.from(select.options).find(
      (candidate) => candidate.value === "milestone_m2",
    );
    expect(option?.disabled).toBe(false);
    expect(host.querySelector('[data-testid="release-no-target"]')).toBeNull();
  });

  it("suggests the next minor version when the baseline tag is taken", () => {
    const { host } = renderRelease({
      releases: {
        records: entityRecords("release", [
          makeRelease({
            id: "release_old",
            milestoneId: "milestone_m1",
            version: "0.1.0",
            tag: "v0.1.0",
            status: "published",
          }),
          makeRelease({
            id: "release_latest",
            milestoneId: "milestone_m2",
            version: "0.3.0",
            tag: "v0.3.0",
            status: "prepared",
          }),
        ]),
        complete: true,
      },
    });
    expect(
      byTestId<HTMLInputElement>(host, "release-version").value,
    ).toBe("0.4.0");
  });

  it("rejects a tag that another release already uses", () => {
    const { host, calls } = renderRelease({
      releases: {
        records: entityRecords("release", [
          makeRelease({
            id: "release_published",
            milestoneId: "milestone_m1",
            version: "0.1.0",
            tag: "v0.1.0",
            status: "published",
          }),
        ]),
        complete: true,
      },
    });
    typeInto(host, "release-version", "0.1.0");
    typeInto(host, "release-exclusion-reason-item_todo", "Not done yet.");
    submit(host, "release-form");
    expect(calls.submitRelease).toHaveLength(0);
    expect(host.textContent).toContain("标签 v0.1.0 已被发布 0.1.0 使用");
  });
});
describe("release publish dialog", () => {
  const releaseId = "release_rel02";

  it("anchors the confirmation, summary, scope note and four checks", () => {
    const { host } = renderDialog({ type: "release-publish", releaseId });
    for (const testId of [
      "publish-dialog",
      "publish-form",
      "publish-confirm",
      "publish-submit",
      "publish-summary",
      "publish-scope-note",
      "publish-checks",
      "publish-check-included",
      "publish-check-excluded",
      "publish-check-tag",
      "publish-check-blocked",
    ]) {
      expect(host.querySelector(`[data-testid="${testId}"]`), testId).not.toBeNull();
    }
    expect(host.textContent).toContain("1.1.0");
    expect(host.textContent).toContain(
      "不会创建 Git 标签或 GitHub Release，也不会部署",
    );
    expect(byTestId<HTMLButtonElement>(host, "publish-submit").disabled).toBe(true);
  });

  it("enables submit only when the exact version is retyped", () => {
    const { host, calls } = renderDialog({ type: "release-publish", releaseId });
    typeInto(host, "publish-confirm", "1.1.1");
    expect(lastDraft(calls)).toEqual({
      kind: "releasePublish",
      patch: { confirmation: "1.1.1" },
    });
    expect(byTestId<HTMLButtonElement>(host, "publish-submit").disabled).toBe(true);

    typeInto(host, "publish-confirm", "1.1.0");
    expect(byTestId<HTMLButtonElement>(host, "publish-submit").disabled).toBe(false);
  });

  it("rejects a mismatched version locally and submits on an exact match", () => {
    const { host, calls } = renderDialog({ type: "release-publish", releaseId });
    typeInto(host, "publish-confirm", "9.9.9");
    submit(host, "publish-form");
    expect(calls.submitPublish).toHaveLength(0);
    expect(host.querySelector('[data-testid="form-error"]')?.textContent).toContain(
      "不一致",
    );

    typeInto(host, "publish-confirm", "1.1.0");
    submit(host, "publish-form");
    expect(calls.submitPublish).toHaveLength(1);
  });

  it("states plainly when the slice is not loaded", () => {
    const { host } = renderDialog({
      type: "release-publish",
      releaseId: "release_missing",
    });
    expect(host.textContent).toContain("找不到发布切片");
  });

  it("confirms a discard through the owner dialog", () => {
    const { host, calls } = renderDialog({ type: "release-discard", releaseId });
    expect(byTestId(host, "discard-dialog")).not.toBeNull();
    submit(host, "discard-form");
    expect(calls.discardRelease).toEqual([[releaseId]]);
  });
});
