// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConsoleIssue } from "../contracts.js";
import { el } from "./dom.js";
import { button } from "./components.js";
import { renderDrawer, resetFocusMemory, type DrawerOptions } from "./drawer.js";

const ISSUE: ConsoleIssue = {
  code: "REVISION_CONFLICT",
  message: "The project revision moved.",
  status: 409,
  requestId: "req_secret",
  expectedRevision: 3,
  actualRevision: 4,
};

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

interface DrawerHarness {
  readonly overlay: HTMLElement;
  readonly aside: HTMLElement;
  readonly onClose: ReturnType<typeof vi.fn>;
}

function openDrawer(overrides: Partial<DrawerOptions> = {}): DrawerHarness {
  const onClose = vi.fn();
  const overlay = renderDrawer({
    eyebrow: "NEW BRIEF",
    title: "Give the idea a clear starting point.",
    description: "Capture the words first.",
    testId: "test-dialog",
    formTestId: "test-form",
    onSubmit: vi.fn(),
    busy: false,
    dirty: () => false,
    onClose,
    conflict: null,
    issue: null,
    retryAvailable: false,
    onRefreshKeepDraft: vi.fn(),
    onRetry: vi.fn(),
    children: [
      el("input", {
        testId: "first-field",
        attrs: { "data-autofocus": "true", type: "text" },
      }),
    ],
    actions: [
      button({ label: "Cancel", variant: "secondary" }),
      button({ label: "Capture", type: "submit", variant: "primary" }),
    ],
    ...overrides,
  });
  document.body.append(overlay);
  const aside = overlay.querySelector<HTMLElement>('[role="dialog"]');
  if (aside === null) {
    throw new Error("drawer dialog not rendered");
  }
  return { overlay, aside, onClose };
}

afterEach(() => {
  document.body.replaceChildren();
  resetFocusMemory();
});

describe("drawer semantics and focus", () => {
  it("renders a labelled modal dialog and focuses the first field", async () => {
    const { aside } = openDrawer();
    expect(aside.getAttribute("aria-modal")).toBe("true");
    expect(aside.getAttribute("role")).toBe("dialog");
    const labelId = aside.getAttribute("aria-labelledby");
    expect(labelId).not.toBeNull();
    expect(document.getElementById(labelId ?? "")?.textContent).toBe(
      "Give the idea a clear starting point.",
    );
    expect(aside.textContent).toContain("Capture the words first.");
    await flush();
    expect(document.activeElement?.getAttribute("data-testid")).toBe(
      "first-field",
    );
  });

  it("does not throw when rendered detached", async () => {
    const onClose = vi.fn();
    const overlay = renderDrawer({
      eyebrow: "TEST",
      title: "Focus",
      busy: false,
      dirty: () => false,
      onClose,
      conflict: null,
      issue: null,
      retryAvailable: false,
      onRefreshKeepDraft: vi.fn(),
      onRetry: vi.fn(),
      children: [],
      actions: [],
    });
    await flush();
    document.body.append(overlay);
    expect(overlay.querySelector("h2")?.textContent).toBe("Focus");
  });

  it("closes on Escape when the draft is clean", () => {
    const { aside, onClose } = openDrawer();
    aside.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("asks before discarding a dirty draft, then closes explicitly", () => {
    const { aside, onClose } = openDrawer({ dirty: () => true });
    aside.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(onClose).not.toHaveBeenCalled();
    const confirm = aside.querySelector<HTMLElement>(".drawer__confirm");
    expect(confirm?.hidden).toBe(false);
    expect(confirm?.textContent).toContain("会丢弃此草稿");
    const keep = confirm?.querySelector<HTMLButtonElement>("button");
    expect(document.activeElement).toBe(keep);
    const discard = Array.from(
      confirm?.querySelectorAll<HTMLButtonElement>("button") ?? [],
    ).find((candidate) => candidate.textContent === "丢弃草稿");
    discard?.click();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps the draft safe and refuses to close while busy", () => {
    const { aside, onClose } = openDrawer({ busy: true, dirty: () => true });
    expect(
      aside.querySelector<HTMLButtonElement>('[data-testid="dialog-close"]')
        ?.disabled,
    ).toBe(true);
    aside.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(aside.querySelector(".drawer__busy")?.textContent).toContain(
      "正在保存",
    );
  });

  it("traps Tab and Shift+Tab inside the drawer", () => {
    const { aside } = openDrawer();
    const buttons = aside.querySelectorAll<HTMLButtonElement>("button");
    const focusable = Array.from(buttons).filter((node) => !node.closest("[hidden]"));
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    expect(first).toBeDefined();
    expect(last).toBeDefined();
    last?.focus();
    aside.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", bubbles: true }),
    );
    expect(document.activeElement).toBe(first);
    first?.focus();
    aside.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        bubbles: true,
      }),
    );
    expect(document.activeElement).toBe(last);
  });

  it("submits the form wrapper and suppresses duplicates while busy", () => {
    const onSubmit = vi.fn();
    const { overlay } = openDrawer({ onSubmit });
    const form = overlay.querySelector("form");
    expect(form?.getAttribute("data-testid")).toBe("test-form");
    form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(onSubmit).toHaveBeenCalledTimes(1);

    document.body.replaceChildren();
    const busy = openDrawer({ onSubmit, busy: true });
    busy.overlay
      .querySelector("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});

describe("drawer feedback banners", () => {
  it("shows conflict refresh and issue retry actions", () => {
    const onRefreshKeepDraft = vi.fn();
    const onRetry = vi.fn();
    const { aside } = openDrawer({
      conflict: ISSUE,
      issue: { ...ISSUE, code: "STORAGE_FAILURE", status: 500 },
      retryAvailable: true,
      onRefreshKeepDraft,
      onRetry,
    });
    expect(
      aside.querySelector('[data-testid="draft-conflict"]')?.textContent,
    ).toContain("项目已从 r3 变为 r4");
    aside
      .querySelector<HTMLButtonElement>('[data-testid="refresh-keep-draft"]')
      ?.click();
    expect(onRefreshKeepDraft).toHaveBeenCalledTimes(1);
    expect(aside.querySelector('[data-testid="form-error"]')?.textContent).toContain(
      "STORAGE_FAILURE",
    );
    expect(aside.textContent).not.toContain("req_secret");
    aside
      .querySelector<HTMLButtonElement>('[data-testid="retry-mutation"]')
      ?.click();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});