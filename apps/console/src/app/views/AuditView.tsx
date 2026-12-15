import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { flushSync } from "react-dom";
import type { ApiAuditEventDetailsRecord } from "@pm-platform/sdk";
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
  TableCell,
} from "./widgets.js";

interface AuditFilterState {
  readonly actorId: string;
  readonly onBehalfOf: string;
  readonly clientId: string;
  readonly requestId: string;
}

const AUDIT_FILTER_DEFAULTS: AuditFilterState = {
  actorId: "",
  onBehalfOf: "",
  clientId: "",
  requestId: "",
};

const JUMPABLE = new Set<EntityRef["type"]>([
  "brief",
  "item",
  "milestone",
  "release",
  "decision",
]);

/** A projected principal name; absent, null or blank means the console shows the ID. */
function displayName(value: string | null | undefined): string | null {
  return value === undefined || value === null || value.trim() === ""
    ? null
    : value;
}

function entityTitle(
  model: Readonly<ConsoleModel>,
  event: ApiAuditEventDetailsRecord,
): { readonly ref: EntityRef; readonly title: string } | null {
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
 * Admin audit view (I033 AC03, membership).
 *
 * Every entry re-authenticates through `project.update` on the server; a 403
 * never degrades into a partial projection — the view returns to ordinary
 * activity. `authSubject` and the request correlation IDs appear here and only
 * here, and the query is always scoped to the open project.
 */
export function AuditView({
  model,
  actions,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
}) {
  const projectId = model.projectId ?? "";
  const [filters, patch] = useViewState<AuditFilterState>(
    viewStateKey(projectId, "audit"),
    AUDIT_FILTER_DEFAULTS,
  );
  useScrollMemory(viewStateKey(projectId, "audit"));
  const { status, records, nextCursor } = model.auditDetails;
  const loadedProject = useRef<string | null>(null);
  const motion = useMotionEnabled();

  const query = useMemo(
    () => ({
      ...(filters.actorId.trim() === "" ? {} : { actorId: filters.actorId.trim() }),
      ...(filters.onBehalfOf.trim() === ""
        ? {}
        : { onBehalfOf: filters.onBehalfOf.trim() }),
      ...(filters.clientId.trim() === "" ? {} : { clientId: filters.clientId.trim() }),
      ...(filters.requestId.trim() === "" ? {} : { requestId: filters.requestId.trim() }),
    }),
    [filters],
  );

  useEffect(() => {
    if (projectId === "" || loadedProject.current === projectId) {
      return;
    }
    loadedProject.current = projectId;
    void actions.loadAuditDetails(query, "replace");
  }, [projectId]);

  useEffect(() => {
    if (status === "denied" && projectId !== "") {
      actions.navigate(`#/projects/${encodeURIComponent(projectId)}/activity`);
    }
  }, [status, projectId]);

  const applyFilters = (): void => {
    void actions.loadAuditDetails(query, "replace");
  };

  const resetFilters = (): void => {
    flushSync(() => {
      patch(AUDIT_FILTER_DEFAULTS);
    });
    void actions.loadAuditDetails({}, "replace");
  };

  const userRecords = records.filter(
    (event) => event.actor.actorKind === "user",
  ).length;
  const agentRecords = records.filter(
    (event) => event.actor.actorKind === "agent",
  ).length;
  const actionKinds = new Set(records.map((event) => event.action)).size;
  const statsReady = status === "ready" && records.length > 0;
  const tableEnter = rise(motion, 4);

  const filterField = (
    key: keyof AuditFilterState,
    label: string,
    placeholder: string,
  ): ReactNode => (
    <input
      className="cx-input"
      type="search"
      placeholder={placeholder}
      value={filters[key]}
      data-testid={`audit-filter-${key}`}
      aria-label={label}
      onChange={(event) => {
        const next = event.target.value;
        flushSync(() => {
          patch({ [key]: next });
        });
      }}
    />
  );

  return (
    <PageTemplate
      section="audit"
      eyebrow="设置"
      title="审计明细"
      description="带请求身份关联的管理审计。每次进入都重新鉴权；只查本项目，不接受跨项目检索。"
      actions={
        <Button
          label="重新鉴权并刷新"
          variant="secondary"
          icon="refresh"
          testId="audit-refresh"
          disabled={status === "loading"}
          onClick={applyFilters}
        />
      }
      toolbar={
        <div className="cx-stack cx-stack--tight">
          {statsReady ? (
            <div className="cx-stats cx-stats--pulse" data-testid="audit-pulse">
              <AnimatedStat
                label="已加载"
                value={records.length}
                hint="本次重新鉴权后返回"
                tone="accent"
                index={0}
                motion={motion}
              />
              <AnimatedStat
                label="真人操作"
                value={userRecords}
                hint="带 authSubject 关联"
                tone="ok"
                index={1}
                motion={motion}
              />
              <AnimatedStat
                label="代理操作"
                value={agentRecords}
                hint="包含被代表者关联"
                tone="info"
                index={2}
                motion={motion}
              />
              <AnimatedStat
                label="动作种类"
                value={actionKinds}
                hint="以原始动作码去重"
                tone="mute"
                index={3}
                motion={motion}
              />
            </div>
          ) : null}
          <Filters meta={`显示 ${records.length} 条${nextCursor === null ? "" : "（仍有更早事件）"}`}>
            {filterField("actorId", "按操作者 ID 筛选", "操作者 ID")}
            {filterField("onBehalfOf", "按被代表者 ID 筛选", "被代表者 ID")}
            {filterField("clientId", "按客户端 ID 筛选", "客户端 ID")}
            {filterField("requestId", "按请求 ID 筛选", "请求 ID")}
            <Button
              label="应用筛选"
              size="sm"
              testId="audit-apply"
              disabled={status === "loading"}
              onClick={applyFilters}
            />
            <Button
              label="重置"
              size="sm"
              variant="ghost"
              testId="audit-reset"
              disabled={status === "loading"}
              onClick={resetFilters}
            />
          </Filters>
        </div>
      }
      footer={
        <div className="cx-stack">
          <Banner
            tone="warn"
            icon="shield"
            title="管理审计视图：含请求身份关联"
            message="authSubject、clientId、requestId 与 correlationId 仅在本视图返回，且每次进入都经 project.update 重新鉴权。普通活动视图永远看不到这些字段。"
            testId="audit-disclosure"
          />
        </div>
      }
    >
      {status === "denied" ? (
        <Empty
          title="无权查看审计明细"
          body="服务端拒绝了本次重新鉴权。正在返回普通活动视图；那里只有最小披露的安全投影。"
          icon="shield"
          testId="audit-denied"
        />
      ) : status === "loading" ? (
        <Empty
          title="正在重新鉴权并加载"
          body="审计明细每次进入都要经服务端 project.update 重新鉴权，请稍候。"
          icon="shield"
          testId="audit-loading"
        />
      ) : status === "failed" ? (
        <Empty
          title="审计明细加载失败"
          body="读取失败不会降级展示残缺投影。可以重试；若持续失败，请检查服务与权限。"
          icon="shield"
          testId="audit-failed"
          action={
            <Button label="重试" icon="refresh" onClick={applyFilters} />
          }
        />
      ) : records.length === 0 ? (
        <Empty
          title="没有符合筛选的审计事件"
          body="放宽操作者、被代表者、客户端或请求 ID 再试；成功命令才会产生审计事件。"
          icon="shield"
          testId="audit-empty"
        />
      ) : (
        <Card
          title="审计流水"
          sub={`${records.length} 条 · 每次进入重新鉴权`}
          className={tableEnter.className}
          style={tableEnter.style}
          actions={<Badge label="含请求身份关联" tone="warn" dot={false} />}
          testId="audit-ledger"
        >
        <div className="cx-tablewrap cx-gov-tablewrap">
          <table className="cx-table cx-gov-table">
            <caption className="cx-sr-only">审计明细</caption>
            <thead>
              <tr>
                <th scope="col">修订</th>
                <th scope="col">动作</th>
                <th scope="col">对象</th>
                <th scope="col">操作者与身份</th>
                <th scope="col">请求关联</th>
                <th scope="col">时间</th>
              </tr>
            </thead>
            <tbody>
              {records.map((event, index) => {
                const target = entityTitle(model, event);
                const actorName = displayName(event.actor.actorDisplayName);
                const representedName = displayName(
                  event.actor.onBehalfOfDisplayName,
                );
                const row = rise(motion, Math.min(index, 8));
                return (
                  <tr
                    key={event.sequence}
                    className={row.className}
                    style={row.style}
                    data-actor={event.actor.actorKind}
                    data-testid={`audit-row-${event.sequence}`}
                  >
                    <TableCell label="修订">
                      <div>
                        <span className="cx-mono">{`r${event.revision}`}</span>
                        <div className="cx-cell-sub cx-mono">{`#${event.sequence}`}</div>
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
                            <IdTag id={event.entityId} />
                          )
                        ) : (
                          <EntityLink
                            projectId={projectId}
                            ref={target.ref}
                            actions={actions}
                            className="cx-link"
                            testId={`audit-entity-${event.sequence}`}
                            ariaLabel={`${entityTypeLabel(event.entityType)}：${target.title}`}
                          >
                            {target.title}
                          </EntityLink>
                        )}
                      </div>
                    </TableCell>
                    <TableCell label="操作者与身份">
                      <div>
                        <div className="cx-cell-inline">
                          <Badge
                            label={actorKindLabel(event.actor.actorKind)}
                            tone={event.actor.actorKind === "agent" ? "accent" : "mute"}
                            dot={false}
                          />
                          {actorName === null ? null : (
                            <span className="cx-cell-title">{actorName}</span>
                          )}
                          <IdTag id={event.actor.actorId} />
                        </div>
                        {event.actor.onBehalfOf === null ? null : (
                          <div className="cx-cell-sub">
                            {"代表 "}
                            {representedName === null ? null : (
                              <span>{representedName}</span>
                            )}
                            <IdTag id={event.actor.onBehalfOf.id} />
                            {" 操作"}
                          </div>
                        )}
                        <div className="cx-cell-sub cx-mono">
                          {`authSubject ${event.actor.authSubject}`}
                        </div>
                      </div>
                    </TableCell>
                    <TableCell label="请求关联">
                      <div>
                        <div className="cx-cell-sub cx-mono">{`client ${event.actor.clientId}`}</div>
                        <div className="cx-cell-sub cx-mono">{`request ${event.actor.requestId}`}</div>
                        <div className="cx-cell-sub cx-mono">{`correlation ${event.actor.correlationId}`}</div>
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

      {nextCursor === null ? null : (
        <div className="cx-pager">
          <Button
            label="加载更早事件"
            size="sm"
            variant="ghost"
            testId="audit-more"
            disabled={status === "loading"}
            onClick={() => {
              void actions.loadAuditDetails(query, "append");
            }}
          />
          <span className="cx-pager__meta">有界分页：继续加载不会跨越本项目</span>
        </div>
      )}
    </PageTemplate>
  );
}