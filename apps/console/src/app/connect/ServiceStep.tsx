import { useEffect, useRef, useState } from "react";
import { Field } from "../../ui/react/primitives.js";
import {
  normalizeDesktopOrigin,
  type WorkspaceEntry,
} from "../../application/workspace-ports.js";
import { describeLastUse, normalizeBaseUrl } from "../workspaces.js";

/**
 * The service step of the one shared connect flow (local service).
 *
 * It renders whatever `WorkspaceEntry` list the host's catalog port supplied.
 * `allowRemoteOrigins` is the only host difference: Web keeps accepting any
 * absolute http(s) address, Desktop only the two loopback HTTP spellings.
 */
export function ServiceStep({
  workspaces,
  activeWorkspaceId,
  baseUrl,
  allowRemoteOrigins,
  canManageCatalog,
  onSelectWorkspace,
  onRemoveWorkspace,
  onContinue,
  busy,
}: {
  workspaces: readonly WorkspaceEntry[];
  activeWorkspaceId: string | null;
  baseUrl: string;
  allowRemoteOrigins: boolean;
  /** False on loopback/remote desktop pages: the remove affordance is hidden. */
  canManageCatalog: boolean;
  onSelectWorkspace: (id: string) => void;
  onRemoveWorkspace: (id: string) => void;
  onContinue: (baseUrl: string) => void;
  busy: boolean;
}) {
  const [showNew, setShowNew] = useState(workspaces.length === 0);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const selected = workspaces.find((entry) => entry.id === activeWorkspaceId);
  const visibleUrl = selected !== undefined && !showNew ? selected.origin : baseUrl;

  useEffect(() => {
    const input = inputRef.current;
    if (input !== null && input.value !== visibleUrl) {
      input.value = visibleUrl;
    }
  }, [visibleUrl, showNew]);

  const submit = (): void => {
    const raw = showNew ? (inputRef.current?.value ?? baseUrl) : visibleUrl;
    const normalized = allowRemoteOrigins
      ? normalizeBaseUrl(raw)
      : normalizeDesktopOrigin(raw);
    if (normalized === null) {
      setError(
        allowRemoteOrigins
          ? "请输入完整的 http(s) 服务地址，例如 http://127.0.0.1:3000。"
          : "只支持 http://127.0.0.1:<端口>、http://localhost:<端口> 或 https://<主机>[:<端口>]。",
      );
      return;
    }
    setError(null);
    onContinue(normalized);
  };

  return (
    <div className="cx-conn-step">
      <header className="cx-conn-step__head">
        <p className="cx-conn-step__eyebrow">服务工作区</p>
        <h2 className="cx-conn-step__title">选择要登录的工作区</h2>
        <p className="cx-conn-step__lead">
          {allowRemoteOrigins
            ? "选择一个已保存的本地服务，或输入新的地址。地址只用于定位 API，不会携带任何凭据。"
            : "选择一个本机回环或已保存的 HTTPS 服务，或输入新的服务地址。地址只用于定位 API，不会携带任何凭据。"}
        </p>
      </header>

      {workspaces.length === 0 ? null : (
        <div className="cx-conn-service-list" role="listbox" aria-label="已保存的工作区">
          {workspaces.map((workspace) => {
            const active = workspace.id === activeWorkspaceId;
            const lastUsed = describeLastUse(workspace.lastUsedAt);
            // The managed local service is part of the installation identity
            // and cannot be removed from the connect list either. Catalog
            // writes are reserved to the managed-local page (local service).
            const removable =
              canManageCatalog && workspace.kind !== "managed-local";
            return (
              <div
                key={workspace.id}
                className={`cx-conn-service${active ? " is-active" : ""}`}
              >
                <button
                  type="button"
                  role="option"
                  aria-selected={active}
                  className="cx-conn-service__main"
                  data-testid={`workspace-${workspace.id}`}
                  disabled={busy}
                  onClick={() => {
                    setShowNew(false);
                    setError(null);
                    onSelectWorkspace(workspace.id);
                  }}
                >
                  <span className="cx-conn-service__avatar" aria-hidden="true">
                    {workspace.label.slice(0, 1).toUpperCase()}
                  </span>
                  <span className="cx-conn-service__text">
                    <span className="cx-conn-service__name">{workspace.label}</span>
                    <span className="cx-conn-service__url cx-mono">{workspace.origin}</span>
                  </span>
                  <span className="cx-conn-service__meta">
                    <span>{workspace.recentProjectIds.length} 个最近项目</span>
                    {lastUsed === null ? null : <span>{lastUsed}</span>}
                  </span>
                </button>
                {removable ? (
                  <button
                    type="button"
                    className="cx-conn-service__remove"
                    aria-label={`移除 ${workspace.label}`}
                    title="移除已保存的工作区"
                    data-testid={`workspace-remove-${workspace.id}`}
                    disabled={busy}
                    onClick={() => {
                      onRemoveWorkspace(workspace.id);
                    }}
                  >
                    ×
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
      )}

      {workspaces.length === 0 ? null : (
        <button
          type="button"
          className="cx-conn-textbtn cx-conn-service__new"
          data-testid="new-service-toggle"
          disabled={busy}
          onClick={() => {
            setShowNew((current) => !current);
          }}
        >
          {showNew ? "使用已保存的服务" : "连接新的服务地址"}
        </button>
      )}

      {showNew || workspaces.length === 0 ? (
        <Field
          id="api-base-url"
          label="API 基础地址"
          hint={
            allowRemoteOrigins
              ? "本地开发默认地址是 http://127.0.0.1:3000。"
              : "支持 http://127.0.0.1:<端口>、http://localhost:<端口> 与 https://<主机>[:<端口>]。"
          }
          error={error}
        >
          <input
            ref={inputRef}
            className="cx-input"
            id="api-base-url"
            name="api-base-url"
            type="url"
            defaultValue={baseUrl}
            placeholder="http://127.0.0.1:3000"
            autoComplete="off"
            spellCheck={false}
            inputMode="url"
            disabled={busy}
            data-testid="api-base-url"
            onInput={() => {
              setError(null);
            }}
          />
        </Field>
      ) : null}

      <button
        type="button"
        className="cx-btn cx-btn--primary cx-connect__primary"
        data-testid="connect-continue"
        disabled={busy}
        onClick={submit}
      >
        使用此服务
        <span aria-hidden="true">→</span>
      </button>
    </div>
  );
}
