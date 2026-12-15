import { flushSync } from "react-dom";
import type { ConsoleActions, ConsoleModel } from "../../contracts.js";
import type { ApiItem, ApiMilestone } from "@pm-platform/sdk";
import { dataOf, type MilestoneProgress } from "../../views/shared.js";
import { rememberDialogTrigger } from "../../ui/drawer.js";
import { formatDate } from "../../ui/format.js";
import { kindLabel, statusLabel, statusTone } from "../../ui/labels.js";
import { EntityLink, sectionHash } from "./links.js";
import { LineageBar } from "./LineageBar.js";
import { buildLineage } from "./lineage.js";
import { AnimatedStat, rise } from "./motion-ui.js";
import { useMotionEnabled } from "./motion.js";
import { PageTemplate } from "./PageTemplate.js";
import { useEntityFocus } from "./focus.js";
import { useScrollMemory, useViewState, viewStateKey } from "./view-state.js";
import { releaseItemPartition } from "./release-partition.js";
import {
  Badge,
  BlockedBadge,
  Button,
  Card,
  Dot,
  Empty,
  IdTag,
  Kv,
  Muted,
  PriorityBadge,
  Progress,
  StatusBadge,
  badgeTone,
} from "./widgets.js";

type MilestoneFilter =
  | "all"
  | "complete"
  | "incomplete"
  | "published"
  | "unpublished"
  | "prepared";

const FILTER_OPTIONS: readonly {
  readonly value: MilestoneFilter;
  readonly label: string;
  readonly tone: "mute" | "ok" | "warn" | "accent";
}[] = [
  { value: "all", label: "全部", tone: "mute" },
  { value: "complete", label: "已完成", tone: "ok" },
  { value: "incomplete", label: "未完成", tone: "warn" },
  { value: "published", label: "已发布", tone: "ok" },
  { value: "unpublished", label: "未发布", tone: "mute" },
  { value: "prepared", label: "准备发布", tone: "accent" },
];

interface MilestonesViewState {
  readonly selectedId: string | null;
  readonly keyword: string;
  readonly filter: MilestoneFilter;
  readonly expandedGroups: Readonly<Record<string, boolean>>;
}

const MILESTONES_VIEW_DEFAULTS: MilestonesViewState = {
  selectedId: null,
  keyword: "",
  filter: "all",
  expandedGroups: {},
};

function dotColor(status: ApiItem["status"]): string {
  if (status === "done") {
    return "var(--cx-ok)";
  }
  if (status === "in_progress") {
    return "var(--cx-accent)";
  }
  if (status === "cancelled") {
    return "var(--cx-danger)";
  }
  return "var(--cx-warn)";
}

/** The index reads newest first; the fallback keeps equal timestamps stable. */
function sortMilestonesNewestFirst(
  milestones: readonly ApiMilestone[],
): ApiMilestone[] {
  return [...milestones].sort((left, right) =>
    right.createdAt.localeCompare(left.createdAt),
  );
}

function isComplete(progress: MilestoneProgress): boolean {
  return progress.total > 0 && progress.done === progress.total;
}

function matchesFilter(
  milestone: ApiMilestone,
  filter: MilestoneFilter,
  progress: MilestoneProgress,
  preparedMilestoneIds: ReadonlySet<string>,
): boolean {
  switch (filter) {
    case "all":
      return true;
    case "complete":
      return isComplete(progress);
    case "incomplete":
      return !isComplete(progress);
    case "published":
      return milestone.status === "released";
    case "unpublished":
      return milestone.status !== "released";
    case "prepared":
      return preparedMilestoneIds.has(milestone.id);
  }
}

/**
 * Milestone workbench (I031 AC01).
 *
 * The left index only selects; the right workbench carries the lineage strip,
 * the items grouped by status and the source-brief / release slices on the same
 * page. The index is a single scrolling column ordered newest first, narrowed
 * by either progress (已完成 / 未完成) or release state (已发布 / 未发布 /
 * 准备发布). Selection, filters and the expanded groups are session view state,
 * so jumping to a brief or a release and coming back lands on the same
 * milestone with the same narrowing (AC03).
 */
