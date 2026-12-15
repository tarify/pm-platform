import { useEffect, useMemo, useRef } from "react";
import { flushSync } from "react-dom";
import type { ConsoleActions, ConsoleModel } from "../../contracts.js";
import type { ApiRelease } from "@pm-platform/sdk";
import { dataOf } from "../../views/shared.js";
import { rememberDialogTrigger } from "../../ui/drawer.js";
import { Icon } from "../../ui/react/Icon.js";
import { formatDate, shortId } from "../../ui/format.js";
import { dispositionLabel, membershipRoleLabel } from "../../ui/labels.js";
import { EntityLink } from "./links.js";
import { LineageBar } from "./LineageBar.js";
import { buildLineage } from "./lineage.js";
import { AnimatedStat, rise } from "./motion-ui.js";
import { useMotionEnabled } from "./motion.js";
import { PageTemplate } from "./PageTemplate.js";
import { useEntityFocus } from "./focus.js";
import {
  evaluateReleaseChecks,
  type ReleaseCheckState,
} from "./release-checks.js";
import { releaseItemPartition } from "./release-partition.js";
import { useScrollMemory, useViewState, viewStateKey } from "./view-state.js";
import {
  Badge,
  Button,
  Card,
  Dot,
  Empty,
  Filters,
  IdTag,
  Muted,
  Progress,
  Segmented,
  StatusBadge,
} from "./widgets.js";

const PAGE_SIZE = 20;

interface ReleasesViewState {
  readonly keyword: string;
  readonly status: string;
  readonly focusedId: string | null;
  readonly expanded: Readonly<Record<string, boolean>>;
  readonly page: number;
}

const RELEASES_VIEW_DEFAULTS: ReleasesViewState = {
  keyword: "",
  status: "all",
  focusedId: null,
  expanded: {},
  page: 0,
};

/** Newest preparation first; the order is a view rule, never stored. */
function sortReleasesNewestFirst(releases: readonly ApiRelease[]): ApiRelease[] {
  return [...releases].sort((left, right) =>
    right.createdAt.localeCompare(left.createdAt),
  );
}

/**
 * Releases view (I031): the prototype's slice list plus a preparation checklist.
 *
 * Slices read newest first and page at 20, so a hundred plans stay scannable
 * (I0xx). Every milestone and item named in a slice links to that entity
 * (AC02), and a jump that targets a release focuses it here, opens its
 * partition and lands on the page that carries it. The open partition is the
 * release's detail body, so it carries the same four-node lineage strip as the
 * brief drawer, the item drawer and the milestone workbench. Prepare is the
 * only write every role may use; publish and cancel appear only for an owner.
 */
