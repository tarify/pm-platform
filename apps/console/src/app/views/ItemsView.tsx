import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import type {
  ConsoleActions,
  ConsoleModel,
  ItemsRouteFilter,
} from "../../contracts.js";
import type { ApiItem } from "@pm-platform/sdk";
import { dataOf } from "../../views/shared.js";
import { attrText } from "../../ui/attr.js";
import { rememberDialogTrigger } from "../../ui/drawer.js";
import { formatDate, percentOf, shortId } from "../../ui/format.js";
import { kindLabel, priorityLabel, statusLabel } from "../../ui/labels.js";
import { Icon } from "../../ui/react/Icon.js";
import { EntityHistory } from "./EntityHistory.js";
import { EntityLink, NavLink, itemHash, sectionHash } from "./links.js";
import { LineageBar } from "./LineageBar.js";
import { buildLineage } from "./lineage.js";
import { GRAPH_SCOPE_NONE, ItemsGraph } from "./ItemsGraph.js";
import { PageTemplate } from "./PageTemplate.js";
import { CountUp, rise } from "./motion-ui.js";
import { useMotionEnabled } from "./motion.js";
import { StatusRibbon } from "./StatusRibbon.js";
import { FilterDeck, type FilterSpec } from "./filter-deck.js";
import { useScrollMemory, useViewState, viewStateKey } from "./view-state.js";
import {
  loadSavedViews,
  persistSavedViews,
  PRESET_VIEWS,
  type SavedView,
} from "./saved-views.js";
import {
  Badge,
  BlockedBadge,
  Button,
  ConflictBanner,
  Empty,
  IdTag,
  IssueBanner,
  Muted,
  PriorityBadge,
  SectionTitle,
  Segmented,
  StatusBadge,
  type BadgeTone,
} from "./widgets.js";

const PAGE_SIZE = 50;

/** View mode is pure view state: it never reaches the server or the URL. */
export type ItemsMode = "table" | "graph";

const MODE_OPTIONS: readonly { readonly value: ItemsMode; readonly label: string }[] = [
  { value: "table", label: "列表" },
  { value: "graph", label: "依赖图" },
];

export type Marker = "blocked" | "deps" | "unscheduled" | "open" | "attention";

const MARKERS: readonly { readonly value: Marker; readonly label: string }[] = [
  { value: "blocked", label: "被阻塞" },
  { value: "deps", label: "有未完成依赖" },
  { value: "unscheduled", label: "未排期" },
  { value: "open", label: "未完成" },
  { value: "attention", label: "需要处理" },
];

/**
 * Compare two item ids for the "编号" sort.
 *
 * Canonical ids are `I<number>` (e.g. `I151`). Sorting them lexicographically
 * puts `I10` after `I9`, and mixes legacy `itm_...` ids into the front of a
 * descending list (lowercase `i` sorts above uppercase `I`). Parse the numeric
 * part of canonical ids so they order by value, always ahead of legacy ids;
 * legacy ids keep their previous lexicographic order.
 */
function compareItemIds(left: string, right: string): number {
  const canonical = /^I(\d+)$/;
  const leftNum = Number.parseInt(canonical.exec(left)?.[1] ?? "", 10);
  const rightNum = Number.parseInt(canonical.exec(right)?.[1] ?? "", 10);
  const leftLegacy = Number.isNaN(leftNum);
  const rightLegacy = Number.isNaN(rightNum);
  if (!leftLegacy && !rightLegacy) {
    return leftNum - rightNum;
  }
  if (leftLegacy !== rightLegacy) {
    // Canonical ids always sort ahead of legacy ids. The multiplier applied by
    // the caller is -1 in the default descending mode, so return -1 for legacy
    // here to place them at the bottom; ascending keeps them at the top.
    return leftLegacy ? -1 : 1;
  }
  return left.localeCompare(right);
}

export interface ItemsFilterState {
  readonly keyword: string;
  readonly status: string;
  readonly kind: string;
  readonly priority: string;
  readonly milestone: string;
  readonly brief: string;
  readonly markers: readonly Marker[];
  readonly sort: "id" | "title" | "priority" | "status" | "updated";
  readonly dir: "asc" | "desc";
  readonly group: "none" | "status" | "milestone" | "priority" | "kind";
  readonly page: number;
  readonly density: "standard" | "compact";
  readonly selected: readonly string[];
  /** The item whose detail panel is open; pure view state, never a route. */
  readonly detailId: string | null;
  readonly mode: ItemsMode;
  /** Graph scope: a milestone id, `none` for unscheduled, or `""` to follow. */
  readonly graphScope: string;
}

export const ITEMS_FILTER_DEFAULTS: ItemsFilterState = {
  keyword: "",
  status: "all",
  kind: "all",
  priority: "all",
  milestone: "all",
  brief: "all",
  markers: [],
  sort: "id",
  dir: "desc",
  group: "none",
  page: 0,
  density: "standard",
  selected: [],
  detailId: null,
  mode: "table",
  graphScope: "",
};

/**
 * A dashboard shortcut lands on one exact slice. Every preset replaces the
 * whole filter set instead of merging into it, so "查看全部" never inherits a
 * stale keyword from an earlier session.
 */
const PRESET_BASE: Partial<ItemsFilterState> = {
  keyword: "",
  kind: "all",
  priority: "all",
  milestone: "all",
  brief: "all",
  markers: [],
  group: "none",
  page: 0,
  selected: [],
  mode: "table",
  graphScope: "",
};

function statusPreset(status: string): Partial<ItemsFilterState> {
  return { ...PRESET_BASE, status, sort: "updated", dir: "desc" };
}

const ROUTE_FILTER_PATCHES: Readonly<
  Record<ItemsRouteFilter, Partial<ItemsFilterState>>
> = {
  attention: {
    ...PRESET_BASE,
    status: "all",
    markers: ["attention"],
    sort: "priority",
    dir: "asc",
  },
  active: {
    ...PRESET_BASE,
    status: "all",
    markers: ["open"],
    sort: "updated",
    dir: "desc",
  },
  todo: statusPreset("todo"),
  in_progress: statusPreset("in_progress"),
  done: statusPreset("done"),
  cancelled: statusPreset("cancelled"),
};

const KIND_OPTIONS = ["all", "feature", "task", "bug", "chore", "epic"] as const;
const PRIORITY_OPTIONS = ["all", "low", "medium", "high", "urgent"] as const;
const PRIORITY_WEIGHT: Readonly<Record<string, number>> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
};
const STATUS_WEIGHT: Readonly<Record<string, number>> = {
  in_progress: 0,
  todo: 1,
  done: 2,
  cancelled: 3,
};

function hasOpenDependency(
  item: ApiItem,
  byId: ReadonlyMap<string, ApiItem>,
): boolean {
  return item.dependencies.some((id) => {
    const dependency = byId.get(id);
    return (
      dependency !== undefined &&
      dependency.status !== "done" &&
      dependency.status !== "cancelled"
    );
  });
}

