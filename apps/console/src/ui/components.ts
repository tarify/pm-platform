/**
 * Shared visual components for the atelier console. Components are plain DOM
 * factories: they own markup, tone and accessibility wiring, never data access.
 */
import type { ConsoleIssue, ConsoleNotice } from "../contracts.js";
import { attrTextOrUndefined } from "./attr.js";
import { append, classNames, el, type Child } from "./dom.js";
import { icon, type IconName } from "./icons.js";
import { formatNumber, percentOf } from "./format.js";
import {
  kindLabel,
  statusLabel,
  statusTone,
  type Tone,
} from "./labels.js";

export type { Tone };
export { statusLabel, statusTone };

/* -------------------------------------------------------------------------- */
/* Buttons                                                                    */
/* -------------------------------------------------------------------------- */

export type ButtonVariant =
  | "primary"
  | "secondary"
  | "ghost"
  | "danger"
  | "quiet";

export interface ButtonOptions {
  readonly label: string;
  readonly variant?: ButtonVariant | undefined;
  readonly size?: "sm" | "md" | undefined;
  readonly icon?: IconName | undefined;
  readonly iconAfter?: IconName | undefined;
  readonly testId?: string | undefined;
  readonly type?: "button" | "submit" | undefined;
  readonly disabled?: boolean | undefined;
  readonly title?: string | undefined;
  readonly ariaLabel?: string | undefined;
  readonly iconOnly?: boolean | undefined;
  readonly className?: string | undefined;
  readonly onClick?: (() => void) | undefined;
}

export function button(options: ButtonOptions): HTMLButtonElement {
  const iconOnly = options.iconOnly === true;
  const node = el("button", {
    class: classNames(
      "btn",
      `btn--${options.variant ?? "secondary"}`,
      options.size === "sm" ? "btn--sm" : null,
      iconOnly ? "btn--icon" : null,
      options.className,
    ),
    testId: options.testId,
  });
  node.type = options.type ?? "button";
  if (options.disabled === true) {
    node.disabled = true;
  }
  if (options.title !== undefined) {
    const title = attrTextOrUndefined(options.title);
    if (title !== undefined) {
      node.title = title;
    }
  }
  if (options.ariaLabel !== undefined) {
    const ariaLabel = attrTextOrUndefined(options.ariaLabel);
    if (ariaLabel !== undefined) {
      node.setAttribute("aria-label", ariaLabel);
    }
  } else if (iconOnly) {
    node.setAttribute("aria-label", attrTextOrUndefined(options.label) ?? "");
  }
  if (options.icon !== undefined) {
    node.append(icon(options.icon, { size: options.size === "sm" ? 15 : 16 }));
  }
  if (!iconOnly && options.label.length > 0) {
    node.append(el("span", { class: "btn__label", text: options.label }));
  }
  if (options.iconAfter !== undefined) {
    node.append(icon(options.iconAfter, { size: options.size === "sm" ? 14 : 15 }));
  }
  if (options.onClick !== undefined) {
    node.addEventListener("click", () => {
      options.onClick?.();
    });
  }
  return node;
}

export function iconButton(
  label: string,
  iconName: IconName,
  options: Omit<ButtonOptions, "label" | "icon" | "iconOnly"> = {},
): HTMLButtonElement {
  return button({ ...options, label, icon: iconName, iconOnly: true });
}

/* -------------------------------------------------------------------------- */
/* Chips and status language                                                  */
/* -------------------------------------------------------------------------- */

export interface ChipOptions {
  readonly tone?: Tone | undefined;
  readonly dot?: boolean | undefined;
  readonly icon?: IconName | undefined;
  readonly testId?: string | undefined;
  readonly title?: string | undefined;
  readonly className?: string | undefined;
}

