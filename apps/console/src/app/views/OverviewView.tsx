import { useState } from "react";
import type { ConsoleActions, ConsoleModel, ItemsRouteFilter } from "../../contracts.js";
import type {
  ApiAuditEventRecord,
  ApiBrief,
  ApiItem,
  ApiMilestone,
} from "@pm-platform/sdk";
import {
  dataOf,
  itemsForMilestone,
  milestoneIdForItem,
  pickCurrentMilestone,
  sortMilestones,
} from "../../views/shared.js";
import { rememberDialogTrigger } from "../../ui/drawer.js";
import {
  actionLabel,
  actorKindLabel,
  entityTypeLabel,
  statusLabel,
} from "../../ui/labels.js";
import { formatDate, formatDateTime, percentOf, shortId } from "../../ui/format.js";
import { Icon } from "../../ui/react/Icon.js";
import type { IconName } from "../../ui/icons.js";
import { EntityLink, NavLink, itemHash, itemsFilterHash, sectionHash } from "./links.js";
import { PageTemplate } from "./PageTemplate.js";
import { CountUp, rise } from "./motion-ui.js";
import { useMotionEnabled } from "./motion.js";
import { useScrollMemory, viewStateKey } from "./view-state.js";
import {
  BlockedBadge,
  Button,
  Card,
  Dot,
  Empty,
  IdTag,
  Muted,
  PriorityBadge,
  Progress,
  SectionTitle,
  StatusBadge,
} from "./widgets.js";

const PRIORITY_RANK: Readonly<Record<string, number>> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
};

/** Dashboard cards stay summaries; the full list is one link away. */
const OVERVIEW_LIST_SIZE = 5;

const STATUS_KEYS = ["todo", "in_progress", "done", "cancelled"] as const;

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

/** Blocked first, then priority, then the item nobody has touched the longest. */
function sortForAttention(items: readonly ApiItem[]): ApiItem[] {
  return [...items].sort((left, right) => {
    if (left.blocked !== right.blocked) {
      return left.blocked ? -1 : 1;
    }
    const rank = priorityRank(left) - priorityRank(right);
    if (rank !== 0) {
      return rank;
    }
    return left.updatedAt.localeCompare(right.updatedAt);
  });
}

function dotColor(status: string): string {
  if (status === "in_progress") {
    return "var(--cx-accent)";
  }
  if (status === "done") {
    return "var(--cx-ok)";
  }
  if (status === "cancelled") {
    return "var(--cx-danger)";
  }
  return "var(--cx-warn)";
}

function statusDistribution(items: readonly ApiItem[]): {
  readonly key: string;
  readonly label: string;
  readonly count: number;
}[] {
  return STATUS_KEYS.map((key) => ({
    key,
    label: statusLabel(key),
    count: items.filter((item) => item.status === key).length,
  }));
}

/* Motion ------------------------------------------------------------------- */

/* Next step ---------------------------------------------------------------- */

interface NextStepAction {
  readonly label: string;
  readonly href?: string;
  readonly testId?: string;
  readonly onClick?: () => void;
}

interface NextStep {
  readonly tone: "danger" | "warn" | "accent";
  readonly icon: IconName;
  readonly title: string;
  readonly detail: string;
  readonly action: NextStepAction;
}

/**
 * The one sentence the dashboard exists to answer: what should happen next.
 * It is derived, never stored, and it always resolves to a single action.
 */
