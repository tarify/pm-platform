import type { CSSProperties, ReactNode } from "react";
import type { ConsoleActions, ItemsRouteFilter } from "../../contracts.js";
import { attrTextOrUndefined } from "../../ui/attr.js";
import { rememberDialogTrigger } from "../../ui/drawer.js";
import { consoleHash } from "../../router.js";
import {
  itemHash as legacyItemHash,
  sectionHash as legacySectionHash,
  type ProjectSection,
} from "../../views/shared.js";
import { requestEntityFocus, type EntityRef } from "./focus.js";

export type { ProjectSection };
export type { EntityRef, ItemsRouteFilter };
export const sectionHash = legacySectionHash;
export const itemHash = legacyItemHash;

/** A dashboard shortcut to the items view with one closed-set filter applied. */
export function itemsFilterHash(
  projectId: string,
  filter: ItemsRouteFilter,
): string {
  return consoleHash("items", projectId, null, filter);
}

const SECTION_OF: Readonly<Record<EntityRef["type"], ProjectSection>> = {
  brief: "briefs",
  item: "items",
  milestone: "milestones",
  release: "releases",
  decision: "decisions",
};

/**
 * Stable hash of the view that owns an entity. Items additionally carry their
 * ID because the router deep-links them; the other three are section routes and
 * carry their target through the entity focus channel instead (I031 AC02).
 */
export function entityHash(projectId: string, ref: EntityRef): string {
  return ref.type === "item"
    ? itemHash(projectId, ref.id)
    : sectionHash(projectId, SECTION_OF[ref.type]);
}

/** Records the jump intent so the destination view opens that exact entity. */
export function focusEntity(ref: EntityRef): void {
  if (ref.type !== "item") {
    requestEntityFocus(ref);
  }
}

/**
 * Stable hash link for the React views. It keeps the legacy navigation
 * semantics: a plain left click is routed through the controller, while a
 * modified click or an already handled event is left to the browser.
 */
export function NavLink({
  href,
  actions,
  className,
  testId,
  ariaCurrent,
  ariaLabel,
  title,
  style,
  onNavigate,
  onHoverChange,
  children,
}: {
  href: string;
  actions: ConsoleActions;
  className?: string | undefined;
  testId?: string | undefined;
  ariaCurrent?: "page" | undefined;
  ariaLabel?: string | undefined;
  title?: string | undefined;
  style?: CSSProperties | undefined;
  onNavigate?: (() => void) | undefined;
  /** Pointer and keyboard focus report the same hover state. */
  onHoverChange?: ((hovering: boolean) => void) | undefined;
  children: ReactNode;
}) {
  return (
    <a
      href={href}
      className={className}
      data-testid={testId}
      aria-current={ariaCurrent}
      aria-label={attrTextOrUndefined(ariaLabel)}
      title={attrTextOrUndefined(title)}
      style={style}
      onMouseEnter={() => {
        onHoverChange?.(true);
      }}
      onMouseLeave={() => {
        onHoverChange?.(false);
      }}
      onFocus={() => {
        onHoverChange?.(true);
      }}
      onBlur={() => {
        onHoverChange?.(false);
      }}
      onClick={(event) => {
        if (
          event.defaultPrevented ||
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        ) {
          return;
        }
        event.preventDefault();
        onNavigate?.();
        actions.navigate(href);
      }}
    >
      {children}
    </a>
  );
}

/**
 * A link that lands on one concrete entity rather than on its section. Used by
 * every table cell and list row that names another entity (I031 AC02).
 */
export function EntityLink({
  projectId,
  ref,
  href,
  actions,
  className,
  testId,
  ariaCurrent,
  ariaLabel,
  title,
  style,
  children,
}: {
  projectId?: string | undefined;
  ref: EntityRef;
  /** Pre-computed target; defaults to the entity's own hash. */
  href?: string | undefined;
  actions: ConsoleActions;
  className?: string | undefined;
  testId?: string | undefined;
  ariaCurrent?: "page" | undefined;
  ariaLabel?: string | undefined;
  title?: string | undefined;
  style?: CSSProperties | undefined;
  children: ReactNode;
}) {
  const target = href ?? entityHash(projectId ?? "", ref);
  return (
    <NavLink
      href={target}
      actions={actions}
      className={className ?? "cx-link"}
      testId={testId}
      ariaCurrent={ariaCurrent}
      ariaLabel={ariaLabel}
      title={title}
      style={style}
      onNavigate={() => {
        if (testId !== undefined) {
          rememberDialogTrigger(testId);
        }
        focusEntity(ref);
      }}
    >
      {children}
    </NavLink>
  );
}
