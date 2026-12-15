/**
 * Work items: a status filter that is purely local view state, stable row deep
 * links and a server-authoritative detail drawer (rendered by the shell).
 */
import type { ConsoleActions, ConsoleModel } from "../contracts.js";
import type { ApiItem } from "@pm-platform/sdk";
import { el } from "../ui/dom.js";
import {
  blockedChip,
  button,
  emptyState,
  priorityChip,
  statusChip,
  statusLabel,
} from "../ui/components.js";
import { kindLabel } from "../ui/labels.js";
import { shortId } from "../ui/format.js";
import { rememberDialogTrigger } from "../ui/drawer.js";
import {
  dataOf,
  itemHash,
  milestoneIdForItem,
  navigationLink,
  pageHeader,
} from "./shared.js";

interface StatusFilter {
  readonly value: "all" | ApiItem["status"];
  readonly label: string;
}

const FILTERS: readonly StatusFilter[] = [
  { value: "all", label: "全部" },
  { value: "todo", label: statusLabel("todo") },
  { value: "in_progress", label: statusLabel("in_progress") },
  { value: "done", label: statusLabel("done") },
  { value: "cancelled", label: statusLabel("cancelled") },
];

function filterCount(items: readonly ApiItem[], value: StatusFilter["value"]): number {
  if (value === "all") {
    return items.length;
  }
  return items.filter((item) => item.status === value).length;
}

