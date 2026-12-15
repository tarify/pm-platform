import { describe, expect, it } from "vitest";
import type { Brief } from "./brief.js";
import { DomainError } from "./common.js";
import type { Item } from "./item.js";
import type { Milestone } from "./milestone.js";
import {
  type PrepareReleaseInput,
  type Release,
  discardRelease,
  prepareRelease,
  publishRelease,
} from "./release.js";

const CREATED_AT = "2026-12-02T10:00:00.000Z";
const PUBLISHED_AT = "2026-12-03T10:00:00.000Z";

function expectDomainError(
  action: () => unknown,
  code: string,
  field?: string,
): void {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DomainError);
  if (!(caught instanceof DomainError)) {
    throw new Error(`Expected DomainError with code ${code}.`);
  }
  expect(caught.code).toBe(code);
  if (field !== undefined) {
    expect(caught.field).toBe(field);
  }
}

function makeMilestone(overrides: Partial<Milestone> = {}): Milestone {
  return {
    id: "milestone-1",
    name: "M1",
    objective: null,
    targetDate: null,
    status: "open",
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    ...overrides,
  };
}

function makeBrief(overrides: Partial<Brief> = {}): Brief {
  return {
    id: "brief-1",
    title: "Brief",
    statement: "Statement",
    summary: null,
    status: "adopted",
    expectations: [],
    itemIds: [],
    decisionIds: [],
    milestoneId: "milestone-1",
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    ...overrides,
  };
}

function makeItem(overrides: Partial<Item> = {}): Item {
  return {
    id: "item-1",
    kind: "task",
    status: "done",
    priority: "medium",
    title: "Item",
    objective: null,
    parentId: null,
    dependencies: [],
    milestoneId: null,
    originBriefId: "brief-1",
    branch: null,
    acceptance: [],
    blocked: false,
    blockReason: null,
    completion: {
      resolution: "completed",
      evidenceRefs: ["evidence-1"],
      duplicateOf: null,
      closedAt: CREATED_AT,
    },
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    ...overrides,
  };
}

function makePrepareInput(
  overrides: Partial<PrepareReleaseInput> = {},
): PrepareReleaseInput {
  return {
    id: "release-1",
    milestone: makeMilestone(),
    briefs: [makeBrief()],
    items: [makeItem()],
    existingReleases: [],
    version: "1.2.3",
    includedBriefIds: ["brief-1"],
    excludedBriefs: [],
    createdAt: CREATED_AT,
    ...overrides,
  };
}

function makeExistingRelease(overrides: Partial<Release> = {}): Release {
  return {
    id: "release-existing",
    milestoneId: "milestone-existing",
    version: "1.0.0",
    tag: "v1.0.0",
    notes: null,
    status: "prepared",
    includedItemIds: [],
    excludedItems: [],
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    ...overrides,
  };
}