function matchesMarkers(
  item: ApiItem,
  markers: readonly Marker[],
  byId: ReadonlyMap<string, ApiItem>,
): boolean {
  return markers.every((marker) => {
    switch (marker) {
      case "blocked":
        return item.blocked;
      case "deps":
        return hasOpenDependency(item, byId);
      case "unscheduled":
        return item.originBriefId === null;
      case "open":
        return item.status !== "done" && item.status !== "cancelled";
      case "attention":
        return (
          item.blocked ||
          (item.originBriefId === null &&
            item.status !== "done" &&
            item.status !== "cancelled")
        );
    }
  });
}

interface GroupRow {
  readonly groupLabel: string;
  readonly count: number;
}

const KIND_TONE: Readonly<Record<string, BadgeTone>> = {
  feature: "accent",
  task: "info",
  bug: "danger",
  epic: "warn",
  chore: "mute",
};

/** One labelled filter field of the console deck: caption outside, value inside. */
function FieldSelect({
  label,
  testId,
  ariaLabel,
  value,
  active,
  onChange,
  children,
}: {
  label: string;
  testId: string;
  ariaLabel: string;
  value: string;
  active?: boolean;
  onChange: (value: string) => void;
  children: ReactNode;
}) {
  return (
    <label className={`cx-fpill${active === true ? " is-active" : ""}`}>
      <span className="cx-fpill__label">{label}</span>
      <select
        className="cx-fpill__select"
        data-testid={testId}
        aria-label={ariaLabel}
        value={value}
        onChange={(event) => {
          onChange(event.target.value);
        }}
      >
        {children}
      </select>
    </label>
  );
}

/**
 * The reading panel of the selected work item. It is the same master/detail
 * column the briefs view uses: the list stays on screen, the route never
 * changes on selection, and every write keeps its banner inside the panel.
 */
