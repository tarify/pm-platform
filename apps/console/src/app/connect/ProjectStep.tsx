import { useRef, useState } from "react";
import type { ConsoleActions, ConsoleModel } from "../../contracts.js";
import { Field } from "../../ui/react/primitives.js";

const ROLE_LABEL: Readonly<Record<string, string>> = {
  owner: "拥有者",
  maintainer: "维护者",
  contributor: "贡献者",
  viewer: "查看者",
  agent: "代理",
};

function expiryLabel(expiresAt: string | null): string {
  if (expiresAt === null) {
    return "访问令牌会话";
  }
  const parsed = Date.parse(expiresAt);
  if (Number.isNaN(parsed)) {
    return "会话有效";
  }
  const hours = Math.max(1, Math.round((parsed - Date.now()) / 3_600_000));
  return `会话约 ${String(hours)} 小时后过期`;
}

function shortId(id: string): string {
  return id.length <= 20 ? id : `${id.slice(0, 14)}…${id.slice(-4)}`;
}

export function ProjectStep({
  model,
  actions,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
}) {
  const projectRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const objectiveRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [projectError, setProjectError] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);

  const busy = model.busy !== null || model.phase === "connecting";
  const connection = model.connection;
  const projects = connection?.projects ?? [];
  const needle = query.trim().toLowerCase();
  const visible = needle.length === 0
    ? projects
    : projects.filter(
        (project) =>
          project.name.toLowerCase().includes(needle) ||
          project.id.toLowerCase().includes(needle),
      );
  const recentProject = model.recentProjectIds
    .map((id) => projects.find((project) => project.id === id))
    .find((project) => project !== undefined);

  const openProject = (): void => {
    if (busy) {
      return;
    }
    const projectId = projectRef.current?.value.trim() ?? "";
    if (projectId.length === 0) {
      setProjectError("请输入要打开的项目 ID。");
      projectRef.current?.focus();
      return;
    }
    setProjectError(null);
    void actions.openProject(projectId);
  };

  const submitBootstrap = (event: { preventDefault: () => void }): void => {
    event.preventDefault();
    if (busy) {
      return;
    }
    const name = nameRef.current?.value.trim() ?? "";
    if (name.length === 0) {
      setNameError("请为项目命名。");
      nameRef.current?.focus();
      return;
    }
    setNameError(null);
    void actions.bootstrapProject({
      name,
      objective: objectiveRef.current?.value.trim() ?? "",
    });
  };

  return (
    <div className="cx-conn-step">
      <div className="cx-conn-session" data-testid="session-identity">
        <span className="cx-conn-session__dot" aria-hidden="true" />
        <span className="cx-conn-session__who">
          已连接 · {connection?.displayName ?? "本机身份"}
        </span>
        <span className="cx-conn-session__meta">
          {expiryLabel(connection?.sessionExpiresAt ?? null)}
        </span>
        {model.deploymentProfile === "solo" ? null : (
          <button
            type="button"
            className="cx-textbtn cx-conn-session__exit"
            disabled={busy}
            onClick={() => {
              actions.disconnect();
            }}
          >
            退出
          </button>
        )}
      </div>

      <header className="cx-conn-step__head">
        <p className="cx-conn-step__eyebrow">未选择项目</p>
        <h2 className="cx-conn-step__title">打开一个项目</h2>
        <p className="cx-conn-step__lead">
          {model.deploymentProfile === "solo"
            ? "当前尚未选择项目。选择一个项目进入，也可以创建新项目或手动输入 ID。"
            : "登录完成，当前尚未选择项目。选择一个项目进入，也可以创建新项目或手动输入 ID。"}
        </p>
      </header>

      {recentProject === undefined ? null : (
        <button
          type="button"
          className="cx-conn-recent-open"
          data-testid="project-recent-continue"
          disabled={busy}
          onClick={() => {
            void actions.openProject(recentProject.id);
          }}
        >
          <span className="cx-conn-recent-open__label">继续上次项目</span>
          <span className="cx-conn-recent-open__name">{recentProject.name}</span>
          <span className="cx-conn-recent-open__arrow" aria-hidden="true">
            →
          </span>
        </button>
      )}

      {model.issue === null ? null : (
        <div className="cx-conn-alert" role="alert">
          <span className="cx-conn-alert__dot" aria-hidden="true" />
          <span>{model.issue.message}</span>
        </div>
      )}

      {projects.length === 0 ? null : (
        <div className="cx-conn-search">
          <span className="cx-conn-search__icon" aria-hidden="true">
            ⌕
          </span>
          <input
            className="cx-conn-search__input"
            type="search"
            value={query}
            placeholder="搜索项目名称或 ID"
            aria-label="搜索项目"
            autoFocus
            data-testid="project-search"
            onChange={(event) => {
              setQuery(event.currentTarget.value);
            }}
          />
        </div>
      )}

      {projects.length === 0 ? (
        <div className="cx-conn-empty">
          <p className="cx-conn-empty__title">还没有可见项目</p>
          <p className="cx-conn-empty__body">
            创建第一个项目，或展开下方的手动入口。
          </p>
        </div>
      ) : (
        <div className="cx-conn-projects" role="listbox" aria-label="可见项目">
          {visible.length === 0 ? (
            <p className="cx-conn-projects__none">没有匹配的项目。</p>
          ) : (
            visible.map((project) => {
              const recent = model.recentProjectIds.includes(project.id);
              return (
                <button
                  key={project.id}
                  type="button"
                  role="option"
                  aria-selected={false}
                  className="cx-conn-project"
                  data-testid={`project-option-${project.id}`}
                  disabled={busy}
                  onClick={() => {
                    void actions.openProject(project.id);
                  }}
                >
                  <span className="cx-conn-project__avatar" aria-hidden="true">
                    {project.name.slice(0, 1).toUpperCase()}
                  </span>
                  <span className="cx-conn-project__text">
                    <span className="cx-conn-project__name">{project.name}</span>
                    <span className="cx-conn-project__meta cx-mono">
                      {shortId(project.id)} · rev {project.revision}
                    </span>
                  </span>
                  {recent ? (
                    <span className="cx-conn-project__recent">最近打开</span>
                  ) : null}
                  <span className="cx-conn-project__role">
                    {ROLE_LABEL[project.role] ?? project.role}
                  </span>
                  <span className="cx-conn-project__arrow" aria-hidden="true">
                    →
                  </span>
                </button>
              );
            })
          )}
        </div>
      )}

      <details className="cx-conn-fold" data-testid="manual-project-fold">
        <summary className="cx-conn-fold__summary" data-testid="manual-project-toggle">
          手动输入项目 ID
        </summary>
        <div className="cx-conn-fold__body">
          <Field
            id="project-id"
            label="项目 ID"
            hint="项目 ID 可以安全地写入书签；会话凭据不可以。"
            error={projectError}
          >
            <input
              ref={projectRef}
              className="cx-input"
              id="project-id"
              name="project-id"
              type="text"
              placeholder="prj_…"
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              data-testid="project-id"
              onInput={() => {
                setProjectError(null);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  openProject();
                }
              }}
            />
          </Field>
          <div className="cx-conn-fold__actions">
            <button
              type="button"
              className="cx-btn"
              data-testid="project-open"
              disabled={busy}
              onClick={openProject}
            >
              打开项目
            </button>
            {model.recentProjectIds.length === 0 ? null : (
              <div className="cx-conn-recents">
                {model.recentProjectIds.map((projectId) => (
                  <button
                    key={projectId}
                    type="button"
                    className="cx-chip cx-mono"
                    title={projectId}
                    data-testid={`recent-project-${projectId}`}
                    disabled={busy}
                    onClick={() => {
                      void actions.openProject(projectId);
                    }}
                  >
                    {shortId(projectId)}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </details>

      <details className="cx-conn-fold" data-testid="create-project-fold">
        <summary className="cx-conn-fold__summary" data-testid="create-project-toggle">
          创建新项目
        </summary>
        <form
          className="cx-conn-fold__body"
          data-testid="bootstrap-form"
          onSubmit={submitBootstrap}
          noValidate
        >
          <Field id="project-name" label="项目名称" error={nameError}>
            <input
              ref={nameRef}
              className="cx-input"
              id="project-name"
              name="project-name"
              type="text"
              placeholder="例如：交付工坊"
              autoComplete="off"
              disabled={busy}
              data-testid="project-name"
              onInput={() => {
                setNameError(null);
              }}
            />
          </Field>
          <Field
            id="project-objective"
            label="目标"
            hint="用一句话描述目标。可选。"
          >
            <input
              ref={objectiveRef}
              className="cx-input"
              id="project-objective"
              name="project-objective"
              type="text"
              placeholder="交付一套审慎的项目流程。"
              autoComplete="off"
              disabled={busy}
              data-testid="project-objective"
            />
          </Field>
          <div className="cx-conn-fold__actions">
            <button
              type="submit"
              className="cx-btn cx-btn--primary"
              data-testid="project-bootstrap"
              disabled={busy}
            >
              创建项目
            </button>
          </div>
        </form>
      </details>

      <p className="cx-conn-step__note">
        同源地址刷新页面会自动恢复会话；跨源地址需要重新登录，凭据只存在于本标签页内存。
      </p>
    </div>
  );
}
