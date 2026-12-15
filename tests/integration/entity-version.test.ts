/**
 * entity-version read-set concurrency over the PGlite Storage adapter.
 *
 * Covers: per-entity version increments, stale read-set rejection with entity
 * detail and rollback, version-only touch for creation anchors, unchanged
 * legacy expectedRevision behavior, and idempotent replay in read-set mode.
 */
import type { ReplayWriteInput, WriteRequest } from "@pm-platform/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StorageFixture } from "./helpers/pglite-runner.js";
import { createStorageFixture } from "./helpers/pglite-runner.js";
import {
  LATER,
  OCCURRED,
  bootstrapInput,
  createIdentity,
  itemInsert,
  itemReplace,
  readRevision,
} from "./helpers/fixtures.js";
import type { IdentityFixture } from "./helpers/fixtures.js";
import type { JsonObject } from "@pm-platform/storage";

let fixture: StorageFixture | undefined;

beforeEach(async () => {
  fixture = await createStorageFixture();
});

afterEach(async () => {
  await fixture?.cleanup();
  fixture = undefined;
});

function active(): StorageFixture {
  if (fixture === undefined) {
    throw new Error("Storage fixture is not initialized.");
  }
  return fixture;
}

async function bootstrap(identity: IdentityFixture): Promise<void> {
  await active().storage.bootstrapProject(bootstrapInput(identity));
}

interface ReadSetWriteOptions {
  readonly idempotencyKey: string;
  readonly eventId: string;
  readonly readSet: readonly {
    readonly entityType: "brief" | "item" | "milestone" | "release" | "decision";
    readonly entityId: string;
    readonly version: number;
  }[];
  readonly touch?: readonly {
    readonly entityType: "brief" | "item" | "milestone" | "release" | "decision";
    readonly entityId: string;
  }[];
  readonly changes?: WriteRequest["changes"];
  readonly commandInput?: JsonObject;
}

function readSetWrite(
  identity: IdentityFixture,
  options: ReadSetWriteOptions,
): WriteRequest {
  return {
    projectId: identity.project.id,
    readSet: options.readSet,
    ...(options.touch === undefined ? {} : { touch: options.touch }),
    idempotencyKey: options.idempotencyKey,
    commandType: "item.write",
    action: "item.write",
    audit: identity.audit,
    eventId: options.eventId,
    occurredAt: OCCURRED,
    changes: options.changes ?? [],
    ...(options.commandInput === undefined
      ? {}
      : { commandInput: options.commandInput }),
  };
}

function legacyWrite(
  identity: IdentityFixture,
  expectedRevision: number,
  idempotencyKey: string,
  entityId: string,
): WriteRequest {
  return {
    projectId: identity.project.id,
    expectedRevision,
    idempotencyKey,
    commandType: "item.write",
    action: "item.write",
    audit: identity.audit,
    eventId: `event-${idempotencyKey}`,
    occurredAt: OCCURRED,
    changes: [itemInsert(entityId)],
  };
}

async function entityVersion(
  identity: IdentityFixture,
  entityId: string,
): Promise<number> {
  const record = await active().storage.getEntity({
    projectId: identity.project.id,
    entityType: "item",
    entityId,
    audit: identity.audit,
  });
  return record.version;
}

