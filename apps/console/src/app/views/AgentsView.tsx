import { useEffect, useRef, useState } from "react";
import type {
  ApiAgent,
  ApiAgentCredential,
  ApiAgentCredentialState,
  ApiUserCredential,
} from "@pm-platform/sdk";
import type { ConsoleActions, ConsoleModel } from "../../contracts.js";
import { rememberDialogTrigger } from "../../ui/drawer.js";
import { formatDateTime } from "../../ui/format.js";
import { copyTextToClipboard } from "../clipboard.js";
import { PageTemplate } from "./PageTemplate.js";
import { useDrawerFocus } from "./drawer-focus.js";
import { useMotionEnabled } from "./motion.js";
import { AnimatedStat, rise } from "./motion-ui.js";
import {
  Badge,
  Banner,
  Button,
  Empty,
  IssueBanner,
  Muted,
  TableCell,
  type BadgeTone,
} from "./widgets.js";

/**
 * 设置 → Agent 接入 (I069, agent credentials; I078, agent credentials).
 *
 * Two tracks on one page. Interactive hosts authenticate with a user-level
 * `uat-` credential and declare a local agentId every request; unattended
 * automation keeps using per-agent `agt-` credentials. The page manages the
 * caller's own agents (create, freeze, issue/rotate/revoke a credential) and
 * their user credentials (per-device labels). Tenant admins additionally get
 * the registration policy switch and the pending application queue. Plaintext
 * tokens appear exactly once, in the issuance dialogs; the view never
 * persists them.
 */

const CREDENTIAL_STATE: Readonly<
  Record<ApiAgentCredentialState, { readonly label: string; readonly tone: BadgeTone }>
> = {
  unused: { label: "未使用", tone: "info" },
  active: { label: "有效", tone: "ok" },
  revoked: { label: "已撤销", tone: "mute" },
  expired: { label: "已过期", tone: "warn" },
};

function credentialUsable(credential: ApiAgentCredential): boolean {
  return credential.state === "active" || credential.state === "unused";
}

function userCredentialUsable(credential: ApiUserCredential): boolean {
  return credential.state === "active" || credential.state === "unused";
}

function latestCredential(agent: ApiAgent): ApiAgentCredential | null {
  return agent.credentials[0] ?? null;
}

function IssueFeedback({
  model,
  actions,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
}) {
  if (model.issue === null) {
    return null;
  }
  return (
    <IssueBanner
      issue={model.issue}
      retryAvailable={false}
      onRetry={() => {
        void actions.loadAgents();
      }}
    />
  );
}

function CreateAgentDrawer({
  model,
  actions,
  name,
  nameError,
  onName,
  onSubmit,
  onClose,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
  name: string;
  nameError: string | null;
  onName: (value: string) => void;
  onSubmit: () => void;
  onClose: () => void;
}) {
  const drawerRef = useRef<HTMLElement>(null);
  const busy = model.busy !== null;
  useDrawerFocus(drawerRef, onClose);

  return (
    <>
      <div className="cx-drawer-backdrop" onClick={onClose} aria-hidden="true" />
      <aside
        className="cx-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="agents-create-title"
        data-testid="agents-create"
        ref={drawerRef}
        tabIndex={-1}
      >
        <div className="cx-drawer__head">
          <div style={{ flex: 1, minWidth: 0 }}>
            <p className="cx-head__eyebrow">设置</p>
            <h2
              className="cx-head__title"
              id="agents-create-title"
              style={{ fontSize: 16 }}
            >
              创建 Agent
            </h2>
            <p className="cx-cell-sub">
              Agent 身份归属于你的账号；创建后还需为它签发凭据，并以「代理」角色加入目标项目。
            </p>
          </div>
          <Button
            label="关闭"
            variant="ghost"
            size="sm"
            testId="agents-create-close"
            onClick={onClose}
          />
        </div>

        <div className="cx-drawer__body">
          <IssueFeedback model={model} actions={actions} />
          <div className="cx-field">
            <label className="cx-field__label" htmlFor="agent-display-name">
              显示名
            </label>
            <input
              className="cx-input"
              id="agent-display-name"
              data-testid="agents-create-name"
              value={name}
              disabled={busy}
              placeholder="例如：我的 Agent"
              onChange={(event) => {
                onName(event.target.value);
              }}
            />
            {nameError === null ? null : (
              <p className="cx-field__hint" role="alert">
                {nameError}
              </p>
            )}
            <p className="cx-field__hint">
              用于在成员与凭据列表中识别这个 agent；创建后不可转移归属。租户启用审核制时，创建会转为待审批申请。
            </p>
          </div>
        </div>

        <div className="cx-drawer__foot">
          <Button
            label="创建 Agent"
            variant="primary"
            icon="check"
            testId="agents-create-submit"
            disabled={busy}
            onClick={onSubmit}
          />
          <Button
            label="取消"
            variant="ghost"
            size="sm"
            testId="agents-create-cancel"
            onClick={onClose}
          />
        </div>
      </aside>
    </>
  );
}

