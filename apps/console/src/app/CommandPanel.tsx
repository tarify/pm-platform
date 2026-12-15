import { useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import type { ConsoleActions, ConsoleModel } from "../contracts.js";
import { consoleHash } from "../router.js";
import { Empty } from "../ui/react/primitives.js";
import { useMobileScrollLock } from "./mobile.js";
import { NAV_GROUPS, type AvailableSection } from "./nav.js";
import { useDrawerFocus } from "./views/drawer-focus.js";

interface CommandEntry {
  readonly key: string;
  readonly kind: string;
  readonly label: string;
  readonly sub: string;
  readonly run: () => void;
}

const MAX_RESULTS = 14;

/** Global search and jump surface. Keyboard first: arrows, Enter, Escape. */
export function CommandPanel({
  model,
  actions,
  onClose,
}: {
  model: Readonly<ConsoleModel>;
  actions: ConsoleActions;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const projectId = model.projectId ?? "";
  const panelRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // The panel declares itself a modal dialog, so it traps Tab, closes on Escape
  // and hands focus back to whatever opened it. It keeps its own search field
  // focused because `autoFocus` has already put focus inside the panel.
  useDrawerFocus(panelRef, onClose);
  useMobileScrollLock(true);

  const entries = useMemo<CommandEntry[]>(() => {
    const result: CommandEntry[] = [];

    for (const group of NAV_GROUPS) {
      for (const item of group.items) {
        if (!item.available) {
          continue;
        }
        const section: AvailableSection = item.key;
        result.push({
          key: `view-${section}`,
          kind: "视图",
          label: `前往 ${item.label}`,
          sub: group.label,
          run: () => {
            actions.navigate(consoleHash(section, projectId));
            onClose();
          },
        });
      }
    }

    result.push(
      {
        key: "action-refresh",
        kind: "动作",
        label: "刷新项目",
        sub: "重新读取权威状态",
        run: () => {
          void actions.refresh();
          onClose();
        },
      },
      {
        key: "action-disconnect",
        kind: "动作",
        label: "断开连接",
        sub: "结束本次会话",
        run: () => {
          actions.disconnect();
          onClose();
        },
      },
    );

    for (const record of model.items.records.slice(0, 60)) {
      const item = record.data;
      result.push({
        key: `item-${item.id}`,
        kind: "工作项",
        label: item.title,
        sub: item.id,
        run: () => {
          actions.navigate(consoleHash("items", projectId, item.id));
          onClose();
        },
      });
    }

    for (const record of model.briefs.records.slice(0, 40)) {
      const brief = record.data;
      result.push({
        key: `brief-${brief.id}`,
        kind: "前置资产",
        label: brief.title,
        sub: brief.id,
        run: () => {
          actions.navigate(consoleHash("briefs", projectId));
          onClose();
        },
      });
    }

    for (const record of model.milestones.records) {
      const milestone = record.data;
      result.push({
        key: `milestone-${milestone.id}`,
        kind: "里程碑",
        label: milestone.name,
        sub: milestone.id,
        run: () => {
          actions.navigate(consoleHash("milestones", projectId));
          onClose();
        },
      });
    }

    for (const record of model.releases.records) {
      const release = record.data;
      result.push({
        key: `release-${release.id}`,
        kind: "发布",
        label: `${release.version} · ${release.tag}`,
        sub: release.id,
        run: () => {
          actions.navigate(consoleHash("releases", projectId));
          onClose();
        },
      });
    }

    for (const record of model.decisions.records) {
      const decision = record.data;
      result.push({
        key: `decision-${decision.id}`,
        kind: "决策",
        label: decision.title,
        sub: decision.id,
        run: () => {
          actions.navigate(consoleHash("decisions", projectId));
          onClose();
        },
      });
    }

    return result;
  }, [actions, model, onClose, projectId]);

  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    const matched =
      keyword === ""
        ? entries
        : entries.filter((entry) =>
            `${entry.label} ${entry.sub} ${entry.kind}`
              .toLowerCase()
              .includes(keyword),
          );
    return matched.slice(0, MAX_RESULTS);
  }, [entries, query]);

  const activeIndex = Math.min(index, Math.max(0, filtered.length - 1));

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setIndex(Math.min(activeIndex + 1, filtered.length - 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setIndex(Math.max(activeIndex - 1, 0));
    } else if (event.key === "Enter") {
      // Only from the search field: a result is a real button, so Enter on a
      // focused result already activates it and must not run a second entry.
      if (event.target !== inputRef.current) {
        return;
      }
      event.preventDefault();
      filtered[activeIndex]?.run();
    } else if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    }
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
        className="cx-panel"
        role="dialog"
        aria-modal="true"
        aria-label="命令面板"
        ref={panelRef}
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <div className="cx-cmd__head">
          <input
            className="cx-cmd__input"
            ref={inputRef}
            autoFocus
            placeholder="搜索工作项、前置资产、里程碑、发布、决策或动作"
            aria-label="搜索工作项、前置资产、里程碑、发布、决策或动作"
            value={query}
            data-testid="command-input"
            onChange={(event) => {
              setQuery(event.target.value);
              setIndex(0);
            }}
          />
          <button
            type="button"
            className="cx-cmd__close"
            data-testid="command-close"
            aria-label="关闭命令面板"
            onClick={onClose}
          >
            关闭
          </button>
        </div>
        {/* The highlighted entry is a visual state only, so it is announced
            here; the arrow keys keep working wherever focus is inside. */}
        <span className="cx-sr-only" role="status" aria-live="polite">
          {filtered.length === 0
            ? "没有匹配项"
            : `已选中 ${filtered[activeIndex]?.label ?? ""}（第 ${
                activeIndex + 1
              } 条，共 ${filtered.length} 条）`}
        </span>
        <div className="cx-panel__body">
          {filtered.length === 0 ? (
            <Empty title="没有匹配项" body="换个关键词，或直接输入编号。" />
          ) : (
            filtered.map((entry, position) => (
              <button
                key={entry.key}
                type="button"
                className={`cx-cmd__item${position === activeIndex ? " is-active" : ""}`}
                data-testid={`command-item-${entry.key}`}
                onMouseEnter={() => {
                  setIndex(position);
                }}
                onClick={() => {
                  entry.run();
                }}
              >
                <span className="cx-cmd__kind">{entry.kind}</span>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span className="cx-cmd__label">{entry.label}</span>
                  <span className="cx-cmd__sub">{entry.sub}</span>
                </span>
              </button>
            ))
          )}
        </div>
        <div className="cx-panel__foot">
          <span>↑↓ 选择</span>
          <span>Enter 打开</span>
          <span>Esc 关闭</span>
          <span style={{ marginLeft: "auto" }}>共 {filtered.length} 条结果</span>
        </div>
      </div>
    </div>
  );
}
