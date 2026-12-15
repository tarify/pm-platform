/**
 * entity-version application-level integration over PGlite and the real PmApplication.
 *
 * Covers the two acceptance scenarios that span Core, Storage and the Server
 * read-set assembly:
 * - concurrent item creation for the same Brief fails on the stale creation
 *   anchor instead of duplicating the requirement;
 * - publishing a drafted release re-scans the milestone items, so an item that
 *   changed after prepare fails the entity-version check.
 */
import { StorageError } from "@pm-platform/storage";
import { createPmApplication } from "@pm-platform/server";
import type {
  PmApplication,
  PmRequestContext,
  PmWriteContext,
} from "@pm-platform/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StorageFixture } from "./helpers/pglite-runner.js";
import { createStorageFixture } from "./helpers/pglite-runner.js";
import {
  CREATED,
  bootstrapInput,
  createIdentity,
} from "./helpers/fixtures.js";
import type { IdentityFixture } from "./helpers/fixtures.js";

let fixture: StorageFixture | undefined;
let identity: IdentityFixture;
let application: PmApplication;
let requestCount = 0;

beforeEach(async () => {
  fixture = await createStorageFixture();
  identity = createIdentity({ suffix: "entity-version" });
  await fixture.storage.bootstrapProject(bootstrapInput(identity));
  let clock = Date.parse(CREATED);
  let idCount = 0;
  application = createPmApplication({
    storage: fixture.storage,
    clock: () => {
      clock += 1000;
      return new Date(clock);
    },
    idGenerator: () => {
      idCount += 1;
      return `entity-version-id-${String(idCount)}`;
    },
  });
});

afterEach(async () => {
  await fixture?.cleanup();
  fixture = undefined;
});

function readContext(): PmRequestContext {
  requestCount += 1;
  return {
    actor: identity.principal,
    clientId: "client-entity-version",
    requestId: `request-entity-version-${String(requestCount)}`,
    correlationId: "correlation-entity-version",
  };
}

function writeContext(idempotencyKey: string): PmWriteContext {
  return { ...readContext(), idempotencyKey };
}

async function revision(): Promise<number> {
  const snapshot = await application.getProject(
    readContext(),
    identity.project.id,
  );
  return snapshot.revision;
}

interface CodedError {
  readonly code: string;
  readonly conflicts?: readonly {
    entityType: string;
    entityId: string;
    expectedVersion: number;
    actualVersion: number | null;
  }[];
}

async function captureError(promise: Promise<unknown>): Promise<CodedError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(StorageError);
    return error as CodedError;
  }
  throw new Error("Expected the command to fail.");
}