export function renderItems(
  model: ConsoleModel,
  actions: ConsoleActions,
): HTMLElement {
  const projectId = model.projectId ?? "";
  const items = dataOf(model.items);
  const milestones = dataOf(model.milestones);
  const briefs = dataOf(model.briefs);
  const milestoneNames = new Map(
    milestones.map((milestone) => [milestone.id, milestone.name]),
  );

  const newItem = button({
    label: "新建工作项",
    variant: "primary",
    icon: "plus",
    testId: "new-item",
    onClick: () => {
      rememberDialogTrigger("new-item");
      actions.openDialog({ type: "item-create" });
    },
  });

  const liveRegion = el("p", {
    class: "toolbar__meta",
    attrs: { role: "status", "aria-live": "polite" },
    text: `已显示全部 ${items.length} 个工作项`,
  });

  const filterButtons: HTMLButtonElement[] = [];
  const rows: HTMLTableRowElement[] = [];

  const filteredMessage = el("div", { class: "table-empty" });
  filteredMessage.hidden = true;
  filteredMessage.append(
    emptyState({
      icon: "inbox",
      title: "没有该状态的工作项",
      body: "请选择其他筛选条件，或为当前里程碑记录新工作。",
      compact: true,
    }),
  );

  let activeFilter: StatusFilter["value"] = "all";

  const applyFilter = (value: StatusFilter["value"]): void => {
    activeFilter = value;
    let visible = 0;
    for (const row of rows) {
      const match =
        value === "all" || row.getAttribute("data-status") === value;
      row.hidden = !match;
      if (match) {
        visible += 1;
      }
    }
    for (const candidate of filterButtons) {
      const isActive = candidate.getAttribute("data-filter") === value;
      candidate.classList.toggle("is-active", isActive);
      candidate.setAttribute("aria-pressed", isActive ? "true" : "false");
    }
    liveRegion.textContent =
      value === "all"
        ? `已显示全部 ${items.length} 个工作项`
        : `已显示 ${visible} / 共 ${items.length} 个工作项`;
    filteredMessage.hidden = items.length === 0 || visible > 0;
  };

  const toolbar =
    items.length === 0
      ? null
      : el(
          "div",
          { class: "toolbar" },
          el(
            "div",
            {
              class: "segmented",
              attrs: { role: "group", "aria-label": "按状态筛选" },
            },
            ...FILTERS.map((filter) => {
              const count = filterCount(items, filter.value);
              const filterButton = button({
                label: "",
                variant: "quiet",
                size: "sm",
                className: "segmented__button",
                testId: `item-filter-${filter.value}`,
                onClick: () => {
                  applyFilter(filter.value);
                },
              });
              filterButton.setAttribute("data-filter", filter.value);
              filterButton.setAttribute(
                "aria-pressed",
                filter.value === activeFilter ? "true" : "false",
              );
              if (filter.value === activeFilter) {
                filterButton.classList.add("is-active");
              }
              filterButton.append(
                el("span", { class: "segmented__label", text: filter.label }),
                el("span", { class: "segmented__count mono", text: String(count) }),
              );
              filterButtons.push(filterButton);
              return filterButton;
            }),
          ),
          liveRegion,
        );

  const table =
    items.length === 0
      ? null
      : el(
          "div",
          { class: "table-wrap" },
          el(
            "table",
            { class: "data-table" },
            el("caption", { class: "sr-only", text: "工作项" }),
            el(
              "thead",
              {},
              el(
                "tr",
                {},
                el("th", { attrs: { scope: "col" }, text: "工作项" }),
                el("th", { attrs: { scope: "col" }, text: "状态" }),
                el("th", { attrs: { scope: "col" }, text: "类型" }),
                el("th", { attrs: { scope: "col" }, text: "优先级" }),
                el("th", { attrs: { scope: "col" }, text: "里程碑" }),
                el("th", { attrs: { scope: "col" }, text: "依赖" }),
              ),
            ),
            el(
              "tbody",
              {},
              ...items.map((item) => {
                const href = itemHash(projectId, item.id);
                const row = el("tr", {
                  class: "data-table__row",
                  testId: `item-row-${item.id}`,
                });
                row.setAttribute("data-status", item.status);
                row.addEventListener("click", (event) => {
                  if (event.defaultPrevented) {
                    return;
                  }
                  const target = event.target;
                  if (
                    target instanceof Element &&
                    target.closest("a, button, input, select, textarea") !== null
                  ) {
                    return;
                  }
                  rememberDialogTrigger(`item-link-${item.id}`);
                  actions.navigate(href);
                });
                row.append(
                  el(
                    "td",
                    { class: "data-table__title-cell" },
                    navigationLink(
                      href,
                      actions,
                      {
                        class: "item-link",
                        testId: `item-link-${item.id}`,
                        beforeNavigate: () => {
                          rememberDialogTrigger(`item-link-${item.id}`);
                        },
                      },
                      el("span", { class: "item-link__title", text: item.title }),
                      el("span", {
                        class: "item-link__meta",
                        text: item.objective ?? "尚未记录目标",
                      }),
                    ),
                    el("code", {
                      class: "item-link__id mono",
                      text: shortId(item.id),
                      attrs: { title: item.id },
                    }),
                  ),
                  el(
                    "td",
                    {},
                    el(
                      "span",
                      { class: "cell-chips" },
                      statusChip(item.status),
                      item.blocked ? blockedChip(item.blockReason) : null,
                    ),
                  ),
                  el("td", {}, el("span", { class: "cell-text", text: kindLabel(item.kind) })),
                  el("td", {}, priorityChip(item.priority)),
                  el(
                    "td",
                    {},
                    el("span", {
                      class: "cell-text",
                      text:
                        milestoneIdForItem(item, briefs) === null
                          ? "—"
                          : (milestoneNames.get(
                              milestoneIdForItem(item, briefs) ?? "",
                            ) ?? shortId(milestoneIdForItem(item, briefs) ?? "")),
                    }),
                  ),
                  el(
                    "td",
                    {},
                    item.dependencies.length === 0
                      ? el("span", { class: "cell-muted", text: "—" })
                      : el("span", {
                          class: "cell-text mono",
                          text: String(item.dependencies.length),
                          attrs: {
                            title: `${item.dependencies.length} 个依赖：${item.dependencies.join(", ")}`,
                          },
                        }),
                  ),
                );
                rows.push(row);
                return row;
              }),
            ),
          ),
        );

  return el(
    "div",
    { class: "page page--items" },
    pageHeader({
      eyebrow: "工作项",
      title: "工作项",
      description:
        "进度的基本单位。状态、依赖和完成情况由服务端拥有；链接和抽屉只是让意图更容易表达。",
      actions: [newItem],
    }),
    toolbar,
    table,
    filteredMessage,
    items.length === 0
      ? emptyState({
          icon: "items",
          title: "暂无工作项",
          body: "工作项是能推动里程碑的最小单位。可以从前置资产创建工作项，也可以直接新建。",
          action: button({
            label: "创建第一个工作项",
            variant: "secondary",
            icon: "plus",
            onClick: () => {
              rememberDialogTrigger("new-item");
              actions.openDialog({ type: "item-create" });
            },
          }),
        })
      : null,
  );
}