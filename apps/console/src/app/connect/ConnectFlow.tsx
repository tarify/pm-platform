import { useEffect, useRef, useState } from "react";
import type { ConsoleActions, ConsoleModel } from "../../contracts.js";
import type { WorkspaceEntry } from "../../application/workspace-ports.js";
import { AuthorizeStep } from "./AuthorizeStep.js";
import { cleanPairingCode, PAIRING_CODE_LENGTH } from "./PairingCodeInput.js";
import { ProjectStep } from "./ProjectStep.js";
import { ServiceStep } from "./ServiceStep.js";

function readPairFromLocation(): string | null {
  try {
    const match = /[?&]pair=([A-Za-z0-9-]{8,16})/u.exec(window.location.hash);
    if (match?.[1] === undefined) {
      return null;
    }
    const cleaned = cleanPairingCode(match[1]);
    return cleaned.length === PAIRING_CODE_LENGTH ? cleaned : null;
  } catch {
    return null;
  }
}

function clearPairFromLocation(): void {
  try {
    const url = new URL(window.location.href);
    if (!url.hash.includes("pair=")) {
      return;
    }
    url.hash = "#/welcome";
    window.history.replaceState(null, "", url.toString());
  } catch {
    // A restricted history API must not break the connection flow.
  }
}

/**
 * The solo profile has no account and no logout: the session belongs to the
 * machine. When the session is gone the Console asks for it again instead of
 * showing the team login form, which the solo user can never satisfy.
 */
function SoloSessionStep({ onRestore }: { readonly onRestore: () => void }) {
  return (
    <div className="cx-conn-step" data-testid="solo-session-recovery">
      <header className="cx-conn-step__head">
        <p className="cx-conn-step__eyebrow">本机会话</p>
        <h2 className="cx-conn-step__title">恢复本机会话</h2>
        <p className="cx-conn-step__lead">
          单人模式不需要账号或口令。重新进入即可恢复这台机器上的会话。
        </p>
      </header>
      <button
        type="button"
        className="cx-btn cx-btn--primary cx-connect__primary"
        onClick={onRestore}
      >
        重新进入
      </button>
    </div>
  );
}

export function ConnectFlow({
  model,
  actions,
  workspaces,
  activeWorkspaceId,
  allowRemoteOrigins,
  canManageCatalog,
  onSelectWorkspace,
  onRemoveWorkspace,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
  workspaces: readonly WorkspaceEntry[];
  activeWorkspaceId: string | null;
  /** Web accepts any absolute http(s); Desktop only loopback or HTTPS origins. */
  allowRemoteOrigins: boolean;
  /** False on loopback/remote desktop pages: catalog writes are hidden. */
  canManageCatalog: boolean;
  onSelectWorkspace: (id: string) => void;
  onRemoveWorkspace: (id: string) => void;
}) {
  // The loaded origin wins over a stale active id so credentials never target another service.
  const initialWorkspace =
    workspaces.find((entry) => entry.origin === model.apiBaseUrl) ??
    workspaces.find((entry) => entry.id === activeWorkspaceId) ??
    workspaces[0];
  const [baseUrl, setBaseUrl] = useState(
    initialWorkspace?.origin ?? model.apiBaseUrl,
  );
  const [serviceReady, setServiceReady] = useState(
    model.connected ||
      (workspaces.length > 0 && activeWorkspaceId !== null),
  );
  const [code, setCode] = useState("");
  const initialPair = useRef(readPairFromLocation());
  const solo = model.deploymentProfile === "solo";
  const restoreSoloSession = (): void => {
    try {
      window.location.reload();
    } catch {
      // A restricted history API must not break the connection flow.
    }
  };

  useEffect(() => {
    const pair = initialPair.current;
    if (pair === null) {
      return;
    }
    initialPair.current = null;
    setCode(pair);
    clearPairFromLocation();
  }, []);

  useEffect(() => {
    if (model.connected) {
      setServiceReady(true);
      setCode("");
    }
  }, [model.connected]);

  const busy = model.busy !== null || model.phase === "connecting";

  const chooseWorkspace = (id: string): void => {
    const workspace = workspaces.find((entry) => entry.id === id);
    if (workspace !== undefined) {
      setBaseUrl(workspace.origin);
    }
    onSelectWorkspace(id);
  };

  const continueToAuthorize = (url: string): void => {
    actions.dismissFeedback();
    setBaseUrl(url);
    setServiceReady(true);
  };

  const backToService = (): void => {
    actions.dismissFeedback();
    setServiceReady(false);
  };

  return (
    <div className="cx-connect" data-testid="connect-flow">
      <div className="cx-connect__aurora" aria-hidden="true" />
      <div className="cx-connect__grid" aria-hidden="true" />
      <div className="cx-connect__shell">
        <header className="cx-connect__brand">
          <span className="cx-connect__mark" aria-hidden="true">
            ◈
          </span>
          <span className="cx-connect__brandtext">
            <span className="cx-connect__wordmark">PM PLATFORM</span>
            <span className="cx-connect__tagline">
              可审计的交付，从一次安全的连接开始
            </span>
          </span>
          <span className="cx-connect__secure">
            <span className="cx-connect__secure-dot" />
            仅本机
          </span>
        </header>

        <section className="cx-conn-panel" aria-label="登录控制台">
          <div className="cx-conn-panel__topline">
            <span>
              {model.connected
                ? "选择项目"
                : solo
                  ? "本机会话"
                  : serviceReady
                    ? "账号登录"
                    : "选择服务工作区"}
            </span>
            <span className="cx-conn-panel__topline-hint">
              {model.connected
                ? "已连接，选择一个项目进入"
                : solo
                  ? "单机模式，无需账号"
                  : serviceReady
                    ? "一个账号，一个入口"
                    : "服务地址只用于定位 API，不携带凭据"}
            </span>
          </div>

          <div className="cx-conn-panel__body">
            <div
              className="cx-conn-swap"
              key={model.connected ? "project" : serviceReady ? "login" : "service"}
            >
              {model.connected ? (
                <ProjectStep model={model} actions={actions} />
              ) : solo ? (
                <SoloSessionStep onRestore={restoreSoloSession} />
              ) : serviceReady ? (
                <AuthorizeStep
                  baseUrl={baseUrl}
                  code={code}
                  onCodeChange={setCode}
                  busy={busy}
                  issueMessage={model.issue?.message ?? null}
                  onConnect={(input) => {
                    void actions.connect({ apiBaseUrl: baseUrl, ...input });
                  }}
                  onBack={backToService}
                />
              ) : (
                <ServiceStep
                  workspaces={workspaces}
                  activeWorkspaceId={activeWorkspaceId}
                  baseUrl={baseUrl}
                  allowRemoteOrigins={allowRemoteOrigins}
                  canManageCatalog={canManageCatalog}
                  onSelectWorkspace={chooseWorkspace}
                  onRemoveWorkspace={onRemoveWorkspace}
                  onContinue={continueToAuthorize}
                  busy={busy}
                />
              )}
            </div>
          </div>
        </section>

        <footer className="cx-connect__foot">
          <span className="cx-connect__foot-dot" aria-hidden="true" />
          会话凭据由同源 Cookie 或本标签页内存承载 · 每次写操作重新鉴权
        </footer>
      </div>
    </div>
  );
}
