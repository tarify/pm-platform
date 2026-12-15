import {
  DomainError,
  requireId,
  requireText,
  requireUtcTimestamp,
  uniqueIds,
  type EntityId,
  type IsoUtcTimestamp,
} from "./common.js";
import type { Brief } from "./brief.js";
import type { Item } from "./item.js";
import { releaseMilestone, type Milestone } from "./milestone.js";

const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/u;

export type ReleaseStatus = "prepared" | "published" | "discarded";

/** Legacy item-level exclusion kept readable for legacy releases. */
export interface ReleaseExclusion {
  itemId: string;
  reason: string;
}

export interface ReleaseBriefExclusion {
  briefId: string;
  reason: string;
}

export interface Release {
  id: string;
  milestoneId: string;
  version: string;
  tag: string;
  notes: string | null;
  status: ReleaseStatus;
  /** Brief-based release partitions brief partition. Absent on releases prepared before it. */
  includedBriefIds?: readonly string[];
  excludedBriefs?: readonly ReleaseBriefExclusion[];
  /** Legacy entity-version item partition; empty on new releases. */
  includedItemIds: readonly string[];
  excludedItems: readonly ReleaseExclusion[];
  createdAt: IsoUtcTimestamp;
  updatedAt: IsoUtcTimestamp;
}

export interface PrepareReleaseInput {
  id: string;
  milestone: Milestone;
  /** Every Brief currently assigned to the milestone. */
  briefs: readonly Brief[];
  /** The complete item snapshot used to derive each Brief's delivery state. */
  items: readonly Item[];
  /** Every existing release in the project; used for uniqueness checks. */
  existingReleases: readonly Release[];
  version: string;
  tag?: string;
  notes?: string | null;
  includedBriefIds: readonly string[];
  excludedBriefs: readonly ReleaseBriefExclusion[];
  createdAt: IsoUtcTimestamp;
}

function requireSemVer(value: unknown): string {
  if (typeof value !== "string" || !SEMVER_PATTERN.test(value)) {
    throw new DomainError(
      "INVALID_SEMVER",
      "version must be a complete SemVer 2.0 version without a v prefix.",
      "version",
    );
  }
  return value;
}

function requireArray(
  value: unknown,
  code: string,
  message: string,
  field: string,
): void {
  if (!Array.isArray(value)) {
    throw new DomainError(code, message, field);
  }
}

function indexBriefs(
  briefs: readonly Brief[],
  milestoneId: string,
): ReadonlyMap<string, Brief> {
  requireArray(
    briefs,
    "INVALID_RELEASE_SNAPSHOT",
    "briefs must be the complete brief snapshot array.",
    "briefs",
  );
  const snapshot = new Map<string, Brief>();
  for (const [index, brief] of briefs.entries()) {
    if (typeof brief !== "object" || brief === null) {
      throw new DomainError(
        "INVALID_RELEASE_SNAPSHOT",
        `briefs[${index}] must be a brief.`,
        "briefs",
      );
    }
    const id = requireId(brief.id, `briefs[${index}].id`);
    if (snapshot.has(id)) {
      throw new DomainError(
        "DUPLICATE_ID",
        "briefs must not contain duplicate IDs.",
        "briefs",
      );
    }
    if (brief.milestoneId !== milestoneId) {
      throw new DomainError(
        "RELEASE_BRIEF_OUTSIDE_MILESTONE",
        `Brief ${id} does not belong to milestone ${milestoneId}.`,
        "briefs",
      );
    }
    snapshot.set(id, brief);
  }
  return snapshot;
}

function indexItems(items: readonly Item[]): ReadonlyMap<string, Item> {
  requireArray(
    items,
    "INVALID_RELEASE_SNAPSHOT",
    "items must be the complete item snapshot array.",
    "items",
  );
  const snapshot = new Map<string, Item>();
  for (const [index, item] of items.entries()) {
    if (typeof item !== "object" || item === null) {
      throw new DomainError(
        "INVALID_RELEASE_SNAPSHOT",
        `items[${index}] must be an item.`,
        "items",
      );
    }
    const id = requireId(item.id, `items[${index}].id`);
    if (snapshot.has(id)) {
      throw new DomainError(
        "DUPLICATE_ID",
        "items must not contain duplicate IDs.",
        "items",
      );
    }
    snapshot.set(id, item);
  }
  return snapshot;
}

function requireExistingReleases(
  existingReleases: readonly Release[],
): readonly Release[] {
  if (!Array.isArray(existingReleases)) {
    throw new DomainError(
      "INVALID_RELEASE_SNAPSHOT",
      "existingReleases must be the complete release snapshot array.",
      "existingReleases",
    );
  }
  const list = existingReleases as readonly Release[];
  for (const [index, release] of list.entries()) {
    if (typeof release !== "object" || release === null) {
      throw new DomainError(
        "INVALID_RELEASE_SNAPSHOT",
        `existingReleases[${index}] must be a release.`,
        "existingReleases",
      );
    }
  }
  return list;
}