describe("entity-version application read sets", () => {
  it("keeps item creation from writing the Brief and still conflicts on a stale Brief anchor", async () => {
    const projectId = identity.project.id;
    await application.captureBrief(writeContext("entity-version-capture"), projectId, {
      expectedRevision: await revision(),
      id: "brief-1",
      title: "Requirement",
      statement: "Items follow the Brief but do not write it.",
    });
    await application.transitionBrief(
      writeContext("entity-version-shape"),
      projectId,
      "brief-1",
      {
        expectedRevision: await revision(),
        to: "shaped",
      },
    );
    const brief = await application.getEntity(
      readContext(),
      projectId,
      "brief",
      "brief-1",
    );
    const anchor = {
      entityType: "brief" as const,
      entityId: "brief-1",
      version: brief.version,
    };

    await application.createItem(writeContext("entity-version-item-first"), projectId, {
      expectedRevision: await revision(),
      expectedVersions: [anchor],
      originBriefId: "brief-1",
      id: "item-first",
      title: "First item",
    });

    // Brief-based release partitions: item.create no longer writes Brief.itemIds, so the Brief version
    // is unchanged and a second creation with the same anchor remains valid.
    await application.createItem(
      writeContext("entity-version-item-second"),
      projectId,
      {
        expectedRevision: await revision(),
        expectedVersions: [anchor],
        originBriefId: "brief-1",
        id: "item-second",
        title: "Second item",
      },
    );
    await expect(
      application.getEntity(
        readContext(),
        projectId,
        "item",
        "item-second",
      ),
    ).resolves.toMatchObject({ entityId: "item-second" });

    // A real Brief write bumps its version; the old anchor now conflicts.
    await application.updateBrief(
      writeContext("entity-version-brief-update"),
      projectId,
      "brief-1",
      {
        expectedRevision: await revision(),
        title: "Requirement updated",
      },
    );

    const error = await captureError(
      application.createItem(writeContext("entity-version-item-third"), projectId, {
        expectedRevision: await revision(),
        expectedVersions: [anchor],
        originBriefId: "brief-1",
        id: "item-third",
        title: "Third item",
      }),
    );
    expect(error.code).toBe("REVISION_CONFLICT");
    expect(error.conflicts).toEqual([
      {
        entityType: "brief",
        entityId: "brief-1",
        expectedVersion: anchor.version,
        actualVersion: anchor.version + 1,
      },
    ]);
    await expect(
      application.getEntity(readContext(), projectId, "item", "item-third"),
    ).rejects.toMatchObject({ code: "ENTITY_NOT_FOUND" });
  });

  it("rejects a publish when a milestone item changed after prepare", async () => {
    const projectId = identity.project.id;
    await application.createMilestone(
      writeContext("entity-version-milestone"),
      projectId,
      {
        expectedRevision: await revision(),
        id: "milestone-1",
        name: "Milestone",
      },
    );
    await application.captureBrief(
      writeContext("entity-version-rel-brief"),
      projectId,
      {
        expectedRevision: await revision(),
        id: "brief-1",
        title: "Release brief",
        statement: "Publishing re-checks the item snapshot.",
      },
    );
    for (const [index, status] of ["discussing", "shaped"].entries()) {
      await application.transitionBrief(
        writeContext(`entity-version-rel-brief-${String(index)}`),
        projectId,
        "brief-1",
        {
          expectedRevision: await revision(),
          to: status,
        },
      );
    }
    await application.createItem(writeContext("entity-version-rel-item"), projectId, {
      expectedRevision: await revision(),
      id: "release-item",
      title: "Release item",
      originBriefId: "brief-1",
    });
    await application.linkBrief(
      writeContext("entity-version-rel-link"),
      projectId,
      "brief-1",
      {
        expectedRevision: await revision(),
        milestoneId: "milestone-1",
      },
    );
    await application.transitionBrief(
      writeContext("entity-version-rel-adopt"),
      projectId,
      "brief-1",
      {
        expectedRevision: await revision(),
        to: "adopted",
      },
    );
    await application.transitionItem(
      writeContext("entity-version-rel-start"),
      projectId,
      "release-item",
      {
        expectedRevision: await revision(),
        to: "in_progress",
      },
    );
    await application.transitionItem(
      writeContext("entity-version-rel-done"),
      projectId,
      "release-item",
      {
        expectedRevision: await revision(),
        to: "done",
        completion: {
          resolution: "completed",
          evidenceRefs: ["commit:test"],
        },
      },
    );
    await application.prepareRelease(
      writeContext("entity-version-prepare"),
      projectId,
      {
        expectedRevision: await revision(),
        id: "release-1",
        milestoneId: "milestone-1",
        version: "1.0.0",
        includedBriefIds: ["brief-1"],
        excludedBriefs: [],
      },
    );
    const itemBefore = await application.getEntity(
      readContext(),
      projectId,
      "item",
      "release-item",
    );
    await application.updateItem(
      writeContext("entity-version-item-change"),
      projectId,
      "release-item",
      {
        expectedRevision: await revision(),
        title: "Release item renamed",
      },
    );
    const release = await application.getEntity(
      readContext(),
      projectId,
      "release",
      "release-1",
    );

    const error = await captureError(
      application.publishRelease(
        writeContext("entity-version-publish"),
        projectId,
        "release-1",
        {
          expectedRevision: await revision(),
          expectedVersions: [
            {
              entityType: "release",
              entityId: "release-1",
              version: release.version,
            },
            {
              entityType: "item",
              entityId: "release-item",
              version: itemBefore.version,
            },
          ],
        },
      ),
    );
    expect(error.code).toBe("REVISION_CONFLICT");
    expect(error.conflicts).toEqual([
      {
        entityType: "item",
        entityId: "release-item",
        expectedVersion: itemBefore.version,
        actualVersion: itemBefore.version + 1,
      },
    ]);
    const stored = await application.getEntity(
      readContext(),
      projectId,
      "release",
      "release-1",
    );
    expect((stored.data as { status: string }).status).toBe("prepared");
  });
});

