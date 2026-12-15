/**
 * Cross-view helpers: collection access, stable hash links, editorial page
 * headings and milestone ordering. No persistence or business rules live here.
 */
import type {
  ConsoleActions,
  ConsoleModel,
  EntityCollection,
} from "../contracts.js";
import type { ApiBrief, ApiItem, ApiMilestone } from "@pm-platform/sdk";
import { append, el, type Child } from "../ui/dom.js";
import { attrTextOrUndefined } from "../ui/attr.js";
import { percentOf } from "../ui/format.js";
import { actorKindLabel as actorKindLabelOf } from "../ui/labels.js";

export function dataOf<T>(
  collection: EntityCollection<T>,
): readonly T[] {
  return collection.records.map((record) => record.data);
}

export function welcomeHash(): string {
  return "#/welcome";
}

export type ProjectSection =
  | "overview"
  | "briefs"
  | "items"
  | "milestones"
  | "releases"
  | "activity"
  | "decisions"
  | "members"
  | "audit"
  | "agents";

export function sectionHash(
  projectId: string,
  section: ProjectSection,
): string {
  return `#/projects/${encodeURIComponent(projectId)}/${section}`;
}

export function itemHash(projectId: string, itemId: string): string {
  return `${sectionHash(projectId, "items")}/${encodeURIComponent(itemId)}`;
}

export interface NavigationLinkOptions {
  readonly class?: string | undefined;
  readonly testId?: string | undefined;
  readonly ariaCurrent?: "page" | undefined;
  readonly ariaLabel?: string | undefined;
  readonly title?: string | undefined;
  readonly beforeNavigate?: (() => void) | undefined;
}

export function navigationLink(
  href: string,
  actions: ConsoleActions,
  options: NavigationLinkOptions,
  ...children: readonly Child[]
): HTMLAnchorElement {
  const anchor = el("a", {
    class: options.class,
    testId: options.testId,
    attrs: { href },
  });
  if (options.ariaCurrent !== undefined) {
    anchor.setAttribute("aria-current", options.ariaCurrent);
  }
  const ariaLabel = attrTextOrUndefined(options.ariaLabel);
  if (ariaLabel !== undefined) {
    anchor.setAttribute("aria-label", ariaLabel);
  }
  const title = attrTextOrUndefined(options.title);
  if (title !== undefined) {
    anchor.title = title;
  }
  append(anchor, children);
  anchor.addEventListener("click", (event) => {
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
    options.beforeNavigate?.();
    actions.navigate(href);
  });
  return anchor;
}

export interface PageHeaderOptions {
  readonly eyebrow: string;
  readonly title: string;
  readonly description: string;
  readonly actions?: readonly HTMLElement[] | undefined;
}

export function pageHeader(options: PageHeaderOptions): HTMLElement {
  return el(
    "header",
    { class: "page-head" },
    el(
      "div",
      { class: "page-head__copy" },
      el("p", { class: "eyebrow", text: options.eyebrow }),
      el("h1", { class: "page-head__title", text: options.title }),
      el("p", { class: "page-head__lede", text: options.description }),
    ),
    options.actions === undefined || options.actions.length === 0
      ? null
      : el("div", { class: "page-head__actions" }, ...options.actions),
  );
}

const MILESTONE_STATUS_ORDER: Readonly<Record<string, number>> = {
  open: 0,
  released: 1,
  cancelled: 2,
};

function timeOf(value: string | null): number {
  if (value === null) {
    return Number.POSITIVE_INFINITY;
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : parsed;
}

export function sortMilestones(
  milestones: readonly ApiMilestone[],
): ApiMilestone[] {
  return [...milestones].sort((left, right) => {
    const leftRank = MILESTONE_STATUS_ORDER[left.status] ?? 3;
    const rightRank = MILESTONE_STATUS_ORDER[right.status] ?? 3;
    if (leftRank !== rightRank) {
      return leftRank - rightRank;
    }
    const leftTarget = timeOf(left.targetDate);
    const rightTarget = timeOf(right.targetDate);
    if (leftTarget !== rightTarget) {
      return leftTarget < rightTarget ? -1 : 1;
    }
    return left.createdAt.localeCompare(right.createdAt);
  });
}

export function pickCurrentMilestone(
  milestones: readonly ApiMilestone[],
  items: readonly ApiItem[],
  briefs: readonly ApiBrief[] = [],
): ApiMilestone | null {
  const open = sortMilestones(milestones).filter(
    (milestone) => milestone.status === "open",
  );
  const withWork = open.find((milestone) =>
    items.some((item) => milestoneIdForItem(item, briefs) === milestone.id),
  );
  return withWork ?? open[0] ?? null;
}

/**
 * Brief-based release partitions: an Item's milestone is derived through Brief.milestoneId. The
 * legacy Item.milestoneId is historical only and must not drive UI scopes.
 */
export function milestoneIdForItem(
  item: ApiItem,
  briefs: readonly ApiBrief[],
): string | null {
  if (item.originBriefId === null) {
    // Historical records only: the legacy field is read, never written.
    return item.milestoneId;
  }
  return (
    briefs.find((brief) => brief.id === item.originBriefId)?.milestoneId ?? null
  );
}

export function briefIdsForMilestone(
  briefs: readonly ApiBrief[],
  milestoneId: string,
): ReadonlySet<string> {
  return new Set(
    briefs
      .filter((brief) => brief.milestoneId === milestoneId)
      .map((brief) => brief.id),
  );
}

export function itemsForMilestone(
  items: readonly ApiItem[],
  briefs: readonly ApiBrief[],
  milestoneId: string,
): readonly ApiItem[] {
  const briefIds = briefIdsForMilestone(briefs, milestoneId);
  return items.filter(
    (item) =>
      (item.originBriefId !== null && briefIds.has(item.originBriefId)) ||
      // Historical rows without an origin Brief keep their legacy milestone.
      (item.originBriefId === null && item.milestoneId === milestoneId),
  );
}

export interface MilestoneProgress {
  readonly total: number;
  readonly done: number;
  readonly active: number;
  readonly percent: number;
}

export function milestoneProgress(
  items: readonly ApiItem[],
  briefs: readonly ApiBrief[],
  milestoneId: string,
): MilestoneProgress {
  const scoped = itemsForMilestone(items, briefs, milestoneId);
  const done = scoped.filter((item) => item.status === "done").length;
  const active = scoped.filter(
    (item) => item.status === "todo" || item.status === "in_progress",
  ).length;
  return {
    total: scoped.length,
    done,
    active,
    percent: percentOf(done, scoped.length),
  };
}

export function findMilestone(
  model: Readonly<ConsoleModel>,
  milestoneId: string | null,
): ApiMilestone | null {
  if (milestoneId === null) {
    return null;
  }
  return (
    dataOf(model.milestones).find(
      (milestone) => milestone.id === milestoneId,
    ) ?? null
  );
}

export function findItem(
  model: Readonly<ConsoleModel>,
  itemId: string | null,
): ApiItem | null {
  if (itemId === null) {
    return null;
  }
  return dataOf(model.items).find((item) => item.id === itemId) ?? null;
}

export function actorKindLabel(kind: string): string {
  return actorKindLabelOf(kind);
}

export function itemLink(
  projectId: string,
  itemId: string,
  className = "text-link",
): HTMLElement {
  return el("a", {
    class: className,
    text: itemId,
    attrs: { href: itemHash(projectId, itemId) },
  });
}