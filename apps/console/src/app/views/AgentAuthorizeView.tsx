import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentAuthorizeContext,
  AgentAuthorizeProject,
  AgentAuthorizeRequest,
  ConsoleActions,
  ConsoleModel,
} from "../../contracts.js";
import {
  AGENT_AUTHORIZE_CLIENT_ID,
  agentAuthorizeErrorMessage,
  allowedRedirectUrl,
  deniedRedirectUrl,
  parseAgentAuthorizeQuery,
} from "../agent-authorize.js";
import {
  Badge,
  Banner,
  Button,
  Card,
  Empty,
  Kv,
  Muted,
} from "./widgets.js";
import { useMotionEnabled } from "./motion.js";
import { rise } from "./motion-ui.js";

/**
 * 浏览器一键授权确认页 (local access, I189).
 *
 * The CLI starts this page with an OAuth-style request in the hash. The page
 * never decides anything on its own:
 *
 * 1. the query is validated here — a malformed request is explained and no
 *    request is made at all;
 * 2. `POST /v1/agent-authorizations/context` supplies the visible projects and
 *    the caller's own unfrozen agents that already belong to the target
 *    project. A 401 is not an error page: it means the login gate has to run
 *    first, and the same `#/agent-authorize` URL is kept so the user returns
 *    here after signing in;
 * 3. 允许 mints a one-time code and then performs a top-level navigation to the
 *    loopback callback; 拒绝 navigates to `?error=access_denied` and never calls
 *    the server.
 *
 * The page is served without the app shell on purpose: nothing here is a
 * project view, and the only two exits are the two callback navigations.
 */

type Phase =
  | { readonly kind: "invalid"; readonly message: string }
  | { readonly kind: "loading" }
  | { readonly kind: "login"; readonly message: string }
  | {
      readonly kind: "ready";
      readonly context: AgentAuthorizeContext;
      readonly projectId: string;
      readonly agentId: string;
    }
  | { readonly kind: "failed"; readonly message: string };

/** Top-level navigation to the loopback callback the CLI is waiting on. */
function navigateTo(url: string): void {
  try {
    window.location.assign(url);
  } catch {
    // A restricted location must not strand the user silently: the callback
    // URL is rendered next to the buttons as the manual fallback.
  }
}

function candidateLabel(candidate: {
  readonly displayName: string;
  readonly id: string;
  readonly effectiveRole: string;
}): string {
  const role = candidate.effectiveRole.length === 0 ? "无角色" : candidate.effectiveRole;
  return `${candidate.displayName} · ${role}`;
}

function ProjectField({
  projects,
  value,
  disabled,
  onChange,
}: {
  projects: readonly AgentAuthorizeProject[];
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <div className="cx-field">
      <label className="cx-field__label" htmlFor="agent-authorize-project">
        目标项目
      </label>
      <select
        className="cx-select"
        id="agent-authorize-project"
        data-testid="agent-authorize-project"
        value={value}
        disabled={disabled || projects.length === 0}
        onChange={(event) => {
          onChange(event.target.value);
        }}
      >
        {projects.length === 0 ? (
          <option value="">没有可选项目</option>
        ) : null}
        {projects.map((project) => (
          <option key={project.id} value={project.id}>
            {project.role.length === 0
              ? project.name
              : `${project.name}（${project.role}）`}
          </option>
        ))}
      </select>
      <p className="cx-field__hint">
        授权码只绑定这个项目；同一份设备凭据之后仍可用于你在其他项目中的授权。
      </p>
    </div>
  );
}

function AgentField({
  candidates,
  value,
  disabled,
  onChange,
}: {
  candidates: AgentAuthorizeContext["candidates"];
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <div className="cx-field">
      <label className="cx-field__label" htmlFor="agent-authorize-agent">
        下属 Agent
      </label>
      <select
        className="cx-select"
        id="agent-authorize-agent"
        data-testid="agent-authorize-agent"
        value={value}
        disabled={disabled || candidates.length === 0}
        onChange={(event) => {
          onChange(event.target.value);
        }}
      >
        {candidates.length === 0 ? (
          <option value="">没有可用 Agent</option>
        ) : null}
        {candidates.map((candidate) => (
          <option key={candidate.id} value={candidate.id}>
            {candidateLabel(candidate)}
          </option>
        ))}
      </select>
      <p className="cx-field__hint">
        每次请求以选中的 Agent 作为执行主体；有效权限取它与你在该项目角色的交集。
      </p>
    </div>
  );
}

