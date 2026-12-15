// @vitest-environment happy-dom
import { act, createElement } from "react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ApiBriefEntry, ApiEntityHistoryEntry, ApiTimelineActor } from "@pm-platform/sdk";
import { click, mountReact, type MountedReact } from "../test-support.js";
import {
  createActions,
  createReadyModel,
  entityRecords,
  makeBrief,
} from "../../views/test-support.js";
import { BriefsView } from "./BriefsView.js";
import { clearEntityFocus } from "./focus.js";
import { resetViewState } from "./view-state.js";

/**
 * B069/B070 reading surfaces: the brief timeline (one immutable statement plus
 * appended notes) and the per-entity history. Both are server reads; the tests
 * pin what the reader sees, including the two-dimensional author an agent
 * change carries, and that one discussion note becomes exactly one command.
 */

const OWNER: ApiTimelineActor = {
  actorId: "prn_owner",
  actorKind: "user",
  displayName: "裕丰",
  ownerActorId: null,
  ownerDisplayName: null,
};

const AGENT: ApiTimelineActor = {
  actorId: "agt_helper",
  actorKind: "agent",
  displayName: "助手",
  ownerActorId: "prn_owner",
  ownerDisplayName: "裕丰",
};

const BRIEF_ID = "brief_timeline";

const ENTRIES: readonly ApiBriefEntry[] = [
  {
    entryId: "entry_1",
    briefId: BRIEF_ID,
    entryKind: "statement",
    body: "用户原话保留原样。",
    actor: OWNER,
    occurredAt: "2026-11-01T09:00:00.000Z",
  },
  {
    entryId: "entry_2",
    briefId: BRIEF_ID,
    entryKind: "discussion",
    body: "再补一条讨论。",
    actor: AGENT,
    occurredAt: "2026-11-02T09:00:00.000Z",
  },
];

const HISTORY: readonly ApiEntityHistoryEntry[] = [
  {
    historyId: "hist_1",
    entityType: "brief",
    entityId: BRIEF_ID,
    changeKind: "created",
    commandType: "brief.capture",
    from: null,
    to: null,
    fields: [],
    actor: OWNER,
    occurredAt: "2026-11-01T09:00:00.000Z",
  },
  {
    historyId: "hist_2",
    entityType: "brief",
    entityId: BRIEF_ID,
    changeKind: "status",
    commandType: "brief.transition",
    from: "captured",
    to: "shaped",
    fields: [],
    actor: AGENT,
    occurredAt: "2026-11-02T09:00:00.000Z",
  },
];

const mounted: MountedReact[] = [];

async function mount(node: ReactNode): Promise<MountedReact> {
  const instance = await mountReact(node);
  mounted.push(instance);
  return instance;
}

beforeEach(() => {
  resetViewState();
  clearEntityFocus();
  localStorage.clear();
});

afterEach(async () => {
  for (const instance of mounted.splice(0)) {
    await instance.unmount();
  }
  document.body.replaceChildren();
});

