// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { renderConsole } from "./render-console.js";
import { resetFocusMemory } from "../ui/drawer.js";
import { resetBriefSelection } from "./briefs.js";
import {
  createActions,
  createReadyModel,
  entityRecords,
  flushMicrotasks,
  makeBrief,
  makeItem,
  mountInBody,
  PROJECT_FIXTURE,
  sampleDrafts,
} from "./test-support.js";

afterEach(() => {
  document.body.replaceChildren();
  resetBriefSelection();
  resetFocusMemory();
});

const CONFLICT = {
  code: "REVISION_CONFLICT",
  message: "The project revision moved while the drawer was open.",
  status: 409,
  requestId: "req_hidden",
  expectedRevision: 3,
  actualRevision: 4,
} as const;

describe("revision conflict experience", () => {
  it("keeps the drawer and every field intact with an amber explanation", () => {
    const drafts = sampleDrafts();
    const withBrief = {
      ...drafts,
      brief: {
        ...drafts.brief,
        title: "My kept title",
        statement: "My kept statement",
        summary: "My kept summary",
      },
    };
    const recorder = createActions();
    const host = mountInBody(
      renderConsole(
        createReadyModel({
          dialog: { type: "brief-create" },
          drafts: withBrief,
          conflict: CONFLICT,
        }),
        recorder.actions,
      ),
    );
    expect(
      (host.querySelector('[data-testid="brief-title"]') as HTMLInputElement)
        .value,
    ).toBe("My kept title");
    expect(
      (host.querySelector('[data-testid="brief-statement"]') as HTMLTextAreaElement)
        .value,
    ).toBe("My kept statement");
    expect(
      (host.querySelector('[data-testid="brief-summary"]') as HTMLTextAreaElement)
        .value,
    ).toBe("My kept summary");

    const banner = host.querySelector('[data-testid="draft-conflict"]');
    expect(banner?.textContent).toContain("项目已从 r3 变为 r4");
    expect(banner?.textContent).toContain("你的草稿已安全保留。");
    expect(banner?.getAttribute("role")).toBe("alert");
    expect(host.textContent).not.toContain("req_hidden");

    host
      .querySelector<HTMLButtonElement>('[data-testid="refresh-keep-draft"]')
      ?.click();
    expect(recorder.calls.refreshKeepDraft).toHaveLength(1);
    expect(recorder.calls.closeDialog).toHaveLength(0);
    expect(host.querySelector('[data-testid="brief-form"]')).not.toBeNull();
  });

  it("offers a retry only when the transport result is ambiguous", () => {
    const recorder = createActions();
    const host = mountInBody(
      renderConsole(
        createReadyModel({
          dialog: { type: "brief-create" },
          issue: {
            code: "NETWORK_FAILURE",
            message: "The request may not have reached the server.",
            status: null,
            requestId: null,
            expectedRevision: null,
            actualRevision: null,
          },
          retryAvailable: true,
        }),
        recorder.actions,
      ),
    );
    expect(host.querySelector('[data-testid="form-error"]')?.textContent).toContain(
      "may not have reached",
    );
    host
      .querySelector<HTMLButtonElement>('[data-testid="retry-mutation"]')
      ?.click();
    expect(recorder.calls.retryMutation).toHaveLength(1);
    expect(host.querySelector('[data-testid="brief-form"]')).not.toBeNull();

    document.body.replaceChildren();
    const noRetry = createActions();
    const withoutRetry = mountInBody(
      renderConsole(
        createReadyModel({
          dialog: { type: "brief-create" },
          issue: {
            code: "INVALID_TEXT",
            message: "The title is invalid.",
            status: 400,
            requestId: null,
            expectedRevision: null,
            actualRevision: null,
          },
        }),
        noRetry.actions,
      ),
    );
    expect(withoutRetry.querySelector('[data-testid="retry-mutation"]')).toBeNull();
  });
});

describe("focus lifecycle", () => {
  it("moves into the drawer and returns to the trigger after Escape", async () => {
    const recorder = createActions();
    const first = mountInBody(renderConsole(createReadyModel(), recorder.actions));
    first.querySelector<HTMLButtonElement>('[data-testid="new-brief"]')?.click();
    expect(recorder.calls.openDialog).toEqual([[{ type: "brief-create" }]]);

    document.body.replaceChildren();
    const withDialog = mountInBody(
      renderConsole(
        createReadyModel({ dialog: { type: "brief-create" } }),
        recorder.actions,
      ),
    );
    await flushMicrotasks();
    expect(document.activeElement?.getAttribute("data-testid")).toBe("brief-title");
    const dialog = withDialog.querySelector('[role="dialog"]');
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    expect(
      dialog?.querySelector('[data-testid="dialog-close"]')?.getAttribute(
        "aria-label",
      ),
    ).toBe("关闭对话框");

    dialog?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(recorder.calls.closeDialog).toHaveLength(1);

    document.body.replaceChildren();
    const restored = mountInBody(renderConsole(createReadyModel(), recorder.actions));
    await flushMicrotasks();
    expect(document.activeElement).toBe(
      restored.querySelector('[data-testid="new-brief"]'),
    );
  });

  it("does not close a dirty drawer on Escape without explicit discard", async () => {
    const recorder = createActions();
    const host = mountInBody(
      renderConsole(
        createReadyModel({ dialog: { type: "brief-create" } }),
        recorder.actions,
      ),
    );
    await flushMicrotasks();
    const title = host.querySelector<HTMLInputElement>('[data-testid="brief-title"]');
    if (title !== null) {
      title.value = "An unfinished thought";
      title.dispatchEvent(new Event("input", { bubbles: true }));
    }
    const dialog = host.querySelector('[role="dialog"]');
    dialog?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(recorder.calls.closeDialog).toHaveLength(0);
    expect(host.textContent).toContain("丢弃此草稿");
  });
});

