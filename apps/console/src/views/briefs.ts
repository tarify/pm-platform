/**
 * Briefs: a quiet left index and a reading pane. Selection is local view state;
 * the brief list, statuses and links are server data. Transition buttons are a
 * UX affordance only — Core and the Server remain the authority.
 */
import type { ConsoleActions, ConsoleModel } from "../contracts.js";
import type { ApiBrief } from "@pm-platform/sdk";
import { el, replaceChildren } from "../ui/dom.js";
import {
  button,
  emptyState,
  statusChip,
  statusLabel,
} from "../ui/components.js";
import { icon } from "../ui/icons.js";
import { expectationKindLabel } from "../ui/labels.js";
import { formatDate, shortId } from "../ui/format.js";
import { rememberDialogTrigger } from "../ui/drawer.js";
import {
  dataOf,
  findMilestone,
  itemHash,
  navigationLink,
  pageHeader,
  sectionHash,
} from "./shared.js";

type BriefTransitionTarget = Parameters<
  ConsoleActions["transitionBrief"]
>[1];

const BRIEF_TRANSITIONS: Readonly<
  Record<string, readonly BriefTransitionTarget[]>
> = {
  captured: ["discussing", "shaped", "parked", "rejected"],
  discussing: ["captured", "shaped", "parked", "rejected"],
  shaped: ["discussing", "adopted", "parked", "rejected"],
  parked: ["discussing", "rejected"],
  adopted: ["discussing", "shaped", "parked"],
  rejected: ["discussing"],
};

const selectedBriefByProject = new Map<string, string>();

/** View-state reset used by component tests; selection is never a PM fact. */
export function resetBriefSelection(): void {
  selectedBriefByProject.clear();
}

function expectations(brief: ApiBrief): HTMLElement {
  if (brief.expectations.length === 0) {
    return el("p", {
      class: "brief-empty-note",
      text: "尚未记录预期。目前由陈述承载意图。",
    });
  }
  return el(
    "ul",
    { class: "expectation-list" },
    ...brief.expectations.map((expectation) =>
      el(
        "li",
        { class: "expectation" },
        el("span", {
          class: "expectation__kind",
          text: expectationKindLabel(expectation.kind),
        }),
        el("p", { class: "expectation__copy", text: expectation.description }),
      ),
    ),
  );
}

function linksSection(
  model: ConsoleModel,
  brief: ApiBrief,
  actions: ConsoleActions,
): HTMLElement {
  const projectId = model.projectId ?? "";
  const items = dataOf(model.items)
    .filter((item) => item.originBriefId === brief.id)
    .map((item) =>
      el(
        "li",
        { class: "link-pill" },
        navigationLink(
          itemHash(projectId, item.id),
          actions,
          { class: "link-pill__main" },
          icon("items", { size: 14 }),
          el("span", { text: item.title }),
        ),
        el("code", { class: "link-pill__id mono", text: shortId(item.id) }),
      ),
    );
  const decisions = brief.decisionIds.map((decisionId) =>
    el(
      "li",
      { class: "link-pill link-pill--static" },
      icon("brief", { size: 14 }),
      el("code", { class: "mono", text: decisionId }),
    ),
  );
  const milestone = findMilestone(model, brief.milestoneId);

  return el(
    "section",
    { class: "brief-block", attrs: { "aria-labelledby": `brief-links-${brief.id}` } },
    el("p", {
      class: "eyebrow",
      text: "关联",
      attrs: { id: `brief-links-${brief.id}` },
    }),
    items.length === 0 && decisions.length === 0 && milestone === null
      ? el("p", {
          class: "brief-empty-note",
          text: "尚未建立关联。采纳至少需要一个工作项或决策关联。",
        })
      : el(
          "ul",
          { class: "link-list" },
          ...items,
          ...decisions,
          milestone === null
            ? null
            : el(
                "li",
                { class: "link-pill" },
                navigationLink(
                  sectionHash(projectId, "milestones"),
                  actions,
                  { class: "link-pill__main" },
                  icon("milestone", { size: 14 }),
                  el("span", { text: milestone.name }),
                ),
                el("code", { class: "link-pill__id mono", text: shortId(milestone.id) }),
              ),
        ),
  );
}

function actionsSection(
  model: ConsoleModel,
  brief: ApiBrief,
  actions: ConsoleActions,
): HTMLElement {
  const busy = model.busy !== null;
  const transitions = BRIEF_TRANSITIONS[brief.status] ?? [];

  return el(
    "section",
    { class: "brief-block", attrs: { "aria-labelledby": `brief-actions-${brief.id}` } },
    el("p", {
      class: "eyebrow",
      text: "推进前置资产",
      attrs: { id: `brief-actions-${brief.id}` },
    }),
    transitions.length === 0
      ? el("p", {
          class: "brief-empty-note",
          text: "没有其他可用的状态流转；历史仍可阅读。",
        })
      : el(
          "div",
          { class: "transition-row" },
          ...transitions.map((to) =>
            button({
              label: statusLabel(to),
              variant: to === "adopted" ? "primary" : to === "rejected" ? "danger" : "secondary",
              size: "sm",
              testId: `brief-transition-${brief.id}-${to}`,
              disabled: busy,
              onClick: () => {
                void actions.transitionBrief(brief.id, to);
              },
            }),
          ),
        ),
  );
}

