import type { ApiItem, ApiRelease } from "@pm-platform/sdk";

/**
 * Brief-based release partitions: new releases partition Briefs, older slices partitioned Items.
 * Display code reads one normalized view while keeping the legacy arrays
 * read-only for historical slices.
 */
export interface ReleaseItemPartition {
  readonly briefMode: boolean;
  readonly includedItemIds: readonly string[];
  readonly excludedItems: readonly { readonly itemId: string; readonly reason: string }[];
}

export function releaseItemPartition(
  release: ApiRelease,
  items: readonly ApiItem[],
): ReleaseItemPartition {
  const briefMode =
    release.includedBriefIds !== undefined ||
    release.excludedBriefs !== undefined;
  if (!briefMode) {
    return {
      briefMode: false,
      includedItemIds: release.includedItemIds ?? [],
      excludedItems: release.excludedItems ?? [],
    };
  }
  const includedBriefIds = new Set(release.includedBriefIds ?? []);
  const excludedBriefs = new Map(
    (release.excludedBriefs ?? []).map((entry) => [entry.briefId, entry.reason]),
  );
  const includedItemIds: string[] = [];
  const excludedItems: { itemId: string; reason: string }[] = [];
  for (const item of items) {
    if (item.originBriefId === null) {
      continue;
    }
    if (includedBriefIds.has(item.originBriefId)) {
      includedItemIds.push(item.id);
    } else if (excludedBriefs.has(item.originBriefId)) {
      excludedItems.push({
        itemId: item.id,
        reason: excludedBriefs.get(item.originBriefId) ?? "",
      });
    }
  }
  return { briefMode: true, includedItemIds, excludedItems };
}
