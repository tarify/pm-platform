import { useRef } from "react";
import type { ConsoleActions } from "../contracts.js";
import { consoleHash } from "../router.js";
import { Icon } from "../ui/react/Icon.js";
import { Button } from "../ui/react/primitives.js";
import { useMobileScrollLock } from "./mobile.js";
import type { AvailableSection, NavGroup } from "./nav.js";
import { useDrawerFocus } from "./views/drawer-focus.js";

/**
 * The mobile 更多 sheet (I034 slice 4a).
 *
 * The bottom bar only carries the primary tabs, so this full-screen sheet is
 * what keeps every other section — including the manager-only ones and the
 * workspace switcher — two taps away on a phone. It renders exactly the groups
 * the desktop rail renders, which is why the rail can stay hidden on mobile
 * without losing a single destination.
 */
export function NavSheet({
  groups,
  counts,
  active,
  projectId,
  projectName,
  actions,
  onOpenSwitcher,
  onClose,
  adminVisible,
  onOpenAdmin,
}: {
  groups: readonly NavGroup[];
  counts: Partial<Record<AvailableSection, string>>;
  active: AvailableSection;
  projectId: string;
  projectName: string;
  actions: ConsoleActions;
  onOpenSwitcher: () => void;
  onClose: () => void;
  adminVisible: boolean;
  onOpenAdmin: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  useDrawerFocus(panelRef, onClose);
  useMobileScrollLock(true);

  return (
    <div className="cx-sheet">
      <div className="cx-sheet__scrim" aria-hidden="true" onClick={onClose} />
      <div
        className="cx-sheet__panel"
        role="dialog"
        aria-modal="true"
        aria-label="全部栏目"
        id="mnav-sheet"
        data-testid="mnav-sheet"
        ref={panelRef}
        tabIndex={-1}
      >
        <div className="cx-sheet__head">
          <span className="cx-sheet__title">全部栏目</span>
          <button
            type="button"
            className="cx-btn cx-btn--ghost cx-btn--sm cx-sheet__close"
            data-testid="mnav-sheet-close"
            aria-label="关闭全部栏目"
            onClick={onClose}
          >
            关闭
          </button>
        </div>

        <div className="cx-sheet__body">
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
                      data-testid={`mnav-sheet-${item.key}`}
                      onClick={() => {
                        if (item.available) {
                          actions.navigate(consoleHash(item.key, projectId));
                          onClose();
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
                  data-testid="mnav-sheet-admin"
                  onClick={onOpenAdmin}
                >
                  <Icon name="lock" size={16} className="cx-nav__icon" />
                  <span className="cx-nav__label">管理中心</span>
                </button>
              </div>
            </div>
          ) : null}

          <div className="cx-sheet__foot">
            <button
              type="button"
              className="cx-project"
              data-testid="mnav-sheet-workspace"
              title="切换工作区或项目"
              onClick={onOpenSwitcher}
            >
              <span className="cx-project__avatar">{projectName.slice(0, 1)}</span>
              <span style={{ minWidth: 0 }}>
                <span className="cx-project__name">{projectName}</span>
                <span className="cx-project__meta">切换工作区或项目</span>
              </span>
            </button>
            <Button
              size="sm"
              variant="ghost"
              testId="mnav-sheet-disconnect"
              onClick={() => {
                actions.disconnect();
              }}
            >
              断开连接
            </Button>
            <span className="cx-sheet__note">令牌仅存于内存 · 仅限本次会话</span>
          </div>
        </div>
      </div>
    </div>
  );
}
