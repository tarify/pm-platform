import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PmApiError } from "@pm-platform/sdk";
import type {
  ApiConsoleSessionRecord,
  ApiPrincipal,
  ApiTenantAuditEvent,
  PmClient,
} from "@pm-platform/sdk";
import type { AdminSection } from "../../contracts.js";
import { Button, Field } from "../../ui/react/primitives.js";
import { copyTextToClipboard } from "../clipboard.js";

const ADMIN_TABS: readonly {
  readonly key: AdminSection;
  readonly label: string;
  readonly hint: string;
}[] = [
  { key: "overview", label: "概览", hint: "账号与会话的健康摘要" },
  { key: "members", label: "账号与访问", hint: "租户账号、邀请与停用" },
  { key: "sessions", label: "会话与设备", hint: "浏览器登录会话" },
  { key: "audit", label: "安全审计", hint: "登录、邀请、会话与令牌事件" },
];

const AUDIT_ACTIONS = [
  "principal.created",
  "principal.disabled",
  "principal.enabled",
  "invitation.issued",
  "invitation.consumed",
  "auth.login.succeeded",
  "auth.login.failed",
  "auth.locked",
  "auth.password.changed",
  "auth.password.reset",
  "session.revoked",
  "token.issued",
  "token.revoked",
  "agent.created",
  "agent.credential.issued",
  "agent.credential.rotated",
  "agent.credential.revoked",
  "agent.authorization.denied",
] as const;

const AUDIT_LABELS: Readonly<Record<string, string>> = {
  "principal.created": "创建成员",
  "principal.disabled": "停用成员",
  "principal.enabled": "启用成员",
  "invitation.issued": "签发邀请",
  "invitation.consumed": "邀请已使用",
  "auth.login.succeeded": "登录成功",
  "auth.login.failed": "登录失败",
  "auth.locked": "账号锁定",
  "auth.password.changed": "修改口令",
  "auth.password.reset": "重置口令",
  "session.revoked": "撤销会话",
  "token.issued": "签发令牌",
  "token.revoked": "撤销令牌",
  "agent.created": "创建下属 agent",
  "agent.credential.issued": "签发 agent 凭据",
  "agent.credential.rotated": "轮换 agent 凭据",
  "agent.credential.revoked": "撤销 agent 凭据",
  "agent.authorization.denied": "agent 授权被拒",
};

const AUDIT_CATEGORIES: readonly {
  readonly key: string;
  readonly label: string;
  readonly actions: readonly string[];
}[] = [
  { key: "all", label: "全部", actions: [] },
  {
    key: "login",
    label: "登录",
    actions: ["auth.login.succeeded", "auth.login.failed", "auth.locked"],
  },
  {
    key: "account",
    label: "账号与邀请",
    actions: [
      "principal.created",
      "principal.disabled",
      "principal.enabled",
      "invitation.issued",
      "invitation.consumed",
      "auth.password.changed",
      "auth.password.reset",
    ],
  },
  { key: "session", label: "会话", actions: ["session.revoked"] },
  { key: "token", label: "令牌", actions: ["token.issued", "token.revoked"] },
  {
    key: "agent",
    label: "agent 接入",
    actions: [
      "agent.created",
      "agent.credential.issued",
      "agent.credential.rotated",
      "agent.credential.revoked",
      "agent.authorization.denied",
    ],
  },
];

const CLIENT_LABELS: Readonly<Record<string, string>> = {
  "console-login": "账号登录",
  "invitation-exchange": "邀请兑换",
  "console-pairing": "配对码",
  "local-owner-token": "本机令牌",
  "console-local": "本机账号",
};

