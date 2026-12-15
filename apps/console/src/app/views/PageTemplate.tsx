import type { ReactNode } from "react";
import { PageHead } from "./widgets.js";
import type { ProjectSection } from "./links.js";

/**
 * The single page template every delivery view renders through (I031 AC01).
 *
 * Every view is the same five slots — heading, optional lineage strip, toolbar,
 * body and footer — so 概览 / 前置资产 / 工作项 / 里程碑 / 发布 read as one product.
 * The toolbar and footer slots are where I032 will hang the remaining filter
 * dimensions, grouping, batch actions and the pager; they are already part of
 * the template so that phase needs no layout rework.
 */
export function PageTemplate({
  section,
  eyebrow,
  title,
  description,
  actions,
  lineage,
  toolbar,
  footer,
  children,
}: {
  section: ProjectSection;
  eyebrow: string;
  title: string;
  description: string;
  actions?: ReactNode;
  lineage?: ReactNode;
  toolbar?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className={`cx-page cx-page--${section}`}>
      <PageHead
        eyebrow={eyebrow}
        title={title}
        desc={description}
        actions={actions}
      />
      {lineage ?? null}
      {toolbar ?? null}
      {children}
      {footer === undefined ? null : (
        <div className="cx-page__foot">{footer}</div>
      )}
    </div>
  );
}
