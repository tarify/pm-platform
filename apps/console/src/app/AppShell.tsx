import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { ConsoleActions, ConsoleModel } from "../contracts.js";
import type { Collection } from "../contracts.js";
import { consoleHash } from "../router.js";
import { formatDate, initials } from "../ui/format.js";
import { Icon } from "../ui/react/Icon.js";
import { Button } from "../ui/react/primitives.js";
import { AccountMenu } from "./AccountMenu.js";
import { copyTextToClipboard } from "./clipboard.js";
import { NavSheet } from "./NavSheet.js";
import { useMobileLayout } from "./mobile.js";
import {
  MOBILE_TABS,
  navLabel,
  visibleNavGroups,
  type AvailableSection,
} from "./nav.js";

function countLabel(collection: Collection<unknown>): string {
  const total = collection.records.length;
  return collection.complete ? String(total) : `${total}+`;
}

function shortId(id: string): string {
  return id.length <= 14 ? id : `${id.slice(0, 10)}…${id.slice(-4)}`;
}

/**
 * Project health in the rail foot: when the snapshot behind this view was last
 * written, plus the project id the server routes every command with. The id
 * copies on click because it is otherwise retyped by hand.
 */
function RailStatus({
  projectId,
  updatedAt,
}: {
  projectId: string;
  updatedAt: string | null;
}) {
  const [copied, setCopied] = useState<"id" | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const timer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timer.current !== null) {
        window.clearTimeout(timer.current);
      }
    },
    [],
  );

  const copy = async (kind: "id", text: string): Promise<void> => {
    const result = await copyTextToClipboard(text);
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
    }
    if (!result.ok) {
      setCopied(null);
      setCopyError(result.message);
      timer.current = window.setTimeout(() => {
        setCopyError(null);
      }, 4000);
      return;
    }
    setCopyError(null);
    setCopied(kind);
    timer.current = window.setTimeout(() => {
      setCopied(null);
    }, 1600);
  };

  return (
    <section
      className="cx-rail-status"
      data-testid="project-status"
      aria-label="项目状态"
    >
      <div className="cx-rail-status__row">
        <span className="cx-rail-status__dot" aria-hidden="true" />
        <span className="cx-rail-status__label">项目数据</span>
        <span className="cx-rail-status__time">
          {updatedAt === null ? "加载中" : `更新于 ${formatDate(updatedAt)}`}
        </span>
      </div>
      <button
        type="button"
        className="cx-rail-status__id"
        data-testid="copy-project-id"
        title={copyError ?? "复制项目 ID"}
        aria-live="polite"
        onClick={() => {
          void copy("id", projectId);
        }}
      >
        <span className="cx-mono">{shortId(projectId)}</span>
        <span className="cx-rail-status__copy">
          <Icon name={copied === "id" ? "check" : "copy"} size={12} />
          {copied === "id" ? "已复制" : "复制"}
        </span>
      </button>
      {copyError === null ? null : (
        <p
          className="cx-rail-status__error"
          role="alert"
          data-testid="copy-project-id-error"
        >
          {copyError}
        </p>
      )}
    </section>
  );
}

const TAB_KEYS = new Set<string>(MOBILE_TABS.map((tab) => tab.key));

