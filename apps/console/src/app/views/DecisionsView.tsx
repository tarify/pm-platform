import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { ApiDecision } from "@pm-platform/sdk";
import type {
  ConsoleActions,
  ConsoleModel,
  DecisionDraft,
} from "../../contracts.js";
import { dataOf } from "../../views/shared.js";
import { attrTextOrUndefined } from "../../ui/attr.js";
import { rememberDialogTrigger } from "../../ui/drawer.js";
import { statusLabel } from "../../ui/labels.js";
import { formatDate, formatDateTime } from "../../ui/format.js";
import { Icon } from "../../ui/react/Icon.js";
import { EntityHistory } from "./EntityHistory.js";
import { EntityLink } from "./links.js";
import { AnimatedStat, rise } from "./motion-ui.js";
import { useMotionEnabled } from "./motion.js";
import { PageTemplate } from "./PageTemplate.js";
import { useDrawerFocus } from "./drawer-focus.js";
import { useEntityFocus } from "./focus.js";
import { useScrollMemory, useViewState, viewStateKey } from "./view-state.js";
import {
  Badge,
  Banner,
  Button,
  Card,
  ConflictBanner,
  Distribution,
  Dot,
  Empty,
  Filters,
  IdTag,
  IssueBanner,
  Muted,
  SectionTitle,
  Segmented,
  StatusBadge,
  TableCell,
} from "./widgets.js";

const DECISION_STATUS_FILTERS = ["all", "proposed", "accepted", "superseded"] as const;

/** One card page; the card keeps its own scroll instead of lengthening the page. */
const PAGE_SIZE = 20;

/**
 * Newest decision date first. The server returns decisions by entity ID, which
 * is not a reading order; record time and ID only break equal-date ties so the
 * list stays stable while still newest-first.
 */
function sortDecisionsNewestFirst(
  decisions: readonly ApiDecision[],
): ApiDecision[] {
  return [...decisions].sort((left, right) => {
    const byDecision = right.decidedAt.localeCompare(left.decidedAt);
    if (byDecision !== 0) {
      return byDecision;
    }
    const byCreated = right.createdAt.localeCompare(left.createdAt);
    return byCreated !== 0 ? byCreated : right.id.localeCompare(left.id);
  });
}

interface DecisionsViewState {
  readonly selectedId: string | null;
  readonly keyword: string;
  readonly status: string;
  readonly page: number;
}

const DECISIONS_VIEW_DEFAULTS: DecisionsViewState = {
  selectedId: null,
  keyword: "",
  status: "all",
  page: 0,
};

function emptyDraft(): DecisionDraft {
  return {
    id: newDecisionId(),
    title: "",
    rationale: "",
    decidedAt: "",
    status: "accepted",
  };
}

/**
 * Default decision ID. It is only a starting value the user may overwrite; when
 * Web Crypto is unavailable the field stays empty instead of falling back to a
 * predictable random source (the same rule the controller applies to keys).
 */
function newDecisionId(): string {
  const cryptoObject = (
    globalThis as { readonly crypto?: { readonly randomUUID?: () => string } }
  ).crypto;
  if (typeof cryptoObject?.randomUUID !== "function") {
    return "";
  }
  return `decision_${cryptoObject.randomUUID()}`;
}

function todayInputValue(): string {
  const now = new Date();
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  const day = String(now.getUTCDate()).padStart(2, "0");
  return `${String(now.getUTCFullYear())}-${month}-${day}`;
}

/** Conflict / failure feedback that must be stated inside the open dialog. */
function WriteFeedback({
  model,
  actions,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
}) {
  const busy = model.busy !== null;
  return (
    <>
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
    </>
  );
}

