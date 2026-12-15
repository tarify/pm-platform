/**
 * Right-hand drawer with dialog semantics, a small focus trap, Escape
 * confirmation while a draft is dirty and focus restoration to the element that
 * opened it. It never closes a dirty draft on its own: Cancel is the explicit
 * discard path and Escape asks first.
 */
import type { ConsoleIssue } from "../contracts.js";
import {
  el,
  findByTestId,
  type Child,
} from "./dom.js";
import {
  button,
  conflictBanner,
  issueBanner,
  spinner,
} from "./components.js";
import { icon } from "./icons.js";

let dialogSequence = 0;
let pendingTrigger: string | null = null;
let dialogWasOpen = false;

/** Records which stable anchor opened the next dialog so focus can return. */
export function rememberDialogTrigger(testId: string): void {
  pendingTrigger = testId;
}

/** Test and session helper; not part of normal UI flow. */
export function resetFocusMemory(): void {
  pendingTrigger = null;
  dialogWasOpen = false;
}

/**
 * Queues focus restoration after the shell re-renders without a dialog. The
 * mount replaces the root content on notify, so this runs after attachment.
 */
export function restoreFocusAfterRender(
  root: HTMLElement,
  dialogOpen: boolean,
): void {
  if (dialogOpen) {
    dialogWasOpen = true;
    return;
  }
  if (!dialogWasOpen) {
    return;
  }
  dialogWasOpen = false;
  const testId = pendingTrigger;
  pendingTrigger = null;
  queueMicrotask(() => {
    const target = testId === null ? null : findByTestId(root, testId);
    if (target !== null) {
      target.focus();
      return;
    }
    const fallback = root.querySelector<HTMLElement>("[data-focus-fallback]");
    fallback?.focus();
  });
}

export interface DrawerOptions {
  readonly eyebrow: string;
  readonly title: string;
  readonly description?: string | undefined;
  readonly testId?: string | undefined;
  readonly formTestId?: string | undefined;
  readonly onSubmit?: (() => void) | undefined;
  readonly busy: boolean;
  readonly dirty: () => boolean;
  readonly onClose: () => void;
  readonly conflict: ConsoleIssue | null;
  readonly issue: ConsoleIssue | null;
  readonly retryAvailable: boolean;
  readonly onRefreshKeepDraft: () => void;
  readonly onRetry: () => void;
  readonly footerNote?: string | undefined;
  readonly actions: readonly HTMLElement[];
  readonly children: readonly Child[];
  readonly wide?: boolean | undefined;
}

function focusableWithin(root: HTMLElement): HTMLElement[] {
  const selector =
    'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])';
  return Array.from(root.querySelectorAll<HTMLElement>(selector)).filter(
    (element) => {
      if (element.hasAttribute("disabled")) {
        return false;
      }
      if (element.getAttribute("aria-hidden") === "true") {
        return false;
      }
      if (element.hidden) {
        return false;
      }
      if (element.closest("[hidden]") !== null) {
        return false;
      }
      if (
        element instanceof HTMLInputElement &&
        element.type === "hidden"
      ) {
        return false;
      }
      return true;
    },
  );
}

