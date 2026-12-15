import { useEffect, useMemo, useRef } from "react";
import { flushSync } from "react-dom";
import type { ApiAuditEventRecord } from "@pm-platform/sdk";
import type { ConsoleActions, ConsoleModel } from "../../contracts.js";
import { actionLabel, actorKindLabel, entityTypeLabel } from "../../ui/labels.js";
import { formatDateTime, shortId } from "../../ui/format.js";
import { EntityLink } from "./links.js";
import type { EntityRef } from "./focus.js";
import { AnimatedStat, rise } from "./motion-ui.js";
import { useMotionEnabled } from "./motion.js";
import { PageTemplate } from "./PageTemplate.js";
import { useScrollMemory, useViewState, viewStateKey } from "./view-state.js";
import {
  Badge,
  Banner,
  Button,
  Card,
  Empty,
  Filters,
  IdTag,
  Muted,
  Segmented,
  TableCell,
} from "./widgets.js";

const PAGE_SIZE = 20;

const ACTOR_FILTERS = [
  { value: "all", label: "全部" },
  { value: "user", label: "真人" },
  { value: "agent", label: "代理" },
] as const;

interface ActivityViewState {
  readonly keyword: string;
  readonly actor: string;
  readonly action: string;
  readonly page: number;
}

const ACTIVITY_VIEW_DEFAULTS: ActivityViewState = {
  keyword: "",
  actor: "all",
  action: "all",
  page: 0,
};

/** Entity types the console can jump to; anything else stays a plain label. */
const JUMPABLE = new Set<EntityRef["type"]>([
  "brief",
  "item",
  "milestone",
  "release",
  "decision",
]);

interface EntityTarget {
  readonly ref: EntityRef;
  readonly title: string;
}

function entityTarget(
  model: Readonly<ConsoleModel>,
  event: ApiAuditEventRecord,
): EntityTarget | null {
  if (event.entityType === null || event.entityId === null) {
    return null;
  }
  if (!JUMPABLE.has(event.entityType)) {
    return null;
  }
  const type = event.entityType;
  const id = event.entityId;
  const record =
    type === "brief"
      ? model.briefs.records.find((entry) => entry.entityId === id)
      : type === "item"
        ? model.items.records.find((entry) => entry.entityId === id)
        : type === "milestone"
          ? model.milestones.records.find((entry) => entry.entityId === id)
          : type === "release"
            ? model.releases.records.find((entry) => entry.entityId === id)
            : model.decisions.records.find((entry) => entry.entityId === id);
  if (record === undefined) {
    return null;
  }
  const data = record.data as {
    readonly title?: string;
    readonly name?: string;
    readonly version?: string;
  };
  const title =
    data.title ??
    data.name ??
    (data.version === undefined ? null : `版本 ${data.version}`) ??
    shortId(id);
  return { ref: { type, id }, title };
}

/**
 * Activity view (I033 AC04): the safe audit projection, in Chinese.
 *
 * Action, entity type, actor role and the delegation source are all translated;
 * the raw action code, entity ID and principal ID stay as small monospace
 * references. The backend has no Principal display name, so the gap is stated
 * in the view instead of inventing one, and `authSubject`, `clientId`,
 * `requestId` and `correlationId` never reach this projection at all.
 */