function RevokeCredentialDrawer({
  model,
  actions,
  agentName,
  credential,
  onConfirm,
  onClose,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
  agentName: string;
  credential: ApiAgentCredential;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const drawerRef = useRef<HTMLElement>(null);
  const busy = model.busy !== null;
  useDrawerFocus(drawerRef, onClose);

  return (
    <>
      <div className="cx-drawer-backdrop" onClick={onClose} aria-hidden="true" />
      <aside
        className="cx-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="agents-revoke-title"
        data-testid="agent-credential-revoke"
        ref={drawerRef}
        tabIndex={-1}
      >
        <div className="cx-drawer__head">
          <div style={{ flex: 1, minWidth: 0 }}>
            <p className="cx-head__eyebrow">设置</p>
            <h2
              className="cx-head__title"
              id="agents-revoke-title"
              style={{ fontSize: 16 }}
            >
              撤销凭据
            </h2>
            <p className="cx-cell-sub">
              撤销后使用该凭据的宿主立即失去访问；凭据记录保留在列表中，不能恢复。
            </p>
          </div>
          <Button
            label="关闭"
            variant="ghost"
            size="sm"
            testId="agent-credential-revoke-close"
            onClick={onClose}
          />
        </div>

        <div className="cx-drawer__body">
          <IssueFeedback model={model} actions={actions} />
          <dl className="cx-kv">
            <div style={{ display: "contents" }}>
              <dt>Agent</dt>
              <dd>{agentName}</dd>
            </div>
            <div style={{ display: "contents" }}>
              <dt>凭据</dt>
              <dd className="cx-mono">{credential.credentialId}</dd>
            </div>
            <div style={{ display: "contents" }}>
              <dt>状态</dt>
              <dd>
                <Badge
                  label={CREDENTIAL_STATE[credential.state].label}
                  tone={CREDENTIAL_STATE[credential.state].tone}
                  dot={false}
                />
              </dd>
            </div>
          </dl>
        </div>

        <div className="cx-drawer__foot">
          <Button
            label="确认撤销"
            variant="danger"
            icon="block"
            testId="agent-credential-revoke-confirm"
            disabled={busy}
            onClick={onConfirm}
          />
          <Button
            label="取消"
            variant="ghost"
            size="sm"
            testId="agent-credential-revoke-cancel"
            onClick={onClose}
          />
        </div>
      </aside>
    </>
  );
}

function IssuedCredentialDialog({
  model,
  actions,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
}) {
  const drawerRef = useRef<HTMLElement>(null);
  const [copied, setCopied] = useState<"token" | "env" | "file" | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const credential = model.issuedCredential;
  useDrawerFocus(drawerRef, () => {
    actions.dismissIssuedCredential();
  });

  if (credential === null) {
    return null;
  }
  const env = `PM_SERVER_URL=${model.apiBaseUrl}\nPM_AGENT_TOKEN=${credential.token}`;
  const copyCredential = async (
    kind: "token" | "env" | "file",
    text: string,
  ): Promise<void> => {
    const result = await copyTextToClipboard(text);
    if (!result.ok) {
      setCopied(null);
      setCopyError(result.message);
      return;
    }
    setCopyError(null);
    setCopied(kind);
  };
  // B042/I138 (D071): a ready-made v2 credential-file profile so the user can
  // paste the one-time plaintext into the local file without a desktop bridge.
  const profileFile = JSON.stringify(
    {
      version: 2,
      activeProfileId: "local",
      profiles: [
        {
          id: "local",
          label: credential.agentName,
          serverUrl: model.apiBaseUrl,
          credential: credential.token,
          agentId: null,
          agents: [],
          projects: [],
          activeProjectId: null,
        },
      ],
    },
    null,
    2,
  );

  return (
    <>
      <div
        className="cx-drawer-backdrop"
        onClick={() => {
          actions.dismissIssuedCredential();
        }}
        aria-hidden="true"
      />
      <aside
        className="cx-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="agents-issued-title"
        data-testid="agent-credential-issued"
        ref={drawerRef}
        tabIndex={-1}
      >
        <div className="cx-drawer__head">
          <div style={{ flex: 1, minWidth: 0 }}>
            <p className="cx-head__eyebrow">设置</p>
            <h2
              className="cx-head__title"
              id="agents-issued-title"
              style={{ fontSize: 16 }}
            >
              {credential.rotated ? "凭据已轮换" : "凭据已签发"}
            </h2>
            <p className="cx-cell-sub">
              {`「${credential.agentName}」的凭据明文只显示这一次；关闭后无法再次查看，只能重新签发。`}
            </p>
          </div>
          <Button
            label="关闭"
            variant="ghost"
            size="sm"
            testId="agent-credential-close"
            onClick={() => {
              actions.dismissIssuedCredential();
            }}
          />
        </div>

        <div className="cx-drawer__body">
          <Banner
            tone="warn"
            icon="alert"
            title="立即保存"
            message="凭据只存摘要，服务端无法找回明文；遗失时请轮换。"
            testId="agent-credential-warning"
          />
          <div className="cx-field">
            <span className="cx-field__label">凭据</span>
            <code
              className="cx-mono"
              data-testid="agent-credential-token"
              style={{ display: "block", wordBreak: "break-all" }}
            >
              {credential.token}
            </code>
            <p className="cx-field__hint">
              {`有效期至 ${formatDateTime(credential.expiresAt)}；放入宿主的 PM_AGENT_TOKEN。`}
            </p>
          </div>
          <div className="cx-field">
            <span className="cx-field__label">宿主环境变量</span>
            <code
              className="cx-mono"
              data-testid="agent-credential-env"
              style={{ display: "block", whiteSpace: "pre-wrap", wordBreak: "break-all" }}
            >
              {env}
            </code>
          </div>
          <div className="cx-field">
            <span className="cx-field__label">保存到本机凭据文件</span>
            <code
              className="cx-mono"
              data-testid="agent-credential-profile"
              style={{ display: "block", whiteSpace: "pre-wrap", wordBreak: "break-all" }}
            >
              {profileFile}
            </code>
            <p className="cx-field__hint">
              第三方宿主与 pm CLI 每次调用热读
              <code className="cx-mono">{` %USERPROFILE%\\.pm-platform\\credentials.json `}</code>
              （PM_CONNECTION_FILE 可指向其他绝对路径）。更省事的是在本机终端运行
              <code className="cx-mono">{` pm auth login --server ${model.apiBaseUrl} `}</code>
              并在此页点击「允许」，CLI 会自己换取凭据并写入该文件；手工方式则是
              直接编辑该文件，粘贴以上内容替换占位文件。
            </p>
          </div>
        </div>

        {copyError === null ? null : (
          <Banner
            tone="danger"
            icon="alert"
            title="复制失败"
            message={copyError}
            role="alert"
            testId="agent-credential-copy-error"
          />
        )}
        <div className="cx-drawer__foot">
          <Button
            label={copied === "token" ? "已复制凭据" : "复制凭据"}
            variant="primary"
            icon="copy"
            testId="agent-credential-copy"
            onClick={() => {
              void copyCredential("token", credential.token);
            }}
          />
          <Button
            label={copied === "env" ? "已复制环境变量" : "复制环境变量"}
            icon="copy"
            testId="agent-env-copy"
            onClick={() => {
              void copyCredential("env", env);
            }}
          />
          <Button
            label={copied === "file" ? "已复制本机配置" : "复制本机配置"}
            icon="copy"
            testId="agent-credential-file-copy"
            onClick={() => {
              void copyCredential("file", profileFile);
            }}
          />
          <Button
            label="完成"
            variant="ghost"
            size="sm"
            testId="agent-credential-done"
            onClick={() => {
              actions.dismissIssuedCredential();
            }}
          />
        </div>
      </aside>
    </>
  );
}

function IssueUserCredentialDrawer({
  model,
  actions,
  label,
  labelError,
  onLabel,
  onSubmit,
  onClose,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
  label: string;
  labelError: string | null;
  onLabel: (value: string) => void;
  onSubmit: () => void;
  onClose: () => void;
}) {
  const drawerRef = useRef<HTMLElement>(null);
  const busy = model.busy !== null;
  useDrawerFocus(drawerRef, onClose);

  return (
    <>
      <div className="cx-drawer-backdrop" onClick={onClose} aria-hidden="true" />
      <aside
        className="cx-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="user-credential-issue-title"
        data-testid="user-credential-issue"
        ref={drawerRef}
        tabIndex={-1}
      >
        <div className="cx-drawer__head">
          <div style={{ flex: 1, minWidth: 0 }}>
            <p className="cx-head__eyebrow">设置</p>
            <h2
              className="cx-head__title"
              id="user-credential-issue-title"
              style={{ fontSize: 16 }}
            >
              签发用户凭据
            </h2>
            <p className="cx-cell-sub">
              凭据归属于你的账号，按设备区分；同一台设备泄露时只撤销这一份，不影响其他设备。
            </p>
          </div>
          <Button
            label="关闭"
            variant="ghost"
            size="sm"
            testId="user-credential-issue-close"
            onClick={onClose}
          />
        </div>

        <div className="cx-drawer__body">
          <IssueFeedback model={model} actions={actions} />
          <div className="cx-field">
            <label className="cx-field__label" htmlFor="user-credential-label">
              设备标签
            </label>
            <input
              className="cx-input"
              id="user-credential-label"
              data-testid="user-credential-label"
              value={label}
              disabled={busy}
              placeholder="例如：公司笔记本"
              onChange={(event) => {
                onLabel(event.target.value);
              }}
            />
            {labelError === null ? null : (
              <p className="cx-field__hint" role="alert">
                {labelError}
              </p>
            )}
            <p className="cx-field__hint">
              用于在凭据列表中识别这台设备；最多 64 个字符。
            </p>
          </div>
        </div>

        <div className="cx-drawer__foot">
          <Button
            label="签发凭据"
            variant="primary"
            icon="check"
            testId="user-credential-issue-submit"
            disabled={busy}
            onClick={onSubmit}
          />
          <Button
            label="取消"
            variant="ghost"
            size="sm"
            testId="user-credential-issue-cancel"
            onClick={onClose}
          />
        </div>
      </aside>
    </>
  );
}

function RevokeUserCredentialDrawer({
  model,
  actions,
  credential,
  onConfirm,
  onClose,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
  credential: ApiUserCredential;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const drawerRef = useRef<HTMLElement>(null);
  const busy = model.busy !== null;
  useDrawerFocus(drawerRef, onClose);

  return (
    <>
      <div className="cx-drawer-backdrop" onClick={onClose} aria-hidden="true" />
      <aside
        className="cx-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="user-credential-revoke-title"
        data-testid="user-credential-revoke"
        ref={drawerRef}
        tabIndex={-1}
      >
        <div className="cx-drawer__head">
          <div style={{ flex: 1, minWidth: 0 }}>
            <p className="cx-head__eyebrow">设置</p>
            <h2
              className="cx-head__title"
              id="user-credential-revoke-title"
              style={{ fontSize: 16 }}
            >
              撤销用户凭据
            </h2>
            <p className="cx-cell-sub">
              撤销后这台设备上的宿主立即失去访问；凭据记录保留在列表中，不能恢复。
            </p>
          </div>
          <Button
            label="关闭"
            variant="ghost"
            size="sm"
            testId="user-credential-revoke-close"
            onClick={onClose}
          />
        </div>

        <div className="cx-drawer__body">
          <IssueFeedback model={model} actions={actions} />
          <dl className="cx-kv">
            <div style={{ display: "contents" }}>
              <dt>设备标签</dt>
              <dd>{credential.label}</dd>
            </div>
            <div style={{ display: "contents" }}>
              <dt>凭据</dt>
              <dd className="cx-mono">{credential.credentialId}</dd>
            </div>
            <div style={{ display: "contents" }}>
              <dt>状态</dt>
              <dd>
                <Badge
                  label={CREDENTIAL_STATE[credential.state].label}
                  tone={CREDENTIAL_STATE[credential.state].tone}
                  dot={false}
                />
              </dd>
            </div>
          </dl>
        </div>

        <div className="cx-drawer__foot">
          <Button
            label="确认撤销"
            variant="danger"
            icon="block"
            testId="user-credential-revoke-confirm"
            disabled={busy}
            onClick={onConfirm}
          />
          <Button
            label="取消"
            variant="ghost"
            size="sm"
            testId="user-credential-revoke-cancel"
            onClick={onClose}
          />
        </div>
      </aside>
    </>
  );
}

function IssuedUserCredentialDialog({
  model,
  actions,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
}) {
  const drawerRef = useRef<HTMLElement>(null);
  const [copied, setCopied] = useState<"token" | "env" | "file" | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const credential = model.issuedUserCredential;
  useDrawerFocus(drawerRef, () => {
    actions.dismissIssuedUserCredential();
  });

  if (credential === null) {
    return null;
  }
  const env = [
    `PM_SERVER_URL=${model.apiBaseUrl}`,
    `PM_USER_TOKEN=${credential.token}`,
    "PM_AGENT_ID=<在此填写你的 agentId>",
  ].join("\n");
  const copyCredential = async (
    kind: "token" | "env" | "file",
    text: string,
  ): Promise<void> => {
    const result = await copyTextToClipboard(text);
    if (!result.ok) {
      setCopied(null);
      setCopyError(result.message);
      return;
    }
    setCopyError(null);
    setCopied(kind);
  };
  // B042/I138 (D071): the uat- profile must declare an agentId; the placeholder
  // is filled from the 我的 Agent list before the file is saved.
  const profileFile = JSON.stringify(
    {
      version: 2,
      activeProfileId: "local",
      profiles: [
        {
          id: "local",
          label: credential.label,
          serverUrl: model.apiBaseUrl,
          credential: credential.token,
          agentId: "<在此填写要声明的 agentId>",
          agents: [],
          projects: [],
          activeProjectId: null,
        },
      ],
    },
    null,
    2,
  );

  return (
    <>
      <div
        className="cx-drawer-backdrop"
        onClick={() => {
          actions.dismissIssuedUserCredential();
        }}
        aria-hidden="true"
      />
      <aside
        className="cx-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="user-credential-issued-title"
        data-testid="user-credential-issued"
        ref={drawerRef}
        tabIndex={-1}
      >
        <div className="cx-drawer__head">
          <div style={{ flex: 1, minWidth: 0 }}>
            <p className="cx-head__eyebrow">设置</p>
            <h2
              className="cx-head__title"
              id="user-credential-issued-title"
              style={{ fontSize: 16 }}
            >
              {credential.rotated ? "用户凭据已轮换" : "用户凭据已签发"}
            </h2>
            <p className="cx-cell-sub">
              {`「${credential.label}」的凭据明文只显示这一次；关闭后无法再次查看，只能轮换。`}
            </p>
          </div>
          <Button
            label="关闭"
            variant="ghost"
            size="sm"
            testId="user-credential-close"
            onClick={() => {
              actions.dismissIssuedUserCredential();
            }}
          />
        </div>

        <div className="cx-drawer__body">
          <Banner
            tone="warn"
            icon="alert"
            title="立即保存"
            message="凭据只存摘要，服务端无法找回明文；遗失时请轮换。"
            testId="user-credential-warning"
          />
          <div className="cx-field">
            <span className="cx-field__label">凭据</span>
            <code
              className="cx-mono"
              data-testid="user-credential-token"
              style={{ display: "block", wordBreak: "break-all" }}
            >
              {credential.token}
            </code>
            <p className="cx-field__hint">
              {`有效期至 ${formatDateTime(credential.expiresAt)}；放入宿主的 PM_USER_TOKEN。`}
            </p>
          </div>
          <div className="cx-field">
            <span className="cx-field__label">宿主环境变量</span>
            <code
              className="cx-mono"
              data-testid="user-credential-env"
              style={{ display: "block", whiteSpace: "pre-wrap", wordBreak: "break-all" }}
            >
              {env}
            </code>
            <p className="cx-field__hint">
              agentId 取「我的 Agent」列表中某个未冻结的标识；写入本地 JSON
              配置文件（形如 {"{\"agentId\":\"...\"}"}）并由 PM_AGENT_CONFIG_FILE
              指向时每次请求热读，切换 agent 无需重启。
            </p>
          </div>
          <div className="cx-field">
            <span className="cx-field__label">保存到本机凭据文件</span>
            <code
              className="cx-mono"
              data-testid="user-credential-profile"
              style={{ display: "block", whiteSpace: "pre-wrap", wordBreak: "break-all" }}
            >
              {profileFile}
            </code>
            <p className="cx-field__hint">
              用户凭据（uat-）在本机凭据文件中必须声明 agentId（把上面占位符换成
              「我的 Agent」里的标识）。文件位置
              <code className="cx-mono">{` %USERPROFILE%\\.pm-platform\\credentials.json `}</code>
              （PM_CONNECTION_FILE 可覆盖）。推荐在本机终端运行
              <code className="cx-mono">{` pm auth login --server ${model.apiBaseUrl} `}</code>
              ，用浏览器一键授权写入凭据与该文件，无需手工粘贴。
            </p>
          </div>
        </div>

        {copyError === null ? null : (
          <Banner
            tone="danger"
            icon="alert"
            title="复制失败"
            message={copyError}
            role="alert"
            testId="user-credential-copy-error"
          />
        )}
        <div className="cx-drawer__foot">
          <Button
            label={copied === "token" ? "已复制凭据" : "复制凭据"}
            variant="primary"
            icon="copy"
            testId="user-credential-copy"
            onClick={() => {
              void copyCredential("token", credential.token);
            }}
          />
          <Button
            label={copied === "env" ? "已复制环境变量" : "复制环境变量"}
            icon="copy"
            testId="user-credential-env-copy"
            onClick={() => {
              void copyCredential("env", env);
            }}
          />
          <Button
            label={copied === "file" ? "已复制本机配置" : "复制本机配置"}
            icon="copy"
            testId="user-credential-file-copy"
            onClick={() => {
              void copyCredential("file", profileFile);
            }}
          />
          <Button
            label="完成"
            variant="ghost"
            size="sm"
            testId="user-credential-done"
            onClick={() => {
              actions.dismissIssuedUserCredential();
            }}
          />
        </div>
      </aside>
    </>
  );
}

export function AgentsView({
  model,
  actions,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
}) {
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const [nameError, setNameError] = useState<string | null>(null);
  const [pendingCreateCount, setPendingCreateCount] = useState<number | null>(
    null,
  );
  const [expandedAgentId, setExpandedAgentId] = useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<{
    readonly agentId: string;
    readonly agentName: string;
    readonly credential: ApiAgentCredential;
  } | null>(null);
  const [pendingRevoke, setPendingRevoke] = useState<string | null>(null);
  const [issueOpen, setIssueOpen] = useState(false);
  const [label, setLabel] = useState("");
  const [labelError, setLabelError] = useState<string | null>(null);
  const [pendingIssue, setPendingIssue] = useState(false);
  const [revokeCredential, setRevokeCredential] =
    useState<ApiUserCredential | null>(null);
  const [pendingRevokeCredential, setPendingRevokeCredential] = useState<
    string | null
  >(null);

  const { records, status } = model.agents;
  const userCredentials = model.userCredentials;
  const applications = model.agentGovernance.applications.filter(
    (application) => application.status === "pending",
  );
  const busy = model.busy !== null;
  const motion = useMotionEnabled();
  const tableEnter = rise(motion, 4);

  useEffect(() => {
    void actions.loadAgents();
  }, [actions]);

  useEffect(() => {
    void actions.loadUserCredentials();
  }, [actions]);

  useEffect(() => {
    if (model.tenantAdmin === "granted") {
      void actions.loadAgentGovernance();
    }
  }, [actions, model.tenantAdmin]);

  // The create drawer closes once the roster grew or an application was
  // accepted; review-mode tenants keep the roster unchanged until approval.
  useEffect(() => {
    if (pendingCreateCount === null || model.busy !== null) {
      return;
    }
    if (model.issue !== null) {
      setPendingCreateCount(null);
      return;
    }
    if (records.length > pendingCreateCount || model.notice !== null) {
      setPendingCreateCount(null);
      setCreateOpen(false);
      setName("");
      setNameError(null);
    }
  }, [
    pendingCreateCount,
    model.busy,
    model.issue,
    model.notice,
    records.length,
  ]);

  // The revoke drawer closes once the target credential is reported revoked.
  useEffect(() => {
    if (pendingRevoke === null || model.busy !== null) {
      return;
    }
    if (model.issue !== null) {
      setPendingRevoke(null);
      return;
    }
    for (const agent of records) {
      const credential = agent.credentials.find(
        (entry) => entry.credentialId === pendingRevoke,
      );
      if (credential !== undefined && credential.state === "revoked") {
        setPendingRevoke(null);
        setRevokeTarget(null);
        return;
      }
    }
  }, [pendingRevoke, model.busy, model.issue, records]);

  // The user credential drawer closes once issuance reports a fresh plaintext.
  useEffect(() => {
    if (!pendingIssue || model.busy !== null) {
      return;
    }
    if (model.issuedUserCredential !== null) {
      setPendingIssue(false);
      setIssueOpen(false);
      setLabel("");
      setLabelError(null);
      return;
    }
    if (model.issue !== null) {
      setPendingIssue(false);
    }
  }, [pendingIssue, model.busy, model.issuedUserCredential, model.issue]);

  useEffect(() => {
    if (pendingRevokeCredential === null || model.busy !== null) {
      return;
    }
    if (model.issue !== null) {
      setPendingRevokeCredential(null);
      return;
    }
    const target = userCredentials.records.find(
      (record) => record.credentialId === pendingRevokeCredential,
    );
    if (target !== undefined && target.state === "revoked") {
      setPendingRevokeCredential(null);
      setRevokeCredential(null);
    }
  }, [
    pendingRevokeCredential,
    model.busy,
    model.issue,
    userCredentials.records,
  ]);

  const usableCredentials = records.reduce(
    (count, agent) =>
      count + agent.credentials.filter((entry) => credentialUsable(entry)).length,
    0,
  );
  const revokedCredentials = records.reduce(
    (count, agent) =>
      count +
      agent.credentials.filter((entry) => entry.state === "revoked").length,
    0,
  );

  const submitCreate = (): void => {
    const trimmed = name.trim();
    if (trimmed.length === 0) {
      setNameError("请填写显示名。");
      return;
    }
    setNameError(null);
    setPendingCreateCount(records.length);
    void actions.createAgent(trimmed);
  };

  const openIssueDrawer = (triggerId: string): void => {
    rememberDialogTrigger(triggerId);
    setLabel("");
    setLabelError(null);
    setIssueOpen(true);
  };

  const submitIssue = (): void => {
    const trimmed = label.trim();
    if (trimmed.length === 0) {
      setLabelError("请填写设备标签。");
      return;
    }
    setLabelError(null);
    setPendingIssue(true);
    void actions.issueUserCredential(trimmed);
  };

  return (
    <PageTemplate
      section="agents"
      eyebrow="设置"
      title="Agent 接入"
      description="管理你的远程访问凭据与下属 agent。交互式接入按设备签发用户凭据并在每次请求声明 agent；自动化接入使用 agt- 凭据。凭据不绑定项目，权限取你的项目角色与代理角色的交集。"
      actions={
        <Button
          label="创建 Agent"
          variant="primary"
          icon="plus"
          testId="agents-create-open"
          disabled={busy || status === "loading" || status === "idle"}
          onClick={() => {
            rememberDialogTrigger("agents-create-open");
            setName("");
            setNameError(null);
            setCreateOpen(true);
          }}
        />
      }
      toolbar={
        records.length === 0 ? undefined : (
          <div className="cx-stats cx-stats--pulse" data-testid="agents-pulse">
            <AnimatedStat
              label="Agent"
              value={records.length}
              hint="归属当前账号"
              tone="accent"
              index={0}
              motion={motion}
            />
            <AnimatedStat
              label="可用凭据"
              value={usableCredentials}
              hint="未使用或有效"
              tone="ok"
              index={1}
              motion={motion}
            />
            <AnimatedStat
              label="已撤销"
              value={revokedCredentials}
              hint="记录保留，立即失效"
              tone="mute"
              index={2}
              motion={motion}
            />
          </div>
        )
      }
      footer={
        records.length === 0 ? undefined : (
          <Banner
            tone="info"
            icon="shield"
            title="接入方式"
            message="交互式宿主使用 PM_SERVER_URL + PM_USER_TOKEN，并由本地配置声明 agentId（PM_AGENT_CONFIG_FILE 热读，或 PM_AGENT_ID）；自动化继续使用 PM_AGENT_TOKEN。加入项目时在「项目成员」中以「代理」角色授予。"
            testId="agents-boundary"
          />
        )
      }
    >
      {status === "forbidden" ? (
        <Empty
          title="当前身份无法管理 agent"
          body="只有人类用户会话可以创建与签发下属 agent 凭据。"
          icon="shield"
          testId="agents-forbidden"
        />
      ) : status === "failed" ? (
        <Empty
          title="读取失败"
          body="没有拿到你名下的 agent 列表，失败结果不会伪装成空列表。"
          icon="alert"
          testId="agents-failed"
          action={
            <Button
              label="重试"
              icon="refresh"
              testId="agents-retry"
              onClick={() => {
                void actions.loadAgents();
              }}
            />
          }
        />
      ) : status === "ready" && records.length === 0 ? (
        <Empty
          title="还没有 agent"
          body="创建第一个下属 agent，再为它签发 agt- 凭据并放入宿主环境。"
          icon="link"
          testId="agents-empty"
          action={
            <Button
              label="创建 Agent"
              variant="primary"
              icon="plus"
              testId="agents-empty-create"
              onClick={() => {
                rememberDialogTrigger("agents-empty-create");
                setName("");
                setNameError(null);
                setCreateOpen(true);
              }}
            />
          }
        />
      ) : status === "ready" ? (
        <div className={tableEnter.className} style={tableEnter.style}>
          <table className="cx-table" data-testid="agents-table">
            <caption>我的 Agent</caption>
            <thead>
              <tr>
                <th scope="col">显示名</th>
                <th scope="col">Agent 标识</th>
                <th scope="col">创建时间</th>
                <th scope="col">凭据状态</th>
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              {records.map((agent) => {
                const current = latestCredential(agent);
                const expanded = expandedAgentId === agent.agentId;
                return [
                  <tr key={agent.agentId} data-agent-id={agent.agentId}>
                    <TableCell label="显示名">
                      <span className="cx-cell-inline">
                        {agent.displayName}
                        {agent.frozenAt === null ? null : (
                          <Badge label="已冻结" tone="warn" dot={false} />
                        )}
                      </span>
                      {agent.frozenAt === null ? null : (
                        <div className="cx-cell-sub">
                          {`冻结于 ${formatDateTime(agent.frozenAt)}`}
                        </div>
                      )}
                    </TableCell>
                    <TableCell label="Agent 标识">
                      <span className="cx-mono">{agent.agentId}</span>
                    </TableCell>
                    <TableCell label="创建时间">
                      <Muted>{formatDateTime(agent.createdAt)}</Muted>
                    </TableCell>
                    <TableCell label="凭据状态">
                      {current === null ? (
                        <Muted>还没有凭据</Muted>
                      ) : (
                        <div>
                          <Badge
                            label={CREDENTIAL_STATE[current.state].label}
                            tone={CREDENTIAL_STATE[current.state].tone}
                            dot={false}
                          />
                          <div className="cx-cell-sub">
                            {current.state === "revoked"
                              ? `撤销于 ${formatDateTime(current.revokedAt ?? current.expiresAt)}`
                              : `到期 ${formatDateTime(current.expiresAt)}`}
                          </div>
                        </div>
                      )}
                    </TableCell>
                    <TableCell label="操作">
                      <span className="cx-cell-inline">
                        <Button
                          label={
                            current !== null && credentialUsable(current)
                              ? "轮换凭据"
                              : "签发凭据"
                          }
                          size="sm"
                          variant="ghost"
                          testId={`agent-issue-${agent.agentId}`}
                          disabled={busy}
                          onClick={() => {
                            rememberDialogTrigger(`agent-issue-${agent.agentId}`);
                            void actions.issueAgentCredential(agent.agentId);
                          }}
                        />
                        {current !== null && credentialUsable(current) ? (
                          <Button
                            label="撤销"
                            size="sm"
                            variant="danger"
                            testId={`agent-revoke-${current.credentialId}`}
                            disabled={busy}
                            onClick={() => {
                              rememberDialogTrigger(
                                `agent-revoke-${current.credentialId}`,
                              );
                              setRevokeTarget({
                                agentId: agent.agentId,
                                agentName: agent.displayName,
                                credential: current,
                              });
                            }}
                          />
                        ) : null}
                        <Button
                          label={agent.frozenAt === null ? "冻结" : "解冻"}
                          size="sm"
                          variant={agent.frozenAt === null ? "danger" : "ghost"}
                          testId={`agent-${agent.frozenAt === null ? "freeze" : "unfreeze"}-${agent.agentId}`}
                          disabled={busy}
                          onClick={() => {
                            void actions.setAgentFrozen(
                              agent.agentId,
                              agent.frozenAt === null,
                            );
                          }}
                        />
                        {agent.credentials.length === 0 ? null : (
                          <Button
                            label={
                              expanded
                                ? "收起记录"
                                : `凭据记录 ${String(agent.credentials.length)}`
                            }
                            size="sm"
                            variant="ghost"
                            testId={`agent-toggle-${agent.agentId}`}
                            disabled={busy}
                            onClick={() => {
                              setExpandedAgentId(expanded ? null : agent.agentId);
                            }}
                          />
                        )}
                      </span>
                    </TableCell>
                  </tr>,
                  expanded ? (
                    <tr
                      key={`${agent.agentId}-credentials`}
                      data-testid={`agent-credentials-${agent.agentId}`}
                    >
                      <TableCell label="凭据记录" colSpan={5}>
                        <div className="cx-stack cx-stack--tight">
                          <Muted>凭据记录（新到旧）</Muted>
                          {agent.credentials.map((credential) => (
                            <div
                              key={credential.credentialId}
                              className="cx-cell-inline"
                            >
                              <Badge
                                label={CREDENTIAL_STATE[credential.state].label}
                                tone={CREDENTIAL_STATE[credential.state].tone}
                                dot={false}
                              />
                              <span className="cx-mono">
                                {credential.credentialId}
                              </span>
                              <span className="cx-cell-sub">
                                {`创建 ${formatDateTime(credential.createdAt)} · 到期 ${formatDateTime(credential.expiresAt)}`}
                              </span>
                              {credential.lastUsedAt === null ? null : (
                                <span className="cx-cell-sub">
                                  {`最近使用 ${formatDateTime(credential.lastUsedAt)}`}
                                </span>
                              )}
                              {credentialUsable(credential) ? (
                                <Button
                                  label="撤销"
                                  size="sm"
                                  variant="danger"
                                  testId={`agent-credential-revoke-${credential.credentialId}`}
                                  disabled={busy}
                                  onClick={() => {
                                    rememberDialogTrigger(
                                      `agent-credential-revoke-${credential.credentialId}`,
                                    );
                                    setRevokeTarget({
                                      agentId: agent.agentId,
                                      agentName: agent.displayName,
                                      credential,
                                    });
                                  }}
                                />
                              ) : null}
                            </div>
                          ))}
                        </div>
                      </TableCell>
                    </tr>
                  ) : null,
                ];
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="cx-cell-sub" data-testid="agents-loading">
          正在读取你名下的 agent…
        </p>
      )}

      <section
        className="cx-stack"
        aria-labelledby="user-credentials-title"
        data-testid="user-credentials-section"
        style={{ marginTop: 22 }}
      >
        <div
          className="cx-cell-inline"
          style={{ justifyContent: "space-between", alignItems: "flex-start" }}
        >
          <div style={{ minWidth: 0 }}>
            <p className="cx-head__eyebrow">访问凭据</p>
            <h2
              className="cx-head__title"
              id="user-credentials-title"
              style={{ fontSize: 15 }}
            >
              我的用户凭据
            </h2>
            <p className="cx-cell-sub">
              按设备签发 uat- 凭据；宿主的每次请求声明一个归属你且未冻结的
              agent，权限仍取项目角色交集。
            </p>
          </div>
          <Button
            label="签发凭据"
            variant="primary"
            icon="plus"
            testId="user-credentials-issue-open"
            disabled={busy}
            onClick={() => {
              openIssueDrawer("user-credentials-issue-open");
            }}
          />
        </div>

        {userCredentials.status === "forbidden" ? (
          <Empty
            title="当前身份无法管理用户凭据"
            body="只有人类用户会话可以签发用户级凭据。"
            icon="shield"
            testId="user-credentials-forbidden"
          />
        ) : userCredentials.status === "failed" ? (
          <Empty
            title="读取失败"
            body="没有拿到你的用户凭据列表，失败结果不会伪装成空列表。"
            icon="alert"
            testId="user-credentials-failed"
            action={
              <Button
                label="重试"
                icon="refresh"
                testId="user-credentials-retry"
                onClick={() => {
                  void actions.loadUserCredentials();
                }}
              />
            }
          />
        ) : userCredentials.status === "ready" &&
          userCredentials.records.length === 0 ? (
          <Empty
            title="还没有用户凭据"
            body="签发第一份按设备区分的 uat- 凭据，再在宿主本地配置中填写要声明的 agentId。"
            icon="lock"
            testId="user-credentials-empty"
            action={
              <Button
                label="签发凭据"
                variant="primary"
                icon="plus"
                testId="user-credentials-empty-issue"
                onClick={() => {
                  openIssueDrawer("user-credentials-empty-issue");
                }}
              />
            }
          />
        ) : userCredentials.status === "ready" ? (
          <table className="cx-table" data-testid="user-credentials-table">
            <caption>我的用户凭据</caption>
            <thead>
              <tr>
                <th scope="col">设备标签</th>
                <th scope="col">状态</th>
                <th scope="col">创建时间</th>
                <th scope="col">最近使用</th>
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              {userCredentials.records.map((credential) => (
                <tr
                  key={credential.credentialId}
                  data-user-credential-id={credential.credentialId}
                >
                  <TableCell label="设备标签">{credential.label}</TableCell>
                  <TableCell label="状态">
                    <Badge
                      label={CREDENTIAL_STATE[credential.state].label}
                      tone={CREDENTIAL_STATE[credential.state].tone}
                      dot={false}
                    />
                    <div className="cx-cell-sub">
                      {credential.state === "revoked"
                        ? `撤销于 ${formatDateTime(credential.revokedAt ?? credential.expiresAt)}`
                        : `到期 ${formatDateTime(credential.expiresAt)}`}
                    </div>
                  </TableCell>
                  <TableCell label="创建时间">
                    <Muted>{formatDateTime(credential.createdAt)}</Muted>
                  </TableCell>
                  <TableCell label="最近使用">
                    {credential.lastUsedAt === null ? (
                      <Muted>未使用</Muted>
                    ) : (
                      <Muted>{formatDateTime(credential.lastUsedAt)}</Muted>
                    )}
                  </TableCell>
                  <TableCell label="操作">
                    <span className="cx-cell-inline">
                      {userCredentialUsable(credential) ? (
                        <Button
                          label="轮换"
                          size="sm"
                          variant="ghost"
                          testId={`user-credential-rotate-${credential.credentialId}`}
                          disabled={busy}
                          onClick={() => {
                            void actions.rotateUserCredential(
                              credential.credentialId,
                            );
                          }}
                        />
                      ) : null}
                      {userCredentialUsable(credential) ? (
                        <Button
                          label="撤销"
                          size="sm"
                          variant="danger"
                          testId={`user-credential-revoke-${credential.credentialId}`}
                          disabled={busy}
                          onClick={() => {
                            rememberDialogTrigger(
                              `user-credential-revoke-${credential.credentialId}`,
                            );
                            setRevokeCredential(credential);
                          }}
                        />
                      ) : null}
                    </span>
                  </TableCell>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="cx-cell-sub" data-testid="user-credentials-loading">
            正在读取你的用户凭据…
          </p>
        )}
      </section>

      {model.tenantAdmin === "granted" ? (
        <section
          className="cx-stack"
          aria-labelledby="agent-governance-title"
          data-testid="agent-governance-section"
          style={{ marginTop: 22 }}
        >
          <div>
            <p className="cx-head__eyebrow">租户管理</p>
            <h2
              className="cx-head__title"
              id="agent-governance-title"
              style={{ fontSize: 15 }}
            >
              Agent 注册治理
            </h2>
            <p className="cx-cell-sub">
              注册策略决定用户创建 agent 是否需要租户管理员审核；批准时服务端为申请人创建
              agent，拒绝后申请终止。
            </p>
          </div>

          {model.agentGovernance.status === "forbidden" ? (
            <Empty
              title="无权查看租户 agent 治理"
              body="该入口只对租户管理员开放，端点返回 403 时不自动重试。"
              icon="shield"
              testId="agent-governance-forbidden"
            />
          ) : model.agentGovernance.status === "failed" ? (
            <Empty
              title="读取失败"
              body="没有拿到注册策略与申请列表。"
              icon="alert"
              testId="agent-governance-failed"
              action={
                <Button
                  label="重试"
                  icon="refresh"
                  testId="agent-governance-retry"
                  onClick={() => {
                    void actions.loadAgentGovernance();
                  }}
                />
              }
            />
          ) : model.agentGovernance.status === "ready" ? (
            <>
              <div className="cx-cell-inline">
                <span className="cx-cell-sub">注册策略</span>
                <Button
                  label="自动通过"
                  size="sm"
                  variant={
                    model.agentGovernance.policy === "auto" ? "primary" : "ghost"
                  }
                  testId="agent-policy-auto"
                  disabled={busy || model.agentGovernance.policy === "auto"}
                  onClick={() => {
                    void actions.updateAgentPolicy("auto");
                  }}
                />
                <Button
                  label="审核制"
                  size="sm"
                  variant={
                    model.agentGovernance.policy === "review"
                      ? "primary"
                      : "ghost"
                  }
                  testId="agent-policy-review"
                  disabled={busy || model.agentGovernance.policy === "review"}
                  onClick={() => {
                    void actions.updateAgentPolicy("review");
                  }}
                />
              </div>
              {applications.length === 0 ? (
                <Muted>没有待审批的 agent 申请。</Muted>
              ) : (
                <table className="cx-table" data-testid="agent-applications-table">
                  <caption>待审批的 agent 申请</caption>
                  <thead>
                    <tr>
                      <th scope="col">申请者</th>
                      <th scope="col">Agent 名称</th>
                      <th scope="col">提交时间</th>
                      <th scope="col">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {applications.map((application) => (
                      <tr
                        key={application.applicationId}
                        data-application-id={application.applicationId}
                      >
                        <TableCell label="申请者">
                          {application.applicantDisplayName ??
                            application.applicantPrincipalId}
                        </TableCell>
                        <TableCell label="Agent 名称">
                          {application.displayName}
                        </TableCell>
                        <TableCell label="提交时间">
                          <Muted>{formatDateTime(application.createdAt)}</Muted>
                        </TableCell>
                        <TableCell label="操作">
                          <span className="cx-cell-inline">
                            <Button
                              label="批准"
                              size="sm"
                              variant="primary"
                              testId={`agent-application-approve-${application.applicationId}`}
                              disabled={busy}
                              onClick={() => {
                                void actions.decideAgentApplication(
                                  application.applicationId,
                                  "approve",
                                );
                              }}
                            />
                            <Button
                              label="拒绝"
                              size="sm"
                              variant="danger"
                              testId={`agent-application-reject-${application.applicationId}`}
                              disabled={busy}
                              onClick={() => {
                                void actions.decideAgentApplication(
                                  application.applicationId,
                                  "reject",
                                );
                              }}
                            />
                          </span>
                        </TableCell>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </>
          ) : (
            <p className="cx-cell-sub" data-testid="agent-governance-loading">
              正在读取租户注册策略…
            </p>
          )}
        </section>
      ) : null}

      {createOpen ? (
        <CreateAgentDrawer
          model={model}
          actions={actions}
          name={name}
          nameError={nameError}
          onName={(value) => {
            setName(value);
            setNameError(null);
          }}
          onSubmit={submitCreate}
          onClose={() => {
            setCreateOpen(false);
            setPendingCreateCount(null);
          }}
        />
      ) : null}

      {revokeTarget === null ? null : (
        <RevokeCredentialDrawer
          model={model}
          actions={actions}
          agentName={revokeTarget.agentName}
          credential={revokeTarget.credential}
          onConfirm={() => {
            setPendingRevoke(revokeTarget.credential.credentialId);
            void actions.revokeAgentCredential(
              revokeTarget.agentId,
              revokeTarget.credential.credentialId,
            );
          }}
          onClose={() => {
            setRevokeTarget(null);
            setPendingRevoke(null);
          }}
        />
      )}

      <IssuedCredentialDialog model={model} actions={actions} />

      {issueOpen ? (
        <IssueUserCredentialDrawer
          model={model}
          actions={actions}
          label={label}
          labelError={labelError}
          onLabel={(value) => {
            setLabel(value);
            setLabelError(null);
          }}
          onSubmit={submitIssue}
          onClose={() => {
            setIssueOpen(false);
            setPendingIssue(false);
          }}
        />
      ) : null}

      {revokeCredential === null ? null : (
        <RevokeUserCredentialDrawer
          model={model}
          actions={actions}
          credential={revokeCredential}
          onConfirm={() => {
            setPendingRevokeCredential(revokeCredential.credentialId);
            void actions.revokeUserCredential(revokeCredential.credentialId);
          }}
          onClose={() => {
            setRevokeCredential(null);
            setPendingRevokeCredential(null);
          }}
        />
      )}

      <IssuedUserCredentialDialog model={model} actions={actions} />
    </PageTemplate>
  );
}