export function chip(label: string, options: ChipOptions = {}): HTMLElement {
  const node = el("span", {
    class: classNames(
      "chip",
      `chip--${options.tone ?? "neutral"}`,
      options.className,
    ),
    testId: options.testId,
  });
  if (options.title !== undefined) {
    const title = attrTextOrUndefined(options.title);
    if (title !== undefined) {
      node.title = title;
    }
  }
  if (options.icon !== undefined) {
    node.append(icon(options.icon, { size: 13, className: "chip__icon" }));
  } else if (options.dot === true) {
    node.append(el("span", { class: "chip__dot", attrs: { "aria-hidden": "true" } }));
  }
  node.append(el("span", { class: "chip__label", text: label }));
  return node;
}

export function statusChip(status: string, options: ChipOptions = {}): HTMLElement {
  return chip(statusLabel(status), {
    ...options,
    tone: options.tone ?? statusTone(status),
    dot: options.dot ?? true,
  });
}

export function priorityChip(
  priority: string,
  options: ChipOptions = {},
): HTMLElement {
  return chip(statusLabel(priority), {
    ...options,
    tone: options.tone ?? statusTone(priority),
    dot: options.dot ?? true,
  });
}

export function blockedChip(reason?: string | null): HTMLElement {
  return chip(statusLabel("blocked"), {
    tone: "amber",
    icon: "block",
    ...(reason === undefined || reason === null ? {} : { title: reason }),
  });
}

export function kindChip(kind: string): HTMLElement {
  const label = kind.length === 0 ? statusLabel("unknown") : kindLabel(kind);
  return chip(label, { tone: "neutral", className: "chip--kind" });
}

/* -------------------------------------------------------------------------- */
/* Structure                                                                  */
/* -------------------------------------------------------------------------- */

export type CardElement = "section" | "aside" | "article" | "div";

export interface CardOptions {
  readonly class?: string | undefined;
  readonly testId?: string | undefined;
  readonly labelledBy?: string | undefined;
  readonly as?: CardElement | undefined;
}

export function card(
  options: CardOptions,
  ...children: readonly Child[]
): HTMLElement {
  const node = el(options.as ?? "section", {
    class: classNames("card", options.class),
    testId: options.testId,
  });
  if (options.labelledBy !== undefined) {
    node.setAttribute("aria-labelledby", options.labelledBy);
  }
  append(node, children);
  return node;
}

export interface SectionHeaderOptions {
  readonly title: string;
  readonly id?: string | undefined;
  readonly eyebrow?: string | undefined;
  readonly hint?: string | undefined;
  readonly action?: HTMLElement | undefined;
  readonly className?: string | undefined;
}

export function sectionHeader(options: SectionHeaderOptions): HTMLElement {
  const copy = el(
    "div",
    { class: "section-head__copy" },
    options.eyebrow === undefined
      ? null
      : el("p", { class: "eyebrow", text: options.eyebrow }),
    el("h2", {
      class: "section-head__title",
      text: options.title,
      ...(options.id === undefined ? {} : { attrs: { id: options.id } }),
    }),
    options.hint === undefined
      ? null
      : el("p", { class: "section-head__hint", text: options.hint }),
  );
  return el(
    "div",
    { class: classNames("section-head", options.className) },
    copy,
    options.action ?? null,
  );
}

export function eyebrow(
  label: string,
  options: {
    readonly tone?: "default" | "light" | "violet" | undefined;
    readonly className?: string | undefined;
  } = {},
): HTMLElement {
  return el("p", {
    class: classNames(
      "eyebrow",
      options.tone === "light" ? "eyebrow--light" : null,
      options.tone === "violet" ? "eyebrow--violet" : null,
      options.className,
    ),
    text: label,
  });
}

export function brandLockup(options: { readonly compact?: boolean } = {}): HTMLElement {
  return el(
    "div",
    {
      class: classNames(
        "brand-lockup",
        options.compact === true ? "brand-lockup--compact" : null,
      ),
    },
    el(
      "span",
      { class: "brand-mark", attrs: { "aria-hidden": "true" } },
      icon("brand", { size: 19, strokeWidth: 1.7 }),
    ),
    el(
      "span",
      { class: "brand-lockup__text" },
      el("span", { class: "brand-lockup__name", text: "PM / ATELIER" }),
      el("span", { class: "brand-lockup__sub", text: "统一控制台" }),
    ),
  );
}

