/**
 * Overview: the delivery thread is the primary visual anchor, followed by the
 * current milestone and launch readiness. Every card renders a useful next step
 * even when the project is completely empty.
 */
import type { ConsoleActions, ConsoleModel } from "../contracts.js";
import type {
  ApiBrief,
  ApiItem,
  ApiMilestone,
  ApiAuditEventRecord,
} from "@pm-platform/sdk";
import { el } from "../ui/dom.js";
import {
  blockedChip,
  button,
  emptyState,
  priorityChip,
  progress,
  statusChip,
  statusLabel,
} from "../ui/components.js";
import { icon } from "../ui/icons.js";
import { actorKindLabel, entityTypeLabel } from "../ui/labels.js";
import { formatDate, formatDateTime, percentOf, shortId } from "../ui/format.js";
import { rememberDialogTrigger } from "../ui/drawer.js";
import {
  dataOf,
  itemHash,
  itemsForMilestone,
  milestoneIdForItem,
  milestoneProgress,
  navigationLink,
  pageHeader,
  pickCurrentMilestone,
  sectionHash,
  sortMilestones,
} from "./shared.js";

const PRIORITY_RANK: Readonly<Record<string, number>> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
};

function priorityRank(item: ApiItem): number {
  return PRIORITY_RANK[item.priority] ?? 4;
}

function sortForMotion(items: readonly ApiItem[]): ApiItem[] {
  return [...items].sort((left, right) => {
    if (left.blocked !== right.blocked) {
      return left.blocked ? -1 : 1;
    }
    const rank = priorityRank(left) - priorityRank(right);
    if (rank !== 0) {
      return rank;
    }
    return right.updatedAt.localeCompare(left.updatedAt);
  });
}

function statusDotClass(status: string): string {
  if (status === "in_progress") {
    return "status-dot status-dot--violet";
  }
  if (status === "done") {
    return "status-dot status-dot--teal";
  }
  if (status === "cancelled") {
    return "status-dot status-dot--coral";
  }
  return "status-dot status-dot--amber";
}

interface ThreadStage {
  readonly section: "briefs" | "items" | "milestones" | "releases";
  readonly index: string;
  readonly label: string;
  readonly filled: boolean;
  readonly current: boolean;
  readonly meta: string;
  readonly next: string;
}

function renderThread(
  projectId: string,
  stages: readonly ThreadStage[],
  actions: ConsoleActions,
): HTMLElement {
  const filledCount = stages.filter((stage) => stage.filled).length;
  const progressPercent =
    filledCount <= 1 ? 0 : ((filledCount - 1) / (stages.length - 1)) * 100;

  const thread = el("div", { class: "thread", testId: "delivery-thread" });
  thread.style.setProperty("--thread-progress", `${progressPercent}%`);
  thread.setAttribute("data-progress", String(Math.round(progressPercent)));
  thread.append(
    el(
      "div",
      { class: "thread__rail", attrs: { "aria-hidden": "true" } },
      el("span", { class: "thread__rail-fill" }),
    ),
  );

  const stageNodes = stages.map((stage) => {
    const nodeClass = stage.filled
      ? "thread-stage thread-stage--filled"
      : stage.current
        ? "thread-stage thread-stage--current"
        : "thread-stage";
    const anchor = navigationLink(
      sectionHash(projectId, stage.section),
      actions,
      {
        class: nodeClass,
        testId: `thread-${stage.section}`,
        ariaLabel: `${stage.label}：${stage.meta}。${stage.next}。`,
      },
      el(
        "span",
        { class: "thread-stage__node", attrs: { "aria-hidden": "true" } },
        stage.filled
          ? icon("check", { size: 12 })
          : stage.current
            ? el("span", { class: "thread-stage__pulse" })
            : null,
      ),
      el(
        "span",
        { class: "thread-stage__head" },
        el("span", { class: "thread-stage__index mono", text: stage.index }),
        el("span", { class: "thread-stage__label", text: stage.label }),
      ),
      el("span", { class: "thread-stage__meta", text: stage.meta }),
      el("span", { class: "thread-stage__next", text: stage.next }),
    );
    return anchor;
  });

  thread.append(el("div", { class: "thread__stages" }, ...stageNodes));
  return el(
    "section",
    {
      class: "card thread-card",
      attrs: { "aria-labelledby": "thread-card-title" },
    },
    el(
      "div",
      { class: "card-head" },
      el(
        "div",
        {},
        el("p", {
          class: "eyebrow",
          text: "交付脉络",
          attrs: { id: "thread-card-title" },
        }),
        el("p", {
          class: "thread-card__hint",
          text: "从一个被记录的想法，到一次审慎的发布，共四个环节。",
        }),
      ),
      el("p", {
        class: "thread-card__progress mono",
        text: `已推进 ${percentOf(filledCount, stages.length)}%`,
      }),
    ),
    thread,
  );
}