describe("legacy items without originBriefId", () => {
  /**
   * Items imported before Brief-based release partitions carry no `originBriefId` key at all, so the
   * stored data yields `undefined` rather than `null`. The mutability guard must
   * treat both the same way; otherwise it calls Storage with an undefined
   * entityId and every historical item becomes impossible to transition.
   */
  it("transitions an item whose stored data has no originBriefId key", async () => {
    const projectId = identity.project.id;
    const legacyData = {
      id: "legacy-item",
      kind: "task",
      status: "todo",
      priority: "high",
      title: "Legacy item",
      objective: null,
      parentId: null,
      dependencies: [],
      milestoneId: "milestone-legacy",
      branch: null,
      acceptance: [],
      blocked: false,
      blockReason: null,
      completion: null,
      createdAt: CREATED,
      updatedAt: CREATED,
    };
    expect("originBriefId" in legacyData).toBe(false);

    const revisionBefore = await revision();
    await fixture!.storage.write({
      projectId,
      expectedRevision: revisionBefore,
      idempotencyKey: "legacy-item-insert",
      commandType: "item.create",
      action: "item.write",
      audit: identity.audit,
      eventId: "legacy-item-insert-event",
      occurredAt: CREATED,
      changes: [
        {
          op: "insert",
          entityType: "item",
          entityId: "legacy-item",
          data: legacyData,
          createdAt: CREATED,
          updatedAt: CREATED,
        },
      ],
    });

    const started = await application.transitionItem(
      writeContext("legacy-item-start"),
      projectId,
      "legacy-item",
      { expectedRevision: await revision(), to: "in_progress" },
    );
    expect(started.newRevision).toBeGreaterThan(0);

    const finished = await application.transitionItem(
      writeContext("legacy-item-done"),
      projectId,
      "legacy-item",
      {
        expectedRevision: await revision(),
        to: "done",
        completion: {
          resolution: "completed",
          evidenceRefs: ["commit:legacy"],
        },
      },
    );
    expect(finished.newRevision).toBeGreaterThan(started.newRevision);

    const record = await application.getEntity(
      readContext(),
      projectId,
      "item",
      "legacy-item",
    );
    expect((record.data as { status: string }).status).toBe("done");
  });

  it("still enforces Brief freezing for items that do carry originBriefId", async () => {
    const projectId = identity.project.id;
    await application.createMilestone(
      writeContext("legacy-guard-milestone"),
      projectId,
      { expectedRevision: await revision(), id: "milestone-frozen", name: "Frozen" },
    );
    await application.captureBrief(
      writeContext("legacy-guard-brief"),
      projectId,
      {
        expectedRevision: await revision(),
        id: "brief-frozen",
        title: "Frozen brief",
        statement: "Freezing still applies.",
      },
    );
    for (const [index, status] of ["discussing", "shaped"].entries()) {
      await application.transitionBrief(
        writeContext(`legacy-guard-shape-${String(index)}`),
        projectId,
        "brief-frozen",
        { expectedRevision: await revision(), to: status },
      );
    }
    await application.createItem(
      writeContext("legacy-guard-item"),
      projectId,
      {
        expectedRevision: await revision(),
        id: "owned-item",
        title: "Owned item",
        originBriefId: "brief-frozen",
      },
    );
    await application.linkBrief(
      writeContext("legacy-guard-link"),
      projectId,
      "brief-frozen",
      { expectedRevision: await revision(), milestoneId: "milestone-frozen" },
    );
    await application.transitionBrief(
      writeContext("legacy-guard-adopt"),
      projectId,
      "brief-frozen",
      { expectedRevision: await revision(), to: "adopted" },
    );
    await application.transitionItem(
      writeContext("legacy-guard-start"),
      projectId,
      "owned-item",
      { expectedRevision: await revision(), to: "in_progress" },
    );
    await application.transitionItem(
      writeContext("legacy-guard-done"),
      projectId,
      "owned-item",
      {
        expectedRevision: await revision(),
        to: "done",
        completion: { resolution: "completed", evidenceRefs: ["commit:owned"] },
      },
    );
    await application.prepareRelease(
      writeContext("legacy-guard-prepare"),
      projectId,
      {
        expectedRevision: await revision(),
        id: "release-frozen",
        milestoneId: "milestone-frozen",
        version: "1.0.0",
        includedBriefIds: ["brief-frozen"],
        excludedBriefs: [],
      },
    );
    await application.publishRelease(
      writeContext("legacy-guard-publish"),
      projectId,
      "release-frozen",
      { expectedRevision: await revision() },
    );

    let frozenCode: string | undefined;
    try {
      await application.transitionItem(
        writeContext("legacy-guard-reopen"),
        projectId,
        "owned-item",
        { expectedRevision: await revision(), to: "todo" },
      );
    } catch (error) {
      frozenCode = (error as { code?: string }).code;
    }
    expect(frozenCode).toBe("BRIEF_PUBLISHED_FROZEN");
  });
});