export function emptyState(options: {
  readonly icon: IconName;
  readonly title: string;
  readonly body: string;
  readonly action?: HTMLElement | undefined;
  readonly compact?: boolean | undefined;
  readonly testId?: string | undefined;
}): HTMLElement {
  return el(
    "div",
    {
      class: classNames("empty", options.compact === true ? "empty--compact" : null),
      testId: options.testId,
    },
    el(
      "span",
      { class: "empty__icon", attrs: { "aria-hidden": "true" } },
      icon(options.icon, { size: 20 }),
    ),
    el("h3", { class: "empty__title", text: options.title }),
    el("p", { class: "empty__body", text: options.body }),
    options.action ?? null,
  );
}

export interface ProgressOptions {
  readonly value: number;
  readonly total: number;
  readonly label: string;
  readonly testId?: string | undefined;
  readonly className?: string | undefined;
}

export function progress(options: ProgressOptions): HTMLElement {
  const total = Math.max(0, options.total);
  const value = Math.max(0, Math.min(options.value, total));
  const percent = percentOf(value, total);
  const fill = el("span", { class: "progress__fill", attrs: { "aria-hidden": "true" } });
  fill.style.width = `${percent}%`;
  const track = el("div", {
    class: "progress__track",
    attrs: {
      role: "progressbar",
      "aria-label": options.label,
      "aria-valuemin": 0,
      "aria-valuemax": 100,
      "aria-valuenow": percent,
      "aria-valuetext": `${options.label}：${formatNumber(value)} / ${formatNumber(total)}`,
    },
  });
  track.append(fill);
  return el(
    "div",
    { class: classNames("progress", options.className), testId: options.testId },
    track,
  );
}

/* -------------------------------------------------------------------------- */
/* Banners and feedback                                                       */
/* -------------------------------------------------------------------------- */

export type BannerTone = "amber" | "coral" | "teal" | "violet" | "neutral";

export interface BannerOptions {
  readonly tone: BannerTone;
  readonly title: string;
  readonly message: string;
  readonly meta?: string | undefined;
  readonly icon?: IconName | undefined;
  readonly action?: HTMLElement | undefined;
  readonly testId?: string | undefined;
  readonly role?: "alert" | "status" | undefined;
}

export function banner(options: BannerOptions): HTMLElement {
  return el(
    "div",
    {
      class: classNames("banner", `banner--${options.tone}`),
      testId: options.testId,
      attrs: { role: options.role ?? "status" },
    },
    el(
      "span",
      { class: "banner__icon", attrs: { "aria-hidden": "true" } },
      icon(options.icon ?? "info", { size: 18 }),
    ),
    el(
      "div",
      { class: "banner__copy" },
      el("p", { class: "banner__title", text: options.title }),
      el("p", { class: "banner__message", text: options.message }),
      options.meta === undefined
        ? null
        : el("p", { class: "banner__meta", text: options.meta }),
    ),
    options.action ?? null,
  );
}

export function conflictBanner(
  issue: ConsoleIssue,
  onRefreshKeepDraft: () => void,
  options: { readonly disabled?: boolean } = {},
): HTMLElement {
  const expected =
    issue.expectedRevision === null ? null : `r${formatNumber(issue.expectedRevision)}`;
  const actual =
    issue.actualRevision === null ? null : `r${formatNumber(issue.actualRevision)}`;
  let message: string;
  if (expected !== null && actual !== null) {
    message = `项目已从 ${expected} 变为 ${actual}。你的草稿已安全保留。`;
  } else if (actual !== null) {
    message = `项目已变为 ${actual}。你的草稿已安全保留。`;
  } else {
    message = "你编辑期间项目已发生变化。你的草稿已安全保留。";
  }
  return banner({
    tone: "amber",
    icon: "alert",
    title: "修订冲突",
    message,
    meta: issue.code,
    testId: "draft-conflict",
    role: "alert",
    action: button({
      label: "刷新并保留草稿",
      variant: "secondary",
      size: "sm",
      icon: "refresh",
      testId: "refresh-keep-draft",
      disabled: options.disabled === true,
      onClick: onRefreshKeepDraft,
    }),
  });
}