export function ActivityView({
  model,
  actions,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
}) {
  const projectId = model.projectId ?? "";
  const [state, patch] = useViewState<ActivityViewState>(
    viewStateKey(projectId, "activity"),
    ACTIVITY_VIEW_DEFAULTS,
  );
  useScrollMemory(viewStateKey(projectId, "activity"));
  const { keyword, actor, action, page } = state;
  const busy = model.busy !== null;
  const motion = useMotionEnabled();

  const events = useMemo(
    () =>
      [...model.activity.records].sort(
        (left, right) => right.sequence - left.sequence,
      ),
    [model.activity.records],
  );

  const actions_ = useMemo(() => {
    const seen = new Set<string>();
    for (const event of events) {
      seen.add(event.action);
    }
    return [...seen].sort((left, right) => left.localeCompare(right));
  }, [events]);

  const needle = keyword.trim().toLowerCase();
  const visible = events.filter((event) => {
    if (actor !== "all" && event.actor.actorKind !== actor) {
      return false;
    }
    if (action !== "all" && event.action !== action) {
      return false;
    }
    if (needle === "") {
      return true;
    }
    const target = entityTarget(model, event);
    return (
      actionLabel(event.action).toLowerCase().includes(needle) ||
      event.action.toLowerCase().includes(needle) ||
      event.actor.actorId.toLowerCase().includes(needle) ||
      (target?.title.toLowerCase().includes(needle) ?? false) ||
      (event.entityId?.toLowerCase().includes(needle) ?? false)
    );
  });

  const pageCount = Math.max(1, Math.ceil(visible.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const slice = visible.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE);

  // A new page or a new narrowing starts at the top of the card's own scroll
  // area; otherwise the inner scroll position would point at the previous page.
  const scrollRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (scrollRef.current !== null) {
      scrollRef.current.scrollTop = 0;
    }
  }, [safePage, keyword, actor, action]);

  const userEvents = events.filter(
    (event) => event.actor.actorKind === "user",
  ).length;
  const agentEvents = events.filter(
    (event) => event.actor.actorKind === "agent",
  ).length;
  const latest = events[0] ?? null;
  const tableEnter = rise(motion, 4);

  return (
    <PageTemplate
      section="activity"
      eyebrow="治理"
      title="活动"
      description="实际发生了什么。修订和操作是事实；请求身份与审计上下文留在服务端。"
      actions={
        <Button
          label="刷新活动"
          variant="secondary"
          icon="refresh"
          testId="activity-refresh"
          disabled={busy}
          onClick={() => {
            void actions.refresh();
          }}
        />
      }
      toolbar={
        events.length === 0 ? null : (
          <div className="cx-stack cx-stack--tight">
            <div className="cx-stats cx-stats--pulse" data-testid="activity-pulse">
              <AnimatedStat
                label="事件总数"
                value={events.length}
                hint={
                  model.activity.complete
                    ? "完整安全投影，按修订倒序"
                    : "有界窗口内的安全投影"
                }
                tone="accent"
                index={0}
                motion={motion}
              />
              <AnimatedStat
                label="真人操作"
                value={userEvents}
                hint="由人直接执行的命令"
                tone="ok"
                index={1}
                motion={motion}
              />
              <AnimatedStat
                label="代理操作"
                value={agentEvents}
                hint="代理身份写入的记录"
                tone="info"
                index={2}
                motion={motion}
              />
              <AnimatedStat
                label="动作种类"
                value={actions_.length}
                hint="以原始动作码去重"
                tone="mute"
                index={3}
                motion={motion}
              />
            </div>
            <Filters meta={`显示 ${visible.length} / ${events.length}`}>
              <input
                className="cx-input"
                type="search"
                placeholder="搜索动作、对象或操作者 ID"
                value={keyword}
                data-testid="activity-keyword"
                aria-label="搜索活动"
                onChange={(event) => {
                  const next = event.target.value;
                  flushSync(() => {
                    patch({ keyword: next, page: 0 });
                  });
                }}
              />
              <Segmented
                ariaLabel="按操作者类型筛选活动"
                testIdPrefix="activity-actor"
                value={actor}
                onChange={(next) => {
                  flushSync(() => {
                    patch({ actor: next, page: 0 });
                  });
                }}
                options={ACTOR_FILTERS.map((option) => ({ ...option }))}
              />
              <select
                className="cx-select"
                value={action}
                data-testid="activity-action"
                aria-label="按动作筛选活动"
                onChange={(event) => {
                  const next = event.target.value;
                  flushSync(() => {
                    patch({ action: next, page: 0 });
                  });
                }}
              >
                <option value="all">动作：全部</option>
                {actions_.map((value) => (
                  <option key={value} value={value}>
                    {`${actionLabel(value)}（${value}）`}
                  </option>
                ))}
              </select>
            </Filters>
          </div>
        )
      }
      footer={
        <div className="cx-stack">
          <Banner
            tone="info"
            icon="shield"
            title="这是安全投影，不是审计明细"
            message="每条记录只带修订、动作、对象、操作者类型与时间。authSubject、clientId、requestId 与 correlationId 不会进入本视图。"
            testId="activity-safety"
          />
          <Banner
            tone="warn"
            icon="user"
            title="操作者显示名待后端 Principal 目录支持"
            message="接口只返回操作者 ID 与类型，界面不推断姓名。需要显示名时，请先在服务端提供 Principal 目录。"
            testId="activity-actor-gap"
          />
          {model.activity.complete ? null : (
            <Banner
              tone="warn"
              icon="info"
              title="显示的是有界窗口"
              message="活动流在到达审计末尾之前触达了安全分页上限。较早的事件未加载，也不会从本视图推断任何修订。"
              testId="activity-bounded"
            />
          )}
        </div>
      }
    >
      {events.length === 0 ? (
        <Empty
          title="暂无审计事件"
          body="成功的命令会在此追加一条安全投影。在第一次写入落库之前，这里没有可显示的内容。"
          icon="activity"
          testId="activity-empty"
        />
      ) : (
        <Card
          title="活动流水"
          sub={
            latest === null
              ? undefined
              : `${visible.length} 条可见 · 最新 r${latest.revision}`
          }
          className={tableEnter.className}
          style={tableEnter.style}
          actions={<Badge label="安全投影" tone="accent" dot={false} />}
          testId="activity-ledger"
        >
        <div
          ref={scrollRef}
          className="cx-tablewrap cx-gov-tablewrap cx-gov-scroll"
        >
          <table className="cx-table cx-gov-table">
            <caption className="cx-sr-only">项目活动</caption>
            <thead>
              <tr>
                <th scope="col">修订</th>
                <th scope="col">动作</th>
                <th scope="col">对象</th>
                <th scope="col">操作者</th>
                <th scope="col">时间</th>
              </tr>
            </thead>
            <tbody>
              {slice.map((event, index) => {
                const target = entityTarget(model, event);
                const row = rise(motion, Math.min(index, 8));
                return (
                  <tr
                    key={event.sequence}
                    className={row.className}
                    style={row.style}
                    data-actor={event.actor.actorKind}
                    data-live={index === 0 ? "true" : undefined}
                    data-testid={`activity-row-${event.sequence}`}
                  >
                    <TableCell label="修订">
                      <div className="cx-tl-inline-row">
                        <span className="cx-tl-inline" aria-hidden="true" />
                        <div>
                          <span className="cx-mono">{`r${event.revision}`}</span>
                          <div className="cx-cell-sub cx-mono">{`#${event.sequence}`}</div>
                        </div>
                      </div>
                    </TableCell>
                    <TableCell label="动作">
                      <div>
                        <div className="cx-cell-title">{actionLabel(event.action)}</div>
                        <div className="cx-cell-sub cx-mono">{event.action}</div>
                      </div>
                    </TableCell>
                    <TableCell label="对象">
                      <div className="cx-cell-inline">
                        <Badge
                          label={entityTypeLabel(event.entityType)}
                          tone="mute"
                          dot={false}
                        />
                        {target === null ? (
                          event.entityId === null ? (
                            <Muted>{model.snapshot?.project.name ?? "项目"}</Muted>
                          ) : (
                            <>
                              <IdTag id={event.entityId} />
                              <Muted>当前窗口未加载</Muted>
                            </>
                          )
                        ) : (
                          <>
                            <EntityLink
                              projectId={projectId}
                              ref={target.ref}
                              actions={actions}
                              className="cx-link"
                              testId={`activity-entity-${event.sequence}`}
                              ariaLabel={`${entityTypeLabel(event.entityType)}：${target.title}`}
                            >
                              {target.title}
                            </EntityLink>
                            <IdTag id={event.entityId ?? ""} />
                          </>
                        )}
                      </div>
                    </TableCell>
                    <TableCell label="操作者">
                      <div>
                        <div className="cx-cell-inline">
                          <Badge
                            label={actorKindLabel(event.actor.actorKind)}
                            tone={event.actor.actorKind === "agent" ? "accent" : "mute"}
                            dot={false}
                          />
                          <IdTag id={event.actor.actorId} />
                        </div>
                        {event.actor.onBehalfOf === null ? null : (
                          <div className="cx-cell-sub">
                            {"代表 "}
                            <IdTag id={event.actor.onBehalfOf.id} />
                            {" 操作"}
                          </div>
                        )}
                      </div>
                    </TableCell>
                    <TableCell label="时间">
                      <Muted>{formatDateTime(event.occurredAt)}</Muted>
                    </TableCell>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        </Card>
      )}

      {events.length > 0 && visible.length === 0 ? (
        <Empty
          title="没有符合筛选的活动"
          body="放宽关键词、操作者类型或动作再试。"
          icon="activity"
          testId="activity-empty-filtered"
        />
      ) : null}

      {visible.length <= PAGE_SIZE ? null : (
        <div className="cx-pager">
          <Button
            label="上一页"
            size="sm"
            variant="ghost"
            testId="activity-prev"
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
            testId="activity-next"
            disabled={safePage >= pageCount - 1}
            onClick={() => {
              flushSync(() => {
                patch({ page: Math.min(pageCount - 1, safePage + 1) });
              });
            }}
          />
          <span className="cx-pager__meta">
            {`第 ${safePage + 1} / ${pageCount} 页 · 每页 ${PAGE_SIZE} 条 · 共 ${visible.length} 条`}
          </span>
        </div>
      )}
    </PageTemplate>
  );
}