export function AgentAuthorizeView({
  model,
  actions,
  query,
  onOpenSettings,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
  /** Raw query of `#/agent-authorize?...`, captured by the mount. */
  query: string | null;
  /** Sends the user to 设置 → Agent 接入 in the workspace shell. */
  onOpenSettings?: (() => void) | undefined;
}) {
  const parsed = useMemo(() => parseAgentAuthorizeQuery(query), [query]);
  const motion = useMotionEnabled();
  const [phase, setPhase] = useState<Phase>(() =>
    parsed.ok ? { kind: "loading" } : { kind: "invalid", message: parsed.error },
  );
  const [submitting, setSubmitting] = useState<"allow" | "deny" | "join" | null>(
    null,
  );
  const [actionError, setActionError] = useState<string | null>(null);
  const request: AgentAuthorizeRequest | null = parsed.ok ? parsed.request : null;
  const alive = useRef(true);
  const enteredRef = useRef(false);

  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );

  const loadContext = useCallback(
    (target: AgentAuthorizeRequest): void => {
      setPhase({ kind: "loading" });
      void actions.loadAgentAuthorizeContext(target).then((result) => {
        if (!alive.current) {
          return;
        }
        if (result.kind === "context") {
          const context = result.context;
          const projectId =
            context.selectedProjectId ??
            context.projects[0]?.id ??
            "";
          const preferred = context.candidates.find(
            (candidate) => candidate.id === context.selectedAgentId,
          );
          const agentId = preferred?.id ?? context.candidates[0]?.id ?? "";
          setPhase({ kind: "ready", context, projectId, agentId });
          return;
        }
        if (result.kind === "session-expired") {
          setPhase({
            kind: "login",
            message: agentAuthorizeErrorMessage(401, "UNAUTHENTICATED", null),
          });
          return;
        }
        setPhase({ kind: "failed", message: result.message });
      });
    },
    [actions],
  );

  // The context call is the authority on the session: it carries the same
  // same-origin cookie the login gate establishes, so its 401 means "log in
  // first" whatever the controller's own restore probe concluded. A retry or a
  // returned login remounts nothing, so the effect is keyed on a counter.
  useEffect(() => {
    if (request === null || enteredRef.current) {
      return;
    }
    enteredRef.current = true;
    loadContext(request);
  }, [request, loadContext]);

  const selectProject = (projectId: string): void => {
    if (phase.kind !== "ready") {
      return;
    }
    setActionError(null);
    if (projectId === phase.projectId) {
      return;
    }
    // Candidates are project-scoped, so the server is asked again for the new
    // project. Until it answers there is deliberately no agent selected: an
    // agent kept from the previous project would be an unchecked claim.
    setPhase({ kind: "ready", context: phase.context, projectId, agentId: "" });
    if (request === null) {
      return;
    }
    void actions
      .loadAgentAuthorizeContext({ ...request, projectId })
      .then((result) => {
        if (!alive.current) {
          return;
        }
        if (result.kind === "session-expired") {
          setPhase({
            kind: "login",
            message: agentAuthorizeErrorMessage(401, "UNAUTHENTICATED", null),
          });
          return;
        }
        if (result.kind === "error") {
          setActionError(result.message);
          return;
        }
        setPhase({
          kind: "ready",
          context: result.context,
          projectId,
          agentId: result.context.candidates[0]?.id ?? "",
        });
      });
  };

  const allow = async (): Promise<void> => {
    if (phase.kind !== "ready" || request === null) {
      return;
    }
    setActionError(null);
    setSubmitting("allow");
    const result = await actions.authorizeAgent({
      request,
      projectId: phase.projectId,
      agentId: phase.agentId,
    });
    if (!alive.current) {
      return;
    }
    setSubmitting(null);
    if (result.kind === "session-expired") {
      setPhase({
        kind: "login",
        message: agentAuthorizeErrorMessage(401, "UNAUTHENTICATED", null),
      });
      return;
    }
    if (result.kind === "error") {
      setActionError(result.message);
      return;
    }
    navigateTo(
      allowedRedirectUrl(request.redirectUri, result.grant.code, request.state),
    );
  };

  const deny = (): void => {
    if (request === null) {
      return;
    }
    setActionError(null);
    setSubmitting("deny");
    navigateTo(deniedRedirectUrl(request.redirectUri, request.state));
  };

  const join = async (): Promise<void> => {
    if (phase.kind !== "ready") {
      return;
    }
    setActionError(null);
    setSubmitting("join");
    const result = await actions.joinProjectWithAgent({
      projectId: phase.projectId,
      agentId: phase.agentId,
    });
    if (!alive.current) {
      return;
    }
    setSubmitting(null);
    if (!result.ok) {
      setActionError(result.message);
      return;
    }
    if (request !== null) {
      loadContext({ ...request, projectId: phase.projectId });
    }
  };

  const enter = rise(motion, 0);
  const frameClass = `cx-page cx-page--overview${enter.className === undefined ? "" : ` ${enter.className}`}`;

  /** Retries the context read and, after a login, resumes the same request. */
  const retry = (): void => {
    if (request === null) {
      return;
    }
    loadContext(request);
  };

  if (phase.kind === "invalid") {
    return (
      <div className={frameClass} style={enter.style} lang="zh-CN" data-testid="agent-authorize">
        <Card
          title="授权链接无效"
          sub="没有向服务器发起任何请求"
          testId="agent-authorize-invalid"
        >
          <Banner
            tone="danger"
            icon="alert"
            title="无法确认这次授权"
            message={phase.message}
            role="alert"
            testId="agent-authorize-error"
          />
          <p className="cx-cell-sub">
            <Muted>
              授权链接由 pm CLI 生成；请回到终端重新运行
              <code className="cx-mono">{` pm auth login --server ${model.apiBaseUrl} `}</code>
              。
            </Muted>
          </p>
        </Card>
      </div>
    );
  }

  if (phase.kind === "login") {
    return (
      <div className={frameClass} style={enter.style} lang="zh-CN" data-testid="agent-authorize">
        <Card
          title="需要先登录控制台"
          sub="登录后自动回到本次授权"
          testId="agent-authorize-login"
        >
          <Banner
            tone="warn"
            icon="lock"
            title="当前浏览器没有有效的控制台会话"
            message={`${phase.message}沿用控制台的登录方式登录后，会直接返回本页继续确认授权。`}
            role="alert"
            testId="agent-authorize-login-required"
          />
          <div className="cx-toolbar" style={{ marginTop: 10 }}>
            <Button
              label="重新检查会话"
              variant="primary"
              icon="refresh"
              testId="agent-authorize-login-open"
              onClick={retry}
            />
            <Muted>
              请在 PM 控制台登录后回到本页；授权参数保存在地址栏里，登录不会丢失它们。
            </Muted>
          </div>
        </Card>
      </div>
    );
  }

  if (phase.kind === "loading") {
    return (
      <div className={frameClass} style={enter.style} lang="zh-CN" data-testid="agent-authorize">
        <Card title="正在读取授权上下文" testId="agent-authorize-loading">
          <p className="cx-cell-sub" role="status">
            正在核对你在目标项目中的成员关系与可用 Agent…
          </p>
        </Card>
      </div>
    );
  }

  if (phase.kind === "failed") {
    return (
      <div className={frameClass} style={enter.style} lang="zh-CN" data-testid="agent-authorize">
        <Card title="无法确认这次授权" testId="agent-authorize-failed">
          <Banner
            tone="danger"
            icon="alert"
            title="读取授权上下文失败"
            message={phase.message}
            role="alert"
            testId="agent-authorize-error"
          />
          <div className="cx-toolbar" style={{ marginTop: 10 }}>
            <Button
              label="重试"
              icon="refresh"
              testId="agent-authorize-retry"
              onClick={retry}
            />
            {request === null ? null : (
              <Button
                label="拒绝并返回终端"
                variant="ghost"
                testId="agent-authorize-deny"
                onClick={deny}
              />
            )}
          </div>
        </Card>
      </div>
    );
  }

  const { context } = phase;
  const candidates = context.candidates;
  const noCandidates = candidates.length === 0;
  const canAllow =
    !noCandidates &&
    phase.projectId.length > 0 &&
    phase.agentId.length > 0 &&
    submitting === null;

  return (
    <div className={frameClass} style={enter.style} lang="zh-CN" data-testid="agent-authorize">
      <Card
        title="授权 Agent 访问"
        sub={request?.label === null || request?.label === undefined ? "pm auth login" : request.label}
        testId="agent-authorize-panel"
      >
        <Banner
          tone="info"
          icon="shield"
          title="确认后会在本机签发设备凭据"
          message="授权码一次性、90 秒内有效，只会跳回本机回环回调并换成按设备区分的凭据；本页不会看到、也不会保存任何凭据明文。"
          testId="agent-authorize-intro"
        />

        <Kv
          rows={[
            ["请求方", <code className="cx-mono">{AGENT_AUTHORIZE_CLIENT_ID}</code>],
            ["服务地址", <code className="cx-mono">{context.serverUrl || model.apiBaseUrl}</code>],
            ["回调地址", <code className="cx-mono">{request?.redirectUri ?? ""}</code>],
            ["当前账号", context.userDisplayName.length === 0 ? "已登录用户" : context.userDisplayName],
          ]}
        />

        {context.projects.length === 0 ? (
          <Empty
            title="你还没有可授权的项目"
            body="当前账号在任何项目里都没有有效成员关系；请先让项目管理员把你加入项目。"
            icon="lock"
            testId="agent-authorize-no-projects"
          />
        ) : (
          <ProjectField
            projects={context.projects}
            value={phase.projectId}
            disabled={submitting !== null}
            onChange={selectProject}
          />
        )}

        {context.projects.length === 0 ? null : noCandidates ? (
          <div className="cx-stack cx-stack--tight" data-testid="agent-authorize-no-candidates">
            <Banner
              tone="warn"
              icon="alert"
              title="该项目下没有可用的下属 Agent"
              message={
                context.canManageMemberships
                  ? "你的 Agent 还未加入这个项目（或已冻结）。可以先用「代理」角色把它加入项目，再继续授权。"
                  : "你的 Agent 还未加入这个项目（或已冻结）。请联系项目管理员以「代理」角色把你名下的 Agent 加入项目后再试。"
              }
              testId="agent-authorize-no-candidates-banner"
            />
            {context.canManageMemberships && phase.agentId.length === 0 ? (
              <Empty
                title="先选择要加入的 Agent"
                body="所选项目里还没有你名下的 Agent 成员关系。请先选择 Agent 并加入该项目。"
                icon="link"
                testId="agent-authorize-no-agent-selected"
              />
            ) : null}
            <div className="cx-toolbar">
              {context.canManageMemberships && phase.agentId.length > 0 ? (
                <Button
                  label={submitting === "join" ? "正在加入…" : "把选中的 Agent 加入项目"}
                  icon="plus"
                  testId="agent-authorize-join"
                  disabled={submitting !== null}
                  onClick={() => {
                    void join();
                  }}
                />
              ) : null}
              {onOpenSettings === undefined ? null : (
                <Button
                  label="前往 Agent 接入"
                  variant="ghost"
                  testId="agent-authorize-settings"
                  onClick={onOpenSettings}
                />
              )}
            </div>
          </div>
        ) : (
          <AgentField
            candidates={candidates}
            value={phase.agentId}
            disabled={submitting !== null}
            onChange={(agentId) => {
              setPhase({ ...phase, agentId });
              setActionError(null);
            }}
          />
        )}

        {actionError === null ? null : (
          <Banner
            tone="danger"
            icon="alert"
            title="授权未完成"
            message={actionError}
            role="alert"
            testId="agent-authorize-action-error"
          />
        )}

        <div className="cx-toolbar" style={{ marginTop: 12 }}>
          <Button
            label={submitting === "allow" ? "正在授权…" : "允许"}
            variant="primary"
            icon="check"
            testId="agent-authorize-allow"
            disabled={!canAllow}
            onClick={() => {
              void allow();
            }}
          />
          <Button
            label="拒绝"
            variant="danger"
            testId="agent-authorize-deny"
            disabled={submitting !== null}
            onClick={deny}
          />
          <Muted>
            拒绝会直接回到终端并报告 access_denied，不会请求授权码。
          </Muted>
        </div>

        <p className="cx-cell-sub" data-testid="agent-authorize-hint">
          <Badge label="仅本机回环" tone="info" dot={false} /> 回调地址只允许
          http://127.0.0.1:&lt;端口&gt;/callback；任何其他地址都不会被接受。
        </p>
      </Card>
    </div>
  );
}