export function issueBanner(
  issue: ConsoleIssue,
  options: {
    readonly testId?: string | undefined;
    readonly retryAvailable?: boolean | undefined;
    readonly onRetry?: (() => void) | undefined;
    readonly title?: string | undefined;
  } = {},
): HTMLElement {
  const parts: string[] = [issue.code];
  if (issue.status !== null) {
    parts.push(`HTTP ${formatNumber(issue.status)}`);
  }
  const showRetry =
    options.retryAvailable === true && options.onRetry !== undefined;
  return banner({
    tone: "coral",
    icon: "alert",
    title: options.title ?? "请求未能完成。",
    message: issue.message,
    meta: parts.join(" · "),
    testId: options.testId ?? "form-error",
    role: "alert",
    ...(showRetry
      ? {
          action: button({
            label: "重试请求",
            variant: "secondary",
            size: "sm",
            icon: "refresh",
            testId: "retry-mutation",
            onClick: options.onRetry,
          }),
        }
      : {}),
  });
}

export function spinner(): HTMLElement {
  return el("span", { class: "spinner", attrs: { "aria-hidden": "true" } });
}

export function toast(
  notice: ConsoleNotice,
  onDismiss: () => void,
): HTMLElement {
  const isSuccess = notice.tone === "success";
  return el(
    "div",
    { class: classNames("toast", isSuccess ? "toast--success" : "toast--info") },
    el(
      "span",
      { class: "toast__icon", attrs: { "aria-hidden": "true" } },
      icon(isSuccess ? "check" : "info", { size: 17 }),
    ),
    el("p", { class: "toast__message", text: notice.message }),
    iconButton("关闭通知", "close", {
      variant: "quiet",
      size: "sm",
      testId: "toast-dismiss",
      onClick: onDismiss,
    }),
  );
}

/* -------------------------------------------------------------------------- */
/* Form controls                                                              */
/* -------------------------------------------------------------------------- */

export type FormControl =
  | HTMLInputElement
  | HTMLTextAreaElement
  | HTMLSelectElement;

export interface InputControlOptions {
  readonly id: string;
  readonly name?: string | undefined;
  readonly type?: "text" | "url" | "password" | "date" | "search" | undefined;
  readonly value?: string | undefined;
  readonly placeholder?: string | undefined;
  readonly autocomplete?: string | undefined;
  readonly testId?: string | undefined;
  readonly inputMode?: "text" | "url" | "email" | "numeric" | "decimal" | "search" | "tel" | undefined;
  readonly maxLength?: number | undefined;
  readonly min?: string | undefined;
  readonly max?: string | undefined;
  readonly step?: string | undefined;
  readonly readOnly?: boolean | undefined;
  readonly spellcheck?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly ariaLabel?: string | undefined;
  readonly onInput?: ((value: string) => void) | undefined;
  readonly onChange?: ((value: string) => void) | undefined;
}