function NextStepHero({
  step,
  actions,
  motion,
}: {
  step: NextStep;
  actions: ConsoleActions;
  motion: boolean;
}) {
  const { action } = step;
  const enter = rise(motion, 0);
  return (
    <section
      className={`cx-hero cx-hero--${step.tone}${motion ? " is-motion" : ""}${
        enter.className === undefined ? "" : ` ${enter.className}`
      }`}
      style={enter.style}
      aria-label="下一步"
    >
      <span className="cx-hero__glow" aria-hidden="true" />
      <span className="cx-hero__icon" aria-hidden="true">
        <Icon name={step.icon} size={18} />
      </span>
      <div className="cx-hero__copy">
        <p className="cx-hero__eyebrow">下一步</p>
        <p className="cx-hero__title">{step.title}</p>
        <p className="cx-hero__detail">{step.detail}</p>
      </div>
      {action.href === undefined ? (
        <Button
          label={action.label}
          size="sm"
          className="cx-hero__action"
          testId={action.testId}
          onClick={action.onClick}
        />
      ) : (
        <NavLink
          href={action.href}
          actions={actions}
          className="cx-hero__action"
          testId={action.testId}
        >
          {`${action.label} →`}
        </NavLink>
      )}
    </section>
  );
}

/* Delivery thread ---------------------------------------------------------- */

interface ThreadStage {
  readonly section: "briefs" | "items" | "milestones" | "releases";
  readonly index: string;
  readonly label: string;
  readonly figure: number;
  readonly unit: string;
  readonly filled: boolean;
  readonly current: boolean;
  readonly meta: string;
  readonly next: string;
}

/**
 * The delivery thread: the four stages of the chain on one rail. It is section
 * navigation — each stage opens its own view — and the stage the project is
 * currently standing on is the one that pulses. Every stage carries its own
 * figure, so the thread is the only place the counts are printed.
 */
function Thread({
  projectId,
  stages,
  focusSection,
  actions,
  motion,
}: {
  projectId: string;
  stages: readonly ThreadStage[];
  focusSection: ThreadStage["section"];
  actions: ConsoleActions;
  motion: boolean;
}) {
  const filledCount = stages.filter((stage) => stage.filled).length;
  const progressPercent =
    filledCount <= 1 ? 0 : ((filledCount - 1) / (stages.length - 1)) * 100;
  return (
    <div
      className="cx-thread"
      data-testid="delivery-thread"
      data-progress={String(Math.round(progressPercent))}
    >
      <div className="cx-thread__rail" aria-hidden="true">
        <span
          className={`cx-thread__fill${motion ? " cx-grow-x" : ""}`}
          style={{ width: `${progressPercent}%` }}
        />
      </div>
      {stages.map((stage, index) => {
        const enter = rise(motion, index + 1);
        return (
          <NavLink
            key={stage.section}
            href={sectionHash(projectId, stage.section)}
            actions={actions}
            className={`cx-stage${stage.filled ? " is-filled" : ""}${
              stage.current ? " is-current" : ""
            }${stage.section === focusSection ? " is-focus" : ""}${
              enter.className === undefined ? "" : ` ${enter.className}`
            }`}
            style={enter.style}
            testId={`thread-${stage.section}`}
            ariaLabel={`${stage.label}：${stage.figure} ${stage.unit}，${stage.meta}。${stage.next}。`}
          >
            <span className="cx-stage__node" aria-hidden="true">
              {stage.index}
            </span>
            <span className="cx-stage__label">{stage.label}</span>
            <span className="cx-stage__figure cx-mono">
              <CountUp value={stage.figure} motion={motion} />
            </span>
            <span className="cx-stage__meta">{`${stage.unit} · ${stage.meta}`}</span>
            <span className="cx-stage__next">{stage.next}</span>
          </NavLink>
        );
      })}
    </div>
  );
}

/* Current milestone -------------------------------------------------------- */