function newestFirst<T extends { readonly sequence: number }>(
  events: readonly T[],
): T[] {
  return [...events].sort((left, right) => right.sequence - left.sequence);
}

function renderMilestoneCard(
  projectId: string,
  current: ApiMilestone | null,
  items: readonly ApiItem[],
  briefs: readonly ApiBrief[],
  actions: ConsoleActions,
): HTMLElement {
  const actionsCell = navigationLink(
    sectionHash(projectId, "milestones"),
    actions,
    { class: "text-link text-link--violet" },
    "查看路线",
    icon("arrowRight", { size: 13 }),
  );

  if (current === null) {
    return el(
      "section",
      { class: "card milestone-card", attrs: { "aria-labelledby": "current-milestone-title" } },
      el(
        "div",
        { class: "card-head" },
        el("p", {
          class: "eyebrow",
          text: "当前里程碑",
          attrs: { id: "current-milestone-title" },
        }),
        actionsCell,
      ),
      emptyState({
        icon: "milestone",
        title: "没有开放的里程碑",
        body:
          "里程碑把意图变成一条路线。当工作准备好成形时，规划下一个目的地。",
        action: navigationLink(
          sectionHash(projectId, "milestones"),
          actions,
          {
            class: "btn btn--secondary btn--sm",
            testId: "overview-milestone-action",
          },
          icon("plus", { size: 15 }),
          el("span", { class: "btn__label", text: "规划里程碑" }),
        ),
      }),
    );
  }

  const scoped = itemsForMilestone(items, briefs, current.id);
  const metrics = milestoneProgress(items, briefs, current.id);
  const nextItem =
    sortForMotion(
      scoped.filter(
        (item) => item.status === "todo" || item.status === "in_progress",
      ),
    )[0] ?? null;

  return el(
    "section",
    { class: "card milestone-card", attrs: { "aria-labelledby": "current-milestone-title" } },
    el(
      "div",
      { class: "card-head" },
      el(
        "div",
        {},
        el("p", {
          class: "eyebrow",
          text: "当前里程碑",
          attrs: { id: "current-milestone-title" },
        }),
      ),
      actionsCell,
    ),
    el(
      "div",
      { class: "milestone-hero" },
      el(
        "div",
        { class: "milestone-hero__flags" },
        statusChip(current.status),
        el("span", { class: "milestone-hero__id mono", text: shortId(current.id) }),
      ),
      el("h2", { class: "milestone-hero__title", text: current.name }),
      el("p", {
        class: "milestone-hero__objective",
        text: current.objective ?? "此里程碑尚未记录目标。",
      }),
      el(
        "div",
        { class: "milestone-hero__progress" },
        el(
          "div",
          { class: "milestone-hero__progress-labels" },
          el("span", {
            class: "milestone-hero__percent",
            text: `已完成 ${metrics.percent}%`,
          }),
          el("span", {
            class: "milestone-hero__counts",
            text: `已完成 ${metrics.done} / ${metrics.total} 个工作项`,
          }),
        ),
        progress({
          value: metrics.done,
          total: metrics.total,
          label: "里程碑工作项已完成",
          testId: "overview-milestone-progress",
        }),
      ),
      el(
        "div",
        { class: "milestone-hero__foot" },
        el(
          "div",
          { class: "milestone-hero__next" },
          el("span", { class: "eyebrow", text: "下一步" }),
          nextItem === null
            ? el("span", {
                class: "milestone-hero__next-title",
                text:
                  metrics.total === 0
                    ? "为此里程碑创建第一个工作项。"
                    : "没有进行中的工作项——记录下一项工作。",
              })
            : navigationLink(
                itemHash(projectId, nextItem.id),
                actions,
                { class: "milestone-hero__next-title" },
                nextItem.title,
              ),
        ),
        el(
          "div",
          { class: "milestone-hero__target" },
          el("span", { class: "eyebrow", text: "目标日期" }),
          el("span", {
            class: "milestone-hero__target-value",
            text: formatDate(current.targetDate, "未设置"),
          }),
        ),
      ),
    ),
  );
}