function formatTime(value: string | null): string {
  if (value === null) {
    return "—";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  return date.toLocaleString("zh-CN", { hour12: false });
}

function formatRelative(value: string | null): string {
  if (value === null) {
    return "未活跃";
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    return value;
  }
  const minutes = Math.max(0, Math.floor((Date.now() - parsed) / 60_000));
  if (minutes < 1) {
    return "刚刚";
  }
  if (minutes < 60) {
    return `${String(minutes)} 分钟前`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${String(hours)} 小时前`;
  }
  return `${String(Math.floor(hours / 24))} 天前`;
}

function formatDetailValue(value: unknown): string {
  if (value === null || value === undefined) {
    return "—";
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return "—";
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof PmApiError) {
    if (error.status === 403) {
      return "当前账号不是租户管理员。";
    }
    if (error.status === 401) {
      return "会话已失效，请重新登录。";
    }
    return error.message;
  }
  return "无法连接服务，请稍后重试。";
}

function memberState(member: ApiPrincipal): "active" | "pending" | "disabled" {
  if (member.disabled) {
    return "disabled";
  }
  return member.hasCredential ? "active" : "pending";
}

function sessionState(
  session: ApiConsoleSessionRecord,
  now: number,
): "active" | "revoked" | "expired" {
  if (session.revokedAt !== null) {
    return "revoked";
  }
  return Date.parse(session.expiresAt) <= now ? "expired" : "active";
}

function dedupeEvents(
  current: readonly ApiTenantAuditEvent[],
  next: readonly ApiTenantAuditEvent[],
): ApiTenantAuditEvent[] {
  const seen = new Set(current.map((event) => event.eventId));
  return [...current, ...next.filter((event) => !seen.has(event.eventId))];
}

interface InvitationView {
  readonly principalId: string;
  readonly displayName: string;
  readonly purpose: "invite" | "reset";
  readonly code: string;
  readonly expiresAt: string;
}

type ConfirmAction =
  | { readonly kind: "disable"; readonly member: ApiPrincipal }
  | { readonly kind: "revoke"; readonly session: ApiConsoleSessionRecord };

function Stat({
  label,
  value,
  hint,
}: {
  label: string;
  value: string | number;
  hint?: string;
}) {
  return (
    <div className="cx-admin__stat">
      <span className="cx-admin__stat-label">{label}</span>
      <strong className="cx-admin__stat-value">{value}</strong>
      {hint === undefined ? null : (
        <span className="cx-admin__stat-hint">{hint}</span>
      )}
    </div>
  );
}

export function AdminApp({
  client,
  section,
  onNavigate,
  onExit,
}: {
  client: PmClient;
  section: AdminSection;
  onNavigate: (section: AdminSection) => void;
  onExit: () => void;
}) {
  const [members, setMembers] = useState<readonly ApiPrincipal[]>([]);
  const [sessions, setSessions] = useState<readonly ApiConsoleSessionRecord[]>([]);
  const [audit, setAudit] = useState<readonly ApiTenantAuditEvent[]>([]);
  const [auditAction, setAuditAction] = useState<string | null>(null);
  const [auditCategory, setAuditCategory] = useState("all");
  const [auditCursor, setAuditCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [invitation, setInvitation] = useState<InvitationView | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [selectedMemberId, setSelectedMemberId] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);
  const [memberQuery, setMemberQuery] = useState("");
  const [memberStatus, setMemberStatus] = useState("all");
  const [sessionQuery, setSessionQuery] = useState("");
  const [sessionStatus, setSessionStatus] = useState("all");
  const [auditQuery, setAuditQuery] = useState("");
  const displayNameRef = useRef<HTMLInputElement>(null);
  const loginNameRef = useRef<HTMLInputElement>(null);
  const loadSeq = useRef(0);

  const run = useCallback(
    async (label: string, work: () => Promise<void>): Promise<void> => {
      setBusy(label);
      setError(null);
      try {
        await work();
      } catch (caught) {
        setError(errorMessage(caught));
      } finally {
        setBusy(null);
      }
    },
    [],
  );

  const loadMembers = useCallback(async (): Promise<void> => {
    const seq = ++loadSeq.current;
    setLoading("members");
    try {
      const page = await client.listPrincipals({ limit: 100 });
      if (seq === loadSeq.current) {
        setMembers(page.principals);
      }
    } finally {
      if (seq === loadSeq.current) {
        setLoading(null);
      }
    }
  }, [client]);

  const loadSessions = useCallback(async (): Promise<void> => {
    const seq = ++loadSeq.current;
    setLoading("sessions");
    try {
      const page = await client.listConsoleSessions({ limit: 100 });
      if (seq === loadSeq.current) {
        setSessions(page.sessions);
      }
    } finally {
      if (seq === loadSeq.current) {
        setLoading(null);
      }
    }
  }, [client]);

  const loadAudit = useCallback(
    async (
      action: string | null,
      cursor: string | null,
      append: boolean,
    ): Promise<void> => {
      const seq = ++loadSeq.current;
      setLoading("audit");
      try {
        const page = await client.listTenantAuditEvents({
          limit: 100,
          ...(action === null ? {} : { action }),
          ...(cursor === null ? {} : { cursor }),
        });
        if (seq === loadSeq.current) {
          setAudit((current) =>
            append ? dedupeEvents(current, page.events) : page.events,
          );
          setAuditCursor(page.nextCursor);
        }
      } finally {
        if (seq === loadSeq.current) {
          setLoading(null);
        }
      }
    },
    [client],
  );

  const loadOverview = useCallback(async (): Promise<void> => {
    const seq = ++loadSeq.current;
    setLoading("overview");
    try {
      const [memberPage, sessionPage, auditPage] = await Promise.all([
        client.listPrincipals({ limit: 100 }),
        client.listConsoleSessions({ limit: 100 }),
        client.listTenantAuditEvents({ limit: 100 }),
      ]);
      if (seq === loadSeq.current) {
        setMembers(memberPage.principals);
        setSessions(sessionPage.sessions);
        setAudit(auditPage.events);
        setAuditCursor(auditPage.nextCursor);
      }
    } finally {
      if (seq === loadSeq.current) {
        setLoading(null);
      }
    }
  }, [client]);

  useEffect(() => {
    setSelectedMemberId(null);
    setConfirmAction(null);
    setInvitation(null);
    setError(null);
    setNotice(null);
  }, [section]);

  useEffect(() => {
    setError(null);
    const fail = (caught: unknown): void => {
      setError(errorMessage(caught));
    };
    if (section === "overview") {
      void loadOverview().catch(fail);
    } else if (section === "members") {
      void loadMembers().catch(fail);
    } else if (section === "sessions") {
      void loadSessions().catch(fail);
    } else {
      void loadAudit(auditAction, null, false).catch(fail);
    }
  }, [section, auditAction, loadAudit, loadMembers, loadOverview, loadSessions]);

  const reload = useCallback(async (): Promise<void> => {
    if (section === "overview") {
      await loadOverview();
    } else if (section === "members") {
      await loadMembers();
    } else if (section === "sessions") {
      await loadSessions();
    } else {
      await loadAudit(auditAction, null, false);
    }
  }, [auditAction, loadAudit, loadMembers, loadOverview, loadSessions, section]);

  const createMember = (): void => {
    const displayName = displayNameRef.current?.value.trim() ?? "";
    const loginName = loginNameRef.current?.value.trim() ?? "";
    if (displayName.length === 0 || loginName.length === 0) {
      setError("请填写显示名和登录名。");
      return;
    }
    void run("create", async () => {
      const created = await client.createPrincipal({ displayName, loginName });
      if (displayNameRef.current !== null) {
        displayNameRef.current.value = "";
      }
      if (loginNameRef.current !== null) {
        loginNameRef.current.value = "";
      }
      setCreateOpen(false);
      setNotice(`已创建成员 ${created.displayName}。`);
      await loadMembers();
    });
  };

  const issueInvitation = (
    principal: ApiPrincipal,
    purpose: "invite" | "reset",
  ): void => {
    void run(`invite-${principal.principalId}`, async () => {
      const issued = await client.createInvitation({
        principalId: principal.principalId,
        purpose,
      });
      setInvitation({
        principalId: principal.principalId,
        displayName: principal.displayName,
        purpose,
        code: issued.code,
        expiresAt: issued.expiresAt,
      });
      setNotice(null);
    });
  };

  const confirmDisable = (): void => {
    if (confirmAction === null || confirmAction.kind !== "disable") {
      return;
    }
    const member = confirmAction.member;
    setConfirmAction(null);
    void run(`disable-${member.principalId}`, async () => {
      const result = await client.disablePrincipal(member.principalId);
      setNotice(
        `已停用 ${member.displayName}，撤销 ${String(result.revokedSessions)} 个会话。`,
      );
      await loadMembers();
      await loadSessions();
      if (section === "overview") {
        await loadAudit(null, null, false);
      }
    });
  };

  const enableMember = (member: ApiPrincipal): void => {
    void run(`enable-${member.principalId}`, async () => {
      await client.enablePrincipal(member.principalId);
      setNotice(`已启用 ${member.displayName}。`);
      await loadMembers();
    });
  };

  const confirmRevoke = (): void => {
    if (confirmAction === null || confirmAction.kind !== "revoke") {
      return;
    }
    const session = confirmAction.session;
    setConfirmAction(null);
    void run(`revoke-${session.sessionId}`, async () => {
      await client.revokeConsoleSession(session.sessionId);
      setNotice(`已撤销 ${session.displayName} 的一个会话。`);
      await loadSessions();
      if (section === "overview") {
        await loadAudit(null, null, false);
      }
    });
  };

  const now = Date.now();
  const activeMembers = members.filter(
    (member) => memberState(member) === "active",
  );
  const pendingMembers = members.filter(
    (member) => memberState(member) === "pending",
  );
  const disabledMembers = members.filter((member) => member.disabled);
  const activeSessions = sessions.filter(
    (session) => sessionState(session, now) === "active",
  );
  const rememberedSessions = activeSessions.filter(
    (session) => session.rememberDevice,
  );
  const revokedSessions = sessions.filter(
    (session) => sessionState(session, now) === "revoked",
  );
  const expiredSessions = sessions.filter(
    (session) => sessionState(session, now) === "expired",
  );
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const loginFailuresToday = audit.filter(
    (event) =>
      event.action === "auth.login.failed" &&
      Date.parse(event.occurredAt) >= todayStart.getTime(),
  );

  const filteredMembers = useMemo(() => {
    const needle = memberQuery.trim().toLowerCase();
    return members.filter((member) => {
      const state = memberState(member);
      if (memberStatus !== "all" && state !== memberStatus) {
        return false;
      }
      if (needle.length === 0) {
        return true;
      }
      return (
        member.displayName.toLowerCase().includes(needle) ||
        (member.loginName ?? "").toLowerCase().includes(needle)
      );
    });
  }, [memberQuery, memberStatus, members]);

  const filteredSessions = useMemo(() => {
    const needle = sessionQuery.trim().toLowerCase();
    return sessions.filter((session) => {
      const state = sessionState(session, now);
      if (sessionStatus !== "all" && state !== sessionStatus) {
        return false;
      }
      if (needle.length === 0) {
        return true;
      }
      return (
        session.displayName.toLowerCase().includes(needle) ||
        session.clientId.toLowerCase().includes(needle)
      );
    });
  }, [now, sessionQuery, sessionStatus, sessions]);

  const filteredAudit = useMemo(() => {
    const needle = auditQuery.trim().toLowerCase();
    const category = AUDIT_CATEGORIES.find(
      (entry) => entry.key === auditCategory,
    );
    const actionSet =
      category === undefined || category.actions.length === 0
        ? null
        : new Set(category.actions);
    return audit.filter((event) => {
      if (actionSet !== null && !actionSet.has(event.action)) {
        return false;
      }
      if (needle.length === 0) {
        return true;
      }
      return (
        event.actor.displayName.toLowerCase().includes(needle) ||
        (AUDIT_LABELS[event.action] ?? event.action).toLowerCase().includes(needle) ||
        (event.targetPrincipalId ?? "").toLowerCase().includes(needle)
      );
    });
  }, [audit, auditCategory, auditQuery]);

  const selectedMember =
    members.find((member) => member.principalId === selectedMemberId) ?? null;

  const copyText = async (text: string, message: string): Promise<void> => {
    const result = await copyTextToClipboard(text);
    if (!result.ok) {
      setNotice(null);
      setError(result.message);
      return;
    }
    setError(null);
    setNotice(message);
  };

  return (
    <div className="cx-admin" data-testid="admin-shell">
      <header className="cx-admin__top">
        <div className="cx-admin__top-left">
          <button
            type="button"
            className="cx-conn-textbtn"
            data-testid="admin-exit"
            onClick={onExit}
          >
            <span aria-hidden="true">←</span> 返回工作区
          </button>
          <span className="cx-admin__brand">PM PLATFORM · 管理中心</span>
        </div>
        <span className="cx-admin__scope">本机租户 · 租户管理员</span>
      </header>

      <div className="cx-admin__body">
        <aside className="cx-admin__nav" aria-label="管理中心栏目">
          <div className="cx-admin__navlabel">租户</div>
          {ADMIN_TABS.map((tab) => (
            <button
              key={tab.key}
              type="button"
              className={`cx-admin__navitem${section === tab.key ? " is-active" : ""}`}
              aria-current={section === tab.key ? "page" : undefined}
              data-testid={`admin-nav-${tab.key}`}
              onClick={() => {
                onNavigate(tab.key);
              }}
            >
              <span>{tab.label}</span>
              <small>{tab.hint}</small>
            </button>
          ))}
          <p className="cx-admin__navnote">
            项目成员在项目内的「项目成员」中管理；仓库绑定在「仓库绑定」中维护。
          </p>
        </aside>

        <main className="cx-admin__main">
          {error === null ? null : (
            <div className="cx-admin__banner is-error" role="alert">
              {error}
            </div>
          )}
          {notice === null ? null : (
            <div className="cx-admin__banner is-ok">{notice}</div>
          )}

          {invitation === null ? null : (
            <div className="cx-admin__invite" data-testid="admin-invite-code">
              <div className="cx-admin__invite-main">
                <div className="cx-admin__invite-kicker">
                  {invitation.purpose === "invite" ? "一次性邀请码" : "一次性重置码"} · 只显示一次
                </div>
                <div>
                  <code className="cx-admin__code">{invitation.code}</code>
                </div>
                <div className="cx-admin__muted">
                  给 {invitation.displayName} · {formatTime(invitation.expiresAt)} 前有效，仅可使用一次
                </div>
              </div>
              <div className="cx-admin__invite-actions">
                <Button
                  size="sm"
                  variant="ghost"
                  testId="admin-invite-copy"
                  onClick={() => {
                    void copyText(invitation.code, "已复制邀请码。");
                  }}
                >
                  复制
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  testId="admin-invite-dismiss"
                  onClick={() => {
                    setInvitation(null);
                  }}
                >
                  我已保存，关闭
                </Button>
              </div>
            </div>
          )}

          <ConfirmBanner
            action={confirmAction}
            busy={busy}
            onCancel={() => {
              setConfirmAction(null);
            }}
            onConfirm={() => {
              if (confirmAction?.kind === "disable") {
                confirmDisable();
              } else {
                confirmRevoke();
              }
            }}
          />

          {section === "overview" ? (
            <section data-testid="admin-overview">
              <div className="cx-admin__pagehead">
                <div>
                  <h2>概览</h2>
                  <p>账号、会话与最近安全事件的集中视图。</p>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  testId="admin-overview-refresh"
                  disabled={busy !== null}
                  onClick={() => {
                    void run("refresh", reload);
                  }}
                >
                  刷新
                </Button>
              </div>

              <div className="cx-admin__stats">
                <Stat
                  label="账号总数"
                  value={members.length}
                  hint={`${String(activeMembers.length)} 个已启用`}
                />
                <Stat
                  label="有效会话"
                  value={activeSessions.length}
                  hint={`${String(rememberedSessions.length)} 个记住设备`}
                />
                <Stat
                  label="待激活账号"
                  value={pendingMembers.length}
                  hint="尚未设置口令"
                />
                <Stat
                  label="今日登录失败"
                  value={loginFailuresToday.length}
                  hint="来自接入审计"
                />
              </div>

              <div className="cx-admin__overview-grid">
                <section className="cx-admin__card">
                  <div className="cx-admin__card-head">
                    <h3>最近安全事件</h3>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        onNavigate("audit");
                      }}
                    >
                      查看全部
                    </Button>
                  </div>
                  {audit.length === 0 ? (
                    <p className="cx-admin__muted">
                      {loading === "audit" ? "正在加载审计…" : "还没有接入事件。"}
                    </p>
                  ) : (
                    <ol className="cx-admin__events is-compact">
                      {audit.slice(0, 5).map((event) => (
                        <li key={event.eventId} className="cx-admin__event">
                          <div className="cx-admin__eventline">
                            <span className="cx-admin__tag">
                              {AUDIT_LABELS[event.action] ?? event.action}
                            </span>
                            <span>{event.actor.displayName}</span>
                            <span className="cx-admin__muted">
                              {formatRelative(event.occurredAt)}
                            </span>
                          </div>
                        </li>
                      ))}
                    </ol>
                  )}
                </section>

                <section className="cx-admin__card">
                  <div className="cx-admin__card-head">
                    <h3>待处理</h3>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        onNavigate("members");
                      }}
                    >
                      去账号与访问
                    </Button>
                  </div>
                  {pendingMembers.length === 0 ? (
                    <p className="cx-admin__muted">没有待激活账号。</p>
                  ) : (
                    <ul className="cx-admin__plainlist">
                      {pendingMembers.slice(0, 5).map((member) => (
                        <li key={member.principalId}>
                          <span>{member.displayName}</span>
                          <span className="cx-admin__muted cx-mono">
                            {member.loginName ?? "—"}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                  {disabledMembers.length === 0 ? null : (
                    <p className="cx-admin__muted">
                      另有 {String(disabledMembers.length)} 个已停用账号。
                    </p>
                  )}
                </section>
              </div>
            </section>
          ) : null}

          {section === "members" ? (
            <section data-testid="admin-members">
              <div className="cx-admin__pagehead">
                <div>
                  <h2>账号与访问</h2>
                  <p>
                    管理租户级登录账号、邀请与停用。项目内角色在「项目成员」中管理。
                  </p>
                </div>
                <Button
                  size="sm"
                  testId="admin-member-create-toggle"
                  onClick={() => {
                    setCreateOpen((open) => !open);
                  }}
                >
                  新建账号
                </Button>
              </div>

              <div className="cx-admin__stats">
                <Stat label="全部账号" value={members.length} />
                <Stat label="已启用" value={activeMembers.length} />
                <Stat label="待激活" value={pendingMembers.length} hint="未设置口令" />
                <Stat label="已停用" value={disabledMembers.length} />
              </div>

              {createOpen ? (
                <form
                  className="cx-admin__create"
                  data-testid="admin-member-create"
                  onSubmit={(event) => {
                    event.preventDefault();
                    createMember();
                  }}
                >
                  <Field id="admin-display-name" label="显示名">
                    <input
                      ref={displayNameRef}
                      id="admin-display-name"
                      className="cx-input"
                      data-testid="admin-member-display-name"
                      disabled={busy !== null}
                    />
                  </Field>
                  <Field
                    id="admin-login-name"
                    label="登录名"
                    hint="邮箱或工号，登录时忽略大小写。"
                  >
                    <input
                      ref={loginNameRef}
                      id="admin-login-name"
                      className="cx-input"
                      data-testid="admin-member-login-name"
                      disabled={busy !== null}
                    />
                  </Field>
                  <Button
                    size="sm"
                    type="submit"
                    testId="admin-member-submit"
                    disabled={busy !== null}
                  >
                    创建
                  </Button>
                </form>
              ) : null}

              <div className="cx-admin__toolbar">
                <input
                  className="cx-input cx-admin__search"
                  type="search"
                  placeholder="搜索显示名或登录名"
                  aria-label="搜索账号"
                  data-testid="admin-member-search"
                  value={memberQuery}
                  onChange={(event) => {
                    setMemberQuery(event.currentTarget.value);
                  }}
                />
                <select
                  className="cx-input cx-admin__filter"
                  aria-label="按账号状态筛选"
                  data-testid="admin-member-status"
                  value={memberStatus}
                  onChange={(event) => {
                    setMemberStatus(event.currentTarget.value);
                  }}
                >
                  <option value="all">全部状态</option>
                  <option value="active">已启用</option>
                  <option value="pending">待激活</option>
                  <option value="disabled">已停用</option>
                </select>
                <Button
                  size="sm"
                  variant="ghost"
                  testId="admin-member-refresh"
                  disabled={busy !== null}
                  onClick={() => {
                    void run("refresh", loadMembers);
                  }}
                >
                  刷新
                </Button>
              </div>

              <div className="cx-admin__split">
                <div className="cx-admin__list">
                  <table className="cx-admin__table">
                    <thead>
                      <tr>
                        <th>账号</th>
                        <th>登录名</th>
                        <th>状态</th>
                        <th>凭据</th>
                        <th>创建时间</th>
                        <th>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredMembers.map((member) => {
                        const state = memberState(member);
                        return (
                          <tr key={member.principalId}>
                            <td>
                              <span className="cx-admin__member">
                                <span className="cx-admin__avatar" aria-hidden="true">
                                  {member.displayName.slice(0, 1).toUpperCase()}
                                </span>
                                <span>{member.displayName}</span>
                              </span>
                            </td>
                            <td className="cx-mono">{member.loginName ?? "—"}</td>
                            <td>
                              <span
                                className={`cx-admin__tag${
                                  state === "disabled" ? " is-warn" : ""
                                }`}
                              >
                                {state === "disabled"
                                  ? "已停用"
                                  : state === "pending"
                                    ? "待激活"
                                    : "正常"}
                              </span>
                            </td>
                            <td>{member.hasCredential ? "已设置" : "未设置"}</td>
                            <td>{formatTime(member.createdAt)}</td>
                            <td className="cx-admin__actions">
                              {member.hasCredential ? (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  testId="admin-invite-issue"
                                  disabled={busy !== null}
                                  onClick={() => {
                                    issueInvitation(member, "reset");
                                  }}
                                >
                                  重置口令
                                </Button>
                              ) : (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  testId="admin-invite-issue"
                                  disabled={busy !== null}
                                  onClick={() => {
                                    issueInvitation(member, "invite");
                                  }}
                                >
                                  邀请设密
                                </Button>
                              )}
                              {member.disabled ? (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  testId="admin-member-enable"
                                  disabled={busy !== null}
                                  onClick={() => {
                                    enableMember(member);
                                  }}
                                >
                                  启用
                                </Button>
                              ) : (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  testId="admin-member-disable"
                                  disabled={busy !== null}
                                  onClick={() => {
                                    setConfirmAction({ kind: "disable", member });
                                  }}
                                >
                                  停用
                                </Button>
                              )}
                              <Button
                                size="sm"
                                variant="ghost"
                                testId={`admin-member-detail-${member.principalId}`}
                                onClick={() => {
                                  setSelectedMemberId(member.principalId);
                                }}
                              >
                                详情
                              </Button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                  {loading === "members" ? (
                    <p className="cx-admin__muted">正在加载账号…</p>
                  ) : filteredMembers.length === 0 ? (
                    <p className="cx-admin__muted">
                      {members.length === 0
                        ? "还没有成员账号。"
                        : "没有匹配的账号。"}
                    </p>
                  ) : null}
                </div>

                {selectedMember === null ? (
                  <aside className="cx-admin__detail is-empty">
                    <h3>账号详情</h3>
                    <p className="cx-admin__muted">
                      在左侧点击「详情」查看账号信息、会话与审计入口。
                    </p>
                  </aside>
                ) : (
                  <aside
                    className="cx-admin__detail"
                    data-testid="admin-member-detail"
                  >
                    <div className="cx-admin__detail-head">
                      <h3>{selectedMember.displayName}</h3>
                      <Button
                        size="sm"
                        variant="ghost"
                        testId="admin-member-detail-close"
                        onClick={() => {
                          setSelectedMemberId(null);
                        }}
                      >
                        关闭
                      </Button>
                    </div>
                    <dl className="cx-admin__facts">
                      <dt>登录名</dt>
                      <dd className="cx-mono">
                        {selectedMember.loginName ?? "—"}
                      </dd>
                      <dt>状态</dt>
                      <dd>
                        {selectedMember.disabled
                          ? "已停用"
                          : selectedMember.hasCredential
                            ? "正常"
                            : "待激活"}
                      </dd>
                      <dt>口令</dt>
                      <dd>{selectedMember.hasCredential ? "已设置" : "未设置"}</dd>
                      <dt>创建时间</dt>
                      <dd>{formatTime(selectedMember.createdAt)}</dd>
                      <dt>主体 ID</dt>
                      <dd className="cx-mono">{selectedMember.principalId}</dd>
                    </dl>
                    <div className="cx-admin__detail-actions">
                      {selectedMember.hasCredential ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy !== null}
                          onClick={() => {
                            issueInvitation(selectedMember, "reset");
                          }}
                        >
                          重置口令
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy !== null}
                          onClick={() => {
                            issueInvitation(selectedMember, "invite");
                          }}
                        >
                          邀请设密
                        </Button>
                      )}
                      {selectedMember.disabled ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy !== null}
                          onClick={() => {
                            enableMember(selectedMember);
                          }}
                        >
                          启用账号
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy !== null}
                          onClick={() => {
                            setConfirmAction({
                              kind: "disable",
                              member: selectedMember,
                            });
                          }}
                        >
                          停用账号
                        </Button>
                      )}
                    </div>
                    <div className="cx-admin__detail-actions">
                      <Button
                        size="sm"
                        variant="ghost"
                        testId="admin-member-open-sessions"
                        onClick={() => {
                          setSessionQuery(selectedMember.displayName);
                          onNavigate("sessions");
                        }}
                      >
                        查看会话
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        testId="admin-member-open-audit"
                        onClick={() => {
                          setAuditQuery(selectedMember.principalId);
                          onNavigate("audit");
                        }}
                      >
                        查看审计
                      </Button>
                    </div>
                  </aside>
                )}
              </div>
            </section>
          ) : null}

          {section === "sessions" ? (
            <section data-testid="admin-sessions">
              <div className="cx-admin__pagehead">
                <div>
                  <h2>会话与设备</h2>
                  <p>
                    浏览器登录会话。撤销后立即失效；停用账号会同时撤销其全部会话。
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  testId="admin-session-refresh"
                  disabled={busy !== null}
                  onClick={() => {
                    void run("refresh", loadSessions);
                  }}
                >
                  刷新
                </Button>
              </div>

              <div className="cx-admin__stats">
                <Stat label="有效会话" value={activeSessions.length} />
                <Stat label="记住设备" value={rememberedSessions.length} />
                <Stat label="已撤销" value={revokedSessions.length} />
                <Stat label="已过期" value={expiredSessions.length} />
              </div>

              <div className="cx-admin__toolbar">
                <input
                  className="cx-input cx-admin__search"
                  type="search"
                  placeholder="搜索成员或客户端"
                  aria-label="搜索会话"
                  data-testid="admin-session-search"
                  value={sessionQuery}
                  onChange={(event) => {
                    setSessionQuery(event.currentTarget.value);
                  }}
                />
                <select
                  className="cx-input cx-admin__filter"
                  aria-label="按会话状态筛选"
                  data-testid="admin-session-status"
                  value={sessionStatus}
                  onChange={(event) => {
                    setSessionStatus(event.currentTarget.value);
                  }}
                >
                  <option value="all">全部状态</option>
                  <option value="active">有效</option>
                  <option value="revoked">已撤销</option>
                  <option value="expired">已过期</option>
                </select>
              </div>

              <table className="cx-admin__table">
                <thead>
                  <tr>
                    <th>成员</th>
                    <th>客户端</th>
                    <th>记住设备</th>
                    <th>创建</th>
                    <th>最后活跃</th>
                    <th>过期</th>
                    <th>状态</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredSessions.map((session) => {
                    const state = sessionState(session, now);
                    return (
                      <tr key={session.sessionId}>
                        <td>{session.displayName}</td>
                        <td>
                          {CLIENT_LABELS[session.clientId] ?? session.clientId}
                          <span className="cx-admin__muted cx-mono">
                            {session.clientId}
                          </span>
                        </td>
                        <td>{session.rememberDevice ? "是" : "否"}</td>
                        <td>{formatTime(session.createdAt)}</td>
                        <td>{formatRelative(session.lastSeenAt)}</td>
                        <td>{formatTime(session.expiresAt)}</td>
                        <td>
                          <span
                            className={`cx-admin__tag${
                              state === "active" ? "" : " is-warn"
                            }`}
                          >
                            {state === "active"
                              ? "有效"
                              : state === "revoked"
                                ? "已撤销"
                                : "已过期"}
                          </span>
                        </td>
                        <td className="cx-admin__actions">
                          {state === "active" ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              testId="admin-session-revoke"
                              disabled={busy !== null}
                              onClick={() => {
                                setConfirmAction({ kind: "revoke", session });
                              }}
                            >
                              强制下线
                            </Button>
                          ) : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {loading === "sessions" ? (
                <p className="cx-admin__muted">正在加载会话…</p>
              ) : filteredSessions.length === 0 ? (
                <p className="cx-admin__muted">
                  {sessions.length === 0 ? "还没有会话。" : "没有匹配的会话。"}
                </p>
              ) : null}
            </section>
          ) : null}

          {section === "audit" ? (
            <section data-testid="admin-audit">
              <div className="cx-admin__pagehead">
                <div>
                  <h2>安全审计</h2>
                  <p>
                    登录、邀请、成员与会话事件。审计只记录身份关联，不记录口令或令牌。
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  testId="admin-audit-refresh"
                  disabled={busy !== null}
                  onClick={() => {
                    void run("refresh", () => loadAudit(auditAction, null, false));
                  }}
                >
                  刷新
                </Button>
              </div>

              <div className="cx-admin__stats">
                <Stat label="已加载事件" value={audit.length} />
                <Stat
                  label="登录失败"
                  value={
                    audit.filter((event) => event.action === "auth.login.failed")
                      .length
                  }
                />
                <Stat
                  label="成员变更"
                  value={
                    audit.filter((event) =>
                      event.action.startsWith("principal."),
                    ).length
                  }
                />
                <Stat
                  label="会话撤销"
                  value={
                    audit.filter((event) => event.action === "session.revoked")
                      .length
                  }
                />
              </div>

              <div className="cx-admin__toolbar is-wrap">
                <div className="cx-admin__chips" role="group" aria-label="审计分类">
                  {AUDIT_CATEGORIES.map((category) => (
                    <button
                      key={category.key}
                      type="button"
                      className={`cx-admin__chip${
                        auditCategory === category.key ? " is-active" : ""
                      }`}
                      aria-pressed={auditCategory === category.key}
                      data-testid={`admin-audit-category-${category.key}`}
                      onClick={() => {
                        setAuditCategory(category.key);
                      }}
                    >
                      {category.label}
                    </button>
                  ))}
                </div>
                <input
                  className="cx-input cx-admin__search"
                  type="search"
                  placeholder="搜索成员、动作或主体 ID"
                  aria-label="搜索审计"
                  data-testid="admin-audit-search"
                  value={auditQuery}
                  onChange={(event) => {
                    setAuditQuery(event.currentTarget.value);
                  }}
                />
                <select
                  className="cx-input cx-admin__filter"
                  aria-label="按动作过滤"
                  data-testid="admin-audit-filter"
                  value={auditAction ?? ""}
                  onChange={(event) => {
                    setAuditAction(event.currentTarget.value || null);
                  }}
                >
                  <option value="">全部动作</option>
                  {AUDIT_ACTIONS.map((action) => (
                    <option key={action} value={action}>
                      {AUDIT_LABELS[action] ?? action}
                    </option>
                  ))}
                </select>
              </div>

              <ol className="cx-admin__events">
                {filteredAudit.map((event) => (
                  <li key={event.eventId} className="cx-admin__event">
                    <div className="cx-admin__eventline">
                      <span className="cx-admin__tag">
                        {AUDIT_LABELS[event.action] ?? event.action}
                      </span>
                      <span>{event.actor.displayName}</span>
                      <span className="cx-admin__muted">
                        {formatTime(event.occurredAt)}
                      </span>
                    </div>
                    <div className="cx-admin__eventmeta">
                      <span>
                        目标：<span className="cx-mono">{event.targetPrincipalId ?? "—"}</span>
                      </span>
                      {event.details === null ? null : (
                        <span className="cx-admin__pills">
                          {Object.entries(event.details).map(([key, value]) => (
                            <span key={key} className="cx-admin__pill">
                              {key}: {formatDetailValue(value)}
                            </span>
                          ))}
                        </span>
                      )}
                    </div>
                  </li>
                ))}
              </ol>
              {loading === "audit" ? (
                <p className="cx-admin__muted">正在加载审计…</p>
              ) : filteredAudit.length === 0 ? (
                <p className="cx-admin__muted">
                  {audit.length === 0 ? "还没有接入事件。" : "没有匹配的接入事件。"}
                </p>
              ) : null}
              {auditCursor === null ? null : (
                <div className="cx-admin__more">
                  <Button
                    size="sm"
                    variant="ghost"
                    testId="admin-audit-more"
                    disabled={busy !== null || loading !== null}
                    onClick={() => {
                      void run("audit-more", () =>
                        loadAudit(auditAction, auditCursor, true),
                      );
                    }}
                  >
                    加载更多
                  </Button>
                </div>
              )}
            </section>
          ) : null}
        </main>
      </div>
    </div>
  );
}

function ConfirmBanner({
  action,
  busy,
  onCancel,
  onConfirm,
}: {
  action: ConfirmAction | null;
  busy: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  if (action === null) {
    return null;
  }
  const isDisable = action.kind === "disable";
  const title = isDisable
    ? `停用 ${action.member.displayName}？`
    : `强制下线 ${action.session.displayName} 的会话？`;
  const body = isDisable
    ? "停用会立即撤销该账号的全部登录会话；项目成员关系不会改变。"
    : "该会话会立即失效，用户需要重新登录。";
  return (
    <div className="cx-admin__confirm" role="alert">
      <div>
        <b>{title}</b>
        <span>{body}</span>
      </div>
      <div className="cx-admin__confirm-actions">
        <Button
          size="sm"
          variant="primary"
          testId={isDisable ? "admin-confirm-disable" : "admin-confirm-revoke"}
          disabled={busy !== null}
          onClick={onConfirm}
        >
          {isDisable ? "确认停用" : "确认下线"}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          testId="admin-confirm-cancel"
          disabled={busy !== null}
          onClick={onCancel}
        >
          取消
        </Button>
      </div>
    </div>
  );
}

export default AdminApp;