describe("accessibility basics", () => {
  it("gives every interactive control a textual name", () => {
    const recorder = createActions();
    const host = mountInBody(renderConsole(createReadyModel({ routeSection: "items" }), recorder.actions));
    const buttons = Array.from(host.querySelectorAll("button"));
    expect(buttons.length).toBeGreaterThan(0);
    for (const control of buttons) {
      const name =
        control.getAttribute("aria-label") ?? control.textContent ?? "";
      expect(name.trim().length, control.outerHTML.slice(0, 120)).toBeGreaterThan(0);
    }
    expect(host.querySelector("main")).not.toBeNull();
    expect(host.querySelector("table caption")?.textContent).toBe("工作项");
    expect(host.querySelectorAll("th[scope=col]").length).toBe(6);
    expect(host.querySelector('nav[aria-label="项目栏目"]')).not.toBeNull();
  });

  it("keeps status meaning in text, not only in colour", () => {
    const recorder = createActions();
    const host = mountInBody(
      renderConsole(createReadyModel({ routeSection: "items" }), recorder.actions),
    );
    expect(host.textContent).toContain("进行中");
    expect(host.textContent).toContain("已阻塞");
    expect(host.textContent).toContain("已完成");
    expect(host.querySelector(".status-dot")?.getAttribute("aria-hidden")).toBe(
      "true",
    );
  });

  it("exposes the revision and a labelled refresh control", () => {
    const recorder = createActions();
    const host = mountInBody(renderConsole(createReadyModel(), recorder.actions));
    expect(
      host.querySelector('[data-testid="project-revision"]')?.getAttribute(
        "aria-label",
      ),
    ).toBe("项目修订 104");
    expect(
      host.querySelector('[data-testid="global-refresh"]')?.getAttribute(
        "aria-label",
      ),
    ).toBe("刷新项目");
  });
});

describe("XSS and URL safety", () => {
  const payload = '<img src=x onerror="window.__pmXss=1">';

  it("renders project, brief and notice payloads as text only", () => {
    const recorder = createActions();
    const model = createReadyModel({
      snapshot: {
        project: {
          ...PROJECT_FIXTURE,
          name: payload,
          objective: '<script>window.__pmXss=2</script>',
        },
        revision: 9,
      },
      notice: { tone: "info", message: payload },
    });
    const host = mountInBody(renderConsole(model, recorder.actions));
    expect(host.textContent).toContain(payload);
    expect(host.querySelectorAll("img, script").length).toBe(0);
    const eventAttributes = Array.from(host.querySelectorAll("*")).flatMap(
      (element) =>
        Array.from(element.attributes)
          .map((attribute) => attribute.name)
          .filter((name) => name.startsWith("on")),
    );
    expect(eventAttributes).toEqual([]);
  });

  it("renders malicious brief and activity strings as text", () => {
    const recorder = createActions();
    const briefs = [
      makeBrief({
        id: "brief_xss",
        title: payload,
        statement: payload,
        summary: payload,
      }),
    ];
    const briefHost = mountInBody(
      renderConsole(
        createReadyModel({
          routeSection: "briefs",
          briefs: { records: entityRecords("brief", briefs), complete: true },
        }),
        recorder.actions,
      ),
    );
    expect(briefHost.textContent).toContain(payload);
    expect(briefHost.querySelectorAll("img, script").length).toBe(0);

    // The activity projection is covered by the React activity view tests
    // (governance-views.test.ts): it renders the same payload as text and
    // never shows request identity.
  });

  it("percent-encodes stable project and item ids in hash links", () => {
    const projectId = "prj_a/b?c=d";
    const itemId = "item_1/2 3";
    const recorder = createActions();
    const host = mountInBody(
      renderConsole(
        createReadyModel({
          projectId,
          routeSection: "items",
          snapshot: {
            project: { ...PROJECT_FIXTURE, id: projectId },
            revision: 1,
          },
          items: {
            records: entityRecords("item", [
              makeItem({ id: itemId, title: "Odd id" }),
            ]),
            complete: true,
          },
          briefs: { records: [], complete: true },
          milestones: { records: [], complete: true },
          releases: { records: [], complete: true },
          activity: { records: [], complete: true },
        }),
        recorder.actions,
      ),
    );
    expect(
      host.querySelector('[data-testid="nav-items"]')?.getAttribute("href"),
    ).toBe("#/projects/prj_a%2Fb%3Fc%3Dd/items");
    expect(
      host.querySelector('[data-testid^="item-link-"]')?.getAttribute("href"),
    ).toBe("#/projects/prj_a%2Fb%3Fc%3Dd/items/item_1%2F2%203");
  });
});