describe("prepareRelease", () => {
  it("partitions a milestone by brief and derives item readiness", () => {
    const release = prepareRelease(
      makePrepareInput({
        briefs: [
          makeBrief({ id: "brief-1" }),
          makeBrief({ id: "brief-2" }),
        ],
        items: [
          makeItem({ id: "item-1", originBriefId: "brief-1" }),
          makeItem({
            id: "item-2",
            originBriefId: "brief-2",
            status: "in_progress",
          }),
        ],
        includedBriefIds: ["brief-1"],
        excludedBriefs: [{ briefId: "brief-2", reason: " Deferred " }],
      }),
    );

    expect(release).toEqual({
      id: "release-1",
      milestoneId: "milestone-1",
      version: "1.2.3",
      tag: "v1.2.3",
      notes: null,
      status: "prepared",
      includedBriefIds: ["brief-1"],
      excludedBriefs: [{ briefId: "brief-2", reason: "Deferred" }],
      includedItemIds: [],
      excludedItems: [],
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
    });
  });

  it("blocks an included brief with no items or unfinished items", () => {
    expectDomainError(
      () =>
        prepareRelease(
          makePrepareInput({
            items: [],
          }),
        ),
      "RELEASE_INCLUDED_BRIEF_EMPTY",
      "includedBriefIds",
    );
    expectDomainError(
      () =>
        prepareRelease(
          makePrepareInput({
            items: [makeItem({ status: "in_progress" })],
          }),
        ),
      "RELEASE_INCLUDED_ITEM_NOT_DONE",
      "includedBriefIds",
    );
  });

  it("requires an exact, non-overlapping brief partition", () => {
    expectDomainError(
      () =>
        prepareRelease(
          makePrepareInput({
            briefs: [makeBrief({ id: "brief-1" }), makeBrief({ id: "brief-2" })],
          }),
        ),
      "RELEASE_PARTITION_INCOMPLETE",
    );
    expectDomainError(
      () =>
        prepareRelease(
          makePrepareInput({
            excludedBriefs: [{ briefId: "brief-1", reason: "No" }],
          }),
        ),
      "RELEASE_ITEM_INCLUDED_AND_EXCLUDED",
    );
    expectDomainError(
      () =>
        prepareRelease(
          makePrepareInput({
            includedBriefIds: ["brief-unknown"],
          }),
        ),
      "RELEASE_UNKNOWN_ITEM",
    );
    expectDomainError(
      () =>
        prepareRelease(
          makePrepareInput({
            excludedBriefs: [
              { briefId: "brief-1", reason: "A" },
              { briefId: "brief-1", reason: "B" },
            ],
            includedBriefIds: [],
          }),
        ),
      "DUPLICATE_ID",
    );
  });

  it("rejects briefs outside the milestone and frozen milestones", () => {
    expectDomainError(
      () =>
        prepareRelease(
          makePrepareInput({
            briefs: [makeBrief({ milestoneId: "milestone-2" })],
          }),
        ),
      "RELEASE_BRIEF_OUTSIDE_MILESTONE",
    );
    expectDomainError(
      () =>
        prepareRelease(
          makePrepareInput({
            milestone: makeMilestone({ status: "released" }),
          }),
        ),
      "RELEASE_MILESTONE_NOT_OPEN",
    );
  });

  it("keeps one live release per milestone and one tag per project", () => {
    expectDomainError(
      () =>
        prepareRelease(
          makePrepareInput({
            existingReleases: [
              makeExistingRelease({ milestoneId: "milestone-1" }),
            ],
          }),
        ),
      "RELEASE_MILESTONE_HAS_RELEASE",
    );
    expectDomainError(
      () =>
        prepareRelease(
          makePrepareInput({
            existingReleases: [makeExistingRelease({ tag: "v1.2.3" })],
          }),
        ),
      "RELEASE_TAG_CONFLICT",
    );
  });
});

describe("publishRelease", () => {
  it("rechecks the partition and freezes the milestone", () => {
    const release = prepareRelease(makePrepareInput());
    const published = publishRelease({
      release,
      milestone: makeMilestone(),
      briefs: [makeBrief()],
      items: [makeItem()],
      now: PUBLISHED_AT,
    });

    expect(published.release.status).toBe("published");
    expect(published.release.updatedAt).toBe(PUBLISHED_AT);
    expect(published.milestone.status).toBe("released");
  });

  it("fails when the milestone drifted after prepare", () => {
    const release = prepareRelease(makePrepareInput());
    expectDomainError(
      () =>
        publishRelease({
          release,
          milestone: makeMilestone(),
          briefs: [
            makeBrief({ id: "brief-1" }),
            makeBrief({ id: "brief-2" }),
          ],
          items: [
            makeItem(),
            makeItem({ id: "item-2", originBriefId: "brief-2" }),
          ],
          now: PUBLISHED_AT,
        }),
      "RELEASE_PARTITION_INCOMPLETE",
    );
  });

  it("requires legacy item-partition releases to be reprepared", () => {
    expectDomainError(
      () =>
        publishRelease({
          release: makeExistingRelease({ milestoneId: "milestone-1" }),
          milestone: makeMilestone(),
          briefs: [makeBrief()],
          items: [makeItem()],
          now: PUBLISHED_AT,
        }),
      "RELEASE_LEGACY_NOT_PUBLISHABLE",
    );
  });
});

describe("discardRelease", () => {
  it("marks a prepared release discarded without touching the milestone", () => {
    const release = prepareRelease(makePrepareInput());
    const discarded = discardRelease({ release, now: PUBLISHED_AT });
    expect(discarded.status).toBe("discarded");
    expect(discarded.milestoneId).toBe("milestone-1");
  });
});
