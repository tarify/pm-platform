import { useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type {
  ApiMembershipListItem,
  Membership,
  MembershipRole,
} from "@pm-platform/sdk";
import type { ConsoleActions, ConsoleModel } from "../../contracts.js";
import { rememberDialogTrigger } from "../../ui/drawer.js";
import {
  membershipRoleLabel,
  membershipRoleTone,
  membershipStatusLabel,
  membershipStatusTone,
} from "../../ui/labels.js";
import { formatDateTime, shortId } from "../../ui/format.js";
import { AnimatedStat, rise } from "./motion-ui.js";
import { useMotionEnabled } from "./motion.js";
import { PageTemplate } from "./PageTemplate.js";
import { useDrawerFocus } from "./drawer-focus.js";
import { useScrollMemory, useViewState, viewStateKey } from "./view-state.js";
import {
  Badge,
  Banner,
  Button,
  Card,
  ConflictBanner,
  Distribution,
  Empty,
  Filters,
  IssueBanner,
  Muted,
  Segmented,
  TableCell,
  badgeTone,
} from "./widgets.js";

/**
 * Roles the API accepts. The list is the Core vocabulary, not a console policy:
 * the server re-authorizes every write, so the console offers every role and
 * shows the refusal in place instead of hiding an option it cannot judge.
 */
const ROLES: readonly MembershipRole[] = [
  "owner",
  "maintainer",
  "contributor",
  "viewer",
  "agent",
];

/** One sentence per role; the matrix itself lives on the server. */
const ROLE_ABILITY: Readonly<Record<MembershipRole, string>> = {
  owner: "可发布版本、签发令牌与变更项目策略。",
  maintainer: "可管理成员、记录决策、维护里程碑与准备发布。",
  contributor: "可编写前置资产与工作项。",
  viewer: "只读访问项目内容。",
  agent: "以代理身份接入，能力等同维护者。",
};

const STATUS_FILTERS = ["all", "active", "revoked"] as const;

interface MembersViewState {
  readonly keyword: string;
  readonly role: string;
  readonly status: string;
}

const MEMBERS_VIEW_DEFAULTS: MembersViewState = {
  keyword: "",
  role: "all",
  status: "all",
};

interface GrantDraft {
  readonly principalId: string;
  readonly role: MembershipRole;
}

const EMPTY_GRANT_DRAFT: GrantDraft = { principalId: "", role: "contributor" };

function RoleBadge({ role }: { role: string }) {
  return (
    <Badge
      label={membershipRoleLabel(role)}
      tone={badgeTone(membershipRoleTone(role))}
      dot={false}
    />
  );
}

function StatusBadgeOf({ status }: { status: string }) {
  return (
    <Badge
      label={membershipStatusLabel(status)}
      tone={badgeTone(membershipStatusTone(status))}
      dot={false}
    />
  );
}

/**
 * Directory display name projected by the list endpoint (I110). Absent, null or
 * blank means the principal has no name; the row then falls back to the ID
 * rather than inventing one.
 */
function principalName(membership: ApiMembershipListItem): string | null {
  const name = membership.principalDisplayName;
  return name === undefined || name === null || name.trim() === ""
    ? null
    : name;
}

/**
 * Conflict / failure feedback that must be stated inside the open dialog: a 409
 * names the server revision and keeps the draft, a 403 is shown and never
 * retried.
 */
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

function GrantDrawer({
  model,
  actions,
  draft,
  onDraft,
  onSubmit,
  onClose,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
  draft: GrantDraft;
  onDraft: (patch: Partial<GrantDraft>) => void;
  onSubmit: () => void;
  onClose: () => void;
}) {
  const drawerRef = useRef<HTMLElement>(null);
  const busy = model.busy !== null;
  const blocked = busy || model.conflict !== null;
  const directory =
    model.tenantAdmin === "granted" ? model.principalOptions : [];
  useDrawerFocus(drawerRef, onClose);

  return (
    <>
      <div className="cx-drawer-backdrop" onClick={onClose} aria-hidden="true" />
      <aside
        className="cx-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="membership-grant-title"
        data-testid="membership-grant"
        ref={drawerRef}
        tabIndex={-1}
      >
        <div className="cx-drawer__head">
          <div style={{ flex: 1, minWidth: 0 }}>
            <p className="cx-head__eyebrow">设置</p>
            <h2
              className="cx-head__title"
              id="membership-grant-title"
              style={{ fontSize: 16 }}
            >
              授予成员
            </h2>
            <p className="cx-cell-sub">
              成员关系 ID 由服务端推导；这里选择要加入项目的主体。
            </p>
          </div>
          <Button
            label="关闭"
            variant="ghost"
            size="sm"
            testId="membership-grant-close"
            onClick={onClose}
          />
        </div>

        <div className="cx-drawer__body">
          <WriteFeedback model={model} actions={actions} />

          {directory.length === 0 ? null : (
            <div className="cx-field">
              <label
                className="cx-field__label"
                htmlFor="membership-principal-select"
              >
                从成员目录选择
              </label>
              <select
                className="cx-select"
                id="membership-principal-select"
                data-testid="membership-principal-select"
                value={
                  directory.some(
                    (option) => option.principalId === draft.principalId,
                  )
                    ? draft.principalId
                    : ""
                }
                disabled={busy}
                onChange={(event) => {
                  onDraft({ principalId: event.target.value });
                }}
              >
                <option value="">手动输入</option>
                {directory.map((option) => (
                  <option key={option.principalId} value={option.principalId}>
                    {option.displayName}
                    {option.loginName === null ? "" : ` · ${option.loginName}`}
                    {option.disabled ? "（已停用）" : ""}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="cx-field">
            <label className="cx-field__label" htmlFor="membership-principal">
              主体 ID
            </label>
            <input
              className="cx-input cx-mono"
              id="membership-principal"
              data-testid="membership-principal"
              value={draft.principalId}
              disabled={busy}
              onChange={(event) => {
                onDraft({ principalId: event.target.value });
              }}
            />
            <p className="cx-field__hint">
              {directory.length === 0
                ? "当前账号不是租户管理员，无法列出成员目录；请粘贴管理员提供的主体 ID。"
                : "可从上方成员目录选择，也可直接修改主体 ID。"}
            </p>
          </div>

          <div className="cx-field">
            <label className="cx-field__label" htmlFor="membership-role">
              角色
            </label>
            <select
              className="cx-select"
              id="membership-role"
              data-testid="membership-role"
              value={draft.role}
              disabled={busy}
              onChange={(event) => {
                onDraft({ role: event.target.value as MembershipRole });
              }}
            >
              {ROLES.map((role) => (
                <option key={role} value={role}>
                  {membershipRoleLabel(role)}
                </option>
              ))}
            </select>
            <p className="cx-field__hint">
              只有拥有者可以授予或变更「拥有者」角色；服务端会重新鉴权并拒绝越权请求。
            </p>
          </div>
        </div>

        <div className="cx-drawer__foot">
          <Button
            label="授予成员"
            variant="primary"
            icon="check"
            testId="membership-grant-submit"
            disabled={blocked}
            onClick={onSubmit}
          />
          <Button
            label="取消"
            variant="ghost"
            size="sm"
            testId="membership-grant-cancel"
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

function ChangeRoleDrawer({
  model,
  actions,
  membership,
  role,
  onRole,
  onSubmit,
  onClose,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
  membership: Membership;
  role: MembershipRole;
  onRole: (role: MembershipRole) => void;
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
        aria-labelledby="membership-role-title"
        data-testid="membership-change-role"
        ref={drawerRef}
        tabIndex={-1}
      >
        <div className="cx-drawer__head">
          <div style={{ flex: 1, minWidth: 0 }}>
            <p className="cx-head__eyebrow">设置</p>
            <h2
              className="cx-head__title"
              id="membership-role-title"
              style={{ fontSize: 16 }}
            >
              变更角色
            </h2>
            <p className="cx-cell-sub cx-mono">{membership.principalId}</p>
          </div>
          <Button
            label="关闭"
            variant="ghost"
            size="sm"
            testId="membership-change-role-close"
            onClick={onClose}
          />
        </div>

        <div className="cx-drawer__body">
          <WriteFeedback model={model} actions={actions} />

          <div className="cx-field">
            <label className="cx-field__label" htmlFor="membership-next-role">
              新角色
            </label>
            <select
              className="cx-select"
              id="membership-next-role"
              data-testid="membership-next-role"
              value={role}
              disabled={busy}
              onChange={(event) => {
                onRole(event.target.value as MembershipRole);
              }}
            >
              {ROLES.map((option) => (
                <option key={option} value={option}>
                  {membershipRoleLabel(option)}
                </option>
              ))}
            </select>
            <p className="cx-field__hint">
              {`当前角色：${membershipRoleLabel(membership.role)}。把最后一个拥有者降级会被服务端拒绝，界面照原样显示该错误。`}
            </p>
          </div>
        </div>

        <div className="cx-drawer__foot">
          <Button
            label="确认变更"
            variant="primary"
            icon="check"
            testId="membership-change-role-confirm"
            disabled={blocked}
            onClick={onSubmit}
          />
          <Button
            label="取消"
            variant="ghost"
            size="sm"
            testId="membership-change-role-cancel"
            onClick={onClose}
          />
        </div>
      </aside>
    </>
  );
}

function RevokeDrawer({
  model,
  actions,
  membership,
  onConfirm,
  onClose,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
  membership: Membership;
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
        aria-labelledby="membership-revoke-title"
        data-testid="membership-revoke"
        ref={drawerRef}
        tabIndex={-1}
      >
        <div className="cx-drawer__head">
          <div style={{ flex: 1, minWidth: 0 }}>
            <p className="cx-head__eyebrow">设置</p>
            <h2
              className="cx-head__title"
              id="membership-revoke-title"
              style={{ fontSize: 16 }}
            >
              撤销这条成员？
            </h2>
            <p className="cx-cell-sub cx-mono">{membership.principalId}</p>
          </div>
          <Button
            label="关闭"
            variant="ghost"
            size="sm"
            testId="membership-revoke-close"
            onClick={onClose}
          />
        </div>

        <div className="cx-drawer__body">
          <WriteFeedback model={model} actions={actions} />
          <Banner
            tone="warn"
            icon="alert"
            title="撤销后该主体立即失去访问"
            message="这条成员会被标记为「已撤销」。服务端会保护最后一个拥有者；如果这是最后一个拥有者，命令会被拒绝并在这里显示。"
            meta="命令：撤销成员"
          />
        </div>

        <div className="cx-drawer__foot">
          <Button
            label="确认撤销"
            variant="danger"
            testId="membership-revoke-confirm"
            disabled={blocked}
            onClick={onConfirm}
          />
          <Button
            label="取消"
            variant="ghost"
            size="sm"
            testId="membership-revoke-cancel"
            onClick={onClose}
          />
        </div>
      </aside>
    </>
  );
}

/**
 * Members view (I033): the project's membership roster, in Chinese.
 *
 * The console offers exactly what the API offers — list, grant, change role,
 * revoke — and never pre-judges a permission rule it does not own: a 403 or a
 * last-owner rejection is stated in place and never retried, and a 409 names the
 * server revision while the draft stays untouched.
 *
 * The roster shows the display name the server projects with each membership
 * (I110) and falls back to the full `principalId` when the server has no name;
 * the IDs stay on screen either way, and no name is ever inferred.
 */
export function MembersView({
  model,
  actions,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
}) {
  const projectId = model.projectId ?? "";
  const [state, patch] = useViewState<MembersViewState>(
    viewStateKey(projectId, "members"),
    MEMBERS_VIEW_DEFAULTS,
  );
  useScrollMemory(viewStateKey(projectId, "members"));
  const { keyword, role, status } = state;
  const busy = model.busy !== null;

  const memberships = useMemo(
    () =>
      [...model.memberships.records].sort((left, right) => {
        // Active rows first, then owners before the rest, then by principal.
        if (left.status !== right.status) {
          return left.status === "active" ? -1 : 1;
        }
        const rank = (value: Membership): number =>
          Math.max(0, ROLES.indexOf(value.role));
        const byRole = rank(left) - rank(right);
        return byRole !== 0
          ? byRole
          : left.principalId.localeCompare(right.principalId);
      }),
    [model.memberships.records],
  );

  const [grantOpen, setGrantOpen] = useState(false);
  const [draft, setDraft] = useState<GrantDraft>(EMPTY_GRANT_DRAFT);
  const [pendingGrantPrincipal, setPendingGrantPrincipal] = useState<
    string | null
  >(null);
  const [changeRoleId, setChangeRoleId] = useState<string | null>(null);
  const [nextRole, setNextRole] = useState<MembershipRole>("contributor");
  const [pendingRole, setPendingRole] = useState<{
    readonly id: string;
    readonly role: MembershipRole;
  } | null>(null);
  const [revokeId, setRevokeId] = useState<string | null>(null);
  const [pendingRevokeId, setPendingRevokeId] = useState<string | null>(null);

  const changeRoleTarget =
    changeRoleId === null
      ? null
      : (memberships.find((entry) => entry.id === changeRoleId) ?? null);
  const revokeTarget =
    revokeId === null
      ? null
      : (memberships.find((entry) => entry.id === revokeId) ?? null);

  const needle = keyword.trim().toLowerCase();
  const visible = memberships.filter((entry) => {
    if (role !== "all" && entry.role !== role) {
      return false;
    }
    if (status !== "all" && entry.status !== status) {
      return false;
    }
    if (needle === "") {
      return true;
    }
    const name = principalName(entry);
    return (
      (name !== null && name.toLowerCase().includes(needle)) ||
      entry.principalId.toLowerCase().includes(needle) ||
      entry.id.toLowerCase().includes(needle) ||
      membershipRoleLabel(entry.role).toLowerCase().includes(needle)
    );
  });

  const counts = {
    all: memberships.length,
    active: memberships.filter((entry) => entry.status === "active").length,
    revoked: memberships.filter((entry) => entry.status === "revoked").length,
  };
  const activeMembers = memberships.filter((entry) => entry.status === "active");
  const manageCount = activeMembers.filter(
    (entry) => entry.role === "owner" || entry.role === "maintainer",
  ).length;
  const roleCount = (role: MembershipRole): number =>
    activeMembers.filter((entry) => entry.role === role).length;
  const motion = useMotionEnabled();
  const tableEnter = rise(motion, 4);
  const sideEnter = rise(motion, 5);

  // A write is only treated as successful when the controller finished without a
  // conflict or an issue and the new state is actually in the model.
  useEffect(() => {
    if (pendingGrantPrincipal === null || model.busy !== null) {
      return;
    }
    if (model.conflict !== null || model.issue !== null) {
      setPendingGrantPrincipal(null);
      return;
    }
    if (
      memberships.some(
        (entry) =>
          entry.principalId === pendingGrantPrincipal &&
          entry.status === "active",
      )
    ) {
      setPendingGrantPrincipal(null);
      setGrantOpen(false);
      setDraft(EMPTY_GRANT_DRAFT);
    }
  }, [
    pendingGrantPrincipal,
    model.busy,
    model.conflict,
    model.issue,
    memberships,
  ]);

  useEffect(() => {
    if (pendingRole === null || model.busy !== null) {
      return;
    }
    if (model.conflict !== null || model.issue !== null) {
      setPendingRole(null);
      return;
    }
    const target = memberships.find((entry) => entry.id === pendingRole.id);
    if (target?.role === pendingRole.role) {
      setPendingRole(null);
      setChangeRoleId(null);
    }
  }, [pendingRole, model.busy, model.conflict, model.issue, memberships]);

  useEffect(() => {
    if (pendingRevokeId === null || model.busy !== null) {
      return;
    }
    if (model.conflict !== null || model.issue !== null) {
      setPendingRevokeId(null);
      return;
    }
    const target = memberships.find((entry) => entry.id === pendingRevokeId);
    if (target?.status === "revoked") {
      setPendingRevokeId(null);
      setRevokeId(null);
    }
  }, [pendingRevokeId, model.busy, model.conflict, model.issue, memberships]);

  const openGrant = (): void => {
    rememberDialogTrigger("new-membership");
    setDraft(EMPTY_GRANT_DRAFT);
    setGrantOpen(true);
  };

  return (
    <PageTemplate
      section="members"
      eyebrow="设置"
      title="成员"
      description="谁对这个项目有什么权限。角色矩阵、最后一个拥有者保护与重新鉴权都在服务端；界面只呈现结果。"
      actions={
        <Button
          label="授予成员"
          variant="primary"
          icon="plus"
          testId="new-membership"
          onClick={openGrant}
        />
      }
      toolbar={
        memberships.length === 0 ? null : (
          <div className="cx-stack cx-stack--tight">
            <div
              className="cx-stats cx-stats--pulse"
              data-testid="membership-pulse"
            >
              <AnimatedStat
                label="成员总数"
                value={counts.all}
                hint={
                  model.memberships.complete
                    ? "含已撤销记录"
                    : "有界窗口内的成员"
                }
                tone="accent"
                index={0}
                motion={motion}
              />
              <AnimatedStat
                label="有效成员"
                value={counts.active}
                hint="当前可以访问项目"
                tone="ok"
                index={1}
                motion={motion}
              />
              <AnimatedStat
                label="已撤销"
                value={counts.revoked}
                hint="立即失去访问，记录保留"
                tone="mute"
                index={2}
                motion={motion}
              />
              <AnimatedStat
                label="管理角色"
                value={manageCount}
                hint="拥有者与维护者"
                tone="info"
                index={3}
                motion={motion}
              />
            </div>
            <Filters meta={`显示 ${visible.length} / ${memberships.length}`}>
              <input
                className="cx-input"
                type="search"
                placeholder="搜索名称、主体 ID、成员 ID 或角色"
                value={keyword}
                data-testid="membership-keyword"
                aria-label="搜索成员"
                onChange={(event) => {
                  const next = event.target.value;
                  flushSync(() => {
                    patch({ keyword: next });
                  });
                }}
              />
              <select
                className="cx-select"
                value={role}
                data-testid="membership-role-filter"
                aria-label="按角色筛选成员"
                onChange={(event) => {
                  const next = event.target.value;
                  flushSync(() => {
                    patch({ role: next });
                  });
                }}
              >
                <option value="all">角色：全部</option>
                {ROLES.map((option) => (
                  <option key={option} value={option}>
                    {membershipRoleLabel(option)}
                  </option>
                ))}
              </select>
              <Segmented
                ariaLabel="按状态筛选成员"
                testIdPrefix="membership-status"
                value={status}
                onChange={(next) => {
                  flushSync(() => {
                    patch({ status: next });
                  });
                }}
                options={STATUS_FILTERS.map((value) => ({
                  value,
                  label:
                    value === "all" ? "全部" : membershipStatusLabel(value),
                  count: counts[value],
                }))}
              />
            </Filters>
          </div>
        )
      }
      footer={
        <div className="cx-stack">
          <Banner
            tone="info"
            icon="lock"
            title="只有拥有者与维护者可以管理成员"
            message="成员写入由服务端按 project.update 重新鉴权，并且要求真人操作。界面不预判权限，也不会替你绕过：服务端拒绝时会在原地显示 403，且不会自动重试。"
            testId="membership-boundary"
          />
          {model.manageAccess === "denied" ? (
            <Banner
              tone="danger"
              icon="alert"
              title="服务端已拒绝成员管理（403）"
              message="当前身份不是这个项目的拥有者或维护者。命令按钮仍然可用，但每一次提交都会在原地显示服务端的拒绝。"
              testId="membership-denied"
            />
          ) : null}
          {model.manageAccess === "unavailable" ? (
            <Banner
              tone="warn"
              icon="alert"
              title="成员列表读取失败"
              message="这不是权限结论：读取成员时请求未能完成。请刷新项目后重试。"
              testId="membership-unavailable"
              action={
                <Button
                  label="刷新项目"
                  size="sm"
                  icon="refresh"
                  testId="membership-refresh"
                  disabled={busy}
                  onClick={() => {
                    void actions.refresh();
                  }}
                />
              }
            />
          ) : null}
          {model.memberships.complete ? null : (
            <Banner
              tone="warn"
              icon="info"
              title="显示的是有界窗口"
              message="成员列表在到达末尾之前触达了安全分页上限。较早的成员未加载。"
              testId="membership-bounded"
            />
          )}
        </div>
      }
    >
      {memberships.length === 0 ? (
        <Empty
          title="暂无成员"
          body="授予第一个成员：填写主体 ID 并选择角色。"
          icon="user"
          testId="membership-empty"
          action={<Button label="授予第一个成员" icon="plus" onClick={openGrant} />}
        />
      ) : (
        <Card
          title="成员名册"
          sub={`${counts.active} 位有效成员 · ${counts.revoked} 条已撤销`}
          className={tableEnter.className}
          style={tableEnter.style}
          actions={<Badge label="服务端再鉴权" tone="accent" dot={false} />}
          testId="membership-ledger"
        >
        <div className="cx-tablewrap cx-gov-tablewrap">
          <table className="cx-table cx-gov-table">
            <caption className="cx-sr-only">项目成员</caption>
            <thead>
              <tr>
                <th scope="col">主体</th>
                <th scope="col">角色</th>
                <th scope="col">状态</th>
                <th scope="col">授予时间</th>
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              {memberships.map((membership, index) => {
                const hidden = !visible.includes(membership);
                const active = membership.status === "active";
                const name = principalName(membership);
                const autoFor =
                  membership.autoGrantedForUserId === undefined
                    ? null
                    : membership.autoGrantedForUserId;
                const row = rise(motion, Math.min(index, 8));
                return (
                  <tr
                    key={membership.id}
                    className={row.className}
                    style={row.style}
                    data-testid={`membership-row-${membership.id}`}
                    data-membership-id={membership.id}
                    data-role={membership.role}
                    data-status={membership.status}
                    hidden={hidden}
                  >
                    <TableCell label="主体">
                      <div>
                        <div
                          className={
                            name === null
                              ? "cx-cell-title cx-mono"
                              : "cx-cell-title"
                          }
                        >
                          {name ?? membership.principalId}
                        </div>
                        {name === null ? null : (
                          <div className="cx-cell-sub cx-mono">
                            {membership.principalId}
                          </div>
                        )}
                        <div className="cx-cell-sub cx-mono">{membership.id}</div>
                        {autoFor === null ? null : (
                          <div
                            className="cx-cell-sub"
                            data-testid={`membership-auto-${membership.id}`}
                          >
                            {`随成员 ${shortId(autoFor)} 自动加入 · 撤销该成员时会一并撤销`}
                          </div>
                        )}
                      </div>
                    </TableCell>
                    <TableCell label="角色">
                      <RoleBadge role={membership.role} />
                    </TableCell>
                    <TableCell label="状态">
                      <div>
                        <StatusBadgeOf status={membership.status} />
                        {membership.revokedAt === null ? null : (
                          <div className="cx-cell-sub">
                            {`撤销于 ${formatDateTime(membership.revokedAt)}`}
                          </div>
                        )}
                      </div>
                    </TableCell>
                    <TableCell label="授予时间">
                      <Muted>{formatDateTime(membership.createdAt)}</Muted>
                    </TableCell>
                    <TableCell label="操作">
                      {active ? (
                        <span className="cx-cell-inline">
                          <Button
                            label="变更角色"
                            size="sm"
                            variant="ghost"
                            testId={`membership-change-role-${membership.id}`}
                            disabled={busy}
                            onClick={() => {
                              rememberDialogTrigger(
                                `membership-change-role-${membership.id}`,
                              );
                              setNextRole(membership.role);
                              setChangeRoleId(membership.id);
                            }}
                          />
                          <Button
                            label="撤销"
                            size="sm"
                            variant="danger"
                            testId={`membership-revoke-${membership.id}`}
                            disabled={busy}
                            onClick={() => {
                              rememberDialogTrigger(
                                `membership-revoke-${membership.id}`,
                              );
                              setRevokeId(membership.id);
                            }}
                          />
                        </span>
                      ) : (
                        <Muted>已撤销</Muted>
                      )}
                    </TableCell>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        </Card>
      )}

      {memberships.length > 0 && visible.length === 0 ? (
        <Empty
          title="没有符合筛选的成员"
          body="放宽关键词、角色或状态再试。"
          icon="user"
          testId="membership-empty-filtered"
        />
      ) : null}

      {memberships.length === 0 ? null : (
        <div className="cx-grid cx-grid--half cx-block-gap">
          <Card
            title="角色分布"
            sub="仅统计有效成员"
            className={sideEnter.className}
            style={sideEnter.style}
          >
            <Distribution
              segments={[
                {
                  key: "owner",
                  label: "拥有者",
                  count: roleCount("owner"),
                  color: "var(--cx-accent)",
                },
                {
                  key: "maintainer",
                  label: "维护者",
                  count: roleCount("maintainer"),
                  color: "var(--cx-ok)",
                },
                {
                  key: "contributor",
                  label: "贡献者",
                  count: roleCount("contributor"),
                  color: "var(--cx-info)",
                },
                {
                  key: "viewer",
                  label: "查看者",
                  count: roleCount("viewer"),
                  color: "var(--cx-line-2)",
                },
                {
                  key: "agent",
                  label: "代理",
                  count: roleCount("agent"),
                  color: "var(--cx-warn)",
                },
              ]}
              motion={motion}
              ariaLabel="有效成员角色分布"
              testId="membership-distribution"
              note={`${counts.revoked} 条已撤销记录不计入分布；名册仍然保留它们。`}
            />
          </Card>
          <Card
            title="角色能力"
            sub="服务端重新鉴权"
            className={rise(motion, 6).className}
            style={rise(motion, 6).style}
          >
            <div className="cx-gov-roles">
              {ROLES.map((option) => (
                <div className="cx-gov-roles__row" key={option}>
                  <RoleBadge role={option} />
                  <span className="cx-cell-sub">{ROLE_ABILITY[option]}</span>
                </div>
              ))}
            </div>
            <p className="cx-cell-sub cx-block-gap">
              成员变更要求真人操作；维护者不能授予、变更或撤销拥有者，最后一个拥有者受服务端保护。
            </p>
          </Card>
        </div>
      )}

      {grantOpen ? (
        <GrantDrawer
          model={model}
          actions={actions}
          draft={draft}
          onSubmit={() => {
            setPendingGrantPrincipal(draft.principalId.trim());
            void actions.grantMembership(draft.principalId, draft.role);
          }}
          onDraft={(next) => {
            setDraft((current) => ({ ...current, ...next }));
          }}
          onClose={() => {
            setGrantOpen(false);
          }}
        />
      ) : null}

      {changeRoleTarget === null ? null : (
        <ChangeRoleDrawer
          model={model}
          actions={actions}
          membership={changeRoleTarget}
          role={nextRole}
          onRole={setNextRole}
          onSubmit={() => {
            setPendingRole({ id: changeRoleTarget.id, role: nextRole });
            void actions.changeMembershipRole(changeRoleTarget.id, nextRole);
          }}
          onClose={() => {
            setChangeRoleId(null);
          }}
        />
      )}

      {revokeTarget === null ? null : (
        <RevokeDrawer
          model={model}
          actions={actions}
          membership={revokeTarget}
          onConfirm={() => {
            setPendingRevokeId(revokeTarget.id);
            void actions.revokeMembership(revokeTarget.id);
          }}
          onClose={() => {
            setRevokeId(null);
          }}
        />
      )}
    </PageTemplate>
  );
}