describe("read-set concurrency (entity-version)", () => {
  it("allows unrelated entities to commit while versions advance", async () => {
    const identity = createIdentity();
    await bootstrap(identity);

    const first = await active().storage.write(
      readSetWrite(identity, {
        idempotencyKey: "insert-a",
        eventId: "event-a",
        readSet: [],
        changes: [itemInsert("item-a")],
      }),
    );
    const second = await active().storage.write(
      readSetWrite(identity, {
        idempotencyKey: "insert-b",
        eventId: "event-b",
        readSet: [],
        changes: [itemInsert("item-b")],
      }),
    );

    expect(first.newRevision).toBe(2);
    expect(second.newRevision).toBe(3);
    expect(await readRevision(active().db, identity.project.id)).toBe(3);
    expect(await entityVersion(identity, "item-a")).toBe(1);
    expect(await entityVersion(identity, "item-b")).toBe(1);
  });

  it("increments the version on replace and rejects a stale read set", async () => {
    const identity = createIdentity();
    await bootstrap(identity);
    await active().storage.write(
      readSetWrite(identity, {
        idempotencyKey: "insert-a",
        eventId: "event-a",
        readSet: [],
        changes: [itemInsert("item-a")],
      }),
    );

    const replaced = await active().storage.write(
      readSetWrite(identity, {
        idempotencyKey: "replace-a",
        eventId: "event-replace-a",
        readSet: [{ entityType: "item", entityId: "item-a", version: 1 }],
        changes: [itemReplace("item-a", { updatedAt: LATER })],
      }),
    );
    expect(replaced.newRevision).toBe(3);
    expect(await entityVersion(identity, "item-a")).toBe(2);

    const revisionBefore = await readRevision(active().db, identity.project.id);
    let conflict: unknown;
    try {
      await active().storage.write(
        readSetWrite(identity, {
          idempotencyKey: "replace-stale",
          eventId: "event-replace-stale",
          readSet: [{ entityType: "item", entityId: "item-a", version: 1 }],
          changes: [itemReplace("item-a", { title: "Stale", updatedAt: LATER })],
        }),
      );
    } catch (error) {
      conflict = error;
    }
    expect(conflict).toMatchObject({
      code: "REVISION_CONFLICT",
      conflicts: [
        {
          entityType: "item",
          entityId: "item-a",
          expectedVersion: 1,
          actualVersion: 2,
        },
      ],
    });
    expect(await readRevision(active().db, identity.project.id)).toBe(
      revisionBefore,
    );
    const record = await active().storage.getEntity({
      projectId: identity.project.id,
      entityType: "item",
      entityId: "item-a",
      audit: identity.audit,
    });
    expect(record.data["title"]).not.toBe("Stale");
    expect(record.version).toBe(2);
  });

  it("bumps only the version for creation anchors", async () => {
    const identity = createIdentity();
    await bootstrap(identity);
    await active().storage.write(
      readSetWrite(identity, {
        idempotencyKey: "insert-anchor",
        eventId: "event-anchor",
        readSet: [],
        changes: [itemInsert("anchor")],
      }),
    );

    const result = await active().storage.write(
      readSetWrite(identity, {
        idempotencyKey: "insert-child",
        eventId: "event-child",
        readSet: [{ entityType: "item", entityId: "anchor", version: 1 }],
        touch: [{ entityType: "item", entityId: "anchor" }],
        changes: [itemInsert("child")],
      }),
    );

    expect(result.newRevision).toBe(3);
    expect(await entityVersion(identity, "anchor")).toBe(2);
    expect(await entityVersion(identity, "child")).toBe(1);
  });

  it("keeps the legacy project-revision gate unchanged", async () => {
    const identity = createIdentity();
    await bootstrap(identity);

    await active().storage.write(
      legacyWrite(identity, 1, "legacy-first", "legacy-a"),
    );
    let conflict: unknown;
    try {
      await active().storage.write(
        legacyWrite(identity, 1, "legacy-second", "legacy-b"),
      );
    } catch (error) {
      conflict = error;
    }
    expect(conflict).toMatchObject({
      code: "REVISION_CONFLICT",
      expectedRevision: 1,
      actualRevision: 2,
    });
  });

  it("replays the same read-set command without a second commit", async () => {
    const identity = createIdentity();
    await bootstrap(identity);
    const commandInput: JsonObject = { op: "insert", id: "replay-a" };
    const request = readSetWrite(identity, {
      idempotencyKey: "replay-key",
      eventId: "event-replay",
      readSet: [],
      changes: [itemInsert("replay-a")],
      commandInput,
    });

    const first = await active().storage.write(request);
    const retry = await active().storage.write({
      ...request,
      eventId: "event-replay-retry",
      occurredAt: LATER,
    });

    expect(first.idempotentReplay).toBe(false);
    expect(retry.idempotentReplay).toBe(true);
    expect(retry.newRevision).toBe(first.newRevision);
    expect(await readRevision(active().db, identity.project.id)).toBe(2);

    const replayInput: ReplayWriteInput = {
      projectId: identity.project.id,
      idempotencyKey: "replay-key",
      commandType: request.commandType,
      action: request.action,
      audit: identity.audit,
      commandInput,
    };
    const replayed = await active().storage.replayWrite(replayInput);
    expect(replayed?.newRevision).toBe(first.newRevision);

    let conflict: unknown;
    try {
      await active().storage.write({
        ...request,
        commandInput: { op: "insert", id: "different" },
      });
    } catch (error) {
      conflict = error;
    }
    expect(conflict).toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });
});
