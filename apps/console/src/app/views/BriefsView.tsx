import { flushSync } from "react-dom";
import type { ConsoleActions, ConsoleModel } from "../../contracts.js";
import type { ApiBrief, ApiBriefCreator, ApiItem } from "@pm-platform/sdk";
import { dataOf, findMilestone } from "../../views/shared.js";
import { rememberDialogTrigger } from "../../ui/drawer.js";
import { expectationKindLabel, statusLabel } from "../../ui/labels.js";
import { formatDate, percentOf, shortId } from "../../ui/format.js";
import { Icon } from "../../ui/react/Icon.js";
import { EntityLink } from "./links.js";
import { BriefTimeline } from "./BriefTimeline.js";
import { EntityHistory } from "./EntityHistory.js";
import { LineageBar } from "./LineageBar.js";
import { buildLineage } from "./lineage.js";
import { CountUp, rise } from "./motion-ui.js";
import { useMotionEnabled } from "./motion.js";
import { StatusRibbon } from "./StatusRibbon.js";
import { PageTemplate } from "./PageTemplate.js";
import { useEntityFocus } from "./focus.js";
import { useScrollMemory, useViewState, viewStateKey } from "./view-state.js";
import {
  Badge,
  Button,
  ConflictBanner,
  Empty,
  IdTag,
  IssueBanner,
  Muted,
  SectionTitle,
  StatusBadge,
} from "./widgets.js";
import { FilterDeck, type FilterSpec } from "./filter-deck.js";

type BriefTransitionTarget = Parameters<ConsoleActions["transitionBrief"]>[1];

const BRIEF_TRANSITIONS: Readonly<
  Record<string, readonly BriefTransitionTarget[]>
> = {
  captured: ["discussing", "shaped", "parked", "rejected"],
  discussing: ["captured", "shaped", "parked", "rejected"],
  shaped: ["discussing", "adopted", "parked", "rejected"],
  parked: ["discussing", "rejected"],
  // B072: 采纳与拒绝是评审结论，不是墓碑。历史保留每一次移动，因此两者都能
  // 被修正后重开；只有已发布里程碑才冻结内容与归属。
  adopted: ["discussing", "shaped", "parked"],
  rejected: ["discussing"],
};

const BRIEF_STATUS_OPTIONS: readonly string[] = [
  "captured",
  "discussing",
  "shaped",
  "adopted",
  "parked",
  "rejected",
];

/**
 * Newest brief first. The server returns briefs by entity ID, which is not a
 * reading order; record time and ID only break ties so the list stays stable.
 * This is a view rule, never persisted and never part of the URL.
 */
function sortBriefsNewestFirst(briefs: readonly ApiBrief[]): ApiBrief[] {
  return [...briefs].sort((left, right) => {
    const byCreated = right.createdAt.localeCompare(left.createdAt);
    if (byCreated !== 0) {
      return byCreated;
    }
    const byUpdated = right.updatedAt.localeCompare(left.updatedAt);
    return byUpdated !== 0 ? byUpdated : right.id.localeCompare(left.id);
  });
}

/** Expectation kinds are small colour codes, not a second status system. */
const EXPECTATION_TONE: Readonly<Record<string, "ok" | "accent" | "mute">> = {
  outcome: "ok",
  constraint: "accent",
  non_goal: "mute",
};

type BriefProgress = "none" | "open" | "done";

const LEGACY_CREATOR = "legacy";

function creatorLabel(creator: ApiBriefCreator | null | undefined): string {
  if (creator === null || creator === undefined) {
    return "历史导入";
  }
  const name = creator.displayName ?? creator.actorId;
  if (creator.actorKind !== "agent") {
    return name;
  }
  const owner = creator.ownerDisplayName ?? creator.ownerActorId;
  return owner === null || owner === undefined ? name : `${owner} · ${name}`;
}

function briefProgress(
  briefId: string,
  itemsByBrief: ReadonlyMap<string, readonly ApiItem[]>,
): BriefProgress {
  const list = itemsByBrief.get(briefId) ?? [];
  if (list.length === 0) {
    return "none";
  }
  return list.every((item) => item.status === "done") ? "done" : "open";
}

interface BriefsViewState {
  readonly selectedId: string | null;
  readonly keyword: string;
  readonly status: string;
  readonly milestone: string;
  readonly progress: string;
  readonly creator: string;
}

const BRIEFS_VIEW_DEFAULTS: BriefsViewState = {
  selectedId: null,
  keyword: "",
  status: "all",
  milestone: "all",
  progress: "all",
  creator: "all",
};