export function inputControl(options: InputControlOptions): HTMLInputElement {
  const input = el("input", {
    class: "control",
    testId: options.testId,
  });
  input.id = options.id;
  input.type = options.type ?? "text";
  input.value = options.value ?? "";
  if (options.name !== undefined) {
    input.name = options.name;
  }
  if (options.placeholder !== undefined) {
    input.placeholder = options.placeholder;
  }
  if (options.autocomplete !== undefined) {
    input.setAttribute("autocomplete", options.autocomplete);
  }
  if (options.inputMode !== undefined) {
    input.inputMode = options.inputMode;
  }
  if (options.maxLength !== undefined) {
    input.maxLength = options.maxLength;
  }
  if (options.min !== undefined) {
    input.min = options.min;
  }
  if (options.max !== undefined) {
    input.max = options.max;
  }
  if (options.step !== undefined) {
    input.step = options.step;
  }
  if (options.readOnly === true) {
    input.readOnly = true;
  }
  if (options.spellcheck !== undefined) {
    input.spellcheck = options.spellcheck;
  }
  if (options.disabled === true) {
    input.disabled = true;
  }
  if (options.ariaLabel !== undefined) {
    const ariaLabel = attrTextOrUndefined(options.ariaLabel);
    if (ariaLabel !== undefined) {
      input.setAttribute("aria-label", ariaLabel);
    }
  }
  if (options.onInput !== undefined) {
    input.addEventListener("input", () => {
      options.onInput?.(input.value);
    });
  }
  if (options.onChange !== undefined) {
    input.addEventListener("change", () => {
      options.onChange?.(input.value);
    });
  }
  return input;
}

export interface TextareaControlOptions {
  readonly id: string;
  readonly name?: string | undefined;
  readonly value?: string | undefined;
  readonly placeholder?: string | undefined;
  readonly rows?: number | undefined;
  readonly testId?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly spellcheck?: boolean | undefined;
  readonly onInput?: ((value: string) => void) | undefined;
}

export function textareaControl(
  options: TextareaControlOptions,
): HTMLTextAreaElement {
  const textarea = el("textarea", {
    class: "control control--textarea",
    testId: options.testId,
  });
  textarea.id = options.id;
  textarea.value = options.value ?? "";
  if (options.name !== undefined) {
    textarea.name = options.name;
  }
  if (options.placeholder !== undefined) {
    textarea.placeholder = options.placeholder;
  }
  textarea.rows = options.rows ?? 4;
  if (options.disabled === true) {
    textarea.disabled = true;
  }
  if (options.spellcheck !== undefined) {
    textarea.spellcheck = options.spellcheck;
  }
  if (options.onInput !== undefined) {
    textarea.addEventListener("input", () => {
      options.onInput?.(textarea.value);
    });
  }
  return textarea;
}

export interface SelectItem {
  readonly value: string;
  readonly label: string;
  readonly disabled?: boolean | undefined;
}

export interface SelectControlOptions {
  readonly id: string;
  readonly name?: string | undefined;
  readonly value?: string | undefined;
  readonly items: readonly SelectItem[];
  readonly placeholder?: string | undefined;
  readonly testId?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly ariaLabel?: string | undefined;
  readonly onChange?: ((value: string) => void) | undefined;
}

export function selectControl(
  options: SelectControlOptions,
): HTMLSelectElement {
  const select = el("select", {
    class: "control control--select",
    testId: options.testId,
  });
  select.id = options.id;
  if (options.name !== undefined) {
    select.name = options.name;
  }
  const hasValue = options.items.some((item) => item.value === options.value);
  if (options.placeholder !== undefined) {
    const placeholder = el("option", { text: options.placeholder });
    placeholder.value = "";
    placeholder.disabled = true;
    select.append(placeholder);
  }
  for (const item of options.items) {
    const option = el("option", { text: item.label });
    option.value = item.value;
    if (item.disabled === true) {
      option.disabled = true;
    }
    select.append(option);
  }
  if (options.value !== undefined && hasValue) {
    select.value = options.value;
  } else if (options.placeholder !== undefined) {
    select.selectedIndex = 0;
  } else {
    const first = options.items[0];
    select.value = first?.value ?? "";
  }
  if (options.disabled === true) {
    select.disabled = true;
  }
  if (options.ariaLabel !== undefined) {
    const ariaLabel = attrTextOrUndefined(options.ariaLabel);
    if (ariaLabel !== undefined) {
      select.setAttribute("aria-label", ariaLabel);
    }
  }
  if (options.onChange !== undefined) {
    select.addEventListener("change", () => {
      options.onChange?.(select.value);
    });
  }
  return select;
}

export interface FieldOptions {
  readonly id: string;
  readonly label: string;
  readonly hint?: string | undefined;
  readonly required?: boolean | undefined;
}

