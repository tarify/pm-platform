import type { ConsoleModel } from "../../contracts.js";
import type { ApiRelease } from "@pm-platform/sdk";
import { dataOf, milestoneIdForItem } from "../../views/shared.js";
import { releaseItemPartition } from "./release-partition.js";
import { formatDate } from "../../ui/format.js";
import { statusLabel } from "../../ui/labels.js";
import { entityHash, type EntityRef } from "./links.js";

/**
 * The delivery lineage of one entity: source brief → item → milestone →
 * release (Console). It is a pure projection of the loaded collections; a
 * segment with no entity stays visible with an explicit empty label instead of
 * disappearing, so a gap in the chain is readable.
 *
 * Every entry points at one concrete entity (I031 AC02): items through their
 * stable deep link, the other three through their section plus an entity focus
 * request that the destination view applies.
 */

export type LineageFocus = EntityRef;

export type LineageKey = EntityRef["type"];

export interface LineageEntry {
  readonly id: string;
  readonly title: string;
  readonly href: string;
  readonly ref: EntityRef;
  readonly meta: string;
  readonly current: boolean;
}

export interface LineageSegment {
  readonly key: LineageKey;
  readonly label: string;
  readonly entries: readonly LineageEntry[];
  readonly total: number;
  readonly emptyText: string;
}

const MAX_ENTRIES = 3;

function toSegment<T extends { readonly id: string }>(
  key: LineageKey,
  label: string,
  ids: readonly string[],
  source: readonly T[],
  titleOf: (value: T) => string,
  metaOf: (value: T) => string,
  projectId: string,
  emptyText: string,
  focus: LineageFocus,
): LineageSegment {
  const entries = ids
    .map((id) => source.find((value) => value.id === id))
    .filter((value): value is T => value !== undefined)
    .map((value) => {
      const ref: EntityRef = { type: key, id: value.id };
      return {
        id: value.id,
        title: titleOf(value),
        meta: metaOf(value),
        href: entityHash(projectId, ref),
        ref,
        current: focus.type === key && focus.id === value.id,
      };
    });
  return {
    key,
    label,
    entries: entries.slice(0, MAX_ENTRIES),
    total: entries.length,
    emptyText,
  };
}

export function buildLineage(
  model: Readonly<ConsoleModel>,
  focus: LineageFocus,
): readonly LineageSegment[] {
  const projectId = model.projectId ?? "";
  const briefs = dataOf(model.briefs);
  const items = dataOf(model.items);
  const milestones = dataOf(model.milestones);
  const releases = dataOf(model.releases);

  const brief =
    focus.type === "brief"
      ? (briefs.find((entry) => entry.id === focus.id) ?? null)
      : null;
  const item =
    focus.type === "item"
      ? (items.find((entry) => entry.id === focus.id) ?? null)
      : null;
  const milestone =
    focus.type === "milestone"
      ? (milestones.find((entry) => entry.id === focus.id) ?? null)
      : null;
  const release =
    focus.type === "release"
      ? (releases.find((entry) => entry.id === focus.id) ?? null)
      : null;
  const partitionOf = (entry: ApiRelease) =>
    releaseItemPartition(entry, items);

  const briefIds =
    brief !== null
      ? [brief.id]
      : item !== null
        ? briefs
            .filter((entry) => entry.id === item.originBriefId)
            .map((entry) => entry.id)
        : milestone !== null
          ? briefs
              .filter((entry) => entry.milestoneId === milestone.id)
              .map((entry) => entry.id)
          : release !== null
            ? briefs
                .filter(
                  (entry) =>
                    entry.milestoneId === release.milestoneId ||
                    (release.includedBriefIds ?? []).includes(entry.id) ||
                    (release.excludedBriefs ?? []).some(
                      (excluded) => excluded.briefId === entry.id,
                    ) ||
                    items.some(
                      (candidate) =>
                        (candidate.originBriefId === entry.id ||
                          entry.itemIds.includes(candidate.id)) &&
                        (partitionOf(release).includedItemIds.includes(
                          candidate.id,
                        ) ||
                          partitionOf(release).excludedItems.some(
                            (excluded) => excluded.itemId === candidate.id,
                          )),
                    ),
                )
                .map((entry) => entry.id)
            : [];

  const itemIds =
    brief !== null
      ? [...brief.itemIds]
      : item !== null
        ? [item.id]
        : milestone !== null
          ? items
              .filter((entry) => {
                const container = briefs.find(
                  (brief) => brief.id === entry.originBriefId,
                );
                return container?.milestoneId === milestone.id;
              })
              .map((entry) => entry.id)
          : release !== null
            ? [
                ...new Set([
                  ...partitionOf(release).includedItemIds,
                  // The partition below lists excluded items as first-class
                  // entities, so the chain above it must show them too.
                  ...partitionOf(release).excludedItems.map(
                    (excluded) => excluded.itemId,
                  ),
                ]),
              ]
            : [];

  const milestoneIds =
    brief !== null
      ? brief.milestoneId === null
        ? []
        : [brief.milestoneId]
      : item !== null
        ? (() => {
            const milestoneId = milestoneIdForItem(item, briefs);
            return milestoneId === null ? [] : [milestoneId];
          })()
        : milestone !== null
          ? [milestone.id]
          : release !== null
            ? [release.milestoneId]
            : [];

  const releaseIds =
    release !== null
      ? [release.id]
      : item !== null
        ? releases
            .filter(
              (entry) =>
                partitionOf(entry).includedItemIds.includes(item.id) ||
                partitionOf(entry).excludedItems.some(
                  (excluded) => excluded.itemId === item.id,
                ),
            )
            .map((entry) => entry.id)
        : milestone !== null
          ? releases
              .filter((entry) => entry.milestoneId === milestone.id)
              .map((entry) => entry.id)
          : brief !== null
            ? releases
                .filter(
                  (entry) =>
                    entry.milestoneId === brief.milestoneId ||
                    (entry.includedBriefIds ?? []).includes(brief.id) ||
                    (entry.excludedBriefs ?? []).some(
                      (excluded) => excluded.briefId === brief.id,
                    ) ||
                    partitionOf(entry).includedItemIds.some((id) =>
                      brief.itemIds.includes(id),
                    ) ||
                    // A release that deliberately excluded one of the brief's
                    // items still belongs on the chain; the item rule above
                    // already treats exclusion as a link, so the brief rule
                    // must not drop it and leave a silent gap.
                    partitionOf(entry).excludedItems.some((excluded) =>
                      brief.itemIds.includes(excluded.itemId),
                    ),
                )
                .map((entry) => entry.id)
            : [];

  return [
    toSegment(
      "brief",
      "来源前置资产",
      briefIds,
      briefs,
      (value) => value.title,
      (value) => statusLabel(value.status),
      projectId,
      "暂无来源前置资产",
      focus,
    ),
    toSegment(
      "item",
      "工作项",
      itemIds,
      items,
      (value) => value.title,
      (value) => statusLabel(value.status),
      projectId,
      "暂无工作项",
      focus,
    ),
    toSegment(
      "milestone",
      "里程碑",
      milestoneIds,
      milestones,
      (value) => value.name,
      (value) =>
        `${statusLabel(value.status)} · 目标 ${formatDate(value.targetDate, "未设")}`,
      projectId,
      "未归属里程碑",
      focus,
    ),
    toSegment(
      "release",
      "发布",
      releaseIds,
      releases,
      (value) => value.version,
      (value) => statusLabel(value.status),
      projectId,
      "暂无发布",
      focus,
    ),
  ];
}