export function renderDrawer(options: DrawerOptions): HTMLElement {
  dialogSequence += 1;
  const titleId = `drawer-title-${dialogSequence}`;
  const descriptionId = `drawer-description-${dialogSequence}`;

  const heading = el("h2", {
    class: "drawer__title",
    text: options.title,
    attrs: { id: titleId, tabindex: -1 },
  });

  const closeButton = button({
    label: "关闭对话框",
    icon: "close",
    iconOnly: true,
    variant: "quiet",
    size: "sm",
    testId: "dialog-close",
    className: "drawer__close",
    disabled: options.busy,
    onClick: () => {
      requestClose();
    },
  });

  const header = el(
    "header",
    { class: "drawer__header" },
    el(
      "div",
      { class: "drawer__topline" },
      el("p", { class: "eyebrow", text: options.eyebrow }),
      closeButton,
    ),
    heading,
    options.description === undefined
      ? null
      : el("p", {
          class: "drawer__description",
          text: options.description,
          attrs: { id: descriptionId },
        }),
  );

  const banners: HTMLElement[] = [];
  if (options.conflict !== null) {
    banners.push(
      conflictBanner(options.conflict, options.onRefreshKeepDraft, {
        disabled: options.busy,
      }),
    );
  }
  if (options.issue !== null) {
    banners.push(
      issueBanner(options.issue, {
        retryAvailable: options.retryAvailable,
        onRetry: options.onRetry,
      }),
    );
  }

  const confirm = el("div", {
    class: "drawer__confirm",
    attrs: {
      role: "group",
      "aria-label": "丢弃草稿确认",
    },
  });
  confirm.hidden = true;

  const keepEditing = button({
    label: "继续编辑",
    variant: "secondary",
    size: "sm",
    onClick: () => {
      confirm.hidden = true;
      focusInitial();
    },
  });
  const discard = button({
    label: "丢弃草稿",
    variant: "danger",
    size: "sm",
    onClick: () => {
      options.onClose();
    },
  });
  confirm.append(
    el("p", {
      class: "drawer__confirm-copy",
      text: "现在关闭会丢弃此草稿。选择继续编辑可保留它。",
    }),
    el("div", { class: "drawer__confirm-actions" }, keepEditing, discard),
  );

  const busyLine =
    options.busy === true
      ? el(
          "p",
          {
            class: "drawer__busy",
            attrs: { role: "status" },
          },
          spinner(),
          el("span", { text: "正在保存……你仍可浏览其他内容，但请求完成前此抽屉会被锁定。" }),
        )
      : null;

  const footer = el(
    "footer",
    { class: "drawer__footer" },
    confirm,
    el("p", { class: "drawer__note" }, icon("lock", { size: 13 }), el("span", {
      text:
        options.footerNote ??
        "冲突和错误不会丢失草稿；只有取消会丢弃草稿。",
    })),
    busyLine,
    el("div", { class: "drawer__actions" }, ...options.actions),
  );

  const body = el(
    "div",
    { class: "drawer__body" },
    ...banners,
    ...options.children,
  );

  const isForm = options.formTestId !== undefined;
  const content = isForm
    ? el("form", {
        class: "drawer__form",
        testId: options.formTestId,
        attrs: { novalidate: "true" },
      })
    : el("div", { class: "drawer__form" });
  content.append(header, body, footer);
  if (options.busy) {
    content.setAttribute("aria-busy", "true");
  }

  if (isForm && options.onSubmit !== undefined) {
    content.addEventListener("submit", (event) => {
      event.preventDefault();
      if (options.busy) {
        return;
      }
      options.onSubmit?.();
    });
  }

  const aside = el("aside", {
    class: options.wide === true ? "drawer drawer--wide" : "drawer",
    testId: options.testId,
    attrs: {
      role: "dialog",
      "aria-modal": "true",
      "aria-labelledby": titleId,
      ...(options.description === undefined
        ? {}
        : { "aria-describedby": descriptionId }),
    },
  });
  aside.append(content);

  function focusInitial(): void {
    const preferred = aside.querySelector<HTMLElement>("[data-autofocus]");
    if (preferred !== null && !preferred.hasAttribute("disabled")) {
      preferred.focus();
      return;
    }
    const first = focusableWithin(aside)[0];
    if (first !== undefined) {
      first.focus();
      return;
    }
    heading.focus();
  }

  function requestClose(): void {
    if (options.busy) {
      return;
    }
    if (confirm.hidden === false) {
      confirm.hidden = true;
      heading.focus();
      return;
    }
    if (options.dirty()) {
      confirm.hidden = false;
      keepEditing.focus();
      return;
    }
    options.onClose();
  }

  aside.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      requestClose();
      return;
    }
    if (event.key !== "Tab") {
      return;
    }
    const items = focusableWithin(aside);
    if (items.length === 0) {
      event.preventDefault();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    if (first === undefined || last === undefined) {
      return;
    }
    const active = document.activeElement;
    // The title heading carries `tabindex="-1"` and is the fallback focus target,
    // so a drawer can be open with focus inside it but not on one of the tabbable
    // items. Letting the browser move from there would step out of the dialog,
    // so the trap wraps from any position it does not own.
    const owned =
      active !== null &&
      aside.contains(active) &&
      active instanceof HTMLElement &&
      items.includes(active);
    if (event.shiftKey) {
      if (!owned || active === first) {
        event.preventDefault();
        last.focus();
      }
      return;
    }
    if (!owned || active === last) {
      event.preventDefault();
      first.focus();
    }
  });

  const overlay = el(
    "div",
    { class: "drawer-layer" },
    el("div", { class: "drawer-scrim", attrs: { "aria-hidden": "true" } }),
    aside,
  );

  queueMicrotask(() => {
    if (aside.isConnected) {
      focusInitial();
    }
  });

  return overlay;
}