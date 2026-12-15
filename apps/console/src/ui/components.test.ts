// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import type { ConsoleIssue, ConsoleNotice } from "../contracts.js";
import {
  banner,
  blockedChip,
  button,
  chip,
  conflictBanner,
  emptyState,
  field,
  inputControl,
  issueBanner,
  metaList,
  pageSkeleton,
  priorityChip,
  progress,
  selectControl,
  statusChip,
  statusLabel,
  toast,
} from "./components.js";
import { el } from "./dom.js";

const ISSUE: ConsoleIssue = {
  code: "REVISION_CONFLICT",
  message: "The project revision moved.",
  status: 409,
  requestId: "req_secret_do_not_render",
  expectedRevision: 3,
  actualRevision: 4,
};

describe("buttons", () => {
  it("defaults to a non-submitting button with an accessible name", () => {
    const node = button({ label: "Prepare release" });
    expect(node.type).toBe("button");
    expect(node.textContent).toContain("Prepare release");
  });

  it("supports icon-only names, submit type and disabled state", () => {
    const node = button({
      label: "Refresh project",
      icon: "refresh",
      iconOnly: true,
      type: "submit",
      disabled: true,
    });
    expect(node.getAttribute("aria-label")).toBe("Refresh project");
    expect(node.type).toBe("submit");
    expect(node.disabled).toBe(true);
    expect(node.querySelector("svg")).not.toBeNull();
  });

  it("runs the click handler only when enabled", () => {
    const onClick = vi.fn();
    const enabled = button({ label: "Go", onClick });
    enabled.click();
    expect(onClick).toHaveBeenCalledTimes(1);
    const disabled = button({ label: "Go", disabled: true, onClick });
    disabled.click();
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

describe("chips and status language", () => {
  it("always includes text alongside tone", () => {
    const status = statusChip("in_progress");
    expect(status.textContent).toBe("进行中");
    expect(status.className).toContain("chip--violet");
    expect(status.querySelector(".chip__dot")).not.toBeNull();
  });

  it("falls back to the raw status and a neutral tone for unknown values", () => {
    expect(statusLabel("future_state")).toBe("future_state");
    const node = statusChip("future_state");
    expect(node.textContent).toBe("future_state");
    expect(node.className).toContain("chip--neutral");
  });

  it("renders priority, kind and blocked chips with text", () => {
    expect(priorityChip("urgent").textContent).toBe("紧急");
    expect(blockedChip("Waiting on review").textContent).toBe("已阻塞");
    expect(blockedChip("Waiting on review").title).toBe("Waiting on review");
    expect(chip("Feature", { tone: "neutral" }).textContent).toBe("Feature");
  });
});

describe("fields", () => {
  it("associates labels, hints and errors, and toggles aria-invalid", () => {
    const control = inputControl({ id: "brief-title", testId: "brief-title" });
    const handle = field(
      { id: "brief-title", label: "Title", hint: "Be specific.", required: true },
      control,
    );
    const label = handle.root.querySelector("label");
    expect(label?.getAttribute("for")).toBe("brief-title");
    expect(label?.textContent).toBe("Title*");
    expect(control.getAttribute("aria-required")).toBe("true");
    expect(control.getAttribute("aria-describedby")).toBe(
      "brief-title-error brief-title-hint",
    );

    handle.setError("A title is required.");
    expect(control.getAttribute("aria-invalid")).toBe("true");
    const error = handle.root.querySelector(".field__error");
    expect(error?.hasAttribute("hidden")).toBe(false);
    expect(error?.textContent).toBe("A title is required.");
    expect(error?.getAttribute("role")).toBe("alert");

    handle.setError(null);
    expect(control.hasAttribute("aria-invalid")).toBe(false);
    expect(error?.hasAttribute("hidden")).toBe(true);
  });

  it("wraps selects with an inline chevron and placeholder option", () => {
    const select = selectControl({
      id: "milestone",
      placeholder: "Select a milestone",
      items: [
        { value: "m1", label: "M1" },
        { value: "m2", label: "M2", disabled: true },
      ],
      value: "m1",
      testId: "milestone",
    });
    const handle = field({ id: "milestone", label: "Milestone" }, select);
    expect(handle.root.querySelector(".select-wrap")).not.toBeNull();
    expect(handle.root.querySelector(".select-wrap__icon")).not.toBeNull();
    expect(select.value).toBe("m1");
    const placeholder = select.options[0];
    expect(placeholder?.disabled).toBe(true);
    expect(placeholder?.textContent).toBe("Select a milestone");
    expect(select.options[2]?.disabled).toBe(true);
  });
});

describe("progress and skeletons", () => {
  it("exposes a bounded progressbar with a text alternative", () => {
    const node = progress({ value: 2, total: 5, label: "已完成工作项" });
    const track = node.querySelector(".progress__track");
    expect(track?.getAttribute("role")).toBe("progressbar");
    expect(track?.getAttribute("aria-valuenow")).toBe("40");
    expect(track?.getAttribute("aria-valuetext")).toBe("已完成工作项：2 / 5");
    const fill = node.querySelector<HTMLElement>(".progress__fill");
    expect(fill?.style.width).toBe("40%");
  });

  it("renders an aria-busy loading skeleton", () => {
    const skeleton = pageSkeleton();
    expect(skeleton.getAttribute("aria-busy")).toBe("true");
    expect(skeleton.querySelectorAll(".skeleton").length).toBeGreaterThan(3);
    expect(skeleton.textContent).toContain("正在加载项目数据");
  });
});

describe("banners and feedback", () => {
  it("renders a generic banner with tone, role and safe text", () => {
    const node = banner({
      tone: "teal",
      title: "Saved",
      message: "<b>done</b>",
      meta: "r12",
    });
    expect(node.getAttribute("role")).toBe("status");
    expect(node.className).toContain("banner--teal");
    expect(node.querySelector(".banner__message")?.textContent).toBe("<b>done</b>");
    expect(node.querySelector("b")).toBeNull();
  });

  it("explains revision conflicts and offers refresh-keep-draft", () => {
    const onRefresh = vi.fn();
    const node = conflictBanner(ISSUE, onRefresh);
    expect(node.getAttribute("data-testid")).toBe("draft-conflict");
    expect(node.textContent).toContain("项目已从 r3 变为 r4");
    expect(node.textContent).toContain("你的草稿已安全保留。");
    const refresh = node.querySelector<HTMLButtonElement>(
      '[data-testid="refresh-keep-draft"]',
    );
    refresh?.click();
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("shows a safe issue without request identity and can retry", () => {
    const onRetry = vi.fn();
    const node = issueBanner(ISSUE, { retryAvailable: true, onRetry });
    expect(node.textContent).not.toContain("req_secret_do_not_render");
    expect(node.textContent).toContain("The project revision moved.");
    expect(node.textContent).toContain("HTTP 409");
    node.querySelector<HTMLButtonElement>('[data-testid="retry-mutation"]')?.click();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("renders a dismissible toast in the requested tone", () => {
    const notice: ConsoleNotice = { tone: "success", message: "Prepared r105." };
    const onDismiss = vi.fn();
    const node = toast(notice, onDismiss);
    expect(node.className).toContain("toast--success");
    expect(node.textContent).toContain("Prepared r105.");
    node.querySelector<HTMLButtonElement>('[data-testid="toast-dismiss"]')?.click();
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("keeps empty states useful and text-driven", () => {
    const node = emptyState({
      icon: "brief",
      title: "No briefs yet",
      body: "Capture the first idea.",
      action: el("a", { text: "New brief", attrs: { href: "#/x" } }),
    });
    expect(node.querySelector("h3")?.textContent).toBe("No briefs yet");
    expect(node.querySelector("a")?.textContent).toBe("New brief");
  });

  it("renders definition metadata", () => {
    const node = metaList([
      { label: "Kind", value: "Feature" },
      { label: "ID", value: "item_1", mono: true },
    ]);
    expect(node.querySelectorAll(".meta__item")).toHaveLength(2);
    expect(node.querySelector(".meta__value.mono")?.textContent).toBe("item_1");
  });
});