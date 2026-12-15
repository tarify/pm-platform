import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../../ui/react/Icon.js";

export type FilterSort = "latest" | "name" | "count";

export interface FilterChoice {
  readonly value: string;
  readonly label: string;
  readonly group?: string;
  readonly count?: number;
  /** Epoch milliseconds used by the default newest-first order. */
  readonly latest?: number;
  /** Keep this choice at the top, before grouped options. */
  readonly pinned?: boolean;
}

export interface FilterSpec {
  readonly key: string;
  readonly label: string;
  readonly testId: string;
  readonly value: string;
  readonly choices: readonly FilterChoice[];
  readonly onChange: (value: string) => void;
  readonly searchable?: boolean;
  readonly defaultSort?: FilterSort;
  /** Drawer-only dimensions, already covered by another control on the bar. */
  readonly hidePill?: boolean;
}

type OptionRow =
  | { readonly kind: "group"; readonly key: string; readonly label: string }
  | { readonly kind: "option"; readonly key: string; readonly choice: FilterChoice };

const SEARCH_THRESHOLD = 8;

function bySort(sort: FilterSort) {
  return (left: FilterChoice, right: FilterChoice): number => {
    if (sort === "name") {
      return left.label.localeCompare(right.label, "zh-Hans-CN");
    }
    if (sort === "count") {
      return (
        (right.count ?? 0) - (left.count ?? 0) ||
        left.label.localeCompare(right.label, "zh-Hans-CN")
      );
    }
    return (
      (right.latest ?? 0) - (left.latest ?? 0) ||
      left.label.localeCompare(right.label, "zh-Hans-CN")
    );
  };
}

function arrangeChoices(
  choices: readonly FilterChoice[],
  query: string,
  sort: FilterSort,
): OptionRow[] {
  const needle = query.trim().toLowerCase();
  const matched = choices.filter(
    (choice) =>
      needle === "" ||
      choice.label.toLowerCase().includes(needle) ||
      (choice.group ?? "").toLowerCase().includes(needle),
  );
  const pinned = matched.filter((choice) => choice.pinned === true);
  const rest = matched.filter((choice) => choice.pinned !== true);
  const rows: OptionRow[] = pinned.map((choice) => ({
    kind: "option",
    key: `pinned-${choice.value}`,
    choice,
  }));
  const ungrouped = rest
    .filter((choice) => choice.group === undefined)
    .sort(bySort(sort));
  const groups = new Map<string, FilterChoice[]>();
  for (const choice of rest) {
    if (choice.group === undefined) {
      continue;
    }
    const bucket = groups.get(choice.group);
    if (bucket === undefined) {
      groups.set(choice.group, [choice]);
    } else {
      bucket.push(choice);
    }
  }
  for (const choice of ungrouped) {
    rows.push({ kind: "option", key: choice.value, choice });
  }
  for (const [group, bucket] of groups) {
    rows.push({ kind: "group", key: `group-${group}`, label: group });
    for (const choice of [...bucket].sort(bySort(sort))) {
      rows.push({ kind: "option", key: choice.value, choice });
    }
  }
  return rows;
}

function selectedLabel(spec: FilterSpec): string {
  return (
    spec.choices.find((choice) => choice.value === spec.value)?.label ?? "全部"
  );
}

