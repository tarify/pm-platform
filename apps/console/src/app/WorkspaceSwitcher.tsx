import { useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { ApiConsoleSessionProject } from "@pm-platform/sdk";
import { Button, Field } from "../ui/react/primitives.js";
import { membershipRoleLabel } from "../ui/labels.js";
import { shortId } from "../ui/format.js";
import {
  MAX_WORKSPACE_ENTRIES,
  normalizeDesktopOrigin,
  type WorkspaceEntry,
} from "../application/workspace-ports.js";
import { describeLastUse, normalizeBaseUrl } from "./workspaces.js";
import { useMobileScrollLock } from "./mobile.js";
import { useDrawerFocus } from "./views/drawer-focus.js";

/** How many project rows the switcher lists before it asks for a search. */
const PROJECT_SEARCH_THRESHOLD = 6;

interface CurrentLocation {
  readonly origin: string;
  readonly projectId: string | null;
  readonly projectName: string | null;
}

function kindLabel(kind: WorkspaceEntry["kind"]): string | null {
  if (kind === "managed-local") {
    return "本机服务";
  }
  if (kind === "loopback") {
    return "本机回环";
  }
  if (kind === "remote-https") {
    return "远程 HTTPS";
  }
  return null;
}

/**
 * Two layers, stated as two layers: a workspace is one API address (switching
 * it signs this session out), and a project is something inside the workspace
 * you are already signed in to (switching it does not). The previous panel
 * mixed both into a list of rows whose only affordance was "click anywhere",
 * so the switch itself — and where it lands — was invisible.
 *
 * local service: this is the only workspace switcher. Web and Desktop differ only
 * through the ports the caller passes in (`switchMode`, `allowRemoteOrigins`),
 * never through a second component or a desktop-only branch of business logic.
 */
export function WorkspaceSwitcher({
  workspaces,
  activeId,
  current,
  projects,
  recentProjectIds,
  busy,
  switchMode,
  allowRemoteOrigins,
  canManage,
  switchError,
  onSelect,
  onRemove,
  onAdd,
  onOpenProject,
  onBootstrapProject,
  onOpenShell,
  onClose,
}: {
  workspaces: readonly WorkspaceEntry[];
  activeId: string | null;
  current: CurrentLocation;
  projects: readonly ApiConsoleSessionProject[];
  recentProjectIds: readonly string[];
  busy: boolean;
  /** How a confirmed switch is executed: a reconnect (Web) or a page load. */
  switchMode: "reconnect" | "navigate";
  /** Web keeps accepting arbitrary http(s); Desktop only loopback or HTTPS. */
  allowRemoteOrigins: boolean;
  /**
   * True only on the managed-local page. Catalog add/remove is reserved to it
   * (local service); elsewhere the entrance is hidden entirely, matching what the
   * main process would reject anyway.
   */
  canManage: boolean;
  /** Sanitized failure of the last switch attempt; never an upstream body. */
  switchError: string | null;
  onSelect: (id: string) => void;
  onRemove: (id: string) => void;
  onAdd: (input: { label: string; origin: string }) => void;
  onOpenProject: (projectId: string) => void;
  /**
   * Creates a project in the workspace that is already open.
   *
   * The panel never calls the API itself: creation needs the authenticated
   * client, the derived project id and the idempotency key, all of which live in
   * the controller. This is only the affordance that was missing — the same
   * `POST /v1/projects` the connect page already reaches.
   */
  onBootstrapProject: (draft: { readonly name: string; readonly objective: string }) => void;
  /**
   * Asks the desktop shell to open its own host page.
   *
   * The catalog write authority lives in the shell (local access), so this is
   * the only way to reach the registration surface from a Console page.
   */
  onOpenShell?: (() => void) | undefined;
  onClose: () => void;
}) {
  const [mode, setMode] = useState<"switch" | "manage">("switch");
  const [pending, setPending] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [label, setLabel] = useState("");
  const [origin, setOrigin] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [projectName, setProjectName] = useState("");
  const [projectObjective, setProjectObjective] = useState("");
  const [projectNameError, setProjectNameError] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  useDrawerFocus(panelRef, onClose);
  useMobileScrollLock(true);

  const activeWorkspace =
    workspaces.find((entry) => entry.id === activeId) ??
    workspaces.find((entry) => entry.origin === current.origin) ??
    null;
  const visibleProjects = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const rank = (project: ApiConsoleSessionProject): number => {
      const index = recentProjectIds.indexOf(project.id);
      return index === -1 ? Number.MAX_SAFE_INTEGER : index;
    };
    return [...projects]
      .filter(
        (project) =>
          needle.length === 0 ||
          project.name.toLowerCase().includes(needle) ||
          project.id.toLowerCase().includes(needle),
      )
      .sort((left, right) => {
        const delta = rank(left) - rank(right);
        return delta !== 0 ? delta : left.name.localeCompare(right.name, "zh-CN");
      });
  }, [projects, query, recentProjectIds]);

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const normalized = allowRemoteOrigins
      ? normalizeBaseUrl(origin)
      : normalizeDesktopOrigin(origin);
    if (normalized === null) {
      setError(
        allowRemoteOrigins
          ? "请输入不含账号密码的 http(s) 绝对地址。"
          : "只支持 http://127.0.0.1:<端口>、http://localhost:<端口> 或 https://<主机>[:<端口>]。",
      );
      return;
    }
    if (workspaces.some((entry) => entry.origin === normalized)) {
      setError("这个地址已经保存过了，直接在列表里切换即可。");
      return;
    }
    setError(null);
    onAdd({ label: label.trim(), origin: normalized });
    setLabel("");
    setOrigin("");
  };

  /**
   * Creates a project in the current workspace.
   *
   * The form stays open on submit because the outcome is not known here: the
   * controller either opens the new project (and this panel is unmounted by the
   * shell) or reports an issue. An empty name is refused locally so a stray
   * Enter never sends a request the server would reject anyway.
   */
  const submitProject = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (busy) {
      return;
    }
    const name = projectName.trim();
    if (name.length === 0) {
      setProjectNameError("请为项目命名。");
      return;
    }
    setProjectNameError(null);
    onBootstrapProject({ name, objective: projectObjective.trim() });
    setProjectName("");
    setProjectObjective("");
  };

  return (
    <div
      className="cx-overlay"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        className="cx-panel cx-wsp"
        role="dialog"
        aria-modal="true"
        aria-label="切换工作区或项目"
        ref={panelRef}
        tabIndex={-1}
      >
        <div className="cx-panel__head">
          <div className="cx-wsp__titlebar">
            <div className="cx-wsp__heading">
              <h2 className="cx-panel__title">切换工作区或项目</h2>
              <p className="cx-wsp__lead">
                工作区是一个服务地址，切换要重新登录；项目在同一个工作区里，切换不用。
              </p>
            </div>
            <Button size="sm" variant="ghost" testId="workspace-close" onClick={onClose}>
              关闭
            </Button>
          </div>

          <div className="cx-wsp__now" data-testid="workspace-current">
            <span className="cx-wsp__now-label">当前位置</span>
            <span className="cx-wsp__now-body">
              <span className="cx-wsp__now-url cx-mono" title={current.origin}>
                {current.origin}
              </span>
              <span className="cx-wsp__now-sep" aria-hidden="true">
                /
              </span>
              <span className="cx-wsp__now-project">
                {current.projectName ??
                  (current.projectId === null ? "尚未打开项目" : current.projectId)}
              </span>
            </span>
          </div>

          {switchError === null ? null : (
            <p className="cx-wsp__error" role="alert" data-testid="workspace-switch-error">
              {switchError}
            </p>
          )}
        </div>

        <div className="cx-panel__body cx-wsp__body">
          {mode === "switch" ? (
            <>
              <section className="cx-wsp__section" aria-label="工作区">
                <div className="cx-wsp__sectionhead">
                  <h3 className="cx-wsp__sectiontitle">工作区</h3>
                  <span className="cx-wsp__sectionhint">
                    {switchMode === "navigate"
                      ? "切换会离开当前服务并整页加载目标 Console，需要在该服务重新登录"
                      : "切换后断开当前会话，回到该地址的登录页"}
                  </span>
                  {canManage ? (
                    <button
                      type="button"
                      className="cx-wsp__manage"
                      data-testid="manage-workspaces"
                      onClick={() => {
                        setPending(null);
                        setMode("manage");
                      }}
                    >
                      管理工作区
                    </button>
                  ) : onOpenShell === undefined ? (
                    <span className="cx-wsp__sectionhint" data-testid="manage-unavailable">
                      目录增删由桌面壳提供，本页不能登记服务
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="cx-wsp__manage"
                      data-testid="open-shell-workspaces"
                      onClick={() => {
                        setPending(null);
                        onOpenShell();
                      }}
                    >
                      在桌面壳中登记远程服务
                    </button>
                  )}
                </div>

                {workspaces.length === 0 ? (
                  <p className="cx-wsp__empty">
                    还没有保存的工作区。连接成功后会自动记录，也可以在「管理工作区」里添加。
                  </p>
                ) : (
                  <ul className="cx-wsp__list">
                    {workspaces.map((workspace) => {
                      const isCurrent = workspace.id === activeWorkspace?.id;
                      const confirming = workspace.id === pending;
                      const badge = kindLabel(workspace.kind);
                      return (
                        <li
                          key={workspace.id}
                          className={`cx-wsp__row${isCurrent ? " is-current" : ""}`}
                          data-testid={`workspace-row-${workspace.id}`}
                        >
                          <div className="cx-wsp__rowmain">
                            <span className="cx-wsp__avatar" aria-hidden="true">
                              {workspace.label.slice(0, 1).toUpperCase()}
                            </span>
                            <span className="cx-wsp__rowtext">
                              <span className="cx-wsp__rowname">
                                {workspace.label}
                                {isCurrent ? (
                                  <span className="cx-badge cx-badge--accent">当前</span>
                                ) : null}
                                {badge === null ? null : (
                                  <span className="cx-wsp__tag">{badge}</span>
                                )}
                              </span>
                              <span className="cx-wsp__rowurl cx-mono">{workspace.origin}</span>
                            </span>
                            <span className="cx-wsp__rowmeta">
                              {workspace.recentProjectIds.length === 0
                                ? "还没有项目记录"
                                : `${String(workspace.recentProjectIds.length)} 个最近项目`}
                              <span>{describeLastUse(workspace.lastUsedAt) ?? ""}</span>
                            </span>
                            {isCurrent ? null : (
                              <Button
                                size="sm"
                                testId={`switch-workspace-${workspace.id}`}
                                disabled={busy}
                                onClick={() => {
                                  setPending(confirming ? null : workspace.id);
                                }}
                              >
                                切换
                              </Button>
                            )}
                          </div>

                          {confirming ? (
                            <div
                              className="cx-wsp__confirm"
                              role="group"
                              aria-label="确认切换工作区"
                              data-testid="workspace-confirm"
                            >
                              <span>
                                {switchMode === "navigate" ? (
                                  <>
                                    将离开当前服务，整页加载{" "}
                                    <code className="cx-mono">{workspace.origin}</code>{" "}
                                    的 Console，并在该服务重新登录。当前会话、项目与草稿不会带过去。
                                  </>
                                ) : (
                                  <>
                                    将断开当前会话，回到{" "}
                                    <code className="cx-mono">{workspace.origin}</code>{" "}
                                    的登录页，用该工作区的账号重新登录。
                                  </>
                                )}
                              </span>
                              <span className="cx-wsp__confirmactions">
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  testId="workspace-cancel"
                                  onClick={() => {
                                    setPending(null);
                                  }}
                                >
                                  取消
                                </Button>
                                <Button
                                  size="sm"
                                  variant="primary"
                                  testId={`confirm-workspace-${workspace.id}`}
                                  disabled={busy}
                                  onClick={() => {
                                    setPending(null);
                                    onSelect(workspace.id);
                                  }}
                                >
                                  {switchMode === "navigate" ? "检查并切换" : "断开并切换"}
                                </Button>
                              </span>
                            </div>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>

              <section className="cx-wsp__section" aria-label="项目">
                <div className="cx-wsp__sectionhead">
                  <h3 className="cx-wsp__sectiontitle">项目</h3>
                  <span className="cx-wsp__sectionhint">
                    {activeWorkspace === null
                      ? "登录后显示当前工作区的项目"
                      : `当前工作区 ${activeWorkspace.label} · 打开后进入该项目概览，不断开登录`}
                  </span>
                  {projects.length > PROJECT_SEARCH_THRESHOLD ? (
                    <input
                      className="cx-input cx-wsp__search"
                      type="search"
                      value={query}
                      aria-label="搜索项目"
                      placeholder="搜索项目名称或 ID"
                      data-testid="workspace-projects-search"
                      onChange={(event) => {
                        setQuery(event.currentTarget.value);
                      }}
                    />
                  ) : null}
                </div>

                {projects.length === 0 ? (
                  <p className="cx-wsp__empty">
                    {current.projectId === null
                      ? "还没有登录，登录后可以在这里直接打开项目。"
                      : "当前会话没有返回可切换的项目列表，请用「继续上次项目」或项目页切换。"}
                  </p>
                ) : visibleProjects.length === 0 ? (
                  <p className="cx-wsp__empty">没有匹配的项目。</p>
                ) : (
                  <ul className="cx-wsp__list cx-wsp__list--projects">
                    {visibleProjects.map((project) => {
                      const isOpen = project.id === current.projectId;
                      const recent = recentProjectIds.includes(project.id);
                      return (
                        <li
                          key={project.id}
                          className={`cx-wsp__row${isOpen ? " is-current" : ""}`}
                          data-testid={`workspace-project-${project.id}`}
                        >
                          <div className="cx-wsp__rowmain">
                            <span className="cx-wsp__avatar" aria-hidden="true">
                              {project.name.slice(0, 1).toUpperCase()}
                            </span>
                            <span className="cx-wsp__rowtext">
                              <span className="cx-wsp__rowname">
                                {project.name}
                                {recent ? (
                                  <span className="cx-wsp__tag">最近打开</span>
                                ) : null}
                              </span>
                              <span className="cx-wsp__rowurl cx-mono">
                                {shortId(project.id)} · rev {project.revision}
                              </span>
                            </span>
                            <span className="cx-wsp__rowmeta">
                              <span>{membershipRoleLabel(project.role)}</span>
                            </span>
                            {isOpen ? (
                              <span className="cx-wsp__currentmark">已打开</span>
                            ) : (
                              <Button
                                size="sm"
                                testId={`open-project-${project.id}`}
                                disabled={busy}
                                onClick={() => {
                                  onOpenProject(project.id);
                                }}
                              >
                                打开
                              </Button>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}

                {/*
                 * The workspace already has an authenticated session, so a
                 * project can be created without going back to the connect
                 * page. This is the same POST /v1/projects the connect page
                 * submits; the panel only supplies the affordance.
                 */}
                <form
                  className="cx-wsp__form"
                  data-testid="workspace-create-project-form"
                  onSubmit={submitProject}
                  noValidate
                >
                  <h3 className="cx-wsp__sectiontitle">创建新项目</h3>
                  <Field
                    id="wsp-project-name"
                    label="项目名称"
                    error={projectNameError}
                  >
                    <input
                      className="cx-input"
                      id="wsp-project-name"
                      name="wsp-project-name"
                      autoComplete="off"
                      disabled={busy}
                      placeholder="例如：交付工坊"
                      value={projectName}
                      data-testid="workspace-create-project-name"
                      onChange={(event) => {
                        setProjectName(event.currentTarget.value);
                        setProjectNameError(null);
                      }}
                    />
                  </Field>
                  <Field
                    id="wsp-project-objective"
                    label="目标"
                    hint="可选。一句话描述这个项目要交付什么。"
                  >
                    <input
                      className="cx-input"
                      id="wsp-project-objective"
                      name="wsp-project-objective"
                      autoComplete="off"
                      disabled={busy}
                      placeholder="交付一套审慎的项目流程。"
                      value={projectObjective}
                      data-testid="workspace-create-project-objective"
                      onChange={(event) => {
                        setProjectObjective(event.currentTarget.value);
                      }}
                    />
                  </Field>
                  <Button
                    type="submit"
                    size="sm"
                    variant="primary"
                    testId="workspace-create-project-submit"
                    disabled={busy}
                  >
                    创建项目
                  </Button>
                </form>
              </section>
            </>
          ) : canManage ? (
            <section className="cx-wsp__section" aria-label="管理工作区">
              <div className="cx-wsp__sectionhead">
                <button
                  type="button"
                  className="cx-wsp__back"
                  data-testid="manage-back"
                  onClick={() => {
                    setMode("switch");
                  }}
                >
                  ← 返回
                </button>
                <h3 className="cx-wsp__sectiontitle">管理工作区</h3>
                <span className="cx-wsp__sectionhint">
                  移除只忘记地址，不会退出当前会话；最多保存 {MAX_WORKSPACE_ENTRIES} 个，令牌从不保存
                </span>
              </div>

              {workspaces.length === 0 ? (
                <p className="cx-wsp__empty">还没有保存的工作区。</p>
              ) : (
                <ul className="cx-wsp__list">
                  {workspaces.map((workspace) => {
                    const isCurrent = workspace.id === activeWorkspace?.id;
                    // The managed local service is part of the installation
                    // identity; it can never be removed from the switcher.
                    const removable = workspace.kind !== "managed-local";
                    return (
                      <li
                        key={workspace.id}
                        className="cx-wsp__row"
                        data-testid={`manage-workspace-${workspace.id}`}
                      >
                        <div className="cx-wsp__rowmain">
                          <span className="cx-wsp__avatar" aria-hidden="true">
                            {workspace.label.slice(0, 1).toUpperCase()}
                          </span>
                          <span className="cx-wsp__rowtext">
                            <span className="cx-wsp__rowname">
                              {workspace.label}
                              {isCurrent ? (
                                <span className="cx-badge cx-badge--accent">当前</span>
                              ) : null}
                            </span>
                            <span className="cx-wsp__rowurl cx-mono">{workspace.origin}</span>
                          </span>
                          {removable ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              testId={`remove-workspace-${workspace.id}`}
                              onClick={() => {
                                onRemove(workspace.id);
                              }}
                            >
                              移除
                            </Button>
                          ) : (
                            <span className="cx-wsp__currentmark" data-testid="workspace-managed-locked">
                              安装自带，不可移除
                            </span>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}

              <form className="cx-wsp__form" onSubmit={submit} noValidate>
                <h3 className="cx-wsp__sectiontitle">新增工作区</h3>
                <Field id="workspace-label" label="名称" hint="可留空，默认使用地址。">
                  <input
                    className="cx-input"
                    id="workspace-label"
                    value={label}
                    placeholder="例如：本地开发"
                    onChange={(event) => {
                      setLabel(event.currentTarget.value);
                    }}
                  />
                </Field>
                <Field id="workspace-origin" label="服务地址" error={error}>
                  <input
                    className="cx-input"
                    id="workspace-origin"
                    value={origin}
                    placeholder={
                      allowRemoteOrigins
                        ? "http://127.0.0.1:3000"
                        : "https://pm.example.com:8443"
                    }
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => {
                      setOrigin(event.currentTarget.value);
                      setError(null);
                    }}
                  />
                </Field>
                <Button type="submit" size="sm" testId="add-workspace">
                  保存工作区
                </Button>
              </form>
            </section>
          ) : null}
        </div>

        <div className="cx-panel__foot">
          <span>
            {allowRemoteOrigins
              ? "切换工作区会断开当前会话；切换项目不会。"
              : "支持本机回环服务与已显式添加的 HTTPS 服务；切换工作区会整页加载目标 Console。"}
          </span>
          <span style={{ marginLeft: "auto" }}>
            <kbd className="cx-wsp__kbd">Esc</kbd> 关闭
          </span>
        </div>
      </div>
    </div>
  );
}
