import { useEffect, useRef, useState } from "react";
import type { ConsoleConnection } from "../contracts.js";
import { formatDate, initials } from "../ui/format.js";
import { Icon } from "../ui/react/Icon.js";
import { useDrawerFocus } from "./views/drawer-focus.js";

const KIND_LABEL: Readonly<Record<ConsoleConnection["kind"], string>> = {
  "console-session": "控制台会话",
  token: "访问令牌",
};

function sessionLabel(connection: ConsoleConnection | null): string {
  if (connection === null) {
    return "已连接";
  }
  const kind = KIND_LABEL[connection.kind];
  return connection.sessionExpiresAt === null
    ? `${kind} · 仅限本次会话`
    : `${kind} · 有效至 ${formatDate(connection.sessionExpiresAt)}`;
}

/**
 * Account anchor at the bottom of the rail. The popover holds the identity the
 * API declared for this session, the server address it belongs to, and the two
 * moves a user needs without leaving the workspace: switch project or hand the
 * console to another account. Switching users signs the current session out
 * first, so a shared browser never inherits it.
 */
export function AccountMenu({
  connection,
  apiBaseUrl,
  adminVisible,
  loginVisible = true,
  onOpenAdmin,
  onOpenSwitcher,
  onDisconnect,
}: {
  connection: ConsoleConnection | null;
  apiBaseUrl: string;
  adminVisible: boolean;
  loginVisible?: boolean;
  onOpenAdmin: () => void;
  onOpenSwitcher: () => void;
  onDisconnect: () => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const name = connection?.displayName ?? "已连接的会话";
  const sub =
    connection === null ? "已连接" : KIND_LABEL[connection.kind];

  useEffect(() => {
    if (!open) {
      return;
    }
    const onPointerDown = (event: PointerEvent): void => {
      const wrap = wrapRef.current;
      if (
        wrap !== null &&
        event.target instanceof Node &&
        wrap.contains(event.target)
      ) {
        return;
      }
      setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [open]);

  const close = (): void => {
    setOpen(false);
  };

  return (
    <div className="cx-account-wrap" ref={wrapRef}>
      <button
        type="button"
        className="cx-account"
        ref={triggerRef}
        data-testid="account-menu"
        aria-haspopup="dialog"
        aria-expanded={open}
        title="账号、当前项目与切换用户"
        onClick={() => {
          triggerRef.current?.focus();
          setOpen((value) => !value);
        }}
      >
        <span className="cx-account__avatar" aria-hidden="true">
          {initials(name)}
          <span className="cx-account__presence" />
        </span>
        <span className="cx-account__id">
          <span className="cx-account__name">{name}</span>
          <span className="cx-account__sub">{sub}</span>
        </span>
        <span className="cx-account__chevron" aria-hidden="true">
          <Icon name="chevron" size={14} />
        </span>
      </button>

      {open ? (
        <AccountMenuPanel
          connection={connection}
          name={name}
          apiBaseUrl={apiBaseUrl}
          adminVisible={adminVisible}
          loginVisible={loginVisible}
          onOpenAdmin={() => {
            // Give focus back to the anchor before the menu unmounts, so the
            // surface replacing it can return focus here when it closes.
            triggerRef.current?.focus();
            close();
            onOpenAdmin();
          }}
          onOpenSwitcher={() => {
            triggerRef.current?.focus();
            close();
            onOpenSwitcher();
          }}
          onDisconnect={() => {
            close();
            onDisconnect();
          }}
          onClose={close}
        />
      ) : null}
    </div>
  );
}

function AccountMenuPanel({
  connection,
  name,
  apiBaseUrl,
  adminVisible,
  loginVisible = true,
  onOpenAdmin,
  onOpenSwitcher,
  onDisconnect,
  onClose,
}: {
  connection: ConsoleConnection | null;
  name: string;
  apiBaseUrl: string;
  adminVisible: boolean;
  loginVisible?: boolean;
  onOpenAdmin: () => void;
  onOpenSwitcher: () => void;
  onDisconnect: () => void;
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  useDrawerFocus(panelRef, onClose);

  return (
    <div
      className="cx-account-menu"
      role="dialog"
      aria-label="账号与切换"
      ref={panelRef}
      tabIndex={-1}
      data-testid="account-menu-panel"
    >
      <div className="cx-account-menu__head">
        <span className="cx-account-menu__avatar" aria-hidden="true">
          {initials(name)}
          <span className="cx-account__presence" />
        </span>
        <span className="cx-account-menu__identity">
          <span className="cx-account-menu__name">{name}</span>
          <span className="cx-account-menu__sub">{sessionLabel(connection)}</span>
        </span>
      </div>

      <div className="cx-account-menu__meta" title={apiBaseUrl}>
        <Icon name="link" size={12} />
        <span>{apiBaseUrl}</span>
      </div>

      <div className="cx-account-menu__items">
        <button
          type="button"
          className="cx-account-menu__item"
          data-testid="account-switch-workspace"
          onClick={onOpenSwitcher}
        >
          <Icon name="branch" size={15} />
          <span>切换工作区或项目</span>
          <em>不切换用户</em>
        </button>
        {adminVisible ? (
          <button
            type="button"
            className="cx-account-menu__item"
            data-testid="account-admin"
            onClick={onOpenAdmin}
          >
            <Icon name="shield" size={15} />
            <span>管理中心</span>
            <em>账号与安全</em>
          </button>
        ) : null}
        {loginVisible ? (
          <button
            type="button"
            className="cx-account-menu__item"
            data-testid="disconnect"
            onClick={onDisconnect}
          >
            <Icon name="logout" size={15} />
            <span>切换用户</span>
            <em>退出当前会话</em>
          </button>
        ) : null}
      </div>

      {loginVisible ? (
        <div className="cx-account-menu__note">
          切换用户会先退出当前会话，再回到登录页。
        </div>
      ) : null}
    </div>
  );
}