function renderReadiness(
  projectId: string,
  items: readonly ApiItem[],
  preparedCount: number,
  actions: ConsoleActions,
): HTMLElement {
  const done = items.filter((item) => item.status === "done").length;
  const total = items.length;
  return el(
    "aside",
    {
      class: "readiness",
      attrs: { "aria-label": "上线就绪度" },
    },
    el("p", { class: "eyebrow eyebrow--light", text: "上线就绪度" }),
    el(
      "p",
      { class: "readiness__figure" },
      el("span", { class: "readiness__done", text: String(done) }),
      el("span", { class: "readiness__total mono", text: ` / ${total}` }),
    ),
    el("p", { class: "readiness__label", text: "已完成工作项" }),
    el("p", {
      class: "sr-only",
      text: `已完成 ${done} / ${total} 个工作项。${preparedCount} 个已准备发布。`,
    }),
    el("div", { class: "readiness__rule", attrs: { "aria-hidden": "true" } }),
    el(
      "div",
      { class: "readiness__meta" },
      el("span", { text: "已准备发布" }),
      el("span", { class: "mono", text: String(preparedCount) }),
    ),
    navigationLink(
      sectionHash(projectId, "releases"),
      actions,
      { class: "readiness__link" },
      "查看已准备发布",
      icon("arrowRight", { size: 14 }),
    ),
    el("p", {
      class: "readiness__fineprint",
      text: "就绪度只是数据的视图——并不代表获得发布许可。",
    }),
  );
}

function renderMotion(
  projectId: string,
  items: readonly ApiItem[],
  milestones: readonly ApiMilestone[],
  briefs: readonly ApiBrief[],
  actions: ConsoleActions,
): HTMLElement {
  const milestoneNames = new Map(
    milestones.map((milestone) => [milestone.id, milestone.name]),
  );
  const active = sortForMotion(
    items.filter(
      (item) => item.status === "todo" || item.status === "in_progress",
    ),
  ).slice(0, 4);

  const content =
    active.length === 0
      ? emptyState({
          icon: "items",
          title: "没有进行中的工作",
          body:
            "把前置资产转成工作项，或从工作列表恢复已取消的工作项。",
          compact: true,
          action: navigationLink(
            sectionHash(projectId, "items"),
            actions,
            { class: "btn btn--secondary btn--sm" },
            icon("arrowRight", { size: 15 }),
            el("span", { class: "btn__label", text: "打开工作项" }),
          ),
        })
      : el(
          "ul",
          { class: "motion-list" },
          ...active.map((item) =>
            el(
              "li",
              { class: "motion-list__item" },
              navigationLink(
                itemHash(projectId, item.id),
                actions,
                {
                  class: "motion-row",
                  testId: `overview-item-${item.id}`,
                },
                el("span", {
                  class: statusDotClass(item.status),
                  attrs: { "aria-hidden": "true" },
                }),
                el(
                  "span",
                  { class: "motion-row__body" },
                  el("span", { class: "motion-row__title", text: item.title }),
                  el(
                    "span",
                    { class: "motion-row__meta" },
                    el("span", {
                      class: "motion-row__status",
                      text: statusLabel(item.status),
                    }),
                    el("span", { class: "dot-separator", attrs: { "aria-hidden": "true" } }),
                    el("span", {
                      class: "motion-row__milestone",
                      text:
                        milestoneIdForItem(item, briefs) === null
                          ? "无里程碑"
                          : (milestoneNames.get(milestoneIdForItem(item, briefs) ?? "") ??
                            shortId(milestoneIdForItem(item, briefs) ?? "")),
                    }),
                    el("span", { class: "dot-separator", attrs: { "aria-hidden": "true" } }),
                    el("span", { class: "mono", text: shortId(item.id) }),
                  ),
                ),
                item.blocked ? blockedChip(item.blockReason) : null,
                el(
                  "span",
                  { class: "motion-row__priority" },
                  priorityChip(item.priority),
                ),
              ),
            ),
          ),
        );

  return el(
    "section",
    { class: "card motion-card", attrs: { "aria-labelledby": "motion-title" } },
    el(
      "div",
      { class: "card-head" },
      el("h2", {
        class: "section-head__title",
        text: "进行中的工作",
        attrs: { id: "motion-title" },
      }),
      navigationLink(
        sectionHash(projectId, "items"),
        actions,
        { class: "text-link text-link--violet" },
        "查看全部",
        icon("arrowRight", { size: 13 }),
      ),
    ),
    content,
  );
}