describe("Brief item projection", () => {
  it("derives itemIds on adoption even when the Brief already links a Decision", async () => {
    const projectId = identity.project.id;
    await application.captureBrief(writeContext("projection-capture"), projectId, {
      expectedRevision: await revision(),
      id: "brief-projection",
      title: "Projection",
      statement: "A Decision link must not suppress the item projection.",
    });
    await application.transitionBrief(
      writeContext("projection-shape"),
      projectId,
      "brief-projection",
      { expectedRevision: await revision(), to: "shaped" },
    );
    await application.recordDecision(writeContext("projection-decision"), projectId, {
      expectedRevision: await revision(),
      id: "decision-projection",
      title: "Decision for the projection",
      rationale: "Adoption must still derive items when a Decision is linked.",
      decidedAt: CREATED,
    });
    await application.linkBrief(
      writeContext("projection-link-decision"),
      projectId,
      "brief-projection",
      { expectedRevision: await revision(), decisionIds: ["decision-projection"] },
    );
    await application.createItem(writeContext("projection-item"), projectId, {
      expectedRevision: await revision(),
      id: "item-projection",
      title: "Projected item",
      originBriefId: "brief-projection",
    });
    await application.transitionBrief(
      writeContext("projection-adopt"),
      projectId,
      "brief-projection",
      { expectedRevision: await revision(), to: "adopted" },
    );

    const adopted = await application.getEntity(
      readContext(),
      projectId,
      "brief",
      "brief-projection",
    );
    expect(adopted.data).toMatchObject({
      itemIds: ["item-projection"],
      decisionIds: ["decision-projection"],
    });
  });

  it("repairs an empty projection when an adopted Brief is linked again", async () => {
    const projectId = identity.project.id;
    await application.captureBrief(writeContext("repair-capture"), projectId, {
      expectedRevision: await revision(),
      id: "brief-repair",
      title: "Repair",
      statement: "An item created after adoption still belongs to the Brief.",
    });
    await application.transitionBrief(
      writeContext("repair-shape"),
      projectId,
      "brief-repair",
      { expectedRevision: await revision(), to: "shaped" },
    );
    await application.recordDecision(writeContext("repair-decision"), projectId, {
      expectedRevision: await revision(),
      id: "decision-repair",
      title: "Decision for the repair",
      rationale: "Adoption before the item exists leaves the projection empty.",
      decidedAt: CREATED,
    });
    await application.linkBrief(
      writeContext("repair-link-decision"),
      projectId,
      "brief-repair",
      { expectedRevision: await revision(), decisionIds: ["decision-repair"] },
    );
    await application.transitionBrief(
      writeContext("repair-adopt"),
      projectId,
      "brief-repair",
      { expectedRevision: await revision(), to: "adopted" },
    );
    // Brief-based release partitions: item.create never writes the Brief, so the projection stays
    // empty until the next Brief write repairs it.
    await application.createItem(writeContext("repair-item"), projectId, {
      expectedRevision: await revision(),
      id: "item-repair",
      title: "Late item",
      originBriefId: "brief-repair",
    });
    const stale = await application.getEntity(
      readContext(),
      projectId,
      "brief",
      "brief-repair",
    );
    expect(stale.data).toMatchObject({ itemIds: [] });

    await application.createMilestone(writeContext("repair-milestone"), projectId, {
      expectedRevision: await revision(),
      id: "milestone-repair",
      name: "Repair milestone",
    });
    await application.linkBrief(writeContext("repair-link"), projectId, "brief-repair", {
      expectedRevision: await revision(),
      milestoneId: "milestone-repair",
    });

    const repaired = await application.getEntity(
      readContext(),
      projectId,
      "brief",
      "brief-repair",
    );
    expect(repaired.data).toMatchObject({ itemIds: ["item-repair"] });
    expect(repaired.version).toBeGreaterThan(stale.version);
  });
});