/** React tracks controlled values, so the native setter must fire the event. */
async function typeIntoTextarea(
  element: HTMLTextAreaElement,
  value: string,
): Promise<void> {
  await act(async () => {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- the native setter must run with the textarea as `this`
    const setter = Object.getOwnPropertyDescriptor(
      globalThis.HTMLTextAreaElement.prototype,
      "value",
    )?.set;
    if (setter === undefined) {
      element.value = value;
    } else {
      setter.call(element, value);
    }
    element.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
}

function mountBriefs(options: {
  readonly entries?: readonly ApiBriefEntry[];
  readonly history?: readonly ApiEntityHistoryEntry[];
}) {
  const recorder = createActions();
  const appended: Array<Parameters<typeof recorder.actions.appendBriefEntry>> = [];
  const actions = {
    ...recorder.actions,
    loadBriefEntries: (briefId: string) => {
      recorder.calls.loadBriefEntries.push([briefId]);
      return Promise.resolve(options.entries ?? []);
    },
    loadEntityHistory: (
      entityType: "brief" | "item" | "decision",
      entityId: string,
    ) => {
      recorder.calls.loadEntityHistory.push([entityType, entityId]);
      return Promise.resolve(options.history ?? []);
    },
    appendBriefEntry: (
      briefId: string,
      input: { entryKind: "statement" | "discussion"; body: string },
    ) => {
      appended.push([briefId, input]);
      recorder.calls.appendBriefEntry.push([briefId, input]);
      return Promise.resolve();
    },
  };
  const model = createReadyModel({
    routeSection: "briefs",
    briefs: {
      records: entityRecords("brief", [
        makeBrief({ id: BRIEF_ID, title: "时间线测试" }),
      ]),
      complete: true,
    },
  });
  return { model, actions, recorder, appended };
}

describe("brief timeline", () => {
  it("shows the statement and every appended note with both author dimensions", async () => {
    const { model, actions } = mountBriefs({ entries: ENTRIES, history: HISTORY });
    const view = await mount(
      createElement(BriefsView, { model, actions }),
    );
    await click(view.container.querySelector('[data-testid="brief-row-' + BRIEF_ID + '"]'));

    const text = view.container.textContent ?? "";
    expect(text).toContain("用户原话保留原样。");
    expect(text).toContain("再补一条讨论。");
    // 原话与讨论各有自己的条目类型标签。
    expect(text).toContain("原话");
    expect(text).toContain("讨论");
    // 双维度操作人：agent 条目同时给出所属用户。
    expect(text).toContain("裕丰 · 助手");
  });

  it("appends exactly one discussion command and never rewrites the statement", async () => {
    const { model, actions, appended } = mountBriefs({
      entries: ENTRIES,
      history: HISTORY,
    });
    const view = await mount(createElement(BriefsView, { model, actions }));
    await click(view.container.querySelector('[data-testid="brief-row-' + BRIEF_ID + '"]'));

    const submit = view.container.querySelector<HTMLButtonElement>(
      '[data-testid="brief-entry-submit-' + BRIEF_ID + '"]',
    );
    expect(submit?.disabled).toBe(true);

    const input = view.container.querySelector<HTMLTextAreaElement>(
      '[data-testid="brief-entry-input-' + BRIEF_ID + '"]',
    );
    if (input === null) {
      throw new Error("brief entry input is missing.");
    }
    await typeIntoTextarea(input, "  补充一条澄清  ");
    await click(
      view.container.querySelector('[data-testid="brief-entry-submit-' + BRIEF_ID + '"]'),
    );

    expect(appended).toEqual([
      [BRIEF_ID, { entryKind: "discussion", body: "补充一条澄清" }],
    ]);
  });

  it("keeps the captured statement readable when the timeline read fails", async () => {
    const { model, actions } = mountBriefs({ entries: [], history: [] });
    const view = await mount(createElement(BriefsView, { model, actions }));
    await click(view.container.querySelector('[data-testid="brief-row-' + BRIEF_ID + '"]'));

    // 条目读不到时用实体上的原话兜底，读者不会丢失原文。
    expect(view.container.textContent).toContain(
      "The original words, kept verbatim.",
    );
  });
});

describe("entity history", () => {
  it("renders status changes with localised labels and the agent owner", async () => {
    const { model, actions } = mountBriefs({ entries: ENTRIES, history: HISTORY });
    const view = await mount(createElement(BriefsView, { model, actions }));
    await click(view.container.querySelector('[data-testid="brief-row-' + BRIEF_ID + '"]'));

    const history = view.container.querySelector(
      '[data-testid="brief-history-' + BRIEF_ID + '"]',
    );
    expect(history).not.toBeNull();
    const text = history?.textContent ?? "";
    expect(text).toContain("状态变更");
    expect(text).toContain("已记录 → 已成形");
    expect(text).toContain("裕丰 · 助手");
    expect(text).toContain("记录前置资产");
  });
});