function renderRecentActivity(
  projectId: string,
  activity: readonly ApiAuditEventRecord[],
  actions: ConsoleActions,
): HTMLElement {
  const events = newestFirst(activity).slice(0, 4);
  return el(
    "section",
    { class: "card activity-card", attrs: { "aria-labelledby": "activity-mini-title" } },
    el(
      "div",
      { class: "card-head" },
      el("h2", {
        class: "section-head__title",
        text: "最近活动",
        attrs: { id: "activity-mini-title" },
      }),
      navigationLink(
        sectionHash(projectId, "activity"),
        actions,
        { class: "text-link text-link--violet" },
        "打开活动",
        icon("arrowRight", { size: 13 }),
      ),
    ),
    events.length === 0
      ? emptyState({
          icon: "activity",
          title: "暂无审计事件",
          body: "每条成功的命令都会以安全的只追加投影出现在这里。",
          compact: true,
        })
      : el(
          "ol",
          { class: "activity-mini" },
          ...events.map((event) =>
            el(
              "li",
              { class: "activity-mini__item" },
              el(
                "span",
                { class: "activity-mini__marker", attrs: { "aria-hidden": "true" } },
              ),
              el(
                "span",
                { class: "activity-mini__body" },
                el(
                  "span",
                  { class: "activity-mini__line" },
                  el("span", {
                    class: "activity-mini__rev mono",
                    text: `r${event.revision}`,
                  }),
                  el("span", {
                    class: "activity-mini__action",
                    text: event.action,
                  }),
                ),
                el(
                  "span",
                  { class: "activity-mini__meta" },
                  el("span", {
                    text: actorKindLabel(event.actor.actorKind),
                  }),
                  el("span", { class: "dot-separator", attrs: { "aria-hidden": "true" } }),
                  el("span", { text: entityTypeLabel(event.entityType) }),
                  el("span", { class: "dot-separator", attrs: { "aria-hidden": "true" } }),
                  el("span", { text: formatDateTime(event.occurredAt) }),
                ),
              ),
            ),
          ),
        ),
  );
}

export function renderOverview(
  model: ConsoleModel,
  actions: ConsoleActions,
): HTMLElement {
  const projectId = model.projectId ?? "";
  const project = model.snapshot?.project;
  const projectName = project?.name ?? "项目";
  const briefs = dataOf(model.briefs);
  const items = dataOf(model.items);
  const milestones = dataOf(model.milestones);
  const releases = dataOf(model.releases);
  const activity = model.activity.records;
  const openMilestones = sortMilestones(milestones).filter(
    (milestone) => milestone.status === "open",
  );
  const current = pickCurrentMilestone(milestones, items, briefs);
  const prepared = releases.filter((release) => release.status === "prepared");
  const published = releases.filter((release) => release.status === "published");
  const activeItems = items.filter(
    (item) => item.status === "todo" || item.status === "in_progress",
  );
  const doneItems = items.filter((item) => item.status === "done");
  const adopted = briefs.filter((brief) => brief.status === "adopted").length;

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

  const stages: readonly ThreadStage[] = [
    {
      section: "briefs",
      index: "01",
      label: "前置资产",
      filled: briefs.length > 0,
      current: briefs.length === 0,
      meta: `${briefs.length} 条前置资产 · ${adopted} 条已采纳`,
      next:
        briefs.length === 0
          ? "记录第一个想法"
          : "塑形下一个想法",
    },
    {
      section: "items",
      index: "02",
      label: "工作项",
      filled: items.length > 0,
      current: briefs.length > 0 && items.length === 0,
      meta: `${activeItems.length} 个待推进 · ${doneItems.length} 个已完成`,
      next:
        items.length === 0
          ? "把前置资产变成工作"
          : "推进下一个工作项",
    },
    {
      section: "milestones",
      index: "03",
      label: "里程碑",
      filled: milestones.length > 0,
      current: briefs.length > 0 && items.length > 0 && milestones.length === 0,
      meta: `${openMilestones.length} 个开放中 · 共 ${milestones.length} 个`,
      next:
        milestones.length === 0
          ? "规划一个目的地"
          : "推进当前里程碑",
    },
    {
      section: "releases",
      index: "04",
      label: "发布",
      filled: releases.length > 0,
      current:
        briefs.length > 0 &&
        items.length > 0 &&
        milestones.length > 0 &&
        releases.length === 0,
      meta: `${prepared.length} 条已准备 · ${published.length} 条已发布`,
      next:
        releases.length === 0
          ? "确定第一个发布切片"
          : "查看已准备发布",
    },
  ];

  return el(
    "div",
    { class: "page page--overview" },
    pageHeader({
      eyebrow: "项目概览",
      title: projectName,
      description:
        project?.objective ??
        "从最初的想法，到一次审慎的发布。",
      actions: [newBrief],
    }),
    renderThread(projectId, stages, actions),
    el(
      "div",
      { class: "overview-grid" },
      renderMilestoneCard(projectId, current, items, briefs, actions),
      renderReadiness(projectId, items, prepared.length, actions),
      renderMotion(projectId, items, milestones, briefs, actions),
      renderRecentActivity(projectId, activity, actions),
    ),
  );
}