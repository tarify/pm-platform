import type { ConsoleActions } from "../../contracts.js";
import { EntityLink } from "./links.js";
import type { LineageSegment } from "./lineage.js";
import { useMotionEnabled } from "./motion.js";

/**
 * Four-node lineage strip of the design prototype (Console). Every segment
 * jumps to one concrete entity; an empty segment stays visible so a gap in the
 * chain reads instead of silently collapsing the strip.
 *
 * Opening a detail is the state change this strip belongs to, so the four
 * segments reveal in a short stagger and the current one gets a single accent
 * sweep. Both are one-shot CSS animations behind the motion gate, and neither
 * ever hides a segment in its resting state. The links themselves stay plain
 * links: no hover motion.
 */
export function LineageBar({
  segments,
  actions,
}: {
  segments: readonly LineageSegment[];
  actions: ConsoleActions;
}) {
  const animate = useMotionEnabled();
  return (
    <nav
      className={`cx-lineage${animate ? " is-revealing" : ""}`}
      aria-label="交付链路"
      data-animated={animate ? "true" : "false"}
    >
      {segments.map((segment) => {
        const first = segment.entries[0];
        if (first === undefined) {
          return (
            <div className="cx-lineage__node is-empty" key={segment.key}>
              <span className="cx-lineage__step">{segment.label}</span>
              <span className="cx-lineage__label">{segment.emptyText}</span>
              <span className="cx-lineage__meta">链路在此中断</span>
            </div>
          );
        }
        const current = segment.entries.some((entry) => entry.current);
        return (
          <EntityLink
            key={segment.key}
            href={first.href}
            ref={first.ref}
            actions={actions}
            className={`cx-lineage__node${current ? " is-current" : ""}`}
            testId={`lineage-${segment.key}`}
            ariaCurrent={current ? "page" : undefined}
            ariaLabel={
              current
                ? `${segment.label}：${first.title}（当前）`
                : `${segment.label}：${first.title}`
            }
            title={`${segment.label}：${first.title}`}
          >
            <span className="cx-lineage__step">
              {segment.label}
              {current ? <span className="cx-lineage__here">当前</span> : null}
            </span>
            <span className="cx-lineage__label">{first.title}</span>
            <span className="cx-lineage__meta">
              {segment.total > 1 ? `等 ${segment.total} 项 · ${first.meta}` : first.meta}
            </span>
          </EntityLink>
        );
      })}
    </nav>
  );
}