/** One option list shared by the popover and the secondary drawer. */
function FilterOptions({
  spec,
  idPrefix,
  searchable,
  sortable,
  autoFocus,
  onPick,
}: {
  spec: FilterSpec;
  idPrefix: string;
  searchable: boolean;
  sortable: boolean;
  autoFocus: boolean;
  onPick: () => void;
}) {
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<FilterSort>(spec.defaultSort ?? "latest");
  const rows = useMemo(
    () => arrangeChoices(spec.choices, query, sort),
    [spec.choices, query, sort],
  );
  return (
    <>
      {searchable || sortable ? (
        <div className="cx-fdeck__tools">
          {searchable ? (
            <label className="cx-fdeck__search">
              <Icon name="search" size={13} />
              <input
                type="search"
                autoFocus={autoFocus}
                placeholder={`搜索${spec.label}`}
                value={query}
                data-testid={`${idPrefix}-search`}
                aria-label={`搜索${spec.label}`}
                onChange={(event) => {
                  setQuery(event.target.value);
                }}
              />
            </label>
          ) : null}
          {sortable ? (
            <label className="cx-fdeck__sort">
              <span>排序</span>
              <select
                value={sort}
                data-testid={`${idPrefix}-sort`}
                aria-label={`${spec.label}排序`}
                onChange={(event) => {
                  setSort(event.target.value as FilterSort);
                }}
              >
                <option value="latest">最新在前</option>
                <option value="name">名称</option>
                <option value="count">使用数量</option>
              </select>
            </label>
          ) : null}
        </div>
      ) : null}
      <div
        className="cx-fdeck__list"
        role="listbox"
        aria-label={spec.label}
      >
        {rows.length === 0 ? (
          <p className="cx-fdeck__empty">没有匹配的选项</p>
        ) : (
          rows.map((row) =>
            row.kind === "group" ? (
              <p key={row.key} className="cx-fdeck__group">
                {row.label}
              </p>
            ) : (
              <button
                key={row.key}
                type="button"
                role="option"
                aria-selected={row.choice.value === spec.value}
                className={`cx-fdeck__option${
                  row.choice.value === spec.value ? " is-selected" : ""
                }`}
                data-testid={`${idPrefix}-option-${row.choice.value}`}
                onClick={() => {
                  spec.onChange(row.choice.value);
                  onPick();
                }}
              >
                <span className="cx-fdeck__optionlabel">{row.choice.label}</span>
                {row.choice.count === undefined ? null : (
                  <span className="cx-fdeck__count">{row.choice.count}</span>
                )}
                {row.choice.value === spec.value ? (
                  <Icon name="check" size={13} className="cx-fdeck__check" />
                ) : null}
              </button>
            ),
          )
        )}
      </div>
    </>
  );
}