/**
 * The reading panel of the selected asset. It is a column of the page, not an
 * overlay: the list stays readable and the keyboard never leaves the surface.
 */
function BriefPanel({
  model,
  brief,
  actions,
  motion,
  onClose,
}: {
  model: Readonly<ConsoleModel>;
  brief: ApiBrief;
  actions: ConsoleActions;
  motion: boolean;
  onClose: () => void;
}) {
  const projectId = model.projectId ?? "";
  const busy = model.busy !== null;

  const transitions = BRIEF_TRANSITIONS[brief.status] ?? [];
  const linkedItems = dataOf(model.items).filter(
    (item) => item.originBriefId === brief.id,
  );
  const milestone = findMilestone(model, brief.milestoneId);

  return (
    <aside
      className={`cx-detail cx-detail--brief${motion ? " cx-rise" : ""}`}
      data-status={brief.status}
      aria-labelledby={`brief-title-${brief.id}`}
      data-testid="brief-detail"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
        }
      }}
    >
      <header className="cx-detail__head">
        <div className="cx-detail__head-main">
          <div className="cx-inline">
            <StatusBadge status={brief.status} />
            <IdTag id={brief.id} />
          </div>
          <h2 className="cx-detail__title" id={`brief-title-${brief.id}`}>
            {brief.title}
          </h2>
          <p className="cx-cell-sub">
            {`记录于 ${formatDate(brief.createdAt)} · 更新于 ${formatDate(brief.updatedAt)}`}
          </p>
        </div>
        <Button
          label="关闭"
          variant="ghost"
          size="sm"
          testId="brief-close"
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
          segments={buildLineage(model, { type: "brief", id: brief.id })}
          actions={actions}
        />

        <BriefTimeline model={model} actions={actions} brief={brief} />

        <section aria-labelledby={`brief-summary-${brief.id}`}>
          <SectionTitle id={`brief-summary-${brief.id}`}>摘要</SectionTitle>
          {brief.summary === null ? (
            <Muted>尚未撰写摘要。</Muted>
          ) : (
            <p className="cx-detail__text">{brief.summary}</p>
          )}
        </section>

        <section aria-labelledby={`brief-expectations-${brief.id}`}>
          <SectionTitle id={`brief-expectations-${brief.id}`}>
            {`前置预期 · ${brief.expectations.length}`}
          </SectionTitle>
          {brief.expectations.length === 0 ? (
            <Muted>尚未记录预期。目前由原话承载意图。</Muted>
          ) : (
            <div className="cx-expect">
              {brief.expectations.map((expectation) => (
                <div className="cx-expect__row" key={expectation.id}>
                  <span className="cx-expect__id cx-mono">
                    {expectation.id.slice(0, 6).toUpperCase()}
                  </span>
                  <Badge
                    label={expectationKindLabel(expectation.kind)}
                    tone={EXPECTATION_TONE[expectation.kind] ?? "mute"}
                    dot={false}
                  />
                  <span className="cx-expect__text">{expectation.description}</span>
                </div>
              ))}
            </div>
          )}
        </section>

        <section aria-labelledby={`brief-links-${brief.id}`}>
          <SectionTitle id={`brief-links-${brief.id}`}>关联</SectionTitle>
          {linkedItems.length === 0 &&
          brief.decisionIds.length === 0 &&
          milestone === null ? (
            <Muted>尚未建立关联。采纳至少需要一个工作项或决策关联。</Muted>
          ) : (
            <div className="cx-list">
              {linkedItems.map((item) => (
                <div className="cx-list__row" key={item.id}>
                  <span className="cx-list__main">
                    <EntityLink
                      projectId={projectId}
                      ref={{ type: "item", id: item.id }}
                      actions={actions}
                      className="cx-link"
                      testId={`brief-item-link-${item.id}`}
                    >
                      {item.title}
                    </EntityLink>
                  </span>
                  <IdTag id={item.id} />
                </div>
              ))}
              {brief.decisionIds.map((decisionId) => (
                <div className="cx-list__row" key={decisionId}>
                  <span className="cx-list__main">
                    <Muted>决策</Muted>
                  </span>
                  <IdTag id={decisionId} />
                </div>
              ))}
              {milestone === null ? null : (
                <div className="cx-list__row">
                  <span className="cx-list__main">
                    <EntityLink
                      projectId={projectId}
                      ref={{ type: "milestone", id: milestone.id }}
                      actions={actions}
                      className="cx-link"
                      testId={`brief-milestone-link-${brief.id}`}
                    >
                      {milestone.name}
                    </EntityLink>
                  </span>
                  <IdTag id={milestone.id} />
                </div>
              )}
            </div>
          )}
        </section>

        <EntityHistory
          model={model}
          actions={actions}
          entityType="brief"
          entityId={brief.id}
          heading="操作历史"
          testId={`brief-history-${brief.id}`}
        />
      </div>

      <footer className="cx-detail__foot">
        {transitions.length === 0 ? (
          <Muted>没有其他可用的状态流转；历史仍可阅读。</Muted>
        ) : (
          transitions.map((to) => (
            <Button
              key={to}
              label={statusLabel(to)}
              variant={
                to === "adopted" ? "primary" : to === "rejected" ? "danger" : "secondary"
              }
              size="sm"
              testId={`brief-transition-${brief.id}-${to}`}
              disabled={busy}
              onClick={() => {
                void actions.transitionBrief(brief.id, to);
              }}
            />
          ))
        )}
      </footer>
    </aside>
  );
}