function RecordDecisionDrawer({
  model,
  actions,
  draft,
  onDraft,
  onSubmit,
  onClose,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
  draft: DecisionDraft;
  onDraft: (patch: Partial<DecisionDraft>) => void;
  onSubmit: () => void;
  onClose: () => void;
}) {
  const drawerRef = useRef<HTMLElement>(null);
  const busy = model.busy !== null;
  const blocked = busy || model.conflict !== null;
  useDrawerFocus(drawerRef, onClose);

  return (
    <>
      <div className="cx-drawer-backdrop" onClick={onClose} aria-hidden="true" />
      <aside
        className="cx-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="decision-record-title"
        data-testid="decision-record"
        ref={drawerRef}
        tabIndex={-1}
      >
        <div className="cx-drawer__head">
          <div style={{ flex: 1, minWidth: 0 }}>
            <p className="cx-head__eyebrow">治理</p>
            <h2
              className="cx-head__title"
              id="decision-record-title"
              style={{ fontSize: 16 }}
            >
              记录决策
            </h2>
            <p className="cx-cell-sub">
              一条决策记录它当时为什么成立。记录后不可修改，只能被新的决策取代。
            </p>
          </div>
          <Button
            label="关闭"
            variant="ghost"
            size="sm"
            testId="decision-record-close"
            onClick={onClose}
          />
        </div>

        <div className="cx-drawer__body">
          <WriteFeedback model={model} actions={actions} />

          <div className="cx-field">
            <label className="cx-field__label" htmlFor="decision-id">
              决策 ID
            </label>
            <input
              className="cx-input"
              id="decision-id"
              data-testid="decision-id"
              value={draft.id}
              disabled={busy}
              onChange={(event) => {
                onDraft({ id: event.target.value });
              }}
            />
            <p className="cx-field__hint" id="decision-id-hint">
              稳定的实体 ID，可按需要改成有含义的编号。
            </p>
          </div>

          <div className="cx-field">
            <label className="cx-field__label" htmlFor="decision-title">
              标题
            </label>
            <input
              className="cx-input"
              id="decision-title"
              data-testid="decision-title"
              value={draft.title}
              disabled={busy}
              onChange={(event) => {
                onDraft({ title: event.target.value });
              }}
            />
          </div>

          <div className="cx-field">
            <label className="cx-field__label" htmlFor="decision-rationale">
              理由
            </label>
            <textarea
              className="cx-textarea"
              id="decision-rationale"
              data-testid="decision-rationale"
              rows={5}
              value={draft.rationale}
              disabled={busy}
              onChange={(event) => {
                onDraft({ rationale: event.target.value });
              }}
            />
            <p className="cx-field__hint">
              写下当时的约束与取舍；后来的读者靠它理解为什么。
            </p>
          </div>

          <div className="cx-field">
            <label className="cx-field__label" htmlFor="decision-decided-at">
              决定时间
            </label>
            <input
              className="cx-input"
              id="decision-decided-at"
              data-testid="decision-decided-at"
              type="date"
              value={draft.decidedAt}
              disabled={busy}
              onChange={(event) => {
                onDraft({ decidedAt: event.target.value });
              }}
            />
            <p className="cx-field__hint">按 UTC 零点记录（YYYY-MM-DD）。</p>
          </div>

          <div className="cx-field">
            <label className="cx-field__label" htmlFor="decision-status">
              状态
            </label>
            <select
              className="cx-select"
              id="decision-status"
              data-testid="decision-status"
              value={draft.status}
              disabled={busy}
              onChange={(event) => {
                onDraft({
                  status:
                    event.target.value === "proposed" ? "proposed" : "accepted",
                });
              }}
            >
              <option value="accepted">已接受</option>
              <option value="proposed">待决策</option>
            </select>
            <p className="cx-field__hint">
              「已被取代」只能由取代命令产生，不能在记录时直接选择。
            </p>
          </div>
        </div>

        <div className="cx-drawer__foot">
          <Button
            label="记录决策"
            variant="primary"
            icon="check"
            testId="decision-submit"
            disabled={blocked}
            onClick={onSubmit}
          />
          <Button
            label="取消"
            variant="ghost"
            size="sm"
            testId="decision-cancel"
            onClick={onClose}
          />
          {model.conflict === null ? null : (
            <Muted>刷新项目后才能再次提交。</Muted>
          )}
        </div>
      </aside>
    </>
  );
}

