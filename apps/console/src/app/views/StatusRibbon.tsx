import { attrText } from "../../ui/attr.js";
import { CountUp, rise } from "./motion-ui.js";

export interface RibbonEntry {
  readonly key: string;
  readonly label: string;
  readonly count: number;
}

/**
 * A status distribution band: one coloured segment per status, plus a legend
 * whose chips double as the status filter. It is the overview's distribution
 * bar, reused so the list pages share one visual language for status.
 */
export function StatusRibbon({
  label,
  entries,
  total,
  active,
  meta,
  motion,
  onSelect,
}: {
  label: string;
  entries: readonly RibbonEntry[];
  total: number;
  /** The status currently filtered, or `all`. */
  active: string;
  meta: string;
  motion: boolean;
  onSelect: (key: string) => void;
}) {
  const enter = rise(motion, 0);
  const shown = entries.filter((entry) => entry.count > 0);
  return (
    <section
      className={`cx-ribbon${enter.className === undefined ? "" : ` ${enter.className}`}`}
      style={enter.style}
      aria-label={label}
      data-testid="status-ribbon"
    >
      <div className="cx-ribbon__head">
        <span className="cx-ribbon__title">状态分布</span>
        <span className="cx-ribbon__meta" role="status">
          {meta}
        </span>
      </div>
      {total === 0 ? null : (
        <div className="cx-dist" aria-hidden="true">
          {shown.map((entry) => (
            <span
              key={entry.key}
              className={`cx-dist__seg cx-dist__seg--${entry.key}${
                motion ? " cx-grow-x" : ""
              }${active !== "all" && active !== entry.key ? " is-dim" : ""}`}
              style={{ width: `${(entry.count / total) * 100}%` }}
            />
          ))}
        </div>
      )}
      <div className="cx-ribbon__legend">
        {entries.map((entry) => {
          const isActive = active === entry.key;
          return (
            <button
              key={entry.key}
              type="button"
              className={[
                "cx-ribbon__chip",
                `cx-ribbon__chip--${entry.key}`,
                isActive ? "is-active" : null,
                entry.count === 0 ? "is-zero" : null,
              ]
                .filter((value): value is string => value !== null)
                .join(" ")}
              data-testid={`ribbon-${entry.key}`}
              aria-pressed={isActive}
              aria-label={attrText(
                isActive
                  ? `取消${entry.label}筛选，共${String(entry.count)}项`
                  : `只看${entry.label}，共${String(entry.count)}项`,
              )}
              onClick={() => {
                onSelect(isActive ? "all" : entry.key);
              }}
            >
              <span
                className={`cx-dist__dot cx-dist__dot--${entry.key}`}
                aria-hidden="true"
              />
              <span>{entry.label}</span>
              <span className="cx-mono">
                <CountUp value={entry.count} motion={motion} />
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