export interface FieldHandle {
  readonly root: HTMLElement;
  readonly control: FormControl;
  setError(message: string | null): void;
}

export function field(options: FieldOptions, control: FormControl): FieldHandle {
  control.id = options.id;
  if (options.required === true) {
    control.setAttribute("aria-required", "true");
  }
  control.setAttribute("aria-describedby", `${options.id}-error${options.hint === undefined ? "" : ` ${options.id}-hint`}`);

  const error = el("p", {
    class: "field__error",
    attrs: { id: `${options.id}-error`, role: "alert" },
  });
  error.hidden = true;

  const label = el(
    "label",
    { class: "field__label", attrs: { for: options.id } },
    options.label,
    options.required === true
      ? el("span", {
          class: "field__required",
          attrs: { "aria-hidden": "true" },
          text: "*",
        })
      : null,
  );

  const controlHost =
    control.tagName === "SELECT"
      ? el(
          "div",
          { class: "select-wrap" },
          control,
          icon("chevron", { size: 16, className: "select-wrap__icon" }),
        )
      : control;

  const root = el(
    "div",
    { class: "field" },
    label,
    controlHost,
    options.hint === undefined
      ? null
      : el("p", {
          class: "field__hint",
          attrs: { id: `${options.id}-hint` },
          text: options.hint,
        }),
    error,
  );

  const setError = (message: string | null): void => {
    if (message === null || message.length === 0) {
      error.textContent = "";
      error.hidden = true;
      control.removeAttribute("aria-invalid");
      return;
    }
    error.textContent = message;
    error.hidden = false;
    control.setAttribute("aria-invalid", "true");
  };

  return { root, control, setError };
}

export function stableId(id: string): HTMLElement {
  return el(
    "div",
    { class: "stable-id" },
    el("span", { class: "stable-id__label", text: "稳定 ID" }),
    el("code", { class: "stable-id__value", text: id }),
    el("span", {
      class: "stable-id__hint",
      text: "由当前浏览器生成；服务端按此 ID 原样存储。",
    }),
  );
}

/* -------------------------------------------------------------------------- */
/* Loading                                                                    */
/* -------------------------------------------------------------------------- */

export function skeletonLine(
  width: "short" | "medium" | "long" = "long",
): HTMLElement {
  return el("span", { class: `skeleton skeleton--${width}` });
}

export function pageSkeleton(): HTMLElement {
  return el(
    "div",
    { class: "page-skeleton", testId: "page-loading", attrs: { "aria-busy": "true" } },
    el("p", { class: "sr-only", text: "正在加载项目数据…" }),
    el(
      "div",
      { class: "page-skeleton__head" },
      skeletonLine("medium"),
      skeletonLine("long"),
    ),
    el(
      "div",
      { class: "page-skeleton__grid" },
      el("div", { class: "skeleton-card" }, skeletonLine("short"), skeletonLine("long"), skeletonLine("medium")),
      el("div", { class: "skeleton-card" }, skeletonLine("short"), skeletonLine("long"), skeletonLine("medium")),
    ),
    el(
      "div",
      { class: "skeleton-card skeleton-card--wide" },
      skeletonLine("short"),
      skeletonLine("long"),
      skeletonLine("long"),
      skeletonLine("medium"),
    ),
  );
}

export interface MetaEntry {
  readonly label: string;
  readonly value: string;
  readonly mono?: boolean | undefined;
  readonly href?: string | undefined;
}

export function metaList(entries: readonly MetaEntry[]): HTMLElement {
  return el(
    "dl",
    { class: "meta" },
    ...entries.map((entry) =>
      el(
        "div",
        { class: "meta__item" },
        el("dt", { class: "meta__label", text: entry.label }),
        el("dd", { class: classNames("meta__value", entry.mono === true ? "mono" : null) }, entry.href === undefined
          ? entry.value
          : el("a", {
              class: "text-link",
              text: entry.value,
              attrs: { href: entry.href },
            })),
      ),
    ),
  );
}