/**
 * 前置资产 view: a reading list on the left, the selected asset on the right.
 *
 * Selection, keyword and status filter are session view state, so switching
 * assets or jumping along the lineage and coming back keeps them (AC03). A jump
 * that targets an asset opens exactly that asset here (AC02). Writes stay on the
 * controller's commands; a 409 or a 403 is shown in place inside the panel
 * (AC04).
 */
export function BriefsView({
  model,
  actions,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
}) {
  const projectId = model.projectId ?? "";
  const briefs = sortBriefsNewestFirst(dataOf(model.briefs));
  const briefRecords = model.briefs.records;
  const items = dataOf(model.items);
  const milestones = dataOf(model.milestones);
  const releases = dataOf(model.releases);
  const [state, patch] = useViewState<BriefsViewState>(
    viewStateKey(projectId, "briefs"),
    BRIEFS_VIEW_DEFAULTS,
  );
  useScrollMemory(viewStateKey(projectId, "briefs"));
  const motion = useMotionEnabled();
  const { selectedId, keyword, status, milestone, progress, creator } = state;

  useEntityFocus("brief", (id) => {
    patch({ ...BRIEFS_VIEW_DEFAULTS, selectedId: id });
  });

  const selected = briefs.find((brief) => brief.id === selectedId) ?? null;
  const creatorsById = new Map<string, ApiBriefCreator | null>(
    briefRecords.map((record) => [record.entityId, record.createdBy ?? null]),
  );
  const itemsByBrief = new Map<string, ApiItem[]>();
  for (const item of items) {
    if (item.originBriefId === null) {
      continue;
    }
    const linked = itemsByBrief.get(item.originBriefId);
    if (linked === undefined) {
      itemsByBrief.set(item.originBriefId, [item]);
    } else {
      linked.push(item);
    }
  }
  const creatorStats = new Map<
    string,
    { creator: ApiBriefCreator; count: number; latest: number }
  >();
  let legacyCreatorCount = 0;
  let legacyCreatorLatest = 0;
  for (const record of briefRecords) {
    const at = Date.parse(record.createdAt);
    const latest = Number.isNaN(at) ? 0 : at;
    const recordCreator = record.createdBy;
    if (recordCreator === null || recordCreator === undefined) {
      legacyCreatorCount += 1;
      legacyCreatorLatest = Math.max(legacyCreatorLatest, latest);
      continue;
    }
    const entry = creatorStats.get(recordCreator.actorId);
    if (entry === undefined) {
      creatorStats.set(recordCreator.actorId, {
        creator: recordCreator,
        count: 1,
        latest,
      });
    } else {
      entry.count += 1;
      entry.latest = Math.max(entry.latest, latest);
    }
  }

  const needle = keyword.trim().toLowerCase();
  const visible = briefs.filter((brief) => {
    if (status !== "all" && brief.status !== status) {
      return false;
    }
    if (milestone !== "all") {
      if (milestone === "none") {
        if (brief.milestoneId !== null) {
          return false;
        }
      } else if (brief.milestoneId !== milestone) {
        return false;
      }
    }
    if (
      progress !== "all" &&
      briefProgress(brief.id, itemsByBrief) !== progress
    ) {
      return false;
    }
    if (creator !== "all") {
      const briefCreator = creatorsById.get(brief.id) ?? null;
      if (creator === LEGACY_CREATOR) {
        if (briefCreator !== null) {
          return false;
        }
      } else if (briefCreator === null || briefCreator.actorId !== creator) {
        return false;
      }
    }
    if (needle === "") {
      return true;
    }
    const haystack = `${brief.title}\n${brief.statement}\n${brief.summary ?? ""}`;
    return haystack.toLowerCase().includes(needle);
  });
  const milestoneNames = new Map(
    milestones.map((milestone) => [milestone.id, milestone.name]),
  );
  const adoptedCount = briefs.filter((brief) => brief.status === "adopted").length;
  const ribbonEntries = BRIEF_STATUS_OPTIONS.map((value) => ({
    key: value,
    label: statusLabel(value),
    count: briefs.filter((brief) => brief.status === value).length,
  }));

  const milestoneStats = new Map<string, { count: number; latest: number }>();
  for (const brief of briefs) {
    const key = brief.milestoneId ?? "";
    const at = Date.parse(brief.createdAt);
    const entry = milestoneStats.get(key);
    if (entry === undefined) {
      milestoneStats.set(key, {
        count: 1,
        latest: Number.isNaN(at) ? 0 : at,
      });
    } else {
      entry.count += 1;
    }
  }
  const progressCount: Record<BriefProgress, number> = {
    none: 0,
    open: 0,
    done: 0,
  };
  for (const brief of briefs) {
    progressCount[briefProgress(brief.id, itemsByBrief)] += 1;
  }

  const orderedCreators = [...creatorStats.entries()].sort((left, right) => {
    const leftAgent = left[1].creator.actorKind === "agent" ? 1 : 0;
    const rightAgent = right[1].creator.actorKind === "agent" ? 1 : 0;
    return (
      leftAgent - rightAgent ||
      creatorLabel(left[1].creator).localeCompare(
        creatorLabel(right[1].creator),
        "zh-Hans-CN",
      )
    );
  });

  const filterSpecs: FilterSpec[] = [
    {
      key: "status",
      label: "状态",
      testId: "brief-status",
      value: status,
      hidePill: true,
      choices: [
        {
          value: "all",
          label: "全部状态",
          pinned: true,
          count: briefs.length,
        },
        ...ribbonEntries.map((entry) => ({
          value: entry.key,
          label: entry.label,
          count: entry.count,
        })),
      ],
      onChange: (next) => {
        flushSync(() => {
          patch({ status: next });
        });
      },
    },
    {
      key: "milestone",
      label: "里程碑",
      testId: "brief-milestone",
      value: milestone,
      choices: [
        {
          value: "all",
          label: "全部里程碑",
          pinned: true,
          count: briefs.length,
        },
        {
          value: "none",
          label: "未归入里程碑",
          pinned: true,
          count: milestoneStats.get("")?.count ?? 0,
          latest: milestoneStats.get("")?.latest ?? 0,
        },
        ...milestones.map((entry) => ({
          value: entry.id,
          label: entry.name,
          count: milestoneStats.get(entry.id)?.count ?? 0,
          latest: milestoneStats.get(entry.id)?.latest ?? 0,
        })),
      ],
      onChange: (next) => {
        flushSync(() => {
          patch({ milestone: next });
        });
      },
    },
    {
      key: "progress",
      label: "进度",
      testId: "brief-progress",
      value: progress,
      choices: [
        {
          value: "all",
          label: "全部进度",
          pinned: true,
          count: briefs.length,
        },
        { value: "none", label: "无工作项", count: progressCount.none },
        { value: "open", label: "有未完成工作项", count: progressCount.open },
        { value: "done", label: "全部完成", count: progressCount.done },
      ],
      onChange: (next) => {
        flushSync(() => {
          patch({ progress: next });
        });
      },
    },
    {
      key: "creator",
      label: "创建人",
      testId: "brief-creator",
      value: creator,
      choices: [
        {
          value: "all",
          label: "全部创建归属人",
          pinned: true,
          count: briefs.length,
        },
        ...orderedCreators.map(([actorId, entry]) => ({
          value: actorId,
          label: creatorLabel(entry.creator),
          group: entry.creator.actorKind === "agent" ? "Agent" : "人员",
          count: entry.count,
          latest: entry.latest,
        })),
        ...(legacyCreatorCount === 0
          ? []
          : [
              {
                value: LEGACY_CREATOR,
                label: "历史导入",
                group: "历史导入",
                count: legacyCreatorCount,
                latest: legacyCreatorLatest,
              },
            ]),
      ],
      onChange: (next) => {
        flushSync(() => {
          patch({ creator: next });
        });
      },
    },
  ];

  const openCreate = (): void => {
    rememberDialogTrigger("new-brief");
    actions.openDialog({ type: "brief-create" });
  };

  const select = (id: string): void => {
    flushSync(() => {
      patch({ selectedId: id });
    });
  };

  return (
    <PageTemplate
      section="briefs"
      eyebrow="推进"
      title="前置资产"
      description="用户想法、前置预期与讨论沉淀于此，并与工作项、决策、里程碑和版本联动。"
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
            label="新建前置资产"
            variant="primary"
            icon="plus"
            testId="new-brief"
            onClick={openCreate}
          />
        </>
      }
      toolbar={
        briefs.length === 0 ? null : (
          <div className="cx-stack">
            <StatusRibbon
              label="前置资产状态分布"
              entries={ribbonEntries}
              total={briefs.length}
              active={status}
              meta={`已采纳 ${String(adoptedCount)} / ${String(briefs.length)} · ${String(
                percentOf(adoptedCount, briefs.length),
              )}%`}
              motion={motion}
              onSelect={(key) => {
                flushSync(() => {
                  patch({ status: key });
                });
              }}
            />
            <div className="cx-filters">
              <span className="cx-filters__label">筛选</span>
              <input
                className="cx-input cx-input--wide"
                type="search"
                placeholder="搜索标题、原话或摘要"
                value={keyword}
                data-testid="brief-keyword"
                aria-label="搜索前置资产"
                onChange={(event) => {
                  const next = event.target.value;
                  flushSync(() => {
                    patch({ keyword: next });
                  });
                }}
              />
              <FilterDeck specs={filterSpecs} testId="brief-filters" />
              <span className="cx-toolbar__meta" role="status" aria-live="polite">
                {`显示 ${visible.length} / ${briefs.length}`}
              </span>
            </div>
          </div>
        )
      }
    >
      {briefs.length === 0 ? (
        <Empty
          title="暂无前置资产"
          body="从文字开始。前置资产是变成计划之前的原话。"
          icon="brief"
          action={<Button label="记录第一条前置资产" icon="plus" onClick={openCreate} />}
        />
      ) : (
        <div className="cx-md">
          <div
            className="cx-md__list cx-md__list--briefs"
            role="listbox"
            aria-label="前置资产"
          >
            {briefs.map((brief, index) => {
              const active = selected !== null && brief.id === selected.id;
              const milestoneName =
                brief.milestoneId === null
                  ? null
                  : (milestoneNames.get(brief.milestoneId) ?? shortId(brief.milestoneId));
              const hidden = !visible.includes(brief);
              const enter = rise(motion, Math.min(index, 12));
              return (
                <button
                  key={brief.id}
                  type="button"
                  role="option"
                  className={`cx-md__row${active ? " is-selected" : ""}${
                    enter.className === undefined ? "" : ` ${enter.className}`
                  }`}
                  style={enter.style}
                  data-testid={`brief-row-${brief.id}`}
                  data-brief-id={brief.id}
                  aria-selected={active}
                  hidden={hidden}
                  onClick={() => {
                    select(brief.id);
                  }}
                >
                  <span
                    className={`cx-md__dot cx-md__dot--${brief.status}`}
                    aria-hidden="true"
                  />
                  <span className="cx-md__main">
                    <span className="cx-md__title">
                      <IdTag id={brief.id} />
                      <span className="cx-md__name">{brief.title}</span>
                    </span>
                    <span className="cx-md__meta">
                      {`预期 ${brief.expectations.length} · 工作项 ${brief.itemIds.length} · 决策 ${brief.decisionIds.length} · ${
                        milestoneName ?? "未归入里程碑"
                      } · 创建人 ${creatorLabel(creatorsById.get(brief.id))} · ${formatDate(brief.updatedAt)}`}
                    </span>
                  </span>
                  <StatusBadge status={brief.status} />
                  <Icon name="chevron" size={14} className="cx-md__chevron" />
                </button>
              );
            })}
          </div>

          {selected === null ? (
            <div className="cx-md__aside">
              {visible.length === 0 ? (
                <Empty
                  title="没有符合筛选的前置资产"
                  body="放宽关键词或状态再试。"
                  icon="brief"
                />
              ) : (
                <Empty
                  title="选择一条前置资产"
                  body="左侧点开一条，这里会显示它的原话、预期与关联。"
                  icon="brief"
                />
              )}
            </div>
          ) : (
            <BriefPanel
              key={selected.id}
              model={model}
              brief={selected}
              actions={actions}
              motion={motion}
              onClose={() => {
                flushSync(() => {
                  patch({ selectedId: null });
                });
              }}
            />
          )}
        </div>
      )}
    </PageTemplate>
  );
}