function MilestoneCard({
  projectId,
  current,
  items,
  briefs,
  actions,
  motion,
}: {
  projectId: string;
  current: ApiMilestone | null;
  items: readonly ApiItem[];
  briefs: readonly ApiBrief[];
  actions: ConsoleActions;
  motion: boolean;
}) {
  const enter = rise(motion, 5);
  if (current === null) {
    return (
      <Card
        title="当前里程碑"
        className={`cx-overview__milestone${enter.className === undefined ? "" : ` ${enter.className}`}`}
        actions={
          <NavLink
            href={sectionHash(projectId, "milestones")}
            actions={actions}
            className="cx-link"
          >
            {"查看路线 →"}
          </NavLink>
        }
      >
        <Empty
          title="没有开放的里程碑"
          body="里程碑把意图变成一条路线。当工作准备好成形时，规划下一个目的地。"
          icon="milestone"
          action={
            <Button
              size="sm"
              label="规划里程碑"
              testId="overview-milestone-action"
              onClick={() => {
                actions.navigate(sectionHash(projectId, "milestones"));
              }}
            />
          }
        />
      </Card>
    );
  }

  const scoped = itemsForMilestone(items, briefs, current.id);
  const done = scoped.filter((item) => item.status === "done").length;
  const metrics = {
    total: scoped.length,
    done,
    active: scoped.filter(
      (item) => item.status === "todo" || item.status === "in_progress",
    ).length,
    percent:
      scoped.length === 0 ? 0 : Math.round((done / scoped.length) * 100),
  };
  const distribution = statusDistribution(scoped);
  const nextItem =
    sortForMotion(
      scoped.filter((item) => item.status === "todo" || item.status === "in_progress"),
    )[0] ?? null;

  return (
    <Card
      title={current.name}
      sub={`目标日期 ${formatDate(current.targetDate, "未设置")}`}
      className={`cx-overview__milestone${enter.className === undefined ? "" : ` ${enter.className}`}`}
      actions={
        <EntityLink
          projectId={projectId}
          ref={{ type: "milestone", id: current.id }}
          actions={actions}
          className="cx-link"
          testId="overview-milestone-link"
        >
          {"打开工作台 →"}
        </EntityLink>
      }
    >
      <div className="cx-inline">
        <StatusBadge status={current.status} />
        <IdTag id={current.id} />
        <span className="cx-cell-sub cx-inline__push">
          {`${metrics.active} 个待推进`}
        </span>
      </div>
      <p className="cx-block-gap cx-ov-objective">
        {current.objective ?? "此里程碑尚未记录目标。"}
      </p>
      <div className="cx-progress-head">
        <span>{`已完成 ${metrics.done} / ${metrics.total} 个工作项`}</span>
        <span className="cx-mono">{`${metrics.percent}%`}</span>
      </div>
      <Progress
        value={metrics.done}
        total={metrics.total}
        label="里程碑工作项已完成"
        testId="overview-milestone-progress"
        className={motion ? "cx-grow-x" : undefined}
      />
      {metrics.total === 0 ? null : (
        <ul className="cx-ov-legend">
          {distribution.map((entry) => (
            <li key={entry.key} className={entry.count === 0 ? "is-zero" : undefined}>
              <span
                className={`cx-dist__dot cx-dist__dot--${entry.key}`}
                aria-hidden="true"
              />
              <span>{entry.label}</span>
              <span className="cx-mono">{String(entry.count)}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="cx-block-gap cx-ov-pin">
        <SectionTitle>下一步</SectionTitle>
        {nextItem === null ? (
          <Muted>
            {metrics.total === 0
              ? "为此里程碑创建第一个工作项。"
              : "没有进行中的工作项——记录下一项工作。"}
          </Muted>
        ) : (
          <EntityLink
            projectId={projectId}
            ref={{ type: "item", id: nextItem.id }}
            actions={actions}
            className="cx-list__row is-clickable cx-ov-next"
            testId="overview-next-item"
          >
            <Dot color={dotColor(nextItem.status)} />
            <span className="cx-list__main">
              <span className="cx-list__title">{nextItem.title}</span>
              <span className="cx-cell-sub">
                {`${statusLabel(nextItem.status)} · ${shortId(nextItem.id)} · 更新于 ${formatDate(
                  nextItem.updatedAt,
                )}`}
              </span>
            </span>
            {nextItem.blocked ? <BlockedBadge reason={nextItem.blockReason} /> : null}
            <PriorityBadge priority={nextItem.priority} />
          </EntityLink>
        )}
      </div>
    </Card>
  );
}

/* Readiness ---------------------------------------------------------------- */

/** A ring gauge: the ratio is legible at a glance, the numbers stay in text. */
function Ring({ percent, motion }: { percent: number; motion: boolean }) {
  const radius = 30;
  const circumference = 2 * Math.PI * radius;
  const dash = (Math.max(0, Math.min(100, percent)) / 100) * circumference;
  return (
    <svg
      className="cx-ring"
      viewBox="0 0 72 72"
      aria-hidden="true"
      focusable="false"
    >
      <circle className="cx-ring__track" cx="36" cy="36" r={radius} />
      <circle
        className={`cx-ring__value${motion ? " cx-sweep" : ""}`}
        cx="36"
        cy="36"
        r={radius}
        strokeDasharray={`${dash} ${circumference}`}
        transform="rotate(-90 36 36)"
      />
    </svg>
  );
}

function Readiness({
  projectId,
  items,
  preparedCount,
  actions,
  motion,
}: {
  projectId: string;
  items: readonly ApiItem[];
  preparedCount: number;
  actions: ConsoleActions;
  motion: boolean;
}) {
  const [highlight, setHighlight] = useState<string | null>(null);
  const done = items.filter((item) => item.status === "done").length;
  const total = items.length;
  const percent = percentOf(done, total);
  const distribution = statusDistribution(items);
  const distributionText = distribution
    .map((entry) => `${entry.label} ${entry.count}`)
    .join("，");
  const enter = rise(motion, 6);
  return (
    <section
      className={`cx-card cx-overview__readiness${enter.className === undefined ? "" : ` ${enter.className}`}`}
      style={enter.style}
      aria-label="上线就绪度"
    >
      <div className="cx-card__head">
        <h2 className="cx-card__title">上线就绪度</h2>
        <span className="cx-card__sub">{`${percent}% 已完成`}</span>
      </div>
      <div className="cx-card__body">
        <div className="cx-ov-gauge">
          <Ring percent={percent} motion={motion} />
          <div className="cx-ov-gauge__copy">
            <p className="cx-readiness">
              <span className="cx-readiness__done">
                <CountUp value={done} motion={motion} />
              </span>
              <span className="cx-readiness__total cx-mono">{` / ${total}`}</span>
            </p>
            <p className="cx-cell-sub">已完成工作项</p>
          </div>
        </div>
        <p className="cx-sr-only">
          {`已完成 ${done} / ${total} 个工作项。${preparedCount} 个已准备发布。状态分布：${distributionText}。`}
        </p>
        {total === 0 ? null : (
          <>
            <div
              className="cx-dist"
              role="img"
              aria-label={`工作项状态分布：${distributionText}`}
              data-testid="overview-status-distribution"
            >
              {distribution.map((entry) =>
                entry.count === 0 ? null : (
                  <span
                    key={entry.key}
                    className={`cx-dist__seg cx-dist__seg--${entry.key}${
                      motion ? " cx-grow-x" : ""
                    }${highlight !== null && highlight !== entry.key ? " is-dim" : ""}`}
                    style={{ width: `${(entry.count / total) * 100}%` }}
                  />
                ),
              )}
            </div>
            <ul className="cx-dist__legend">
              {distribution.map((entry) => (
                <li key={entry.key}>
                  <NavLink
                    href={itemsFilterHash(projectId, entry.key as ItemsRouteFilter)}
                    actions={actions}
                    className={`cx-dist__item${
                      highlight === entry.key ? " is-active" : ""
                    }`}
                    testId={`overview-dist-${entry.key}`}
                    ariaLabel={`${entry.label} ${entry.count} 个工作项，查看列表`}
                    onHoverChange={(hovering) => {
                      setHighlight(hovering ? entry.key : null);
                    }}
                    onNavigate={() => {
                      setHighlight(null);
                    }}
                  >
                    <span
                      className={`cx-dist__dot cx-dist__dot--${entry.key}`}
                      aria-hidden="true"
                    />
                    <span>{entry.label}</span>
                    <span className="cx-mono">{String(entry.count)}</span>
                  </NavLink>
                </li>
              ))}
            </ul>
          </>
        )}
        <div className="cx-ov-ready">
          <div className="cx-progress-head">
            <Muted>已准备发布</Muted>
            <span className="cx-mono">{String(preparedCount)}</span>
          </div>
          <NavLink
            href={sectionHash(projectId, "releases")}
            actions={actions}
            className="cx-link"
          >
            {"查看已准备发布 →"}
          </NavLink>
          <p className="cx-cell-sub">
            就绪度只是数据的视图——并不代表获得发布许可。
          </p>
        </div>
      </div>
    </section>
  );
}

/* Lists -------------------------------------------------------------------- */

function Attention({
  projectId,
  items,
  briefs,
  actions,
  motion,
}: {
  projectId: string;
  items: readonly ApiItem[];
  briefs: readonly ApiBrief[];
  actions: ConsoleActions;
  motion: boolean;
}) {
  const blocked = items.filter((item) => item.blocked);
  const unscheduled = items.filter(
    (item) =>
      milestoneIdForItem(item, briefs) === null &&
      item.status !== "done" &&
      item.status !== "cancelled",
  );
  // One item can be both blocked and unscheduled; count and list it once.
  const attentionById = new Map<string, ApiItem>();
  for (const item of [...blocked, ...unscheduled]) {
    attentionById.set(item.id, item);
  }
  const attention = sortForAttention([...attentionById.values()]);
  const rows = attention.slice(0, OVERVIEW_LIST_SIZE);
  const parts: string[] = [];
  if (blocked.length > 0) {
    parts.push(`${blocked.length} 个阻塞`);
  }
  if (unscheduled.length > 0) {
    parts.push(`${unscheduled.length} 个未排期`);
  }
  const enter = rise(motion, 7);

  return (
    <Card
      title="需要处理"
      sub={parts.length === 0 ? `${attention.length} 项` : parts.join(" · ")}
      className={`cx-overview__attention${enter.className === undefined ? "" : ` ${enter.className}`}`}
      actions={
        attention.length === 0 ? undefined : (
          <NavLink
            href={itemsFilterHash(projectId, "attention")}
            actions={actions}
            className="cx-link"
            testId="overview-attention-all"
          >
            {"查看全部 →"}
          </NavLink>
        )
      }
    >
      {rows.length === 0 ? (
        <Empty
          title="没有需要处理的工作"
          body="没有阻塞项，也没有游离在里程碑之外的工作。"
          icon="check"
        />
      ) : (
        <div className="cx-list">
          {rows.map((item, index) => {
            const row = rise(motion, 8 + index);
            return (
              <EntityLink
                key={item.id}
                projectId={projectId}
                ref={{ type: "item", id: item.id }}
                actions={actions}
                className={`cx-list__row is-clickable${
                  item.blocked ? " is-blocked" : ""
                }${row.className === undefined ? "" : ` ${row.className}`}`}
                style={row.style}
                testId={`overview-attention-${item.id}`}
              >
                <Dot color={item.blocked ? "var(--cx-danger)" : "var(--cx-warn)"} />
                <span className="cx-list__main">
                  <span className="cx-list__title">{item.title}</span>
                  <span className="cx-cell-sub">
                    {`${item.blocked ? (item.blockReason ?? "已阻塞，但尚未记录理由。") : "尚未排入任何里程碑"} · 更新于 ${formatDate(item.updatedAt)}`}
                  </span>
                </span>
                {item.blocked ? <BlockedBadge reason={item.blockReason} /> : null}
                <PriorityBadge priority={item.priority} />
              </EntityLink>
            );
          })}
        </div>
      )}
      <p className="cx-ov-foot cx-cell-sub">
        {`共 ${items.length} 个工作项 · ${attention.length} 个需要处理`}
      </p>
    </Card>
  );
}

function Motion({
  projectId,
  items,
  milestones,
  briefs,
  actions,
  motion,
}: {
  projectId: string;
  items: readonly ApiItem[];
  milestones: readonly ApiMilestone[];
  briefs: readonly ApiBrief[];
  actions: ConsoleActions;
  motion: boolean;
}) {
  const milestoneNames = new Map(
    milestones.map((milestone) => [milestone.id, milestone.name]),
  );
  const activeAll = sortForMotion(
    items.filter((item) => item.status === "todo" || item.status === "in_progress"),
  );
  const active = activeAll.slice(0, OVERVIEW_LIST_SIZE);
  const enter = rise(motion, 8);

  return (
    <Card
      title="进行中的工作"
      sub={`${activeAll.length} 项`}
      className={`cx-overview__motion${enter.className === undefined ? "" : ` ${enter.className}`}`}
      actions={
        <NavLink
          href={itemsFilterHash(projectId, "active")}
          actions={actions}
          className="cx-link"
          testId="overview-items-all"
        >
          {"查看全部 →"}
        </NavLink>
      }
    >
      {active.length === 0 ? (
        <Empty
          title="没有进行中的工作"
          body="把前置资产转成工作项，或从工作列表恢复已取消的工作项。"
          icon="items"
        />
      ) : (
        <div className="cx-list">
          {active.map((item, index) => {
            const row = rise(motion, 9 + index);
            return (
              <EntityLink
                key={item.id}
                projectId={projectId}
                ref={{ type: "item", id: item.id }}
                actions={actions}
                className={`cx-list__row is-clickable${
                  row.className === undefined ? "" : ` ${row.className}`
                }`}
                style={row.style}
                testId={`overview-item-${item.id}`}
              >
                <Dot color={dotColor(item.status)} />
                <span className="cx-list__main">
                  <span className="cx-list__title">{item.title}</span>
                  <span className="cx-cell-sub">
                    {`${statusLabel(item.status)} · ${
                      milestoneIdForItem(item, briefs) === null
                        ? "无里程碑"
                        : (milestoneNames.get(
                            milestoneIdForItem(item, briefs) ?? "",
                          ) ?? shortId(milestoneIdForItem(item, briefs) ?? ""))
                    } · ${shortId(item.id)} · 更新于 ${formatDate(item.updatedAt)}`}
                  </span>
                </span>
                {item.blocked ? <BlockedBadge reason={item.blockReason} /> : null}
                <PriorityBadge priority={item.priority} />
              </EntityLink>
            );
          })}
        </div>
      )}
    </Card>
  );
}

function RecentActivity({
  projectId,
  activity,
  actions,
  motion,
}: {
  projectId: string;
  activity: readonly ApiAuditEventRecord[];
  actions: ConsoleActions;
  motion: boolean;
}) {
  const events = [...activity]
    .sort((left, right) => right.sequence - left.sequence)
    .slice(0, OVERVIEW_LIST_SIZE);
  const enter = rise(motion, 9);
  return (
    <Card
      title="最近活动"
      sub={events.length === 0 ? undefined : `最新 ${events.length} 条`}
      className={`cx-overview__activity${enter.className === undefined ? "" : ` ${enter.className}`}`}
      actions={
        <NavLink
          href={sectionHash(projectId, "activity")}
          actions={actions}
          className="cx-link"
        >
          {"打开活动 →"}
        </NavLink>
      }
    >
      {events.length === 0 ? (
        <Empty
          title="暂无审计事件"
          body="每条成功的命令都会以安全的只追加投影出现在这里。"
          icon="activity"
        />
      ) : (
        <div className="cx-list cx-list--timeline">
          {events.map((event, index) => {
            const row = rise(motion, 10 + index);
            return (
              <div
                className={`cx-list__row${row.className === undefined ? "" : ` ${row.className}`}`}
                style={row.style}
                key={event.eventId}
                data-testid={`overview-activity-${event.eventId}`}
              >
                <span className="cx-tl__dot" aria-hidden="true" />
                <span className="cx-list__main">
                  <span className="cx-list__title cx-list__title--plain">
                    <span className="cx-mono">{`r${event.revision}`}</span>
                    {" "}
                    {actionLabel(event.action)}
                    {" "}
                    <span className="cx-mono activity-code">{event.action}</span>
                  </span>
                  <span className="cx-cell-sub">
                    {`${actorKindLabel(event.actor.actorKind)} · ${entityTypeLabel(event.entityType)} · ${formatDateTime(event.occurredAt)}`}
                  </span>
                </span>
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}

/** Overview view (I031): next step, delivery thread, milestone, readiness, lists. */
export function OverviewView({
  model,
  actions,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
}) {
  const projectId = model.projectId ?? "";
  useScrollMemory(viewStateKey(projectId, "overview"));
  const motion = useMotionEnabled();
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
  const blockedItems = items.filter((item) => item.blocked);

  const stages: readonly ThreadStage[] = [
    {
      section: "briefs",
      index: "01",
      label: "前置资产",
      figure: briefs.length,
      unit: "条前置资产",
      filled: briefs.length > 0,
      current: briefs.length === 0,
      meta: `${adopted} 条已采纳`,
      next: briefs.length === 0 ? "记录第一个想法" : "塑形下一个想法",
    },
    {
      section: "items",
      index: "02",
      label: "工作项",
      figure: items.length,
      unit: "个工作项",
      filled: items.length > 0,
      current: briefs.length > 0 && items.length === 0,
      meta: `${activeItems.length} 个待推进 · ${doneItems.length} 个已完成`,
      next: items.length === 0 ? "把想法变成工作" : "推进下一个工作项",
    },
    {
      section: "milestones",
      index: "03",
      label: "里程碑",
      figure: milestones.length,
      unit: "个里程碑",
      filled: milestones.length > 0,
      current: briefs.length > 0 && items.length > 0 && milestones.length === 0,
      meta: `${openMilestones.length} 个开放中`,
      next: milestones.length === 0 ? "规划一个目的地" : "推进当前里程碑",
    },
    {
      section: "releases",
      index: "04",
      label: "发布",
      figure: releases.length,
      unit: "条发布",
      filled: releases.length > 0,
      current:
        briefs.length > 0 &&
        items.length > 0 &&
        milestones.length > 0 &&
        releases.length === 0,
      meta: `${prepared.length} 条已准备 · ${published.length} 条已发布`,
      next: releases.length === 0 ? "确定第一个发布切片" : "查看已准备发布",
    },
  ];
  const filledCount = stages.filter((stage) => stage.filled).length;
  const focusStage =
    stages.find((stage) => stage.current) ??
    [...stages].reverse().find((stage) => stage.filled) ??
    stages[0];

  const milestoneNext =
    current === null
      ? null
      : (sortForMotion(
          itemsForMilestone(items, briefs, current.id).filter(
            (item) => item.status === "todo" || item.status === "in_progress",
          ),
        )[0] ?? null);
  const fallbackNext = sortForMotion(activeItems)[0] ?? null;
  const nextItem = milestoneNext ?? fallbackNext;
  const milestoneNames = new Map(
    milestones.map((milestone) => [milestone.id, milestone.name]),
  );

  let step: NextStep;
  if (blockedItems.length > 0) {
    const first = sortForAttention(blockedItems)[0];
    step = {
      tone: "danger",
      icon: "block",
      title: `${blockedItems.length} 个工作项被阻塞`,
      detail: first?.blockReason ?? "先解除阻塞，再推进里程碑。",
      action: {
        label: "查看阻塞",
        href: itemsFilterHash(projectId, "attention"),
        testId: "overview-next-step",
      },
    };
  } else if (prepared.length > 0) {
    step = {
      tone: "warn",
      icon: "releases",
      title: `${prepared.length} 条发布切片已准备`,
      detail: "已准备不等于已发布——拥有者确认后才会发布。",
      action: {
        label: "查看发布",
        href: sectionHash(projectId, "releases"),
        testId: "overview-next-step",
      },
    };
  } else if (briefs.length === 0) {
    step = {
      tone: "accent",
      icon: "brief",
      title: "还没有前置资产",
      detail: "从文字开始：前置资产是变成计划之前的原话。",
      action: {
        label: "记录前置资产",
        testId: "overview-next-step",
        onClick: () => {
          rememberDialogTrigger("new-brief");
          actions.openDialog({ type: "brief-create" });
        },
      },
    };
  } else if (items.length === 0) {
    step = {
      tone: "accent",
      icon: "items",
      title: "把前置资产变成工作项",
      detail: "工作项承载可验收的推进；先拆出第一条。",
      action: {
        label: "新建工作项",
        testId: "overview-next-step",
        onClick: () => {
          rememberDialogTrigger("overview-new-item");
          actions.openDialog({ type: "item-create" });
        },
      },
    };
  } else if (openMilestones.length === 0) {
    step = {
      tone: "accent",
      icon: "milestone",
      title: "还没有开放的里程碑",
      detail: "里程碑把意图变成一条路线；工作已经准备好成形。",
      action: {
        label: "规划里程碑",
        href: sectionHash(projectId, "milestones"),
        testId: "overview-next-step",
      },
    };
  } else if (nextItem === null) {
    step = {
      tone: "accent",
      icon: "check",
      title: "没有待推进的工作项",
      detail: "记录下一项工作，或把已完成的工作归入发布切片。",
      action: {
        label: "新建工作项",
        testId: "overview-next-step",
        onClick: () => {
          rememberDialogTrigger("overview-new-item");
          actions.openDialog({ type: "item-create" });
        },
      },
    };
  } else {
    step = {
      tone: "accent",
      icon: "play",
      title: `下一步：${nextItem.title}`,
      detail: `${statusLabel(nextItem.status)} · ${
        milestoneIdForItem(nextItem, briefs) === null
          ? "无里程碑"
          : (milestoneNames.get(milestoneIdForItem(nextItem, briefs) ?? "") ??
            shortId(milestoneIdForItem(nextItem, briefs) ?? ""))
      } · 更新于 ${formatDate(nextItem.updatedAt)}`,
      action: {
        label: "打开工作项",
        href: itemHash(projectId, nextItem.id),
        testId: "overview-next-step",
      },
    };
  }

  return (
    <PageTemplate
      section="overview"
      eyebrow="概览"
      title={projectName}
      description={project?.objective ?? "从最初的想法，到一次审慎的发布。"}
      actions={
        <>
          <Button
            label="记录前置资产"
            testId="new-brief"
            onClick={() => {
              rememberDialogTrigger("new-brief");
              actions.openDialog({ type: "brief-create" });
            }}
          />
          <Button
            label="新建工作项"
            variant="primary"
            icon="plus"
            testId="overview-new-item"
            onClick={() => {
              rememberDialogTrigger("overview-new-item");
              actions.openDialog({ type: "item-create" });
            }}
          />
        </>
      }
    >
      <NextStepHero step={step} actions={actions} motion={motion} />

      <div className="cx-toolbar">
        <SectionTitle>交付脉络</SectionTitle>
        <Muted>{`当前里程碑：${current?.name ?? "未选择"}`}</Muted>
        <span className="cx-toolbar__meta cx-mono">
          {`已推进 ${percentOf(filledCount, stages.length)}%`}
        </span>
      </div>
      <Thread
        projectId={projectId}
        stages={stages}
        focusSection={focusStage?.section ?? "briefs"}
        actions={actions}
        motion={motion}
      />

      <div className="cx-overview">
        <MilestoneCard
          projectId={projectId}
          current={current}
          items={items}
          briefs={briefs}
          actions={actions}
          motion={motion}
        />
        <Readiness
          projectId={projectId}
          items={items}
          preparedCount={prepared.length}
          actions={actions}
          motion={motion}
        />
        <Attention
          projectId={projectId}
          items={items}
          briefs={briefs}
          actions={actions}
          motion={motion}
        />
        <Motion
          projectId={projectId}
          items={items}
          milestones={milestones}
          briefs={briefs}
          actions={actions}
          motion={motion}
        />
        <RecentActivity
          projectId={projectId}
          activity={activity}
          actions={actions}
          motion={motion}
        />
      </div>
    </PageTemplate>
  );
}