function FilterPill({
  spec,
  open,
  onToggle,
  onClose,
  onMore,
}: {
  spec: FilterSpec;
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
  onMore: () => void;
}) {
  const wrap = useRef<HTMLSpanElement>(null);
  const many = spec.choices.length > SEARCH_THRESHOLD;
  const searchable = spec.searchable ?? many;
  const sortable = spec.defaultSort !== undefined || many;
  const active = spec.value !== "all";

  useEffect(() => {
    if (!open) {
      return;
    }
    const onPointer = (event: PointerEvent): void => {
      if (wrap.current !== null && !wrap.current.contains(event.target as Node)) {
        onClose();
      }
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, onClose]);

  return (
    <span className="cx-fdeck__pillwrap" ref={wrap}>
      <button
        type="button"
        className={`cx-fdeck__pill${active ? " is-active" : ""}`}
        data-testid={spec.testId}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={onToggle}
      >
        <span className="cx-fdeck__pilllabel">{spec.label}</span>
        <span className="cx-fdeck__pillvalue">{selectedLabel(spec)}</span>
        <Icon name="chevron" size={13} className="cx-fdeck__caret" />
      </button>
      {open ? (
        <div
          className="cx-fdeck__pop"
          role="dialog"
          aria-label={`${spec.label}筛选`}
        >
          <FilterOptions
            spec={spec}
            idPrefix={spec.testId}
            searchable={searchable}
            sortable={sortable}
            autoFocus={searchable}
            onPick={onClose}
          />
          <button
            type="button"
            className="cx-fdeck__more"
            data-testid={`${spec.testId}-more`}
            onClick={onMore}
          >
            查看全部 {spec.choices.length} 项
            <Icon name="arrowRight" size={12} />
          </button>
        </div>
      ) : null}
    </span>
  );
}

function DrawerSection({ spec }: { spec: FilterSpec }) {
  const many = spec.choices.length > SEARCH_THRESHOLD;
  const searchable = spec.searchable ?? many;
  const sortable = spec.defaultSort !== undefined || many;
  return (
    <section className="cx-fdeck__section" data-testid={`${spec.testId}-section`}>
      <header className="cx-fdeck__sectionhead">
        <h3>{spec.label}</h3>
        <span className={`cx-fdeck__current${spec.value === "all" ? "" : " is-active"}`}>
          {selectedLabel(spec)}
        </span>
      </header>
      <FilterOptions
        spec={spec}
        idPrefix={`${spec.testId}-drawer`}
        searchable={searchable}
        sortable={sortable}
        autoFocus={false}
        onPick={() => undefined}
      />
    </section>
  );
}

function FilterDrawer({
  specs,
  onClose,
}: {
  specs: readonly FilterSpec[];
  onClose: () => void;
}) {
  const activeCount = specs.filter((spec) => spec.value !== "all").length;
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  return (
    <div
      className="cx-fdeck__overlay"
      data-testid="filter-drawer"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <aside
        className="cx-fdeck__drawer"
        role="dialog"
        aria-modal="true"
        aria-label="全部筛选"
      >
        <header className="cx-fdeck__drawerhead">
          <div>
            <p className="cx-fdeck__eyebrow">筛选</p>
            <h2>精准定位</h2>
          </div>
          <button
            type="button"
            className="cx-fdeck__close"
            aria-label="关闭筛选"
            data-testid="filter-drawer-close"
            onClick={onClose}
          >
            <Icon name="close" size={15} />
          </button>
        </header>
        <div className="cx-fdeck__drawerbody">
          {specs.map((spec) => (
            <DrawerSection key={spec.key} spec={spec} />
          ))}
        </div>
        <footer className="cx-fdeck__drawerfoot">
          <span>
            已选 <strong>{activeCount}</strong> 项
          </span>
          <button
            type="button"
            className="cx-fdeck__clear"
            data-testid="filter-drawer-clear"
            disabled={activeCount === 0}
            onClick={() => {
              for (const spec of specs) {
                if (spec.value !== "all") {
                  spec.onChange("all");
                }
              }
            }}
          >
            清除全部
          </button>
        </footer>
      </aside>
    </div>
  );
}

/**
 * Shared filter surface: a pill per dimension opens a searchable, sortable
 * option list; long dimensions continue into a secondary drawer so a hundred
 * milestones or briefs stay reachable. All state stays in the caller's view
 * state — nothing here touches the URL or the server.
 */
export function FilterDeck({
  specs,
  testId,
}: {
  specs: readonly FilterSpec[];
  testId: string;
}) {
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const activeCount = specs.filter((spec) => spec.value !== "all").length;

  return (
    <div className="cx-fdeck" data-testid={testId}>
      <div className="cx-fdeck__pills">
        {specs
          .filter((spec) => spec.hidePill !== true)
          .map((spec) => (
            <FilterPill
              key={spec.key}
              spec={spec}
              open={openKey === spec.key}
              onToggle={() => {
                setOpenKey(openKey === spec.key ? null : spec.key);
              }}
              onClose={() => {
                setOpenKey(null);
              }}
              onMore={() => {
                setOpenKey(null);
                setDrawerOpen(true);
              }}
            />
          ))}
        <button
          type="button"
          className={`cx-fdeck__all${activeCount === 0 ? "" : " is-active"}`}
          data-testid={`${testId}-drawer-open`}
          onClick={() => {
            setDrawerOpen(true);
          }}
        >
          <Icon name="filter" size={13} />
          全部筛选
          {activeCount === 0 ? null : (
            <span className="cx-fdeck__badge">{activeCount}</span>
          )}
        </button>
      </div>
      {drawerOpen ? (
        <FilterDrawer
          specs={specs}
          onClose={() => {
            setDrawerOpen(false);
          }}
        />
      ) : null}
    </div>
  );
}