function SupersedeDrawer({
  model,
  actions,
  decision,
  onConfirm,
  onClose,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
  decision: ApiDecision;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const drawerRef = useRef<HTMLElement>(null);
  const busy = model.busy !== null;
  const blocked = busy || model.conflict !== null;
  useDrawerFocus(drawerRef, onClose);

  return (
    <>
      <div className="cx-drawer-backdrop" onClick={onClose} aria-hidden="true" />
      <aside
        className="cx-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="decision-supersede-title"
        data-testid="decision-supersede"
        ref={drawerRef}
        tabIndex={-1}
      >
        <div className="cx-drawer__head">
          <div style={{ flex: 1, minWidth: 0 }}>
            <p className="cx-head__eyebrow">治理</p>
            <h2
              className="cx-head__title"
              id="decision-supersede-title"
              style={{ fontSize: 16 }}
            >
              取代这条决策？
            </h2>
            <p className="cx-cell-sub">{decision.title}</p>
          </div>
          <Button
            label="关闭"
            variant="ghost"
            size="sm"
            testId="decision-supersede-close"
            onClick={onClose}
          />
        </div>

        <div className="cx-drawer__body">
          <WriteFeedback model={model} actions={actions} />
          <Banner
            tone="warn"
            icon="alert"
            title="取代不可撤销"
            message="这条决策会被标记为「已被取代」，原文与理由仍然保留，但不再代表当前结论。"
            meta="命令：取代决策"
          />
          <p className="cx-cell-sub">
            请先记录一条新的决策来承载现在的结论，再取代旧的这一条。
          </p>
        </div>

        <div className="cx-drawer__foot">
          <Button
            label="确认取代"
            variant="danger"
            testId="decision-supersede-confirm"
            disabled={blocked}
            onClick={onConfirm}
          />
          <Button
            label="取消"
            variant="ghost"
            size="sm"
            testId="decision-supersede-cancel"
            onClick={onClose}
          />
        </div>
      </aside>
    </>
  );
}

function DecisionDrawer({
  model,
  actions,
  decision,
  briefs,
  onClose,
  onSupersede,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
  decision: ApiDecision;
  briefs: readonly { readonly id: string; readonly title: string }[];
  onClose: () => void;
  onSupersede: () => void;
}) {
  const drawerRef = useRef<HTMLElement>(null);
  const projectId = model.projectId ?? "";
  const busy = model.busy !== null;
  useDrawerFocus(drawerRef, onClose);

  return (
    <>
      <div className="cx-drawer-backdrop" onClick={onClose} aria-hidden="true" />
      <aside
        className="cx-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby={`decision-title-${decision.id}`}
        data-testid="decision-detail"
        ref={drawerRef}
        tabIndex={-1}
      >
        <div className="cx-drawer__head">
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <StatusBadge status={decision.status} />
              <IdTag id={decision.id} />
            </div>
            <h2
              className="cx-head__title"
              id={`decision-title-${decision.id}`}
              style={{ fontSize: 16 }}
            >
              {decision.title}
            </h2>
            <p className="cx-cell-sub">
              {`决定于 ${formatDate(decision.decidedAt)} · 记录于 ${formatDateTime(
                decision.createdAt,
              )}`}
            </p>
          </div>
          <Button
            label="关闭"
            variant="ghost"
            size="sm"
            testId="decision-close"
            onClick={onClose}
          />
        </div>

        <div className="cx-drawer__body">
          <section aria-labelledby={`decision-rationale-${decision.id}`}>
            <SectionTitle id={`decision-rationale-${decision.id}`}>理由</SectionTitle>
            <blockquote className="cx-quote">{decision.rationale}</blockquote>
          </section>

          <section aria-labelledby={`decision-briefs-${decision.id}`}>
            <SectionTitle id={`decision-briefs-${decision.id}`}>关联前置资产</SectionTitle>
            {briefs.length === 0 ? (
              <Muted>没有前置资产引用这条决策。在前置资产里关联决策后，这里会显示来源。</Muted>
            ) : (
              <div className="cx-list">
                {briefs.map((brief) => (
                  <div className="cx-list__row" key={brief.id}>
                    <span className="cx-list__main">
                      <EntityLink
                        projectId={projectId}
                        ref={{ type: "brief", id: brief.id }}
                        actions={actions}
                        className="cx-link"
                        testId={`decision-brief-link-${brief.id}`}
                      >
                        {brief.title}
                      </EntityLink>
                    </span>
                    <IdTag id={brief.id} />
                  </div>
                ))}
              </div>
            )}
          </section>

          <EntityHistory
            model={model}
            actions={actions}
            entityType="decision"
            entityId={decision.id}
            testId={`decision-history-${decision.id}`}
          />
        </div>

        <div className="cx-drawer__foot">
          {decision.status === "superseded" ? (
            <Muted>这条决策已被取代，不再代表当前结论。</Muted>
          ) : (
            <Button
              label="取代决策"
              variant="danger"
              size="sm"
              testId={`decision-supersede-${decision.id}`}
              disabled={busy}
              onClick={onSupersede}
            />
          )}
        </div>
      </aside>
    </>
  );
}

/**
 * Decisions view (I033 AC01): the project's decision log.
 *
 * The console only offers what the API offers — record and supersede. A 409
 * states the server revision in place, keeps the draft and blocks re-submission
 * until the user refreshes; a 403 is shown in place and never retried.
 */
export function DecisionsView({
  model,
  actions,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
}) {
  const projectId = model.projectId ?? "";
  const decisions = sortDecisionsNewestFirst(dataOf(model.decisions));
  const briefs = dataOf(model.briefs);
  const [state, patch] = useViewState<DecisionsViewState>(
    viewStateKey(projectId, "decisions"),
    DECISIONS_VIEW_DEFAULTS,
  );
  useScrollMemory(viewStateKey(projectId, "decisions"));
  const { selectedId, keyword, status, page } = state;

  const [recordOpen, setRecordOpen] = useState(false);
  const [draft, setDraft] = useState<DecisionDraft>(() => emptyDraft());
  const [pendingRecordId, setPendingRecordId] = useState<string | null>(null);
  const [supersedeId, setSupersedeId] = useState<string | null>(null);
  const [pendingSupersedeId, setPendingSupersedeId] = useState<string | null>(
    null,
  );

  useEntityFocus("decision", (id) => {
    const index = decisions.findIndex((decision) => decision.id === id);
    // A jump lands on the page that carries the decision; filters are relaxed
    // only when they would hide the requested row.
    const target = index < 0 ? undefined : decisions[index];
    const hiddenByFilter =
      target === undefined ||
      (status !== "all" && target.status !== status) ||
      (keyword.trim() !== "" &&
        !`${target.title} ${target.rationale}`.toLowerCase().includes(
          keyword.trim().toLowerCase(),
        ));
    patch({
      selectedId: id,
      page: index < 0 ? 0 : Math.floor(index / PAGE_SIZE),
      ...(hiddenByFilter ? { keyword: "", status: "all" } : {}),
    });
  });

  const selected = decisions.find((decision) => decision.id === selectedId) ?? null;
  const supersedeTarget =
    supersedeId === null
      ? null
      : (decisions.find((decision) => decision.id === supersedeId) ?? null);
  const needle = keyword.trim().toLowerCase();
  const visible = decisions.filter((decision) => {
    if (status !== "all" && decision.status !== status) {
      return false;
    }
    return (
      needle === "" ||
      decision.title.toLowerCase().includes(needle) ||
      decision.rationale.toLowerCase().includes(needle)
    );
  });
  const pageCount = Math.max(1, Math.ceil(visible.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const pageIds = new Set(
    visible
      .slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE)
      .map((decision) => decision.id),
  );

  // A new page or a new narrowing starts at the top of the card's own scroll
  // area; otherwise the inner scroll position would point at the previous page.
  const scrollRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (scrollRef.current !== null) {
      scrollRef.current.scrollTop = 0;
    }
  }, [safePage, keyword, status]);

  // A write is only treated as successful when the controller finished without a
  // conflict or an issue and the new state is actually in the model.
  useEffect(() => {
    if (pendingRecordId === null || model.busy !== null) {
      return;
    }
    if (model.conflict !== null || model.issue !== null) {
      setPendingRecordId(null);
      return;
    }
    if (decisions.some((decision) => decision.id === pendingRecordId)) {
      setPendingRecordId(null);
      setRecordOpen(false);
      setDraft(emptyDraft());
    }
  }, [pendingRecordId, model.busy, model.conflict, model.issue, decisions]);

  useEffect(() => {
    if (pendingSupersedeId === null || model.busy !== null) {
      return;
    }
    if (model.conflict !== null || model.issue !== null) {
      setPendingSupersedeId(null);
      return;
    }
    const target = decisions.find(
      (decision) => decision.id === pendingSupersedeId,
    );
    if (target?.status === "superseded") {
      setPendingSupersedeId(null);
      setSupersedeId(null);
    }
  }, [pendingSupersedeId, model.busy, model.conflict, model.issue, decisions]);

  const openRecord = (): void => {
    rememberDialogTrigger("new-decision");
    setDraft({ ...emptyDraft(), decidedAt: todayInputValue() });
    setRecordOpen(true);
  };

  const briefsOf = (decisionId: string) =>
    briefs.filter((brief) => brief.decisionIds.includes(decisionId));

  const counts = {
    all: decisions.length,
    proposed: decisions.filter((entry) => entry.status === "proposed").length,
    accepted: decisions.filter((entry) => entry.status === "accepted").length,
    superseded: decisions.filter((entry) => entry.status === "superseded").length,
  };

  const motion = useMotionEnabled();
  const heroEnter = rise(motion, 0);
  const tableEnter = rise(motion, 4);
  const sideEnter = rise(motion, 5);

  return (
    <PageTemplate
      section="decisions"
      eyebrow="治理"
      title="决策"
      description="为什么是这样，而不是那样。最新的决定在前；每条决策保留当时的理由，结论变了就记录新的并取代旧的。"
      actions={
        <Button
          label="记录决策"
          variant="primary"
          icon="plus"
          testId="new-decision"
          onClick={openRecord}
        />
      }
      lineage={
        counts.proposed === 0 ? undefined : (
          <section
            className={`cx-hero${motion ? " is-motion" : ""}${
              heroEnter.className === undefined ? "" : ` ${heroEnter.className}`
            }`}
            style={heroEnter.style}
            aria-label="治理焦点"
            data-testid="decision-focus"
          >
            <span className="cx-hero__glow" aria-hidden="true" />
            <span className="cx-hero__icon" aria-hidden="true">
              <Icon name="shield" size={18} />
            </span>
            <div className="cx-hero__copy">
              <p className="cx-hero__eyebrow">治理焦点</p>
              <p className="cx-hero__title">{`${counts.proposed} 条决策待拍板`}</p>
              <p className="cx-hero__detail">
                决策记录当时的理由，不可修改；结论变化时记录新的并取代旧的。
              </p>
            </div>
            <Button
              label="查看待决策"
              size="sm"
              className="cx-hero__action"
              testId="decision-focus-proposed"
              onClick={() => {
                flushSync(() => {
                  patch({ status: "proposed" });
                });
              }}
            />
          </section>
        )
      }
      toolbar={
        decisions.length === 0 ? null : (
          <div className="cx-stack cx-stack--tight">
            <div className="cx-stats cx-stats--pulse" data-testid="decision-pulse">
              <AnimatedStat
                label="记录总数"
                value={counts.all}
                hint={
                  model.decisions.complete
                    ? "只追加的决策日志"
                    : "有界窗口内的决策"
                }
                tone="accent"
                index={0}
                motion={motion}
              />
              <AnimatedStat
                label="待决策"
                value={counts.proposed}
                hint="等待拍板的开放结论"
                tone="warn"
                index={1}
                motion={motion}
              />
              <AnimatedStat
                label="已接受"
                value={counts.accepted}
                hint="当前生效的结论"
                tone="ok"
                index={2}
                motion={motion}
              />
              <AnimatedStat
                label="已被取代"
                value={counts.superseded}
                hint="保留原文与理由"
                tone="mute"
                index={3}
                motion={motion}
              />
            </div>
            <Filters meta={`显示 ${visible.length} / ${decisions.length}`}>
              <input
                className="cx-input"
                type="search"
                placeholder="搜索标题或理由"
                value={keyword}
                data-testid="decision-keyword"
                aria-label="搜索决策"
                onChange={(event) => {
                  const next = event.target.value;
                  flushSync(() => {
                    patch({ keyword: next, page: 0 });
                  });
                }}
              />
              <Segmented
                ariaLabel="按状态筛选决策"
                testIdPrefix="decision-filter"
                value={status}
                onChange={(next) => {
                  flushSync(() => {
                    patch({ status: next, page: 0 });
                  });
                }}
                options={DECISION_STATUS_FILTERS.map((value) => ({
                  value,
                  label: value === "all" ? "全部" : statusLabel(value),
                  count: counts[value],
                }))}
              />
            </Filters>
          </div>
        )
      }
      footer={
        model.decisions.complete ? null : (
          <Banner
            tone="warn"
            icon="info"
            title="显示的是有界窗口"
            message="决策列表在到达末尾之前触达了安全分页上限。较早的决策未加载。"
            testId="decision-bounded"
          />
        )
      }
    >
      {decisions.length === 0 ? (
        <Empty
          title="暂无决策"
          body="记录第一条决策：写下结论、理由和决定时间。"
          icon="shield"
          testId="decision-empty"
          action={<Button label="记录第一条决策" icon="plus" onClick={openRecord} />}
        />
      ) : (
        <Card
          title="决策日志"
          sub={`${visible.length} / ${decisions.length}`}
          className={tableEnter.className}
          style={tableEnter.style}
          actions={<Badge label="只追加 · 不可修改" tone="mute" dot={false} />}
          testId="decision-ledger"
        >
        <div
          ref={scrollRef}
          className="cx-tablewrap cx-gov-tablewrap cx-gov-scroll"
        >
          <table className="cx-table cx-gov-table">
            <caption className="cx-sr-only">决策</caption>
            <thead>
              <tr>
                <th scope="col">决策</th>
                <th scope="col">状态</th>
                <th scope="col">关联前置资产</th>
                <th scope="col">决定时间</th>
                <th scope="col">更新</th>
              </tr>
            </thead>
            <tbody>
              {decisions.map((decision, index) => {
                const active = selected !== null && decision.id === selected.id;
                const linked = briefsOf(decision.id);
                const first = linked[0] ?? null;
                const hidden =
                  !visible.includes(decision) || !pageIds.has(decision.id);
                const row = rise(motion, Math.min(index, 8));
                return (
                  <tr
                    key={decision.id}
                    className={`is-clickable${active ? " is-selected" : ""}${
                      row.className === undefined ? "" : ` ${row.className}`
                    }`}
                    style={row.style}
                    data-status={decision.status}
                    data-testid={`decision-row-${decision.id}`}
                    data-decision-id={decision.id}
                    aria-selected={active}
                    hidden={hidden}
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
                      flushSync(() => {
                        patch({ selectedId: decision.id });
                      });
                    }}
                  >
                    <TableCell label="决策">
                      <div>
                        {/* The row is a pointer affordance; the title is the
                            control that makes the drawer reachable from the
                            keyboard, and it takes focus itself so closing the
                            drawer returns the user to this very button. */}
                        <button
                          type="button"
                          className="cx-cell-title cx-row-action"
                          data-testid={`decision-open-${decision.id}`}
                          title={attrTextOrUndefined(decision.title)}
                          onClick={(event) => {
                            event.currentTarget.focus();
                            flushSync(() => {
                              patch({ selectedId: decision.id });
                            });
                          }}
                        >
                          {decision.title}
                        </button>
                        <div className="cx-cell-sub">
                          <IdTag id={decision.id} /> · {decision.rationale}
                        </div>
                      </div>
                    </TableCell>
                    <TableCell label="状态">
                      <StatusBadge status={decision.status} />
                    </TableCell>
                    <TableCell label="关联前置资产">
                      {linked.length === 0 ? (
                        <Muted>未被引用</Muted>
                      ) : (
                        <span className="cx-cell-inline">
                          {`${linked.length} 条`}
                          {first === null ? null : (
                            <>
                              {" · "}
                              <EntityLink
                                projectId={projectId}
                                ref={{ type: "brief", id: first.id }}
                                actions={actions}
                                className="cx-link"
                                testId={`decision-row-brief-link-${decision.id}`}
                              >
                                {first.title}
                              </EntityLink>
                            </>
                          )}
                        </span>
                      )}
                    </TableCell>
                    <TableCell label="决定时间">
                      <Muted>{formatDate(decision.decidedAt)}</Muted>
                    </TableCell>
                    <TableCell label="更新">
                      <Muted>{formatDate(decision.updatedAt)}</Muted>
                    </TableCell>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        </Card>
      )}

      {decisions.length > 0 && visible.length === 0 ? (
        <Empty
          title="没有符合筛选的决策"
          body="放宽关键词或状态再试。"
          icon="shield"
          testId="decision-empty-filtered"
        />
      ) : null}

      {visible.length <= PAGE_SIZE ? null : (
        <div className="cx-pager cx-block-gap">
          <Button
            label="上一页"
            size="sm"
            variant="ghost"
            testId="decision-prev"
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
            testId="decision-next"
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

      {decisions.length === 0 ? null : (
        <div className="cx-grid cx-grid--half cx-block-gap">
          <Card
            title="状态分布"
            sub={`${decisions.length} 条决策`}
            className={sideEnter.className}
            style={sideEnter.style}
          >
            <Distribution
              segments={[
                {
                  key: "proposed",
                  label: "待决策",
                  count: counts.proposed,
                  color: "var(--cx-warn)",
                },
                {
                  key: "accepted",
                  label: "已接受",
                  count: counts.accepted,
                  color: "var(--cx-ok)",
                },
                {
                  key: "superseded",
                  label: "已被取代",
                  count: counts.superseded,
                  color: "var(--cx-line-2)",
                },
              ]}
              motion={motion}
              ariaLabel="决策状态分布"
              testId="decision-distribution"
              note="已被取代的决策保留原文与理由，但不再代表当前结论。"
            />
          </Card>
          <Card
            title="治理约定"
            sub="决策为什么这样成立"
            className={rise(motion, 6).className}
            style={rise(motion, 6).style}
          >
            <div className="cx-list">
              <div className="cx-list__row">
                <Dot color="var(--cx-accent)" />
                <span className="cx-list__main">
                  <span className="cx-list__title">记录当时的理由</span>
                  <span className="cx-cell-sub">
                    决策写下的是当时的约束与取舍，后来的读者靠它理解为什么。
                  </span>
                </span>
              </div>
              <div className="cx-list__row">
                <Dot color="var(--cx-warn)" />
                <span className="cx-list__main">
                  <span className="cx-list__title">记录后不可修改</span>
                  <span className="cx-cell-sub">
                    结论变化时，记录一条新的决策承载现在的结论。
                  </span>
                </span>
              </div>
              <div className="cx-list__row">
                <Dot color="var(--cx-ok)" />
                <span className="cx-list__main">
                  <span className="cx-list__title">取代保留原文</span>
                  <span className="cx-cell-sub">
                    旧决策被标记为「已被取代」，正文与理由仍然可读。
                  </span>
                </span>
              </div>
            </div>
            <p className="cx-cell-sub cx-block-gap">
              控制台只提供记录与取代两种写入；每次写入都由服务端重新鉴权。
            </p>
          </Card>
        </div>
      )}

      {selected === null ? null : (
        <DecisionDrawer
          model={model}
          actions={actions}
          decision={selected}
          briefs={briefsOf(selected.id)}
          onClose={() => {
            flushSync(() => {
              patch({ selectedId: null });
            });
          }}
          onSupersede={() => {
            setSupersedeId(selected.id);
          }}
        />
      )}

      {supersedeTarget === null ? null : (
        <SupersedeDrawer
          model={model}
          actions={actions}
          decision={supersedeTarget}
          onConfirm={() => {
            setPendingSupersedeId(supersedeTarget.id);
            void actions.supersedeDecision(supersedeTarget.id);
          }}
          onClose={() => {
            setSupersedeId(null);
          }}
        />
      )}

      {recordOpen ? (
        <RecordDecisionDrawer
          model={model}
          actions={actions}
          draft={draft}
          onSubmit={() => {
            setPendingRecordId(draft.id.trim());
            void actions.submitDecision(draft);
          }}
          onDraft={(next) => {
            setDraft((current) => ({ ...current, ...next }));
          }}
          onClose={() => {
            setRecordOpen(false);
          }}
        />
      ) : null}
    </PageTemplate>
  );
}