export function ReleasesView({
  model,
  actions,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
}) {
  const projectId = model.projectId ?? "";
  const releases = sortReleasesNewestFirst(dataOf(model.releases));
  const milestones = dataOf(model.milestones);
  const items = dataOf(model.items);
  const briefs = dataOf(model.briefs);
  const milestoneNames = new Map(
    milestones.map((milestone) => [milestone.id, milestone.name]),
  );
  const itemTitles = new Map(items.map((item) => [item.id, item.title]));
  const [state, patch] = useViewState<ReleasesViewState>(
    viewStateKey(projectId, "releases"),
    RELEASES_VIEW_DEFAULTS,
  );
  useScrollMemory(viewStateKey(projectId, "releases"));
  const { keyword, status, focusedId, expanded, page } = state;

  useEntityFocus("release", (id) => {
    const index = releases.findIndex((release) => release.id === id);
    patch({
      focusedId: id,
      keyword: "",
      status: "all",
      expanded: { ...expanded, [id]: true },
      page: index < 0 ? 0 : Math.floor(index / PAGE_SIZE),
    });
  });

  const needle = keyword.trim().toLowerCase();
  const visible = releases.filter((release) => {
    if (status !== "all" && release.status !== status) {
      return false;
    }
    return (
      needle === "" ||
      `${release.version} ${release.notes ?? ""}`.toLowerCase().includes(needle)
    );
  });
  const pageCount = Math.max(1, Math.ceil(visible.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const pageStart = safePage * PAGE_SIZE;
  const pageItems = visible.slice(pageStart, pageStart + PAGE_SIZE);
  const prepared = releases.filter((release) => release.status === "prepared");
  const published = releases.filter((release) => release.status === "published");
  const cancelled = releases.filter((release) => release.status === "discarded");
  const releasedMilestoneIds = new Set(
    releases
      .filter((release) => release.status !== "discarded")
      .map((release) => release.milestoneId),
  );
  // One slice per milestone: a new prepare only has a target while an open
  // milestone remains without one.
  const eligibleMilestones = milestones.filter(
    (milestone) =>
      milestone.status === "open" && !releasedMilestoneIds.has(milestone.id),
  );
  const prepareAvailable =
    model.milestones.complete === false ||
    model.releases.complete === false ||
    eligibleMilestones.length > 0;
  const canPublish =
    model.capabilities?.actions.includes("release.publish") === true;
  // Publish time is carried by the audit event, not the release snapshot.
  const publishedAt = new Map<string, string>();
  for (const event of model.activity.records) {
    if (event.action !== "release.publish" || event.entityId === null) {
      continue;
    }
    const prior = publishedAt.get(event.entityId);
    if (prior === undefined || event.occurredAt > prior) {
      publishedAt.set(event.entityId, event.occurredAt);
    }
  }
  const openPublish = (releaseId: string): void => {
    rememberDialogTrigger("publish-release");
    actions.openDialog({ type: "release-publish", releaseId });
  };
  const openDiscard = (releaseId: string): void => {
    rememberDialogTrigger("discard-release");
    actions.openDialog({ type: "release-discard", releaseId });
  };

  /**
   * The 发布检查 card evaluates one concrete slice: the release the user
   * focused, otherwise the first one on screen. Saying which release it judges
   * keeps the four checks honest — they are derived from that release's own
   * partition, milestone and tag, never a generic green tick.
   */
  const checkTarget =
    (focusedId === null
      ? undefined
      : releases.find((release) => release.id === focusedId)) ??
    visible[0] ??
    releases[0] ??
    null;
  const checks = useMemo(
    () =>
      checkTarget === null
        ? []
        : evaluateReleaseChecks(checkTarget, items, briefs),
    [checkTarget, items, briefs],
  );
  const passed = checks.filter((check) => check.state === "ok").length;

  /**
   * A check only animates when its own state changed for the same release:
   * mounting the view, or switching to another release, shows the result
   * without replaying a confirmation nobody triggered.
   */
  const animate = useMotionEnabled();
  const previousChecks = useRef(new Map<string, ReleaseCheckState>());
  const justChanged = (checkId: string, state: ReleaseCheckState): boolean => {
    if (!animate || checkTarget === null) {
      return false;
    }
    const before = previousChecks.current.get(`${checkTarget.id}:${checkId}`);
    return before !== undefined && before !== state;
  };
  useEffect(() => {
    const next = new Map<string, ReleaseCheckState>();
    for (const check of checks) {
      next.set(`${checkTarget?.id ?? ""}:${check.id}`, check.state);
    }
    previousChecks.current = next;
  }, [checks, checkTarget]);

  const openPrepare = (): void => {
    rememberDialogTrigger("prepare-release");
    actions.openDialog({ type: "release-prepare" });
  };

  const listEnter = rise(animate, 4);
  const sideEnter = rise(animate, 5);

  return (
    <PageTemplate
      section="releases"
      eyebrow="交付"
      title="发布"
      description={`${prepared.length} 个待发布：最新在前、按状态收窄，逐个确认切片。每个工作项要么被包含，要么带理由被排除。`}
      actions={
        <span
          className="cx-inline"
          title={
            prepareAvailable
              ? undefined
              : "所有开放里程碑都已有切片；先发布或取消已有切片。"
          }
        >
          <Button
            label="准备发布"
            variant="primary"
            icon="plus"
            testId="prepare-release"
            disabled={!prepareAvailable && model.releases.complete}
            onClick={openPrepare}
          />
          {!prepareAvailable && model.releases.complete ? (
            <Muted>没有可准备的开放里程碑。</Muted>
          ) : null}
        </span>
      }
      toolbar={
        releases.length === 0 ? null : (
          <div className="cx-stack cx-stack--tight">
            <div className="cx-stats cx-stats--pulse" data-testid="release-pulse">
              <AnimatedStat
                label="发布切片"
                value={releases.length}
                hint="按创建时间倒序排列"
                tone="accent"
                index={0}
                motion={animate}
                testId="release-stat-total"
              />
              <AnimatedStat
                label="待发布"
                value={prepared.length}
                hint="拥有者确认后发布"
                tone="warn"
                index={1}
                motion={animate}
                testId="release-stat-prepared"
              />
              <AnimatedStat
                label="已发布"
                value={published.length}
                hint="里程碑已冻结"
                tone="ok"
                index={2}
                motion={animate}
                testId="release-stat-published"
              />
              <AnimatedStat
                label="已取消"
                value={cancelled.length}
                hint="可重新准备"
                tone="danger"
                index={3}
                motion={animate}
                testId="release-stat-cancelled"
              />
            </div>
            <Filters meta={`显示 ${visible.length} / ${releases.length}`}>
              <input
                className="cx-input"
                type="search"
                placeholder="搜索版本或说明"
                value={keyword}
                data-testid="release-keyword"
                aria-label="搜索发布"
                onChange={(event) => {
                  const next = event.target.value;
                  flushSync(() => {
                    patch({ keyword: next, page: 0 });
                  });
                }}
              />
              <Segmented
                options={[
                  { value: "all", label: "全部", count: releases.length },
                  { value: "prepared", label: "待发布", count: prepared.length },
                  { value: "published", label: "已发布", count: published.length },
                  { value: "discarded", label: "已取消", count: cancelled.length },
                ]}
                value={status}
                testIdPrefix="release-filter"
                ariaLabel="按状态筛选发布"
                onChange={(value) => {
                  flushSync(() => {
                    patch({ status: value, page: 0 });
                  });
                }}
              />
            </Filters>
          </div>
        )
      }
      footer={
        visible.length <= PAGE_SIZE ? undefined : (
          <div className="cx-pager">
            <Button
              label="上一页"
              size="sm"
              variant="ghost"
              testId="release-prev"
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
              testId="release-next"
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
        )
      }
    >
      {releases.length === 0 ? (
        <Empty
          title="尚未准备发布"
          body="先完成一些工作，再决定里程碑中哪个确切的切片应当成为发布。"
          icon="releases"
          action={<Button label="准备第一个发布" icon="plus" onClick={openPrepare} />}
        />
      ) : (
        <div className="cx-grid cx-grid--wide">
          <div
            className={`cx-release-list${listEnter.className === undefined ? "" : ` ${listEnter.className}`}`}
            style={listEnter.style}
          >
            <Card
              title="发布切片"
              sub={`${visible.length} 个 · 第 ${safePage + 1} / ${pageCount} 页`}
            >
              {visible.length === 0 ? (
                <Empty
                  title="没有符合筛选的发布"
                  body="放宽关键词或状态再试。"
                  icon="releases"
                />
              ) : (
                <div className="cx-list">
                  {pageItems.map((release) => {
                    const isOpen = expanded[release.id] === true;
                    const publishedOn = publishedAt.get(release.id);
                    const partition = releaseItemPartition(release, items);
                    return (
                      <div
                        className={`cx-list__row is-clickable cx-release-row${
                          focusedId === release.id ? " is-active" : ""
                        }`}
                        data-status={release.status}
                        key={release.id}
                        data-testid={`release-row-${release.id}`}
                        onClick={(event) => {
                          const target = event.target;
                          if (!(target instanceof Element)) {
                            return;
                          }
                          // Links, the partition summary and row actions keep
                          // their own behavior; the rest of the row toggles the
                          // release's detail and points the check card at it.
                          if (
                            target.closest(
                              "a, button, summary, details, input, select, textarea, label",
                            ) !== null
                          ) {
                            return;
                          }
                          flushSync(() => {
                            patch({
                              focusedId: release.id,
                              expanded: {
                                ...expanded,
                                [release.id]: expanded[release.id] !== true,
                              },
                            });
                          });
                        }}
                      >
                        <span className="cx-list__main">
                          <span className="cx-release-row__head">
                            <span className="cx-list__title cx-release-row__title">
                              <span className="cx-mono cx-release-version">
                                {release.version}
                              </span>
                              <EntityLink
                                projectId={projectId}
                                ref={{ type: "milestone", id: release.milestoneId }}
                                actions={actions}
                                className="cx-link"
                                testId={`release-milestone-link-${release.id}`}
                                ariaLabel={`里程碑：${
                                  milestoneNames.get(release.milestoneId) ??
                                  shortId(release.milestoneId)
                                }`}
                              >
                                {milestoneNames.get(release.milestoneId) ??
                                  shortId(release.milestoneId)}
                              </EntityLink>
                            </span>
                            <StatusBadge status={release.status} />
                          </span>
                          <span className="cx-release-meta">
                            <span className="cx-release-meta__item">
                              {`收录 ${partition.includedItemIds.length}`}
                            </span>
                            <span className="cx-release-meta__item">
                              {`排除 ${partition.excludedItems.length}`}
                            </span>
                            <span className="cx-release-meta__item">
                              {`准备于 ${formatDate(release.createdAt)}`}
                            </span>
                            {release.status === "published" &&
                            publishedOn !== undefined ? (
                              <span className="cx-release-meta__item cx-release-meta__item--ok">
                                {`发布于 ${formatDate(publishedOn)}`}
                              </span>
                            ) : null}
                          </span>
                          <details
                            className="cx-partition"
                            open={isOpen}
                            onToggle={(event) => {
                              const next = event.currentTarget.open;
                              flushSync(() => {
                                patch({
                                  focusedId: next ? release.id : focusedId,
                                  expanded: { ...expanded, [release.id]: next },
                                });
                              });
                            }}
                          >
                            <summary className="cx-link">
                              {`工作项分区（包含 ${partition.includedItemIds.length} · 排除 ${partition.excludedItems.length}）`}
                            </summary>
                            {isOpen ? (
                              <div className="cx-partition__lineage">
                                <LineageBar
                                  segments={buildLineage(model, {
                                    type: "release",
                                    id: release.id,
                                  })}
                                  actions={actions}
                                />
                              </div>
                            ) : null}
                            <div className="cx-grid cx-grid--half cx-partition__grid">
                              <div>
                                <p className="cx-sec__title">{dispositionLabel("include")}</p>
                                {partition.includedItemIds.length === 0 ? (
                                  <Muted>没有包含的工作项。</Muted>
                                ) : (
                                  <div className="cx-list">
                                    {partition.includedItemIds.map((itemId) => (
                                      <div className="cx-list__row" key={itemId}>
                                        <span className="cx-list__main">
                                          <EntityLink
                                            projectId={projectId}
                                            ref={{ type: "item", id: itemId }}
                                            actions={actions}
                                            className="cx-link"
                                            testId={`release-include-link-${release.id}-${itemId}`}
                                          >
                                            {itemTitles.get(itemId) ?? shortId(itemId)}
                                          </EntityLink>
                                        </span>
                                        <IdTag id={itemId} />
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </div>
                              <div>
                                <p className="cx-sec__title">{dispositionLabel("exclude")}</p>
                                {partition.excludedItems.length === 0 ? (
                                  <Muted>没有排除的工作项。</Muted>
                                ) : (
                                  <div className="cx-list">
                                    {partition.excludedItems.map((exclusion) => (
                                      <div className="cx-list__row" key={exclusion.itemId}>
                                        <span className="cx-list__main">
                                          <EntityLink
                                            projectId={projectId}
                                            ref={{ type: "item", id: exclusion.itemId }}
                                            actions={actions}
                                            className="cx-link"
                                            testId={`release-exclude-link-${release.id}-${exclusion.itemId}`}
                                          >
                                            {itemTitles.get(exclusion.itemId) ??
                                              shortId(exclusion.itemId)}
                                          </EntityLink>
                                          <span className="cx-cell-sub">
                                            {exclusion.reason}
                                          </span>
                                        </span>
                                        <IdTag id={exclusion.itemId} />
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </div>
                            </div>
                          </details>
                        </span>
                        <span className="cx-inline cx-release-row__actions">
                          {canPublish && release.status === "prepared" ? (
                            <>
                              <Button
                                size="sm"
                                label="发布"
                                testId={`release-publish-${release.id}`}
                                onClick={() => {
                                  openPublish(release.id);
                                }}
                              />
                              <Button
                                size="sm"
                                variant="danger"
                                label="取消发布"
                                testId={`release-discard-${release.id}`}
                                onClick={() => {
                                  openDiscard(release.id);
                                }}
                              />
                            </>
                          ) : null}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </Card>
          </div>

          <div
            className={`cx-stack cx-release-side${sideEnter.className === undefined ? "" : ` ${sideEnter.className}`}`}
            style={sideEnter.style}
          >
            <Card
              title="发布检查"
              sub={
                checkTarget === null
                  ? "准备前的四条自检"
                  : `针对 ${checkTarget.version} · ${passed}/${checks.length} 项通过`
              }
            >
              {checkTarget === null ? (
                <Muted>还没有可以检查的发布。</Muted>
              ) : (
                <>
                  <Progress
                    className={`cx-progress--check${animate ? " cx-grow-x" : ""}`}
                    value={passed}
                    total={checks.length}
                    label="发布检查通过数"
                    testId="release-check-progress"
                  />
                  <div className="cx-list cx-block-gap">
                    {checks.map((check) => {
                      const changed = justChanged(check.id, check.state);
                      return (
                        <div
                          // A new key on a new state is what replays the
                          // one-shot feedback; the class never lingers.
                          key={`${check.id}:${check.state}`}
                          className={[
                            "cx-list__row",
                            "cx-check",
                            `is-${check.state}`,
                            changed
                              ? check.state === "ok"
                                ? "is-just-ok"
                                : "is-just-failed"
                              : null,
                          ]
                            .filter((entry): entry is string => entry !== null)
                            .join(" ")}
                          data-testid={`release-check-${check.id}`}
                          data-state={check.state}
                        >
                          <Dot
                            color={
                              check.state === "ok"
                                ? "var(--cx-ok)"
                                : "var(--cx-danger)"
                            }
                          />
                          <span className="cx-list__main">
                            <span className="cx-list__title cx-list__title--plain">
                              {check.label}
                            </span>
                            <span className="cx-cell-sub">{check.detail}</span>
                          </span>
                          <Badge
                            label={check.state === "ok" ? "已满足" : "未满足"}
                            tone={check.state === "ok" ? "ok" : "danger"}
                          />
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
              <div className="cx-block-gap">
                {checkTarget === null ? null : checkTarget.status ===
                  "published" ? (
                  <Muted>
                    {publishedAt.get(checkTarget.id) === undefined
                      ? "此切片已发布。"
                      : `已于 ${formatDate(publishedAt.get(checkTarget.id) ?? "")} 发布，里程碑已冻结。`}
                  </Muted>
                ) : checkTarget.status === "discarded" ? (
                  <Muted>此发布已取消，可以重新准备。</Muted>
                ) : canPublish ? (
                  <div className="cx-inline">
                    <Button
                      variant="primary"
                      testId="publish-release"
                      label={`发布 ${checkTarget.version}`}
                      onClick={() => {
                        openPublish(checkTarget.id);
                      }}
                    />
                    <Button
                      variant="danger"
                      testId="release-check-cancel"
                      label={`取消发布 ${checkTarget.version}`}
                      onClick={() => {
                        openDiscard(checkTarget.id);
                      }}
                    />
                  </div>
                ) : (
                  <Muted>仅拥有者可发布或取消发布。</Muted>
                )}
              </div>
            </Card>
            <Card title="权限边界">
              <p className="cx-inline">
                <Icon name="lock" size={13} />
                <Muted>
                  发布与取消发布是仅限拥有者的操作。准备只是把切片与理由摆到拥有者面前；发布不会创建 Git
                  标签或 GitHub Release，也不会部署。
                </Muted>
              </p>
              <Muted>
                {model.capabilities === null
                  ? "角色来源：尚未读取到调用方能力，按钮保持隐藏，直到服务端返回。"
                  : `角色来源：服务端 /capabilities 报告当前身份为 ${membershipRoleLabel(model.capabilities.role)}。`}
              </Muted>
            </Card>
          </div>
        </div>
      )}
    </PageTemplate>
  );
}