function assertReleaseIsUnique(
  existingReleases: readonly Release[],
  milestoneId: string,
  tag: string,
): void {
  for (const release of existingReleases) {
    if (release.status === "discarded") {
      continue;
    }
    if (release.milestoneId === milestoneId) {
      throw new DomainError(
        "RELEASE_MILESTONE_HAS_RELEASE",
        `Milestone ${milestoneId} already has release ${release.id} (${release.tag}).`,
        "milestone.id",
      );
    }
    if (release.tag === tag) {
      throw new DomainError(
        "RELEASE_TAG_CONFLICT",
        `Tag ${tag} is already used by release ${release.id}.`,
        "tag",
      );
    }
  }
}

function normalizeBriefExclusions(
  excludedBriefs: readonly ReleaseBriefExclusion[],
): readonly ReleaseBriefExclusion[] {
  requireArray(
    excludedBriefs,
    "INVALID_EXCLUSIONS",
    "excludedBriefs must be an array.",
    "excludedBriefs",
  );
  const normalized: ReleaseBriefExclusion[] = [];
  const seen = new Set<string>();
  for (const [index, exclusion] of excludedBriefs.entries()) {
    if (typeof exclusion !== "object" || exclusion === null) {
      throw new DomainError(
        "INVALID_EXCLUSIONS",
        `excludedBriefs[${index}] must be an exclusion.`,
        "excludedBriefs",
      );
    }
    const briefId = requireId(
      exclusion.briefId,
      `excludedBriefs[${index}].briefId`,
    );
    if (seen.has(briefId)) {
      throw new DomainError(
        "DUPLICATE_ID",
        "excludedBriefs must not contain duplicate brief IDs.",
        "excludedBriefs",
      );
    }
    seen.add(briefId);
    normalized.push({
      briefId,
      reason: requireText(
        exclusion.reason,
        `excludedBriefs[${index}].reason`,
      ),
    });
  }
  return normalized;
}

function assertBriefPartition(
  briefs: ReadonlyMap<string, Brief>,
  items: ReadonlyMap<string, Item>,
  includedBriefIds: readonly string[],
  excludedBriefs: readonly ReleaseBriefExclusion[],
): void {
  const included = new Set<string>();
  const excluded = new Set<string>();
  for (const exclusion of excludedBriefs) {
    excluded.add(exclusion.briefId);
  }

  for (const briefId of includedBriefIds) {
    if (included.has(briefId)) {
      throw new DomainError(
        "DUPLICATE_ID",
        "includedBriefIds must not contain duplicate IDs.",
        "includedBriefIds",
      );
    }
    if (excluded.has(briefId)) {
      throw new DomainError(
        "RELEASE_ITEM_INCLUDED_AND_EXCLUDED",
        `Brief ${briefId} cannot be both included and excluded.`,
        "includedBriefIds",
      );
    }
    if (!briefs.has(briefId)) {
      throw new DomainError(
        "RELEASE_UNKNOWN_ITEM",
        `Included brief ${briefId} is not in the milestone brief snapshot.`,
        "includedBriefIds",
      );
    }
    included.add(briefId);
  }

  for (const exclusion of excludedBriefs) {
    if (!briefs.has(exclusion.briefId)) {
      throw new DomainError(
        "RELEASE_UNKNOWN_ITEM",
        `Excluded brief ${exclusion.briefId} is not in the milestone brief snapshot.`,
        "excludedBriefs",
      );
    }
  }

  for (const briefId of briefs.keys()) {
    if (!included.has(briefId) && !excluded.has(briefId)) {
      throw new DomainError(
        "RELEASE_PARTITION_INCOMPLETE",
        `Snapshot brief ${briefId} is neither included nor excluded.`,
        "includedBriefIds",
      );
    }
  }

  const itemsByBrief = new Map<string, Item[]>();
  for (const item of items.values()) {
    if (item.originBriefId === null) {
      continue;
    }
    const group = itemsByBrief.get(item.originBriefId);
    if (group === undefined) {
      itemsByBrief.set(item.originBriefId, [item]);
    } else {
      group.push(item);
    }
  }

  for (const briefId of includedBriefIds) {
    const group = itemsByBrief.get(briefId) ?? [];
    if (group.length === 0) {
      throw new DomainError(
        "RELEASE_INCLUDED_BRIEF_EMPTY",
        `Included brief ${briefId} has no work items.`,
        "includedBriefIds",
      );
    }
    for (const item of group) {
      if (item.status !== "done") {
        throw new DomainError(
          "RELEASE_INCLUDED_ITEM_NOT_DONE",
          `Included brief ${briefId} has item ${item.id} in ${item.status}, not done.`,
          "includedBriefIds",
        );
      }
    }
  }
}