export function AppShell({
  model,
  actions,
  children,
  onOpenCommand,
  onOpenSwitcher,
  adminVisible,
  loginVisible = true,
  onOpenAdmin,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
  children: ReactNode;
  onOpenCommand: () => void;
  onOpenSwitcher: () => void;
  adminVisible: boolean;
  loginVisible?: boolean;
  onOpenAdmin: () => void;
}) {
  const projectId = model.projectId ?? "";
  const project = model.snapshot?.project;
  const projectName = project?.name ?? "正在加载项目";
  const revision = model.snapshot?.revision;
  const active: AvailableSection =
    model.route.section === "welcome" ? "overview" : model.route.section;
  const busy = model.busy !== null;
  const [moreOpen, setMoreOpen] = useState(false);
  // An overlay hands focus back to whatever was focused when it opened. A tap
  // does not focus a button on every platform, so each trigger takes focus
  // itself before it opens anything; otherwise closing would drop the user at
  // the top of the document.
  const projectRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLButtonElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  // The stylesheet hides the rail and shows the tab bar at this width; saying
  // it in markup as well keeps the surface that is not navigation here out of
  // the accessibility tree and out of the tab order.
  const mobile = useMobileLayout();

  const counts: Partial<Record<AvailableSection, string>> = {
    briefs: countLabel(model.briefs),
    items: countLabel(model.items),
    milestones: countLabel(model.milestones),
    releases: countLabel(model.releases),
  };

  // The API never returns the caller's own role, so management entries are
  // hidden only once the server has answered a membership request with 403.
  const manages = model.manageAccess !== "denied";
  const solo = model.deploymentProfile === "solo";
  const groups = visibleNavGroups(manages, { solo });
  // A section that has no tab of its own lives behind 更多; the entry stays
  // marked so the bar still shows where the user is.
  const moreHoldsActive = !TAB_KEYS.has(active);

  return (
    <div className="cx-app" data-testid="app-shell">
      <nav className="cx-rail" aria-label="工作区" hidden={mobile}>
        <div className="cx-rail__scroll">
          <button
            type="button"
            className="cx-project"
            ref={projectRef}
            onClick={() => {
              projectRef.current?.focus();
              onOpenSwitcher();
            }}
            data-testid="workspace-switcher"
            title={`切换工作区或项目 · ${projectId}`}
          >
            <span className="cx-project__avatar">{initials(projectName)}</span>
            <span className="cx-project__body">
              <span className="cx-project__name">{projectName}</span>
              <span className="cx-project__meta cx-mono">
                {`r${revision ?? "—"} · ${
                  project === undefined
                    ? "加载中"
                    : `更新于 ${formatDate(project.updatedAt)}`
                }`}
              </span>
            </span>
            <span className="cx-project__chevron" aria-hidden="true">
              <Icon name="chevron" size={14} />
            </span>
          </button>

          {groups.map((group) => (
            <div key={group.label}>
              <div className="cx-group__label">{group.label}</div>
              <div className="cx-nav">
                {group.items.map((item) => {
                  const count = item.available ? counts[item.key] : undefined;
                  return (
                    <button
                      key={item.key}
                      type="button"
                      className={`cx-nav__item${active === item.key ? " is-active" : ""}`}
                      disabled={!item.available}
                      aria-current={active === item.key ? "page" : undefined}
                      title={item.available ? item.label : "后续增量提供"}
                      data-testid={`nav-${item.key}`}
                      onClick={() => {
                        if (item.available) {
                          actions.navigate(consoleHash(item.key, projectId));
                        }
                      }}
                    >
                      <Icon name={item.icon} size={16} className="cx-nav__icon" />
                      <span className="cx-nav__label">{item.label}</span>
                      {item.available ? null : (
                        <span className="cx-nav__tag">待接入</span>
                      )}
                      {count === undefined ? null : (
                        <span className="cx-nav__count cx-mono">{count}</span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}

          {adminVisible ? (
            <div>
              <div className="cx-group__label">租户</div>
              <div className="cx-nav">
                <button
                  type="button"
                  className="cx-nav__item"
                  data-testid="admin-nav"
                  title="账号、会话与安全审计"
                  onClick={onOpenAdmin}
                >
                  <Icon name="lock" size={16} className="cx-nav__icon" />
                  <span className="cx-nav__label">管理中心</span>
                </button>
              </div>
            </div>
          ) : null}
        </div>

        <div className="cx-rail__foot">
          <RailStatus
            projectId={projectId}
            updatedAt={project?.updatedAt ?? null}
          />
          <AccountMenu
            connection={model.connection}
            apiBaseUrl={model.apiBaseUrl}
            adminVisible={adminVisible}
            loginVisible={loginVisible}
            onOpenAdmin={onOpenAdmin}
            onOpenSwitcher={onOpenSwitcher}
            onDisconnect={() => {
              actions.disconnect();
            }}
          />
          <span className="cx-rail__note">令牌仅存于内存 · 仅限本次会话</span>
        </div>
      </nav>

      <div className="cx-main">
        <header className="cx-topbar">
          <span className="cx-topbar__crumb">
            <span data-testid="project-title">{projectName}</span> /{" "}
            <b>{navLabel(active)}</b>
          </span>
          <span className="cx-topbar__spacer" />
          <button
            type="button"
            className="cx-search"
            ref={searchRef}
            onClick={() => {
              searchRef.current?.focus();
              onOpenCommand();
            }}
            data-testid="open-command"
            aria-label="搜索工作项、前置资产、里程碑或动作"
          >
            <span className="cx-search__long">搜索工作项、前置资产、里程碑或动作</span>
            <span className="cx-search__short" aria-hidden="true">搜索</span>
            <kbd>Ctrl K</kbd>
          </button>
          <span className="cx-chip" data-testid="project-revision">
            <span className="cx-chip__label">修订</span>{" "}
            <span className="cx-mono">{revision ?? "—"}</span>
          </span>
          <Button
            size="sm"
            variant="ghost"
            testId="global-refresh"
            disabled={busy}
            onClick={() => {
              void actions.refresh();
            }}
          >
            刷新
          </Button>
        </header>
        {/* The rail carries this notice on desktop; on a phone the rail is
            gone, so the frame repeats it where it cannot be missed. */}
        <p className="cx-token-note">令牌仅存于内存 · 仅限本次会话</p>
        <div className="cx-legacy">
          {children}
        </div>
      </div>

      <nav className="cx-tabbar" aria-label="底部导航" hidden={!mobile}>
        {MOBILE_TABS.map((tab) => (
          <button
            key={tab.key}
            type="button"
            className={`cx-tabbar__tab${active === tab.key ? " is-active" : ""}`}
            data-testid={`mnav-${tab.key}`}
            aria-current={active === tab.key ? "page" : undefined}
            onClick={() => {
              actions.navigate(consoleHash(tab.key, projectId));
            }}
          >
            {tab.label}
          </button>
        ))}
        <button
          type="button"
          className={`cx-tabbar__tab${moreHoldsActive ? " is-active" : ""}`}
          data-testid="mnav-more"
          ref={moreRef}
          aria-haspopup="dialog"
          aria-expanded={moreOpen}
          aria-controls={moreOpen ? "mnav-sheet" : undefined}
          aria-label="更多栏目"
          onClick={() => {
            moreRef.current?.focus();
            setMoreOpen(true);
          }}
        >
          更多
        </button>
      </nav>

      {moreOpen ? (
        <NavSheet
          groups={groups}
          counts={counts}
          active={active}
          projectId={projectId}
          projectName={projectName}
          actions={actions}
          onOpenSwitcher={() => {
            // The sheet's own entry is about to disappear, so the workspace
            // switcher that replaces it must return focus to a control that
            // survives: the 更多 button.
            moreRef.current?.focus();
            setMoreOpen(false);
            onOpenSwitcher();
          }}
          onClose={() => {
            setMoreOpen(false);
          }}
          adminVisible={adminVisible}
          onOpenAdmin={() => {
            setMoreOpen(false);
            onOpenAdmin();
          }}
        />
      ) : null}
    </div>
  );
}