export function MilestonesView({
  model,
  actions,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
}) {
  const projectId = model.projectId ?? "";
  const milestones = dataOf(model.milestones);
  const items = dataOf(model.items);
  const briefs = dataOf(model.briefs);
  const releases = dataOf(model.releases);
  const motion = useMotionEnabled();
  const [state, patch] = useViewState<MilestonesViewState>(
    viewStateKey(projectId, "milestones"),
    MILESTONES_VIEW_DEFAULTS,
  );
  useScrollMemory(viewStateKey(projectId, "milestones"));
  const { selectedId, keyword, filter, expandedGroups } = state;

  const ordered = sortMilestonesNewestFirst(milestones);
  const preparedMilestoneIds = new Set(
    releases
      .filter((release) => release.status === "prepared")
      .map((release) => release.milestoneId),
  );
  const briefIdsByMilestone = new Map<string, Set<string>>();
  for (const brief of briefs) {
    if (brief.milestoneId === null) {
      continue;
    }
    const ids = briefIdsByMilestone.get(brief.milestoneId);
    if (ids === undefined) {
      briefIdsByMilestone.set(brief.milestoneId, new Set([brief.id]));
    } else {
      ids.add(brief.id);
    }
  }
  const progressFor = (milestoneId: string): MilestoneProgress => {
    const ids = briefIdsByMilestone.get(milestoneId) ?? new Set<string>();
    const scoped = items.filter(
      (item) =>
        item.originBriefId !== null && ids.has(item.originBriefId),
    );
    const done = scoped.filter((item) => item.status === "done").length;
    const active = scoped.filter(
      (item) => item.status === "todo" || item.status === "in_progress",
    ).length;
    return {
      total: scoped.length,
      done,
      active,
      percent:
        scoped.length === 0
          ? 0
          : Math.round((done / scoped.length) * 100),
    };
  };
  const progressById = new Map(
    ordered.map((milestone) => [
      milestone.id,
      progressFor(milestone.id),
    ]),
  );
  const progressOf = (milestone: ApiMilestone): MilestoneProgress =>
    progressById.get(milestone.id) ?? progressFor(milestone.id);

  const needle = keyword.trim().toLowerCase();
  const visible = ordered.filter((milestone) => {
    if (!matchesFilter(milestone, filter, progressOf(milestone), preparedMilestoneIds)) {
      return false;
    }
    return needle === "" || milestone.name.toLowerCase().includes(needle);
  });

  // A jump must land on a milestone the index can actually show; filters are
  // only relaxed when they would hide the requested milestone.
  useEntityFocus("milestone", (id) => {
    const hidden = !visible.some((milestone) => milestone.id === id);
    patch(
      hidden
        ? { selectedId: id, keyword: "", filter: "all" }
        : { selectedId: id },
    );
  });

  const selected =
    visible.find((milestone) => milestone.id === selectedId) ??
    visible[0] ??
    null;

  const openMilestones = milestones.filter(
    (milestone) => milestone.status === "open",
  );
  const releasedMilestones = milestones.filter(
    (milestone) => milestone.status === "released",
  );
  const preparedMilestones = milestones.filter((milestone) =>
    preparedMilestoneIds.has(milestone.id),
  );
  const openBriefIds = new Set(
    [...openMilestones].flatMap((milestone) => [
      ...(briefIdsByMilestone.get(milestone.id) ?? []),
    ]),
  );
  const activeOpenItems = items.filter(
    (item) =>
      item.originBriefId !== null &&
      openBriefIds.has(item.originBriefId) &&
      (item.status === "todo" || item.status === "in_progress"),
  ).length;
  let totalDone = 0;
  let totalItems = 0;
  for (const milestone of milestones) {
    const progress = progressOf(milestone);
    totalDone += progress.done;
    totalItems += progress.total;
  }
  const averagePercent =
    totalItems === 0 ? 0 : Math.round((totalDone / totalItems) * 100);

  const filterCount = (option: MilestoneFilter): number =>
    milestones.filter((milestone) =>
      matchesFilter(milestone, option, progressOf(milestone), preparedMilestoneIds),
    ).length;

  const openCreate = (): void => {
    rememberDialogTrigger("new-milestone");
    actions.openDialog({ type: "milestone-create" });
  };

  const openCancel = (milestone: ApiMilestone): void => {
    rememberDialogTrigger("milestone-cancel");
    actions.openDialog({ type: "milestone-cancel", milestoneId: milestone.id });
  };

  const sourceBriefs =
    selected === null
      ? []
      : briefs.filter((brief) => brief.milestoneId === selected.id);
  const selectedBriefIds = new Set(sourceBriefs.map((brief) => brief.id));
  const scoped =
    selected === null
      ? []
      : items.filter(
          (item) =>
            item.originBriefId !== null &&
            selectedBriefIds.has(item.originBriefId),
        );
  const metrics = selected === null ? null : progressOf(selected);
  // A discarded slice is history, not the milestone's current slice.
  const slice =
    selected === null
      ? null
      : (releases.find(
          (release) =>
            release.milestoneId === selected.id &&
            release.status !== "discarded",
        ) ?? null);
  const slicePartition =
    slice === null ? null : releaseItemPartition(slice, items);
  const leftEnter = rise(motion, 4);

  return (
    <PageTemplate
      section="milestones"
      eyebrow="交付"
      title="里程碑"
      description="左侧是一条可筛选、可滚动的路线；右侧是工作台：下辖工作项、来源前置资产与发布切片同页可读。"
      actions={
        <Button
          label="规划里程碑"
          variant="primary"
          icon="plus"
          testId="new-milestone"
          onClick={openCreate}
        />
      }
      toolbar={
        milestones.length === 0 ? null : (
          <div className="cx-stats cx-stats--pulse" data-testid="milestone-pulse">
            <AnimatedStat
              label="开放中"
              value={openMilestones.length}
              hint={`${activeOpenItems} 个工作项待推进`}
              tone="accent"
              index={0}
              motion={motion}
              testId="milestone-stat-open"
            />
            <AnimatedStat
              label="已发布"
              value={releasedMilestones.length}
              hint="已冻结，保留在发布历史中"
              tone="ok"
              index={1}
              motion={motion}
              testId="milestone-stat-released"
            />
            <AnimatedStat
              label="准备发布"
              value={preparedMilestones.length}
              hint="切片等待拥有者确认"
              tone="warn"
              index={2}
              motion={motion}
              testId="milestone-stat-prepared"
            />
            <AnimatedStat
              label="平均完成度"
              value={averagePercent}
              suffix="%"
              hint={`${totalDone} / ${totalItems} 个工作项已完成`}
              tone="info"
              index={3}
              motion={motion}
              testId="milestone-stat-progress"
            />
          </div>
        )
      }
    >
      {milestones.length === 0 ? (
        <Empty
          title="路线为空"
          body="里程碑为工作划定地平线。规划一个，再挂上工作项，看进度逐步累积。"
          icon="milestone"
          action={<Button label="规划第一个里程碑" icon="plus" onClick={openCreate} />}
        />
      ) : (
        <div className="cx-grid cx-grid--master">
          <div
            className={`cx-milestone-index${leftEnter.className === undefined ? "" : ` ${leftEnter.className}`}`}
            style={leftEnter.style}
          >
            <Card title="路线索引" sub={`${visible.length} / ${milestones.length}`}>
              <div className="cx-index-tools">
                <input
                  className="cx-input"
                  type="search"
                  placeholder="搜索里程碑名称"
                  value={keyword}
                  data-testid="milestone-keyword"
                  aria-label="搜索里程碑"
                  onChange={(event) => {
                    const next = event.target.value;
                    flushSync(() => {
                      patch({ keyword: next });
                    });
                  }}
                />
                <div
                  className="cx-fchips"
                  role="group"
                  aria-label="按进度与发布状态筛选里程碑"
                >
                  {FILTER_OPTIONS.map((option) => {
                    const active = filter === option.value;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        className={`cx-fchip cx-fchip--${option.tone}${active ? " is-active" : ""}`}
                        data-testid={`milestone-filter-${option.value}`}
                        aria-pressed={active}
                        onClick={() => {
                          flushSync(() => {
                            patch({ filter: option.value });
                          });
                        }}
                      >
                        <span className="cx-fchip__dot" aria-hidden="true" />
                        {option.label}
                        <span className="cx-mono">{filterCount(option.value)}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
              {visible.length === 0 ? (
                <Empty
                  title="没有符合筛选的里程碑"
                  body="放宽关键词或筛选再试。"
                  icon="milestone"
                  action={
                    <Button
                      size="sm"
                      label="清除筛选"
                      onClick={() => {
                        flushSync(() => {
                          patch({ keyword: "", filter: "all" });
                        });
                      }}
                    />
                  }
                />
              ) : (
                <div className="cx-index-scroll">
                  <div className="cx-list cx-list--flush">
                    {visible.map((milestone) => {
                      const progress = progressOf(milestone);
                      const active = selected !== null && milestone.id === selected.id;
                      const prepared = preparedMilestoneIds.has(milestone.id);
                      return (
                        <button
                          type="button"
                          key={milestone.id}
                          className={`cx-list__row is-clickable cx-milestone-row${active ? " is-active" : ""}`}
                          data-status={milestone.status}
                          data-testid={`milestone-row-${milestone.id}`}
                          aria-pressed={active}
                          onClick={() => {
                            flushSync(() => {
                              patch({ selectedId: milestone.id });
                            });
                          }}
                        >
                          <span className="cx-list__main">
                            <span className="cx-milestone-row__head">
                              <span className="cx-list__title">{milestone.name}</span>
                              {prepared ? (
                                <Badge
                                  label="准备发布"
                                  tone="warn"
                                  dot={false}
                                  className="cx-milestone-row__flag"
                                />
                              ) : null}
                            </span>
                            <span className="cx-cell-sub">
                              {`${statusLabel(milestone.status)} · ${progress.done}/${progress.total} · ${formatDate(milestone.targetDate, "未设目标")}`}
                            </span>
                            <span className="cx-list__progress">
                              <Progress
                                value={progress.done}
                                total={progress.total}
                                label={`${milestone.name} 工作项已完成`}
                                testId={`milestone-progress-${milestone.id}`}
                                className={motion ? "cx-grow-x" : undefined}
                              />
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </Card>
          </div>

          {selected === null ? (
            <Empty title="未选择里程碑" body="从左侧索引挑选一个目的地。" icon="milestone" />
          ) : (
            <div
              key={selected.id}
              className={`cx-stack cx-milestone-workbench${motion ? " cx-rise" : ""}`}
            >
              <LineageBar
                segments={buildLineage(model, { type: "milestone", id: selected.id })}
                actions={actions}
              />

              <div className="cx-milestone-hero" data-status={selected.status}>
                <Card
                  title={selected.name}
                  sub={`目标日期 ${formatDate(selected.targetDate, "未设置")}`}
                  actions={
                    <>
                      <Button
                        size="sm"
                        label="新建工作项"
                        onClick={() => {
                          rememberDialogTrigger("new-item");
                          actions.openDialog({ type: "item-create" });
                        }}
                      />
                      {selected.status === "open" && slice === null ? (
                        <Button
                          size="sm"
                          variant="primary"
                          label="准备发布"
                          onClick={() => {
                            rememberDialogTrigger("prepare-release");
                            actions.openDialog({
                              type: "release-prepare",
                              milestoneId: selected.id,
                            });
                          }}
                        />
                      ) : null}
                      {selected.status === "open" ? (
                        <Button
                          size="sm"
                          variant="danger"
                          label="取消里程碑"
                          testId="milestone-cancel"
                          onClick={() => {
                            openCancel(selected);
                          }}
                        />
                      ) : null}
                    </>
                  }
                >
                  <div className="cx-inline">
                    <StatusBadge status={selected.status} />
                    <IdTag id={selected.id} />
                    {preparedMilestoneIds.has(selected.id) ? (
                      <Badge label="准备发布" tone="warn" dot={false} />
                    ) : null}
                  </div>
                  <p className="cx-block-gap">
                    {selected.objective ?? "此里程碑尚未记录目标。"}
                  </p>
                  {metrics === null ? null : (
                    <>
                      <div className="cx-progress-head">
                        <span>{`已完成 ${metrics.done} / ${metrics.total} 个工作项`}</span>
                        <span className="cx-mono">{`${metrics.percent}%`}</span>
                      </div>
                      <Progress
                        value={metrics.done}
                        total={metrics.total}
                        label={`${selected.name} 工作项已完成`}
                        className={motion ? "cx-grow-x" : undefined}
                      />
                    </>
                  )}
                  {selected.status === "released" ? (
                    <p className="cx-block-gap">
                      <Muted>已发布的里程碑已冻结。其分区保留在发布历史中。</Muted>
                    </p>
                  ) : null}
                  {selected.status === "cancelled" ? (
                    <p className="cx-block-gap">
                      <Muted>已取消的里程碑不再属于路线；工作项与历史仍会保留。</Muted>
                    </p>
                  ) : null}
                </Card>
              </div>

              {sourceBriefs.length === 0 ? (
                <Card title="需求" sub="0 条" testId="milestone-brief-list">
                  <Empty
                    title="这个里程碑还没有需求"
                    body="先在需求页把需求归入该里程碑，工作项会随需求出现在这里。"
                    icon="brief"
                  />
                </Card>
              ) : (
                sourceBriefs.map((brief) => {
                  const briefItems = scoped.filter(
                    (item) => item.originBriefId === brief.id,
                  );
                  const done = briefItems.filter(
                    (item) => item.status === "done",
                  ).length;
                  // 需求默认收起：卡片只给标题、完成度与展开入口，工作项要显式
                  // 展开才出现。里程碑下面常常压着需求、每个需求又压着一长串
                  // 工作项，全部铺开会让这一页失去可读的层级（I122）。
                  const expanded = expandedGroups[brief.id] === true;
                  return (
                    <Card
                      key={brief.id}
                      title={brief.title}
                      sub={`${String(done)}/${String(briefItems.length)} 个工作项完成`}
                      testId={`milestone-brief-${brief.id}`}
                      actions={
                        <>
                          <Badge
                            label={statusLabel(brief.status)}
                            tone={badgeTone(statusTone(brief.status))}
                          />
                          {briefItems.length > 0 ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              icon="chevron"
                              label={
                                expanded
                                  ? "收起工作项"
                                  : `展开 ${String(briefItems.length)} 个工作项`
                              }
                              testId={`milestone-brief-toggle-${brief.id}`}
                              ariaExpanded={expanded}
                              onClick={() => {
                                flushSync(() => {
                                  patch({
                                    expandedGroups: {
                                      ...expandedGroups,
                                      [brief.id]: !expanded,
                                    },
                                  });
                                });
                              }}
                            />
                          ) : null}
                          <Button
                            size="sm"
                            variant="ghost"
                            label="查看需求 →"
                            onClick={() => {
                              actions.navigate(
                                sectionHash(projectId, "briefs"),
                              );
                            }}
                          />
                        </>
                      }
                    >
                      {briefItems.length === 0 ? (
                        <Muted>该需求还没有工作项。</Muted>
                      ) : expanded ? (
                        <div
                          className="cx-list"
                          data-testid={`milestone-brief-items-${brief.id}`}
                        >
                          {briefItems.map((item) => (
                            <EntityLink
                              key={item.id}
                              projectId={projectId}
                              ref={{ type: "item", id: item.id }}
                              actions={actions}
                              className="cx-list__row is-clickable"
                              testId={`milestone-brief-item-${item.id}`}
                            >
                              <Dot color={dotColor(item.status)} />
                              <span className="cx-list__main">
                                <span className="cx-list__title">
                                  {item.title}
                                </span>
                                <span className="cx-cell-sub">
                                  <IdTag id={item.id} /> ·{" "}
                                  {kindLabel(item.kind)}
                                  {item.dependencies.length > 0
                                    ? ` · 依赖 ${String(item.dependencies.length)}`
                                    : ""}
                                </span>
                              </span>
                              {item.blocked ? (
                                <BlockedBadge reason={item.blockReason} />
                              ) : null}
                              <PriorityBadge priority={item.priority} />
                            </EntityLink>
                          ))}
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="cx-collapsed-hint"
                          data-testid={`milestone-brief-expand-${brief.id}`}
                          aria-expanded={false}
                          onClick={() => {
                            flushSync(() => {
                              patch({
                                expandedGroups: {
                                  ...expandedGroups,
                                  [brief.id]: true,
                                },
                              });
                            });
                          }}
                        >
                          {`${String(done)} / ${String(briefItems.length)} 已完成，点击展开工作项`}
                        </button>
                      )}
                    </Card>
                  );
                })
              )}

              <div className="cx-grid cx-grid--half">
                <Card
                  title="来源前置资产"
                  sub={`${sourceBriefs.length} 条`}
                  testId="milestone-slice-briefs"
                >
                  {sourceBriefs.length === 0 ? (
                    <Empty
                      title="没有前置资产指向这个里程碑"
                      body="把讨论中的想法归入里程碑，它会出现在这里。"
                      icon="brief"
                    />
                  ) : (
                    <div className="cx-list">
                      {sourceBriefs.slice(0, 5).map((brief) => (
                        <EntityLink
                          key={brief.id}
                          projectId={projectId}
                          ref={{ type: "brief", id: brief.id }}
                          actions={actions}
                          className="cx-list__row is-clickable"
                          testId={`milestone-brief-link-${brief.id}`}
                        >
                          <span className="cx-list__main">
                            <span className="cx-list__title">{brief.title}</span>
                            <span className="cx-cell-sub">
                              {`${brief.expectations.length} 条预期 · ${brief.itemIds.length} 个工作项`}
                            </span>
                          </span>
                          <Badge
                            label={statusLabel(brief.status)}
                            tone={badgeTone(statusTone(brief.status))}
                          />
                        </EntityLink>
                      ))}
                    </div>
                  )}
                </Card>
                <Card
                  title="发布切片"
                  sub={slice === null ? "尚未准备" : slice.version}
                  testId="milestone-slice-release"
                >
                  {slice === null ? (
                    <Empty
                      title="还没有发布切片"
                      body="准备好后，从这里进入发布向导。"
                      icon="releases"
                      action={
                        selected.status === "open" ? (
                          <Button
                            size="sm"
                            label="准备发布"
                            onClick={() => {
                              rememberDialogTrigger("prepare-release");
                              actions.openDialog({
                                type: "release-prepare",
                                milestoneId: selected.id,
                              });
                            }}
                          />
                        ) : undefined
                      }
                    />
                  ) : (
                    <>
                      <Kv
                        rows={[
                          [
                            "版本",
                            <EntityLink
                              key="version"
                              projectId={projectId}
                              ref={{ type: "release", id: slice.id }}
                              actions={actions}
                              className="cx-link cx-mono"
                              testId={`milestone-release-link-${slice.id}`}
                            >
                              {slice.version}
                            </EntityLink>,
                          ],
                          ["标签", <span key="tag" className="cx-mono">{slice.tag}</span>],
                          ["状态", <StatusBadge key="status" status={slice.status} />],
                          [
                            "收录",
                            `${String(slicePartition?.includedItemIds.length ?? 0)} 个工作项`,
                          ],
                          [
                            "排除",
                            `${String(slicePartition?.excludedItems.length ?? 0)} 个工作项（均已记录理由）`,
                          ],
                        ]}
                      />
                    </>
                  )}
                </Card>
              </div>
            </div>
          )}
        </div>
      )}
    </PageTemplate>
  );
}
