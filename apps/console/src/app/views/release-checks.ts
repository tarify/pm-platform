import type { ApiBrief, ApiItem, ApiRelease } from "@pm-platform/sdk";

/**
 * The four pre-release self-checks of the 发布检查 card (I034 slice 3).
 *
 * Each check is a projection of data the console already holds, so the card
 * can state what is satisfied and what is not instead of showing four green
 * dots that assert nothing. The rules are deliberately literal:
 *
 * - an included item passes when it is done or carries a recorded block reason;
 * - an excluded item passes when its reason is not blank;
 * - the tag passes when it is the version, optionally prefixed with `v`;
 * - the milestone passes when no item in it is still blocked and open.
 *
 * Nothing here writes, and nothing invents a field the backend does not have.
 */

export type ReleaseCheckState = "ok" | "fail";

export interface ReleaseCheck {
  readonly id: string;
  readonly label: string;
  readonly state: ReleaseCheckState;
  /** Why the check passed or failed, in the user's language. */
  readonly detail: string;
}

function hasReason(value: string | null | undefined): boolean {
  return typeof value === "string" && value.trim() !== "";
}

function tagMatchesVersion(release: ApiRelease): boolean {
  const tag = release.tag.trim();
  return tag === release.version || tag === `v${release.version}`;
}

export function evaluateReleaseChecks(
  release: ApiRelease,
  items: readonly ApiItem[],
  briefs: readonly ApiBrief[],
): readonly ReleaseCheck[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  const briefMode =
    release.includedBriefIds !== undefined ||
    release.excludedBriefs !== undefined;
  const includedBriefIds = release.includedBriefIds ?? [];
  const excludedBriefs = release.excludedBriefs ?? [];
  const includedItemIds = briefMode
    ? items
        .filter(
          (item) =>
            item.originBriefId !== null &&
            includedBriefIds.includes(item.originBriefId),
        )
        .map((item) => item.id)
    : (release.includedItemIds ?? []);

  const included = includedItemIds.map((id) => byId.get(id) ?? null);
  const unresolved = included.filter(
    (item) =>
      item !== null && item.status !== "done" && !hasReason(item.blockReason),
  );
  const missing = includedItemIds.filter((id) => !byId.has(id));

  const blankReasons = briefMode
    ? excludedBriefs.filter((exclusion) => !hasReason(exclusion.reason))
    : (release.excludedItems ?? []).filter(
        (exclusion) => !hasReason(exclusion.reason),
      );
  const excludedCount = briefMode
    ? excludedBriefs.length
    : (release.excludedItems ?? []).length;

  const milestoneBriefIds = new Set(
    briefs
      .filter((brief) => brief.milestoneId === release.milestoneId)
      .map((brief) => brief.id),
  );
  const openBlocked = items.filter(
    (item) =>
      (item.originBriefId !== null
        ? milestoneBriefIds.has(item.originBriefId)
        : item.milestoneId === release.milestoneId) &&
      item.blocked &&
      item.status !== "done" &&
      item.status !== "cancelled",
  );

  return [
    {
      id: "included",
      label: "所有收录项已完成或有明确理由",
      state: unresolved.length === 0 && missing.length === 0 ? "ok" : "fail",
      detail:
        includedItemIds.length === 0
          ? "这个切片尚未收录任何工作项。"
          : unresolved.length === 0 && missing.length === 0
            ? `收录的 ${includedItemIds.length} 个工作项都已完成，或记录了阻塞理由。`
            : missing.length > 0
              ? `有 ${missing.length} 个收录项尚未载入，无法确认。`
              : `有 ${unresolved.length} 个收录项尚未完成，也没有记录阻塞理由。`,
    },
    {
      id: "excluded",
      label: "排除项均已填写理由",
      state: blankReasons.length === 0 ? "ok" : "fail",
      detail:
        excludedCount === 0
          ? "这个切片没有排除任何内容。"
          : blankReasons.length === 0
            ? `${excludedCount} 个${briefMode ? "排除需求" : "排除项"}都填写了理由。`
            : `有 ${blankReasons.length} 个排除项没有填写理由。`,
    },
    {
      id: "tag",
      label: "版本号与标签一致",
      state: tagMatchesVersion(release) ? "ok" : "fail",
      detail: tagMatchesVersion(release)
        ? `标签 ${release.tag} 与版本 ${release.version} 一致。`
        : `标签 ${release.tag} 与版本 ${release.version} 不一致。`,
    },
    {
      id: "blocked",
      label: "里程碑下没有遗留的阻塞项",
      state: openBlocked.length === 0 ? "ok" : "fail",
      detail:
        openBlocked.length === 0
          ? "里程碑下没有仍然阻塞的工作项。"
          : `里程碑下还有 ${openBlocked.length} 个工作项处于阻塞状态。`,
    },
  ];
}