function renderBriefDetail(
  model: ConsoleModel,
  brief: ApiBrief,
  actions: ConsoleActions,
): HTMLElement {
  return el(
    "article",
    { class: "brief-detail", attrs: { "aria-labelledby": `brief-title-${brief.id}` } },
    el(
      "header",
      { class: "brief-detail__head" },
      el(
        "div",
        { class: "brief-detail__flags" },
        statusChip(brief.status),
        el("span", { class: "brief-detail__id mono", text: shortId(brief.id) }),
      ),
      el("h2", {
        class: "brief-detail__title",
        text: brief.title,
        attrs: { id: `brief-title-${brief.id}` },
      }),
      el("p", {
        class: "brief-detail__dates",
        text: `记录于 ${formatDate(brief.createdAt)} · 更新于 ${formatDate(brief.updatedAt)}`,
      }),
    ),
    el(
      "section",
      { class: "brief-block", attrs: { "aria-labelledby": `brief-statement-${brief.id}` } },
      el("p", {
        class: "eyebrow",
        text: "陈述",
        attrs: { id: `brief-statement-${brief.id}` },
      }),
      el("blockquote", { class: "brief-statement", text: brief.statement }),
    ),
    el(
      "section",
      { class: "brief-block", attrs: { "aria-labelledby": `brief-summary-${brief.id}` } },
      el("p", {
        class: "eyebrow",
        text: "摘要",
        attrs: { id: `brief-summary-${brief.id}` },
      }),
      el("p", {
        class: brief.summary === null ? "brief-empty-note" : "brief-summary",
        text: brief.summary ?? "尚未撰写摘要。",
      }),
    ),
    el(
      "section",
      { class: "brief-block", attrs: { "aria-labelledby": `brief-expectations-${brief.id}` } },
      el("p", {
        class: "eyebrow",
        text: "预期",
        attrs: { id: `brief-expectations-${brief.id}` },
      }),
      expectations(brief),
    ),
    linksSection(model, brief, actions),
    actionsSection(model, brief, actions),
  );
}

export function renderBriefs(
  model: ConsoleModel,
  actions: ConsoleActions,
): HTMLElement {
  const projectId = model.projectId ?? "";
  const briefs = dataOf(model.briefs);
  const stored = selectedBriefByProject.get(projectId);
  const selected =
    briefs.find((brief) => brief.id === stored) ?? briefs[0] ?? null;
  if (selected !== null) {
    selectedBriefByProject.set(projectId, selected.id);
  }

  const detail = el("div", { class: "split__detail-inner", testId: "brief-detail" });
  const listButtons: HTMLButtonElement[] = [];

  const updateSelection = (brief: ApiBrief): void => {
    selectedBriefByProject.set(projectId, brief.id);
    replaceChildren(detail, [renderBriefDetail(model, brief, actions)]);
    for (const candidate of listButtons) {
      const isActive = candidate.getAttribute("data-brief-id") === brief.id;
      candidate.classList.toggle("is-active", isActive);
      candidate.setAttribute("aria-pressed", isActive ? "true" : "false");
    }
  };

  const list =
    briefs.length === 0
      ? emptyState({
          icon: "brief",
          title: "暂无前置资产",
          body: "从文字开始。前置资产是变成计划之前的原话。",
          compact: true,
        })
      : el(
          "ul",
          { class: "brief-list" },
          ...briefs.map((brief) => {
            const isActive = selected !== null && brief.id === selected.id;
            const row = button({
              label: "",
              variant: "quiet",
              className: "brief-row",
              testId: `brief-row-${brief.id}`,
              onClick: () => {
                updateSelection(brief);
              },
            });
            row.setAttribute("data-brief-id", brief.id);
            row.setAttribute("aria-pressed", isActive ? "true" : "false");
            if (isActive) {
              row.classList.add("is-active");
            }
            row.append(
              el(
                "span",
                { class: "brief-row__top" },
                el("span", { class: "brief-row__title", text: brief.title }),
                statusChip(brief.status),
              ),
              el(
                "span",
                { class: "brief-row__meta" },
                el("span", { class: "mono", text: shortId(brief.id) }),
                el("span", { class: "dot-separator", attrs: { "aria-hidden": "true" } }),
                el("span", {
                  text: `已关联 ${brief.itemIds.length} 个工作项`,
                }),
                el("span", { class: "dot-separator", attrs: { "aria-hidden": "true" } }),
                el("span", { text: formatDate(brief.updatedAt) }),
              ),
            );
            listButtons.push(row);
            return el("li", {}, row);
          }),
        );

  if (selected !== null) {
    detail.append(renderBriefDetail(model, selected, actions));
  } else {
    detail.append(
      emptyState({
        icon: "brief",
        title: "空白页，已就绪",
        body: "记录一条前置资产，它的原话陈述将锚定后续的工作。",
      }),
    );
  }

  const newBrief = button({
    label: "新建前置资产",
    variant: "primary",
    icon: "plus",
    testId: "new-brief",
    onClick: () => {
      rememberDialogTrigger("new-brief");
      actions.openDialog({ type: "brief-create" });
    },
  });

  return el(
    "div",
    { class: "page page--briefs" },
    pageHeader({
      eyebrow: "前置资产",
      title: "想法，用它自己的话。",
      description:
        "记录原始想法，记下它的预期，再把它关联到那些让它在计划中占有一席之地的工作。",
      actions: [newBrief],
    }),
    el(
      "div",
      { class: "split" },
      el(
        "aside",
        { class: "split__list", attrs: { "aria-label": "前置资产" } },
        el(
          "div",
          { class: "split__list-head" },
          el("p", { class: "eyebrow", text: "索引" }),
          el("span", { class: "split__count mono", text: String(briefs.length) }),
        ),
        list,
      ),
      el("section", { class: "split__detail" }, detail),
    ),
  );
}