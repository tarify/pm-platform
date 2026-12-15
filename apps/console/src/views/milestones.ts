/**
 * Milestones as a route rather than a card wall: a vertical spine, a node per
 * destination, and a compact progress reading for the items attached to it.
 */
import type { ConsoleActions, ConsoleModel } from "../contracts.js";
import type { ApiMilestone } from "@pm-platform/sdk";
import { el } from "../ui/dom.js";
import {
  button,
  emptyState,
  progress,
  statusChip,
} from "../ui/components.js";
import { icon } from "../ui/icons.js";
import { formatDate, shortId } from "../ui/format.js";
import { rememberDialogTrigger } from "../ui/drawer.js";
import {
  dataOf,
  itemHash,
  itemsForMilestone,
  milestoneProgress,
  navigationLink,
  pageHeader,
  sortMilestones,
} from "./shared.js";

function nodeIcon(status: ApiMilestone["status"]): ReturnType<typeof icon> {
  if (status === "released") {
    return icon("check", { size: 14 });
  }
  if (status === "cancelled") {
    return icon("cancel", { size: 14 });
  }
  return icon("milestone", { size: 14 });
}

function milestoneNodeClass(status: ApiMilestone["status"]): string {
  if (status === "released") {
    return "route-node route-node--released";
  }
  if (status === "cancelled") {
    return "route-node route-node--cancelled";
  }
  return "route-node route-node--open";
}

export function renderMilestones(
  model: ConsoleModel,
  actions: ConsoleActions,
): HTMLElement {
  const projectId = model.projectId ?? "";
  const milestones = sortMilestones(dataOf(model.milestones));
  const items = dataOf(model.items);
  const briefs = dataOf(model.briefs);

  const newMilestone = button({
    label: "新建里程碑",
    variant: "primary",
    icon: "plus",
    testId: "new-milestone",
    onClick: () => {
      rememberDialogTrigger("new-milestone");
      actions.openDialog({ type: "milestone-create" });
    },
  });

  const route =
    milestones.length === 0
      ? emptyState({
          icon: "milestone",
          title: "路线为空",
          body: "里程碑为工作划定地平线。规划一个，再挂上工作项，看进度逐步累积。",
          action: button({
            label: "规划第一个里程碑",
            variant: "secondary",
            icon: "plus",
            onClick: () => {
              rememberDialogTrigger("new-milestone");
              actions.openDialog({ type: "milestone-create" });
            },
          }),
        })
      : el(
          "ol",
          { class: "route" },
          ...milestones.map((milestone) => {
            const scoped = itemsForMilestone(items, briefs, milestone.id);
            const metrics = milestoneProgress(items, briefs, milestone.id);
            const preview = scoped.slice(0, 4);
            const headingId = `milestone-title-${milestone.id}`;

            return el(
              "li",
              { class: "route__item" },
              el(
                "div",
                { class: "route__spine", attrs: { "aria-hidden": "true" } },
                el(
                  "span",
                  { class: milestoneNodeClass(milestone.status) },
                  nodeIcon(milestone.status),
                ),
              ),
              el(
                "article",
                {
                  class: `route-card route-card--${milestone.status}`,
                  testId: `milestone-row-${milestone.id}`,
                  attrs: { "aria-labelledby": headingId },
                },
                el(
                  "header",
                  { class: "route-card__head" },
                  el(
                    "div",
                    { class: "route-card__heading" },
                    el(
                      "span",
                      { class: "route-card__flags" },
                      statusChip(milestone.status),
                      el("span", {
                        class: "route-card__id mono",
                        text: shortId(milestone.id),
                      }),
                    ),
                    el("h3", {
                      class: "route-card__title",
                      text: milestone.name,
                      attrs: { id: headingId },
                    }),
                  ),
                  el(
                    "div",
                    { class: "route-card__date" },
                    el("span", { class: "eyebrow", text: "目标日期" }),
                    el("span", {
                      class: "route-card__date-value",
                      text: formatDate(milestone.targetDate, "未设置"),
                    }),
                  ),
                ),
                el("p", {
                  class:
                    milestone.objective === null
                      ? "route-card__objective route-card__objective--muted"
                      : "route-card__objective",
                  text:
                    milestone.objective ??
                    "此里程碑尚未记录目标。",
                }),
                el(
                  "div",
                  { class: "route-card__progress" },
                  el(
                    "div",
                    { class: "route-card__progress-copy" },
                    el("span", { text: `已完成 ${metrics.percent}%` }),
                    el("span", {
                      class: "route-card__counts mono",
                      text: `${metrics.done}/${metrics.total} 已完成 · ${metrics.active} 个待推进`,
                    }),
                  ),
                  progress({
                    value: metrics.done,
                    total: metrics.total,
                    label: `${milestone.name} 工作项已完成`,
                    testId: `milestone-progress-${milestone.id}`,
                  }),
                ),
                preview.length === 0
                  ? el("p", {
                      class: "route-card__items-empty",
                      text: "此里程碑尚未挂载工作项。",
                    })
                  : el(
                      "ul",
                      { class: "route-card__items", attrs: { "aria-label": `${milestone.name} 中的工作项` } },
                      ...preview.map((item) =>
                        el(
                          "li",
                          {},
                          navigationLink(
                            itemHash(projectId, item.id),
                            actions,
                            { class: "route-item" },
                            el("span", {
                              class: "status-dot status-dot--" +
                                (item.status === "done"
                                  ? "teal"
                                  : item.status === "in_progress"
                                    ? "violet"
                                    : item.status === "cancelled"
                                      ? "coral"
                                      : "amber"),
                              attrs: { "aria-hidden": "true" },
                            }),
                            el("span", {
                              class: "route-item__title",
                              text: item.title,
                            }),
                            statusChip(item.status),
                          ),
                        ),
                      ),
                      scoped.length > preview.length
                        ? el("li", {
                            class: "route-card__more",
                            text: `另有 ${scoped.length - preview.length} 个`,
                          })
                        : null,
                    ),
                milestone.status === "released"
                  ? el("p", {
                      class: "route-card__frozen",
                      text: "已发布的里程碑已冻结。其分区保留在发布历史中。",
                    })
                  : null,
              ),
            );
          }),
        );

  return el(
    "div",
    { class: "page page--milestones" },
    pageHeader({
      eyebrow: "里程碑",
      title: "这是一条路线，不是卡片墙。",
      description:
        "每个里程碑都是交付脉络上的一个目的地。打开它，挂上工作，从服务端的工作项读取进度。",
      actions: [newMilestone],
    }),
    el("div", { class: "route-wrap" }, route),
    milestones.length === 0
      ? null
      : el("p", {
          class: "route-footnote",
          text: `路线上共 ${milestones.length} 个里程碑 · ${milestones.filter((milestone) => milestone.status === "open").length} 个开放中。承载含义的是状态文字，而不是颜色。`,
        }),
  );
}