function ItemPanel({
  model,
  actions,
  item,
  briefSource,
  ownerBrief,
  onClose,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
  item: ApiItem;
  briefSource: { readonly id: string; readonly title: string } | undefined;
  ownerBrief: { readonly id: string; readonly title: string } | undefined;
  onClose: () => void;
}) {
  const projectId = model.projectId ?? "";
  const busy = model.busy !== null;
  const motion = useMotionEnabled();
  const titleId = `item-title-${item.id}`;
  const enter = rise(motion, 0);
  const completion = item.completion;
  // Records written before entity-version lack these keys entirely; treat them as null.
  const originBriefId = item.originBriefId ?? null;
  const branch = item.branch ?? null;

  const footer: ReactNode[] = [];
  if (
    (item.status === "todo" ||
      item.status === "in_progress" ||
      item.status === "done") &&
    item.blocked
  ) {
    footer.push(
      <Button
        key="unblock"
        label="解除阻塞"
        variant="secondary"
        size="sm"
        icon="block"
        testId={`item-block-${item.id}`}
        disabled={busy}
        onClick={() => {
          rememberDialogTrigger(`item-block-${item.id}`);
          actions.openDialog({ type: "item-block", itemId: item.id, blocked: false });
        }}
      />,
    );
  }
  if (item.status === "todo" && !item.blocked) {
    footer.push(
      <Button
        key="start"
        label="开始工作项"
        variant="primary"
        size="sm"
        icon="play"
        testId={`item-transition-${item.id}-in_progress`}
        disabled={busy}
        onClick={() => {
          void actions.transitionItem(item.id, "in_progress");
        }}
      />,
    );
  }
  if (item.status === "in_progress" && !item.blocked) {
    footer.push(
      <Button
        key="complete"
        label="完成工作项"
        variant="primary"
        size="sm"
        icon="check"
        testId={`item-complete-${item.id}`}
        disabled={busy}
        onClick={() => {
          rememberDialogTrigger(`item-complete-${item.id}`);
          actions.openDialog({ type: "item-complete", itemId: item.id });
        }}
      />,
    );
  }
  if (item.status === "done") {
    footer.push(
      <Button
        key="reopen"
        label="重新打开工作项"
        variant="secondary"
        size="sm"
        icon="refresh"
        testId={`item-transition-${item.id}-in_progress`}
        disabled={busy}
        onClick={() => {
          void actions.transitionItem(item.id, "in_progress");
        }}
      />,
    );
  }
  if (item.status === "cancelled") {
    footer.push(
      <Button
        key="restore"
        label="恢复工作项"
        variant="secondary"
        size="sm"
        icon="refresh"
        testId={`item-transition-${item.id}-todo`}
        disabled={busy}
        onClick={() => {
          void actions.transitionItem(item.id, "todo");
        }}
      />,
    );
  }
  if (
    (item.status === "todo" || item.status === "in_progress") &&
    !item.blocked
  ) {
    footer.push(
      <Button
        key="block"
        label="阻塞工作项"
        variant="secondary"
        size="sm"
        icon="block"
        testId={`item-block-${item.id}`}
        disabled={busy}
        onClick={() => {
          rememberDialogTrigger(`item-block-${item.id}`);
          actions.openDialog({ type: "item-block", itemId: item.id, blocked: true });
        }}
      />,
    );
  }
  if (item.status === "todo" || item.status === "in_progress") {
    footer.push(
      <Button
        key="cancel"
        label="取消工作项"
        variant="danger"
        size="sm"
        icon="cancel"
        testId={`item-transition-${item.id}-cancelled`}
        disabled={busy}
        onClick={() => {
          void actions.transitionItem(item.id, "cancelled");
        }}
      />,
    );
  }
  footer.push(
    <Button
      key="close"
      label="关闭"
      variant="ghost"
      size="sm"
      onClick={onClose}
    />,
  );

  return (
    <aside
      className={`cx-detail cx-detail--item${enter.className === undefined ? "" : ` ${enter.className}`}`}
      style={enter.style}
      data-testid="item-detail"
      data-status={item.status}
      data-blocked={item.blocked ? "true" : "false"}
      aria-labelledby={titleId}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
        }
      }}
    >
      <header className="cx-detail__head">
        <div className="cx-detail__head-main">
          <div className="cx-detail__flags">
            <StatusBadge status={item.status} />
            <PriorityBadge priority={item.priority} />
            <Badge
              label={kindLabel(item.kind)}
              tone={KIND_TONE[item.kind] ?? "mute"}
              dot={false}
            />
            {item.blocked ? <BlockedBadge reason={item.blockReason} /> : null}
            <IdTag id={item.id} />
          </div>
          <h2 className="cx-detail__title" id={titleId}>
            {item.title}
          </h2>
          <p className="cx-cell-sub">{item.objective ?? "尚未记录目标。"}</p>
          <p className="cx-cell-sub">
            {`创建于 ${formatDate(item.createdAt)} · 更新于 ${formatDate(item.updatedAt)}`}
          </p>
        </div>
        <Button
          label="关闭"
          variant="ghost"
          size="sm"
          testId="item-detail-close"
          onClick={onClose}
        />
      </header>

      <div className="cx-detail__body">
        {model.conflict === null ? null : (
          <ConflictBanner
            issue={model.conflict}
            disabled={busy}
            onRefreshKeepDraft={() => {
              void actions.refreshKeepDraft();
            }}
          />
        )}
        {model.issue === null ? null : (
          <IssueBanner
            issue={model.issue}
            retryAvailable={model.retryAvailable}
            onRetry={() => {
              void actions.retryMutation();
            }}
          />
        )}

        <LineageBar
          segments={buildLineage(model, { type: "item", id: item.id })}
          actions={actions}
        />

        <section aria-labelledby={`item-meta-${item.id}`}>
          <SectionTitle id={`item-meta-${item.id}`}>基本信息</SectionTitle>
          <dl className="cx-meta">
            <div className="cx-meta__item">
              <dt className="cx-meta__label">来源前置资产</dt>
              <dd className="cx-meta__value">
                {briefSource === undefined ? (
                  <Muted>无</Muted>
                ) : (
                  <EntityLink
                    projectId={projectId}
                    ref={{ type: "brief", id: briefSource.id }}
                    actions={actions}
                    className="cx-link"
                    testId={`item-detail-brief-${item.id}`}
                  >
                    {briefSource.title}
                  </EntityLink>
                )}
              </dd>
            </div>
            <div className="cx-meta__item">
              <dt className="cx-meta__label">所属需求</dt>
              <dd className="cx-meta__value" data-testid={`item-detail-owner-brief-${item.id}`}>
                {originBriefId === null ? (
                  <Muted>无归属</Muted>
                ) : ownerBrief === undefined ? (
                  <span className="cx-mono">{shortId(originBriefId)}</span>
                ) : (
                  <EntityLink
                    projectId={projectId}
                    ref={{ type: "brief", id: ownerBrief.id }}
                    actions={actions}
                    className="cx-link"
                  >
                    {ownerBrief.title}
                  </EntityLink>
                )}
              </dd>
            </div>
            <div className="cx-meta__item">
              <dt className="cx-meta__label">分支</dt>
              <dd className="cx-meta__value cx-mono" data-testid={`item-detail-branch-${item.id}`}>
                {branch === null ? <Muted>未指定</Muted> : branch}
              </dd>
            </div>
            <div className="cx-meta__item">
              <dt className="cx-meta__label">依赖</dt>
              <dd className="cx-meta__value cx-mono">
                {String(item.dependencies.length)}
              </dd>
            </div>
            <div className="cx-meta__item">
              <dt className="cx-meta__label">编号</dt>
              <dd className="cx-meta__value">
                <IdTag id={item.id} />
              </dd>
            </div>
          </dl>
        </section>

        {item.blocked ? (
          <section aria-labelledby={`item-blocked-${item.id}`}>
            <SectionTitle id={`item-blocked-${item.id}`}>阻塞</SectionTitle>
            <p className="cx-blocknote">
              {item.blockReason ?? "已阻塞，但尚未记录理由。"}
            </p>
          </section>
        ) : null}

        <section aria-labelledby={`item-acceptance-${item.id}`}>
          <SectionTitle id={`item-acceptance-${item.id}`}>
            {`验收标准 · ${item.acceptance.length}`}
          </SectionTitle>
          {item.acceptance.length === 0 ? (
            <Muted>尚未记录验收标准。</Muted>
          ) : (
            <ul className="cx-accept">
              {item.acceptance.map((criterion) => (
                <li key={criterion.id}>
                  <span className="cx-accept__mark" aria-hidden="true">
                    <Icon name="check" size={12} />
                  </span>
                  <span>{criterion.description}</span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section aria-labelledby={`item-deps-${item.id}`}>
          <SectionTitle id={`item-deps-${item.id}`}>
            {`依赖 · ${item.dependencies.length}`}
          </SectionTitle>
          {item.dependencies.length === 0 ? (
            <Muted>未声明依赖。</Muted>
          ) : (
            <div className="cx-list">
              {item.dependencies.map((dependencyId) => (
                <div className="cx-list__row" key={dependencyId}>
                  <span className="cx-list__main">
                    <EntityLink
                      projectId={projectId}
                      ref={{ type: "item", id: dependencyId }}
                      actions={actions}
                      className="cx-link"
                      testId={`item-detail-dependency-${item.id}-${dependencyId}`}
                    >
                      {dataOf(model.items).find((entry) => entry.id === dependencyId)?.title ??
                        shortId(dependencyId)}
                    </EntityLink>
                  </span>
                  <IdTag id={dependencyId} />
                </div>
              ))}
            </div>
          )}
        </section>

        <section aria-labelledby={`item-completion-${item.id}`}>
          <SectionTitle id={`item-completion-${item.id}`}>完成情况</SectionTitle>
          {completion === null ? (
            <Muted>尚未完成。</Muted>
          ) : (
            <div className="cx-completion">
              <div className="cx-detail__flags">
                <StatusBadge status={completion.resolution} />
                <span className="cx-cell-sub">
                  {`关闭于 ${formatDate(completion.closedAt)}`}
                </span>
              </div>
              <div>
                <p className="cx-sec__title">证据</p>
                {completion.evidenceRefs.length === 0 ? (
                  <Muted>没有证据引用。</Muted>
                ) : (
                  <ul className="cx-completion__evidence">
                    {completion.evidenceRefs.map((reference) => (
                      <li key={reference}>
                        <code className="cx-reftag cx-mono">{reference}</code>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              {completion.duplicateOf === null ? null : (
                <p className="cx-cell-sub">
                  {"重复于 "}
                  <EntityLink
                    projectId={projectId}
                    ref={{ type: "item", id: completion.duplicateOf }}
                    actions={actions}
                    className="cx-link"
                    testId={`item-detail-duplicate-${item.id}`}
                  >
                    {shortId(completion.duplicateOf)}
                  </EntityLink>
                </p>
              )}
            </div>
          )}
        </section>

        <EntityHistory
          model={model}
          actions={actions}
          entityType="item"
          entityId={item.id}
          testId={`item-history-${item.id}`}
        />
      </div>

      <footer className="cx-detail__foot">{footer}</footer>
    </aside>
  );
}


/**
 * Work items view (I031 + I032 + I034). Seven filter dimensions, sorting,
 * grouping, saved views, pagination, density and bulk selection — all pure view
 * state. Rows keep their identity: filtering only toggles `hidden`, and every
 * lineage target in a row is a real link. The backend Item has no tags field, so
 * the seventh dimension uses derived markers instead of invented data.
 *
 * Two modes render the same master/detail surface: the reading list (default,
 * the same one the briefs view uses) and the milestone-scoped dependency graph
 * (`ItemsGraph`), which opens the same reading panel on a double-click.
 */
export function ItemsView({
  model,
  actions,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
}) {
  const projectId = model.projectId ?? "";
  const stateKey = viewStateKey(projectId, "items");
  const [state, patch] = useViewState<ItemsFilterState>(stateKey, ITEMS_FILTER_DEFAULTS);
  useScrollMemory(stateKey);
  const motion = useMotionEnabled();

  /**
   * The deep link (`#/projects/:id/items/:itemId`) and the per-row title link
   * both name an item explicitly. It opens the panel; a plain row click never
   * touches the route.
   */
  const routeItemId = model.route.itemId;
  const detailRef = useRef(state.detailId);
  detailRef.current = state.detailId;
  useEffect(() => {
    if (routeItemId === null || routeItemId === detailRef.current) {
      return;
    }
    patch({ detailId: routeItemId });
  }, [routeItemId, patch]);

  const routeFilter = model.route.filter ?? null;
  const appliedRouteFilter = useRef<ItemsRouteFilter | null>(null);
  useEffect(() => {
    if (routeFilter === null) {
      appliedRouteFilter.current = null;
      return;
    }
    if (appliedRouteFilter.current === routeFilter) {
      return;
    }
    appliedRouteFilter.current = routeFilter;
    patch(ROUTE_FILTER_PATCHES[routeFilter]);
  }, [routeFilter, patch]);
  const [savedViews, setSavedViews] = useState<readonly SavedView[]>(() =>
    loadSavedViews(projectId),
  );
  const [savingName, setSavingName] = useState<string | null>(null);
  const [bulkArm, setBulkArm] = useState<"todo" | "in_progress" | "cancelled" | null>(null);
  // The bulk loop awaits writes, so the render-time `model` is stale inside it.
  // A ref keeps the conflict state current without touching the controller.
  const modelRef = useRef(model);
  modelRef.current = model;

  const items = dataOf(model.items);
  const milestones = dataOf(model.milestones);
  const briefs = dataOf(model.briefs);
  const releases = dataOf(model.releases);
  const byId = useMemo(() => new Map(items.map((item) => [item.id, item])), [items]);
  const milestoneNames = useMemo(
    () => new Map(milestones.map((milestone) => [milestone.id, milestone.name])),
    [milestones],
  );
  const briefByItem = useMemo(() => {
    const map = new Map<
      string,
      { readonly id: string; readonly title: string; readonly milestoneId: string | null }
    >();
    const byBriefId = new Map(briefs.map((brief) => [brief.id, brief]));
    for (const brief of briefs) {
      for (const itemId of brief.itemIds) {
        if (!map.has(itemId)) {
          map.set(itemId, {
            id: brief.id,
            title: brief.title,
            milestoneId: brief.milestoneId,
          });
        }
      }
    }
    for (const item of items) {
      const brief =
        item.originBriefId === null
          ? undefined
          : byBriefId.get(item.originBriefId);
      if (brief !== undefined) {
        map.set(item.id, {
          id: brief.id,
          title: brief.title,
          milestoneId: brief.milestoneId,
        });
      }
    }
    return map;
  }, [briefs, items]);
  const briefById = useMemo(
    () => new Map(briefs.map((brief) => [brief.id, { id: brief.id, title: brief.title }])),
    [briefs],
  );

  const needle = state.keyword.trim().toLowerCase();
  const isVisible = (item: ApiItem): boolean => {
    if (state.status !== "all" && item.status !== state.status) {
      return false;
    }
    if (state.kind !== "all" && item.kind !== state.kind) {
      return false;
    }
    if (state.priority !== "all" && item.priority !== state.priority) {
      return false;
    }
    if (state.brief !== "all") {
      const source = briefByItem.get(item.id);
      if (state.brief === "none" ? source !== undefined : source?.id !== state.brief) {
        return false;
      }
    }
    if (!matchesMarkers(item, state.markers, byId)) {
      return false;
    }
    if (needle === "") {
      return true;
    }
    return (
      item.title.toLowerCase().includes(needle) ||
      (item.objective ?? "").toLowerCase().includes(needle) ||
      item.id.toLowerCase().includes(needle)
    );
  };

  const sortedItems = useMemo(() => {
    const direction = state.dir === "asc" ? 1 : -1;
    const compare = (left: ApiItem, right: ApiItem): number => {
      switch (state.sort) {
        case "title":
          return left.title.localeCompare(right.title, "zh-CN") * direction;
        case "priority":
          return (
            ((PRIORITY_WEIGHT[left.priority] ?? 9) -
              (PRIORITY_WEIGHT[right.priority] ?? 9)) *
            direction
          );
        case "status":
          return (
            ((STATUS_WEIGHT[left.status] ?? 9) - (STATUS_WEIGHT[right.status] ?? 9)) *
            direction
          );
        case "updated":
          return left.updatedAt.localeCompare(right.updatedAt) * direction;
        default:
          return compareItemIds(left.id, right.id) * direction;
      }
    };
    return [...items].sort(compare);
  }, [items, state, byId, briefByItem, needle]);

  const visibleItems = useMemo(
    () => sortedItems.filter(isVisible),
    [sortedItems, state, byId, briefByItem, needle],
  );

  const groupOf = (item: ApiItem): string => {
    switch (state.group) {
      case "status":
        return statusLabel(item.status);
      case "priority":
        return priorityLabel(item.priority);
      case "kind":
        return kindLabel(item.kind);
      default:
        return "";
    }
  };

  const ordered: readonly (ApiItem | GroupRow)[] = useMemo(() => {
    if (state.group === "none") {
      return sortedItems;
    }
    const buckets = new Map<string, ApiItem[]>();
    for (const item of sortedItems) {
      const key = groupOf(item);
      const bucket = buckets.get(key);
      if (bucket === undefined) {
        buckets.set(key, [item]);
      } else {
        bucket.push(item);
      }
    }
    const rows: (ApiItem | GroupRow)[] = [];
    for (const [label, group] of buckets) {
      rows.push({
        groupLabel: label,
        count: group.filter(isVisible).length,
      });
      rows.push(...group);
    }
    return rows;
  }, [sortedItems, state, milestoneNames, byId, briefByItem, needle]);

  const pageCount = Math.max(1, Math.ceil(visibleItems.length / PAGE_SIZE));
  const safePage = Math.min(state.page, pageCount - 1);
  const pageStart = safePage * PAGE_SIZE;
  const pageIndex = useMemo(() => {
    const map = new Map<string, number>();
    visibleItems.forEach((item, index) => {
      map.set(item.id, index);
    });
    return map;
  }, [visibleItems]);
  const inPage = (item: ApiItem): boolean => {
    const index = pageIndex.get(item.id) ?? -1;
    return index >= pageStart && index < pageStart + PAGE_SIZE;
  };

  const activeChips: readonly { readonly key: string; readonly label: string }[] = [
    ...(state.keyword.trim() === ""
      ? []
      : [{ key: "keyword", label: `关键词：${state.keyword.trim()}` }]),
    ...(state.status === "all"
      ? []
      : [{ key: "status", label: `状态：${statusLabel(state.status)}` }]),
    ...(state.kind === "all" ? [] : [{ key: "kind", label: `类型：${kindLabel(state.kind)}` }]),
    ...(state.priority === "all"
      ? []
      : [{ key: "priority", label: `优先级：${priorityLabel(state.priority)}` }]),
    ...(state.brief === "all"
      ? []
      : [
          {
            key: "brief",
            label: `来源前置资产：${state.brief === "none" ? "无" : (briefs.find((brief) => brief.id === state.brief)?.title ?? shortId(state.brief))}`,
          },
        ]),
    ...state.markers.map((marker) => ({
      key: `marker:${marker}`,
      label: `标记：${MARKERS.find((entry) => entry.value === marker)?.label ?? marker}`,
    })),
  ];

  const removeChip = (key: string): void => {
    flushSync(() => {
      if (key.startsWith("marker:")) {
        const marker = key.slice(7) as Marker;
        patch({ markers: state.markers.filter((entry) => entry !== marker), page: 0 });
        return;
      }
      patch({ [key]: key === "keyword" ? "" : "all", page: 0 });
    });
  };

  const clearAll = (): void => {
    flushSync(() => {
      patch({
        ...ITEMS_FILTER_DEFAULTS,
        density: state.density,
        selected: state.selected,
        detailId: state.detailId,
        mode: state.mode,
        graphScope: state.graphScope,
      });
    });
  };

  const applyView = (next: Partial<ItemsFilterState>): void => {
    flushSync(() => {
      patch({
        ...ITEMS_FILTER_DEFAULTS,
        density: state.density,
        detailId: state.detailId,
        ...next,
        page: 0,
        selected: [],
        mode: state.mode,
        graphScope: state.graphScope,
      });
    });
  };

  const saveCurrent = (): void => {
    const name = (savingName ?? "").trim();
    if (name === "") {
      return;
    }
    const view: SavedView = {
      id: `sv_${Date.now().toString(36)}`,
      name,
      filters: {
        keyword: state.keyword,
        status: state.status,
        kind: state.kind,
        priority: state.priority,
        milestone: state.milestone,
        brief: state.brief,
        markers: state.markers,
        sort: state.sort,
        dir: state.dir,
        group: state.group,
      },
    };
    const next = [...savedViews, view].slice(-12);
    setSavedViews(next);
    persistSavedViews(projectId, next);
    setSavingName(null);
  };

  const dropView = (id: string): void => {
    const next = savedViews.filter((entry) => entry.id !== id);
    setSavedViews(next);
    persistSavedViews(projectId, next);
  };

  const toggleSelected = (id: string): void => {
    flushSync(() => {
      patch({
        selected: state.selected.includes(id)
          ? state.selected.filter((entry) => entry !== id)
          : [...state.selected, id],
      });
    });
  };

  const runBulk = async (to: "todo" | "in_progress" | "cancelled"): Promise<void> => {
    if (bulkArm !== to) {
      setBulkArm(to);
      return;
    }
    setBulkArm(null);
    const targets = state.selected.filter((id) => {
      const item = byId.get(id);
      return item !== undefined && item.status !== to;
    });
    for (const id of targets) {
      await actions.transitionItem(id, to);
      if (modelRef.current.conflict !== null) {
        // A 409 leaves the snapshot revision stale, so every remaining target
        // would be submitted against a revision the user never confirmed
        // (Console). Stop here and keep the selection, so the user can
        // refresh and re-run the rest deliberately.
        return;
      }
    }
    flushSync(() => {
      patch({ selected: [] });
    });
  };

  const openCreate = (): void => {
    rememberDialogTrigger("new-item");
    actions.openDialog({ type: "item-create" });
  };

  const selectItem = (id: string): void => {
    flushSync(() => {
      patch({ detailId: id });
    });
  };

  const closeDetail = (): void => {
    flushSync(() => {
      patch({ detailId: null });
    });
    // A deep link is the route, not view state: closing it returns the hash to
    // the plain list so a refresh cannot resurrect a panel the user closed.
    if (routeItemId !== null) {
      actions.navigate(sectionHash(projectId, "items"));
    }
  };

  const selectedItem = items.find((item) => item.id === state.detailId) ?? null;
  const doneCount = items.filter((item) => item.status === "done").length;
  const ribbonEntries = [
    { key: "todo", label: statusLabel("todo"), count: items.filter((item) => item.status === "todo").length },
    {
      key: "in_progress",
      label: statusLabel("in_progress"),
      count: items.filter((item) => item.status === "in_progress").length,
    },
    { key: "done", label: statusLabel("done"), count: doneCount },
    {
      key: "cancelled",
      label: statusLabel("cancelled"),
      count: items.filter((item) => item.status === "cancelled").length,
    },
  ];

  const kindCounts = new Map<string, number>();
  const priorityCounts = new Map<string, number>();
  const sourceCounts = new Map<string, number>();
  let noSourceCount = 0;
  for (const item of items) {
    kindCounts.set(item.kind, (kindCounts.get(item.kind) ?? 0) + 1);
    priorityCounts.set(item.priority, (priorityCounts.get(item.priority) ?? 0) + 1);
    const source = briefByItem.get(item.id);
    if (source === undefined) {
      noSourceCount += 1;
    } else {
      sourceCounts.set(source.id, (sourceCounts.get(source.id) ?? 0) + 1);
    }
  }

  const filterSpecs: FilterSpec[] = [
    {
      key: "status",
      label: "状态",
      testId: "item-filter-status",
      value: state.status,
      hidePill: true,
      choices: [
        { value: "all", label: "全部状态", pinned: true, count: items.length },
        ...ribbonEntries.map((entry) => ({
          value: entry.key,
          label: entry.label,
          count: entry.count,
        })),
      ],
      onChange: (next) => {
        flushSync(() => {
          patch({ status: next, page: 0 });
        });
      },
    },
    {
      key: "kind",
      label: "类型",
      testId: "item-filter-kind",
      value: state.kind,
      choices: [
        { value: "all", label: "全部类型", pinned: true, count: items.length },
        ...KIND_OPTIONS.filter((value) => value !== "all").map((value) => ({
          value,
          label: kindLabel(value),
          count: kindCounts.get(value) ?? 0,
        })),
      ],
      onChange: (next) => {
        flushSync(() => {
          patch({ kind: next, page: 0 });
        });
      },
    },
    {
      key: "priority",
      label: "优先级",
      testId: "item-filter-priority",
      value: state.priority,
      choices: [
        { value: "all", label: "全部优先级", pinned: true, count: items.length },
        ...PRIORITY_OPTIONS.filter((value) => value !== "all").map((value) => ({
          value,
          label: priorityLabel(value),
          count: priorityCounts.get(value) ?? 0,
        })),
      ],
      onChange: (next) => {
        flushSync(() => {
          patch({ priority: next, page: 0 });
        });
      },
    },
    {
      key: "brief",
      label: "来源",
      testId: "item-filter-brief",
      value: state.brief,
      choices: [
        { value: "all", label: "全部来源", pinned: true, count: items.length },
        { value: "none", label: "无来源", pinned: true, count: noSourceCount },
        ...briefs.map((brief) => ({
          value: brief.id,
          label: brief.title,
          count: sourceCounts.get(brief.id) ?? 0,
          latest: Number.isNaN(Date.parse(brief.createdAt))
            ? 0
            : Date.parse(brief.createdAt),
        })),
      ],
      onChange: (next) => {
        flushSync(() => {
          patch({ brief: next, page: 0 });
        });
      },
    },
  ];

  const liveText =
    state.mode === "graph"
      ? "依赖图只按里程碑范围取项"
      : activeChips.length === 0
        ? `已显示全部 ${items.length} 个工作项`
        : `已显示 ${visibleItems.length} / 共 ${items.length} 个工作项`;

  const graphMode = state.mode === "graph" && items.length > 0;

  /**
   * The graph reads one milestone. An explicit choice in the graph wins; until
   * there is one it follows a real milestone filter, and otherwise defaults to
   * the first open milestone so the graph never opens on an empty scope.
   */
  const graphScope = useMemo(() => {
    const known = new Set(milestones.map((milestone) => milestone.id));
    if (
      state.graphScope !== "" &&
      (state.graphScope === GRAPH_SCOPE_NONE || known.has(state.graphScope))
    ) {
      return state.graphScope;
    }
    if (
      state.milestone !== "all" &&
      state.milestone !== "none" &&
      known.has(state.milestone)
    ) {
      return state.milestone;
    }
    const open = milestones.find((milestone) => milestone.status === "open");
    return open?.id ?? milestones[0]?.id ?? GRAPH_SCOPE_NONE;
  }, [milestones, state.graphScope, state.milestone]);

  return (
    <PageTemplate
      section="items"
      eyebrow="交付"
      title="工作项"
      description="进度的基本单位。先收窄，再操作；列表里的里程碑、来源前置资产与依赖都能点进去。"
      actions={
        <>
          <p className="cx-chain" aria-label="交付链路数量">
            <span>
              前置资产 <CountUp value={briefs.length} motion={motion} />
            </span>
            <Icon name="arrowRight" size={12} />
            <span>
              工作项 <CountUp value={items.length} motion={motion} />
            </span>
            <Icon name="arrowRight" size={12} />
            <span>
              里程碑 <CountUp value={milestones.length} motion={motion} />
            </span>
            <Icon name="arrowRight" size={12} />
            <span>
              发布 <CountUp value={releases.length} motion={motion} />
            </span>
          </p>
          <Button
            label="新建工作项"
            variant="primary"
            icon="plus"
            testId="new-item"
            onClick={openCreate}
          />
        </>
      }
      toolbar={
        items.length === 0 ? null : (
          <div className="cx-items-toolbar">
            <StatusRibbon
              label="工作项状态分布"
              entries={ribbonEntries}
              total={items.length}
              active={state.status}
              meta={`已完成 ${String(doneCount)} / ${String(items.length)} · ${String(
                percentOf(doneCount, items.length),
              )}%`}
              motion={motion}
              onSelect={(key) => {
                flushSync(() => {
                  patch({ status: key, page: 0 });
                });
              }}
            />
            <div className="cx-deck">
              <div className="cx-deck__bar">
                <div className="cx-deck__views">
                  <span className="cx-deck__caption">视图</span>
                  <Segmented
                    options={MODE_OPTIONS}
                    value={state.mode}
                    testIdPrefix="item-mode"
                    ariaLabel="工作项视图模式"
                    onChange={(value) => {
                      flushSync(() => {
                        patch({ mode: value as ItemsMode });
                      });
                    }}
                  />
                </div>
                {state.mode === "graph" ? null : (
                  <label className="cx-deck__search">
                    <Icon name="search" size={14} className="cx-deck__searchicon" />
                    <input
                      className="cx-input cx-deck__searchinput"
                      type="search"
                      placeholder="搜索标题、目标或编号"
                      value={state.keyword}
                      data-testid="item-keyword"
                      aria-label="搜索工作项"
                      onChange={(event) => {
                        const next = event.target.value;
                        flushSync(() => {
                          patch({ keyword: next, page: 0 });
                        });
                      }}
                    />
                  </label>
                )}
                <span className="cx-toolbar__meta" role="status" aria-live="polite">
                  {liveText}
                </span>
                {state.mode === "table" ? (
                  <div className="cx-deck__density">
                    <span className="cx-deck__caption">密度</span>
                    <Segmented
                      options={[
                        { value: "standard", label: "标准" },
                        { value: "compact", label: "紧凑" },
                      ]}
                      value={state.density}
                      testIdPrefix="item-density"
                      ariaLabel="列表密度"
                      onChange={(value) => {
                        flushSync(() => {
                          patch({ density: value as ItemsFilterState["density"] });
                        });
                      }}
                    />
                  </div>
                ) : null}
              </div>
              {/* The remaining rows narrow the list and the board alike; only the
                  graph has its own scope. */}
              {state.mode === "graph" ? null : (
                <>
              <div className="cx-deck__refine">
                <span className="cx-deck__caption">
                  <Icon name="filter" size={13} />
                  筛选
                </span>
                <FilterDeck specs={filterSpecs} testId="item-filters" />
                <span className="cx-flagset" role="group" aria-label="标记筛选">
                  <span className="cx-deck__caption cx-flagset__label">标记</span>
                  {MARKERS.map((marker) => {
                    const on = state.markers.includes(marker.value);
                    return (
                      <button
                        key={marker.value}
                        type="button"
                        className={`cx-flag cx-flag--${marker.value}${on ? " is-on" : ""}`}
                        data-testid={`item-marker-${marker.value}`}
                        aria-pressed={on}
                        onClick={() => {
                          flushSync(() => {
                            patch({
                              markers: on
                                ? state.markers.filter((entry) => entry !== marker.value)
                                : [...state.markers, marker.value],
                              page: 0,
                            });
                          });
                        }}
                      >
                        <span className="cx-flag__dot" aria-hidden="true" />
                        {marker.label}
                      </button>
                    );
                  })}
                </span>
              </div>
              <div className="cx-deck__refine cx-deck__refine--tail">
                <span className="cx-deck__caption">排序</span>
                <FieldSelect
                  label="按"
                  testId="item-sort"
                  ariaLabel="排序字段"
                  value={state.sort}
                  onChange={(next) => {
                    flushSync(() => {
                      patch({ sort: next as ItemsFilterState["sort"] });
                    });
                  }}
                >
                  <option value="id">编号</option>
                  <option value="title">标题</option>
                  <option value="priority">优先级</option>
                  <option value="status">状态</option>
                  <option value="updated">更新时间</option>
                </FieldSelect>
                <Button
                  label={state.dir === "asc" ? "升序" : "降序"}
                  size="sm"
                  variant="ghost"
                  testId="item-dir"
                  onClick={() => {
                    flushSync(() => {
                      patch({ dir: state.dir === "asc" ? "desc" : "asc" });
                    });
                  }}
                />
                <FieldSelect
                  label="分组"
                  testId="item-group"
                  ariaLabel="分组字段"
                  value={state.group}
                  active={state.group !== "none"}
                  onChange={(next) => {
                    flushSync(() => {
                      patch({ group: next as ItemsFilterState["group"] });
                    });
                  }}
                >
                  <option value="none">不分组</option>
                  <option value="status">状态</option>
                  <option value="priority">优先级</option>
                  <option value="kind">类型</option>
                </FieldSelect>
                <span className="cx-deck__divider" aria-hidden="true" />
                <span className="cx-deck__library">
                  <span className="cx-deck__caption">视图库</span>
                  <select
                    className="cx-select cx-deck__viewselect"
                    value=""
                    data-testid="item-saved-views"
                    aria-label="已保存视图"
                    onChange={(event) => {
                      const id = event.target.value;
                      if (id === "") {
                        return;
                      }
                      const preset = PRESET_VIEWS.find((entry) => entry.id === id);
                      if (preset !== undefined) {
                        applyView(preset.filters);
                        return;
                      }
                      const saved = savedViews.find((entry) => entry.id === id);
                      if (saved !== undefined) {
                        applyView(saved.filters);
                      }
                    }}
                  >
                    <option value="">选择已保存或预设…</option>
                    {PRESET_VIEWS.map((view) => (
                      <option key={view.id} value={view.id}>
                        {`预设 · ${view.name}`}
                      </option>
                    ))}
                    {savedViews.map((view) => (
                      <option key={view.id} value={view.id}>
                        {`我的 · ${view.name}`}
                      </option>
                    ))}
                  </select>
                  {savingName === null ? (
                    <Button
                      label="保存当前视图"
                      size="sm"
                      variant="ghost"
                      testId="item-save-view"
                      onClick={() => {
                        setSavingName("");
                      }}
                    />
                  ) : null}
                </span>
              </div>
              {savingName === null ? null : (
                <div className="cx-deck__save">
                  <span className="cx-deck__caption">保存视图</span>
                  <input
                    className="cx-input"
                    placeholder="视图名称"
                    value={savingName}
                    data-testid="item-save-name"
                    aria-label="视图名称"
                    onChange={(event) => {
                      setSavingName(event.target.value);
                    }}
                  />
                  <Button
                    label="保存"
                    size="sm"
                    testId="item-save-confirm"
                    onClick={saveCurrent}
                  />
                  <Button
                    label="取消"
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setSavingName(null);
                    }}
                  />
                </div>
              )}
              {savedViews.length === 0 ? null : (
                <div className="cx-deck__mine">
                  <span className="cx-deck__caption">我的视图</span>
                  {savedViews.map((view) => (
                    <Button
                      key={view.id}
                      label={`删除 ${view.name}`}
                      size="sm"
                      variant="ghost"
                      testId={`item-drop-view-${view.id}`}
                      onClick={() => {
                        dropView(view.id);
                      }}
                    />
                  ))}
                </div>
              )}
              {activeChips.length === 0 ? null : (
                <div className="cx-deck__chips" data-testid="item-chips">
                  {activeChips.map((chip) => (
                    <button
                      key={chip.key}
                      type="button"
                      className="cx-chip"
                      data-testid={`item-chip-${chip.key}`}
                      onClick={() => {
                        removeChip(chip.key);
                      }}
                    >
                      {`${chip.label} ×`}
                    </button>
                  ))}
                  <Button
                    label="清空筛选"
                    size="sm"
                    variant="ghost"
                    testId="item-clear"
                    onClick={clearAll}
                  />
                </div>
              )}
              {state.selected.length === 0 ? null : (
                <div className="cx-deck__bulk" data-testid="item-bulk-bar">
                  <Muted>{`已选 ${state.selected.length} 项`}</Muted>
                  <Button
                    label={
                      bulkArm === "in_progress"
                        ? `确认推进 ${state.selected.length} 项？`
                        : "批量设为进行中"
                    }
                    size="sm"
                    testId="item-bulk-progress"
                    disabled={model.busy !== null || model.conflict !== null}
                    onClick={() => {
                      void runBulk("in_progress");
                    }}
                  />
                  <Button
                    label={
                      bulkArm === "todo" ? `确认退回 ${state.selected.length} 项？` : "批量设为待办"
                    }
                    size="sm"
                    variant="ghost"
                    testId="item-bulk-todo"
                    disabled={model.busy !== null || model.conflict !== null}
                    onClick={() => {
                      void runBulk("todo");
                    }}
                  />
                  <Button
                    label={
                      bulkArm === "cancelled"
                        ? `确认取消 ${state.selected.length} 项？`
                        : "批量取消"
                    }
                    size="sm"
                    variant="ghost"
                    testId="item-bulk-cancel"
                    disabled={model.busy !== null || model.conflict !== null}
                    onClick={() => {
                      void runBulk("cancelled");
                    }}
                  />
                  <Button
                    label="清除选择"
                    size="sm"
                    variant="ghost"
                    testId="item-bulk-clear"
                    onClick={() => {
                      flushSync(() => {
                        patch({ selected: [] });
                      });
                      setBulkArm(null);
                    }}
                  />
                </div>
              )}
                </>
              )}
            </div>
          </div>
        )
      }
    >
      {items.length === 0 ? (
        <Empty
          title="暂无工作项"
          body="工作项是能推动里程碑的最小单位。可以从前置资产创建工作项，也可以直接新建。"
          action={
            <Button label="创建第一个工作项" icon="plus" onClick={openCreate} />
          }
        />
      ) : (
        <div
          className={`cx-md cx-md--items${graphMode ? " cx-md--graph" : ""}${
            graphMode && selectedItem === null ? " is-solo" : ""
          }`}
        >
          <div className="cx-md__master">
            {graphMode ? (
              <ItemsGraph
                projectId={projectId}
                items={items}
                milestones={milestones}
                briefs={briefs}
                scope={graphScope}
                activeId={state.detailId}
                actions={actions}
                onScopeChange={(next) => {
                  flushSync(() => {
                    patch({ graphScope: next });
                  });
                }}
                onOpenDetail={selectItem}
              />
            ) : (
              <div
                className={`cx-md__list cx-md__list--items${state.density === "compact" ? " is-compact" : ""}`}
                aria-label="工作项"
              >
                <div className="cx-md__checkrow">
                  <input
                    type="checkbox"
                    className="cx-md__check"
                    aria-label="选择全部可见工作项"
                    data-testid="item-select-page"
                    checked={
                      visibleItems.length > 0 &&
                      visibleItems.every((item) => state.selected.includes(item.id))
                    }
                    onChange={() => {
                      flushSync(() => {
                        const all = visibleItems.every((item) =>
                          state.selected.includes(item.id),
                        );
                        patch({
                          selected: all
                            ? state.selected.filter(
                                (id) => !visibleItems.some((item) => item.id === id),
                              )
                            : [
                                ...new Set([
                                  ...state.selected,
                                  ...visibleItems.map((item) => item.id),
                                ]),
                              ],
                        });
                      });
                    }}
                  />
                  <span className="cx-md__checklabel">全选当前筛选</span>
                  <span className="cx-md__checkmeta">{`共 ${visibleItems.length} 项`}</span>
                </div>
                {ordered.map((entry, index) => {
                  if ("groupLabel" in entry) {
                    return (
                      <div key={`group-${entry.groupLabel}`} className="cx-md__group">
                        {`${entry.groupLabel} · ${entry.count} 项`}
                      </div>
                    );
                  }
                  const item = entry;
                  const href = itemHash(projectId, item.id);
                  const briefSource = briefByItem.get(item.id);
                  const active = state.detailId === item.id;
                  const enter = rise(motion, Math.min(index, 12));
                  return (
                    <div
                      key={item.id}
                      className={[
                        "cx-md__row",
                        "cx-md__row--item",
                        active ? "is-selected" : null,
                        item.blocked ? "is-blocked" : null,
                        enter.className ?? null,
                      ]
                        .filter((value): value is string => value !== null)
                        .join(" ")}
                      style={enter.style}
                      data-testid={`item-row-${item.id}`}
                      data-item-id={item.id}
                      data-status={item.status}
                      aria-current={active ? "true" : undefined}
                      hidden={!isVisible(item) || !inPage(item)}
                      onClick={(event) => {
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
                        selectItem(item.id);
                      }}
                    >
                      <input
                        type="checkbox"
                        className="cx-md__check"
                        aria-label={attrText(`选择 ${item.title}`)}
                        data-testid={`item-select-${item.id}`}
                        checked={state.selected.includes(item.id)}
                        onChange={() => {
                          toggleSelected(item.id);
                        }}
                      />
                      <span
                        className={`cx-md__dot cx-rowdot--${item.status}`}
                        aria-hidden="true"
                      />
                      <span className="cx-md__main">
                        <span className="cx-md__title">
                          <IdTag id={item.id} />
                          <NavLink
                            href={href}
                            actions={actions}
                            className="cx-md__name"
                            testId={`item-link-${item.id}`}
                          >
                            {item.title}
                          </NavLink>
                          {item.blocked ? <BlockedBadge /> : null}
                        </span>
                        <span className="cx-md__meta cx-md__meta--item">
                          <span className="cx-md__status-inline">
                            <StatusBadge status={item.status} />
                          </span>
                          <Badge
                            label={kindLabel(item.kind)}
                            tone={KIND_TONE[item.kind] ?? "mute"}
                            dot={false}
                          />
                          <PriorityBadge priority={item.priority} />
                          {briefSource === undefined ? null : (
                            <>
                              <span className="cx-md__sep" aria-hidden="true">
                                ·
                              </span>
                              <EntityLink
                                projectId={projectId}
                                ref={{ type: "brief", id: briefSource.id }}
                                actions={actions}
                                className="cx-link"
                                testId={`item-brief-link-${item.id}`}
                                title={`来源前置资产：${briefSource.title}`}
                                ariaLabel={`来源前置资产：${briefSource.title}`}
                              >
                                {`来源 ${shortId(briefSource.id)}`}
                              </EntityLink>
                            </>
                          )}
                          {item.dependencies.length === 0 ? null : (
                            <>
                              <span className="cx-md__sep" aria-hidden="true">
                                ·
                              </span>
                              <span className="cx-md__deps cx-mono">
                                {"依赖 "}
                                {item.dependencies.map((dependencyId, index) => (
                                  <span key={dependencyId}>
                                    {index === 0 ? null : "、"}
                                    <NavLink
                                      href={itemHash(projectId, dependencyId)}
                                      actions={actions}
                                      className="cx-link"
                                      testId={`item-dependency-link-${item.id}-${dependencyId}`}
                                    >
                                      {shortId(dependencyId)}
                                    </NavLink>
                                  </span>
                                ))}
                              </span>
                            </>
                          )}
                        </span>
                      </span>
                      <StatusBadge status={item.status} />
                      <Icon name="chevron" size={14} className="cx-md__chevron" />
                    </div>
                  );
                })}
              </div>
            )}

            {graphMode || visibleItems.length !== 0 ? null : (
              <Empty
                title="没有符合筛选的工作项"
                body="放宽关键词或任一维度，或清空筛选重来。"
              />
            )}

            {visibleItems.length <= PAGE_SIZE || graphMode ? null : (
              <div className="cx-pager">
                <Button
                  label="上一页"
                  size="sm"
                  variant="ghost"
                  testId="item-prev"
                  disabled={safePage === 0}
                  onClick={() => {
                    flushSync(() => {
                      patch({ page: Math.max(0, safePage - 1) });
                    });
                  }}
                />
                <Button
                  label="下一页"
                  size="sm"
                  variant="ghost"
                  testId="item-next"
                  disabled={safePage >= pageCount - 1}
                  onClick={() => {
                    flushSync(() => {
                      patch({ page: Math.min(pageCount - 1, safePage + 1) });
                    });
                  }}
                />
                <span className="cx-pager__meta">
                  {`第 ${safePage + 1} / ${pageCount} 页 · 共 ${visibleItems.length} 条`}
                </span>
              </div>
            )}
          </div>

          {selectedItem === null ? (
            graphMode ? null : (
              <div className="cx-md__aside">
                {visibleItems.length === 0 ? (
                  <Empty
                    title="没有符合筛选的工作项"
                    body="放宽关键词或任一维度再试。"
                    icon="items"
                  />
                ) : (
                  <Empty
                    title="选择一个工作项"
                    body="点击左侧一行，这里会显示它的验收标准、依赖与完成情况。"
                    icon="items"
                  />
                )}
              </div>
            )
          ) : (
            <ItemPanel
              key={selectedItem.id}
              model={model}
              actions={actions}
              item={selectedItem}
              briefSource={briefByItem.get(selectedItem.id)}
              ownerBrief={
                selectedItem.originBriefId == null
                  ? undefined
                  : briefById.get(selectedItem.originBriefId)
              }
              onClose={closeDetail}
            />
          )}
        </div>
      )}
    </PageTemplate>
  );
}