export function prepareRelease(input: PrepareReleaseInput): Release {
  const id: EntityId = requireId(input.id, "id");
  const version = requireSemVer(input.version);
  const tag =
    input.tag === undefined ? `v${version}` : requireText(input.tag, "tag");
  const notes =
    input.notes === undefined || input.notes === null
      ? null
      : requireText(input.notes, "notes");
  const createdAt = requireUtcTimestamp(input.createdAt, "createdAt");

  const milestoneId = requireId(input.milestone.id, "milestone.id");
  if (input.milestone.status !== "open") {
    throw new DomainError(
      "RELEASE_MILESTONE_NOT_OPEN",
      `A release can only be prepared for an open milestone, not ${input.milestone.status}.`,
      "milestone.status",
    );
  }

  const existingReleases = requireExistingReleases(input.existingReleases);
  assertReleaseIsUnique(existingReleases, milestoneId, tag);

  const briefs = indexBriefs(input.briefs, milestoneId);
  const items = indexItems(input.items);
  const includedBriefIds = uniqueIds(
    input.includedBriefIds,
    "includedBriefIds",
  );
  const excludedBriefs = normalizeBriefExclusions(input.excludedBriefs);
  assertBriefPartition(briefs, items, includedBriefIds, excludedBriefs);

  return {
    id,
    milestoneId,
    version,
    tag,
    notes,
    status: "prepared",
    includedBriefIds: [...includedBriefIds],
    excludedBriefs: excludedBriefs.map((exclusion) => ({
      briefId: exclusion.briefId,
      reason: exclusion.reason,
    })),
    includedItemIds: [],
    excludedItems: [],
    createdAt,
    updatedAt: createdAt,
  };
}

export interface PublishReleaseInput {
  release: Release;
  milestone: Milestone;
  /** The current complete Brief snapshot of the release's milestone. */
  briefs: readonly Brief[];
  /** The current complete Item snapshot. */
  items: readonly Item[];
  now: IsoUtcTimestamp;
}

export interface PublishReleaseResult {
  readonly release: Release;
  readonly milestone: Milestone;
}

export interface DiscardReleaseInput {
  release: Release;
  now: IsoUtcTimestamp;
}

function assertReleaseIsPrepared(release: Release): void {
  if (release.status === "published") {
    throw new DomainError(
      "RELEASE_ALREADY_PUBLISHED",
      `Release ${release.id} is already published.`,
      "release.status",
    );
  }
  if (release.status !== "prepared") {
    throw new DomainError(
      "RELEASE_NOT_PREPARED",
      `Only a prepared release can change state, not ${release.status}.`,
      "release.status",
    );
  }
}

/**
 * Owner-confirmed publish of one prepared slice (release ownership, Brief-based release partitions).
 *
 * Publish flips the release to `published` and freezes its open milestone as
 * `released` in one command. It deliberately does not touch items, tags, the
 * Outbox or deployments. The exact Brief partition
 * is re-checked against the current snapshot so a Brief or item added after
 * prepare fails here instead of publishing a stale slice.
 */
export function publishRelease(
  input: PublishReleaseInput,
): PublishReleaseResult {
  const now = requireUtcTimestamp(input.now, "now");
  const release = input.release;
  requireId(release.id, "release.id");
  const milestoneId = requireId(release.milestoneId, "release.milestoneId");
  assertReleaseIsPrepared(release);
  if (
    release.includedBriefIds === undefined ||
    release.excludedBriefs === undefined
  ) {
    throw new DomainError(
      "RELEASE_LEGACY_NOT_PUBLISHABLE",
      "A release prepared before Brief-based release partitions must be discarded and prepared again.",
      "release.id",
    );
  }

  const milestone = input.milestone;
  if (requireId(milestone.id, "milestone.id") !== milestoneId) {
    throw new DomainError(
      "RELEASE_MILESTONE_MISMATCH",
      `Release ${release.id} belongs to milestone ${milestoneId}, not ${milestone.id}.`,
      "milestone.id",
    );
  }
  if (milestone.status !== "open") {
    throw new DomainError(
      "RELEASE_MILESTONE_NOT_OPEN",
      `A release can only be published for an open milestone, not ${milestone.status}.`,
      "milestone.status",
    );
  }

  const briefs = indexBriefs(input.briefs, milestoneId);
  const items = indexItems(input.items);
  assertBriefPartition(
    briefs,
    items,
    release.includedBriefIds,
    release.excludedBriefs,
  );

  return {
    release: {
      ...release,
      status: "published",
      updatedAt: now,
    },
    milestone: releaseMilestone(milestone, { updatedAt: now }),
  };
}

/**
 * Owner-confirmed discard of a prepared slice. The milestone stays open and is
 * immediately eligible for a new prepare.
 */
export function discardRelease(input: DiscardReleaseInput): Release {
  const now = requireUtcTimestamp(input.now, "now");
  assertReleaseIsPrepared(input.release);
  return {
    ...input.release,
    status: "discarded",
    updatedAt: now,
  };
}
