/**
 * Command-level idempotent replay (HTTP API) over the PGlite Storage adapter.
 *
 * Covers the acceptance gate: a re-derived command with different eventId,
 * occurredAt and entity timestamps replays the original response; replay still
 * returns the original revision/audit event after the entity keeps changing;
 * different commandInput/commandType conflicts; revoked permissions cannot
 * replay; misses return null; bootstrap behaves for missing/first/retry/
 * unauthorized cases; legacy no-commandInput hashes keep the M1 contract.
 */
import {
  createPrincipal,
  createProject,
  grantMembership,
} from "@pm-platform/core";
import type { Principal, ProjectAction } from "@pm-platform/core";
import type {
  BootstrapProjectInput,
  BootstrapResult,
  JsonObject,
  ReplayBootstrapInput,
  ReplayWriteInput,
  ResolveAuthenticatedPrincipalInput,
  WriteRequest,
} from "@pm-platform/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StorageFixture } from "./helpers/pglite-runner.js";
import { createStorageFixture } from "./helpers/pglite-runner.js";
import {
  CREATED,
  LATER,
  OCCURRED,
  bootstrapInput,
  countRows,
  createAudit,
  createIdentity,
  insertPrincipalRow,
  insertUserWithRole,
  itemInsert,
  itemReplace,
  outboxEvent,
  readRevision,
  revokeMembershipRow,
  writeInput,
} from "./helpers/fixtures.js";
import type {
  AuditOptions,
  BootstrapOptions,
  IdentityFixture,
  RoleFixture,
  WriteOptions,
} from "./helpers/fixtures.js";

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

interface CodedError {
  readonly code: string;
  readonly message: string;
}

async function expectErrorCode(
  promise: Promise<unknown>,
  code: string,
): Promise<CodedError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toHaveProperty("code", code);
    return error as CodedError;
  }
  throw new Error(`Expected error code ${code}.`);
}

function requireResult<T>(value: T | null): T {
  if (value === null) {
    throw new Error("Expected a replay result, received null.");
  }
  return value;
}

async function bootstrap(identity: IdentityFixture): Promise<BootstrapResult> {
  return active().storage.bootstrapProject(bootstrapInput(identity));
}

type CommandWriteOptions = WriteOptions & {
  readonly commandInput: JsonObject;
};

function commandWrite(
  identity: IdentityFixture,
  options: CommandWriteOptions,
): WriteRequest {
  const { commandInput, ...writeOptions } = options;
  return { ...writeInput(identity, writeOptions), commandInput };
}

type CommandBootstrapOptions = BootstrapOptions & {
  readonly commandInput: JsonObject;
};

function commandBootstrap(
  identity: IdentityFixture,
  options: CommandBootstrapOptions,
): BootstrapProjectInput {
  const { commandInput, ...bootstrapOptions } = options;
  return {
    ...bootstrapInput(identity, bootstrapOptions),
    commandInput,
  };
}

interface ReplayWriteOptions {
  readonly expectedRevision: number;
  readonly idempotencyKey: string;
  readonly commandInput: JsonObject;
  readonly commandType?: string;
  readonly action?: ProjectAction;
  readonly audit?: AuditOptions;
}

function replayWriteFor(
  identity: IdentityFixture,
  options: ReplayWriteOptions,
): ReplayWriteInput {
  return {
    projectId: identity.project.id,
    expectedRevision: options.expectedRevision,
    idempotencyKey: options.idempotencyKey,
    commandType: options.commandType ?? "item.write",
    action: options.action ?? "item.write",
    audit:
      options.audit === undefined
        ? identity.audit
        : createAudit(identity.principal, options.audit),
    commandInput: options.commandInput,
  };
}

interface ReplayBootstrapOptions {
  readonly idempotencyKey: string;
  readonly commandInput: JsonObject;
  readonly audit?: AuditOptions;
}

function replayBootstrapFor(
  identity: IdentityFixture,
  options: ReplayBootstrapOptions,
): ReplayBootstrapInput {
  return {
    projectId: identity.project.id,
    idempotencyKey: options.idempotencyKey,
    audit:
      options.audit === undefined
        ? identity.audit
        : createAudit(identity.principal, options.audit),
    commandInput: options.commandInput,
  };
}

function createItemCommand(itemId: string, title = `Item ${itemId}`): JsonObject {
  return { type: "item.create", itemId, title };
}

function updateItemCommand(itemId: string, title: string): JsonObject {
  return { type: "item.update", itemId, title };
}

function bootstrapCommand(projectId: string, name: string): JsonObject {
  return { type: "project.bootstrap", projectId, name };
}

function rederivedIdentity(
  identity: IdentityFixture,
  suffix: string,
): IdentityFixture {
  return {
    project: {
      ...identity.project,
      createdAt: LATER,
      updatedAt: LATER,
    },
    principal: {
      ...identity.principal,
      createdAt: LATER,
      updatedAt: LATER,
    },
    membership: {
      ...identity.membership,
      createdAt: LATER,
      updatedAt: LATER,
    },
    audit: createAudit(identity.principal, {
      requestId: `request-rederived-${suffix}`,
      correlationId: `correlation-rederived-${suffix}`,
    }),
  };
}

async function counts(): Promise<{
  readonly entities: number;
  readonly audit: number;
  readonly idempotency: number;
  readonly outbox: number;
}> {
  const { db } = active();
  return {
    entities: await countRows(db, "entities"),
    audit: await countRows(db, "audit_events"),
    idempotency: await countRows(db, "idempotency_records"),
    outbox: await countRows(db, "outbox_events"),
  };
}

/**
 * Simulates an existing user whose display name changed after the Principal was
 * first persisted: createdAt stays stable, updatedAt advances.
 */
async function updatePersistedPrincipal(
  principal: Principal,
  displayName: string,
  updatedAt: string,
): Promise<Principal> {
  const updated: Principal = { ...principal, displayName, updatedAt };
  await active().db.query(
    `UPDATE principals
     SET data = $2::jsonb, updated_at = $3
     WHERE id = $1`,
    [principal.id, JSON.stringify(updated), updatedAt],
  );
  return updated;
}

describe("command-level write replay", () => {
  it("replays the same command when eventId, occurredAt and derived timestamps differ", async () => {
    const { storage, db } = active();
    const identity = createIdentity();
    await bootstrap(identity);
    const commandInput = createItemCommand("item-1");

    const first = await storage.write(
      commandWrite(identity, {
        expectedRevision: 1,
        idempotencyKey: "command-write-1",
        eventId: "command-event-1",
        occurredAt: OCCURRED,
        changes: [itemInsert("item-1")],
        outbox: [outboxEvent("command-outbox-1")],
        commandInput,
      }),
    );
    expect(first.idempotentReplay).toBe(false);
    expect(first.newRevision).toBe(2);

    // A re-derived retry uses a new eventId/occurredAt, a new derived entity
    // timestamp and even a new Outbox id. None of those are hashed.
    const retry = await storage.write(
      commandWrite(identity, {
        expectedRevision: 1,
        idempotencyKey: "command-write-1",
        eventId: "command-event-retry",
        occurredAt: LATER,
        changes: [
          itemInsert("item-1", { createdAt: LATER, updatedAt: LATER }),
        ],
        outbox: [outboxEvent("command-outbox-retry")],
        commandInput,
      }),
    );
    expect(retry.idempotentReplay).toBe(true);
    expect(retry.newRevision).toBe(first.newRevision);
    expect(retry.auditEventId).toBe(first.auditEventId);
    expect(retry.auditSequence).toBe(first.auditSequence);
    expect(retry.previousRevision).toBe(first.previousRevision);
    expect(retry.outboxIds).toEqual(["command-outbox-1"]);

    const replay = requireResult(
      await storage.replayWrite(
        replayWriteFor(identity, {
          expectedRevision: 1,
          idempotencyKey: "command-write-1",
          commandInput,
          audit: {
            requestId: "command-replay-request",
            correlationId: "command-replay-correlation",
          },
        }),
      ),
    );
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.newRevision).toBe(2);
    expect(replay.auditEventId).toBe(first.auditEventId);
    expect(replay.changes).toEqual(first.changes);

    // The entity keeps changing under a different command, but the original
    // command still replays its original revision and audit event.
    const second = await storage.write(
      commandWrite(identity, {
        expectedRevision: 2,
        idempotencyKey: "command-write-2",
        eventId: "command-event-2",
        changes: [itemReplace("item-1", { title: "Changed" })],
        commandInput: updateItemCommand("item-1", "Changed"),
      }),
    );
    expect(second.newRevision).toBe(3);

    const lateReplay = requireResult(
      await storage.replayWrite(
        replayWriteFor(identity, {
          expectedRevision: 1,
          idempotencyKey: "command-write-1",
          commandInput,
        }),
      ),
    );
    expect(lateReplay.newRevision).toBe(2);
    expect(lateReplay.auditEventId).toBe(first.auditEventId);
    expect(lateReplay.previousRevision).toBe(1);

    expect(await readRevision(db, identity.project.id)).toBe(3);
    expect(await counts()).toEqual({
      entities: 1,
      audit: 3,
      idempotency: 3,
      outbox: 1,
    });
  });

  it("never duplicates entities, audit events, revisions or outbox rows on repeated replay", async () => {
    const { storage, db } = active();
    const identity = createIdentity();
    await bootstrap(identity);
    const commandInput = createItemCommand("item-repeat");

    const first = await storage.write(
      commandWrite(identity, {
        expectedRevision: 1,
        idempotencyKey: "command-repeat",
        eventId: "command-repeat-event",
        changes: [itemInsert("item-repeat")],
        outbox: [outboxEvent("command-repeat-outbox")],
        commandInput,
      }),
    );

    for (let index = 0; index < 3; index += 1) {
      const replay = requireResult(
        await storage.replayWrite(
          replayWriteFor(identity, {
            expectedRevision: 1,
            idempotencyKey: "command-repeat",
            commandInput,
          }),
        ),
      );
      expect(replay.idempotentReplay).toBe(true);
      expect(replay.newRevision).toBe(first.newRevision);
      expect(replay.auditEventId).toBe(first.auditEventId);
    }
    await storage.write(
      commandWrite(identity, {
        expectedRevision: 1,
        idempotencyKey: "command-repeat",
        eventId: "command-repeat-event-2",
        occurredAt: LATER,
        changes: [
          itemInsert("item-repeat", { createdAt: LATER, updatedAt: LATER }),
        ],
        commandInput,
      }),
    );

    expect(await readRevision(db, identity.project.id)).toBe(2);
    expect(await counts()).toEqual({
      entities: 1,
      audit: 2,
      idempotency: 2,
      outbox: 1,
    });
  });

  it("rejects a different commandInput or commandType for the same key", async () => {
    const { storage, db } = active();
    const identity = createIdentity();
    await bootstrap(identity);
    const commandInput = createItemCommand("item-conflict");
    await storage.write(
      commandWrite(identity, {
        expectedRevision: 1,
        idempotencyKey: "command-conflict",
        eventId: "command-conflict-event",
        changes: [itemInsert("item-conflict")],
        commandInput,
      }),
    );

    const before = await counts();

    await expectErrorCode(
      storage.replayWrite(
        replayWriteFor(identity, {
          expectedRevision: 1,
          idempotencyKey: "command-conflict",
          commandInput: updateItemCommand("item-conflict", "Different"),
        }),
      ),
      "IDEMPOTENCY_CONFLICT",
    );
    await expectErrorCode(
      storage.replayWrite(
        replayWriteFor(identity, {
          expectedRevision: 1,
          idempotencyKey: "command-conflict",
          commandType: "item.update",
          commandInput,
        }),
      ),
      "IDEMPOTENCY_CONFLICT",
    );
    await expectErrorCode(
      storage.write(
        commandWrite(identity, {
          expectedRevision: 2,
          idempotencyKey: "command-conflict",
          eventId: "command-conflict-event-2",
          changes: [itemReplace("item-conflict", { title: "Different" })],
          commandInput: updateItemCommand("item-conflict", "Different"),
        }),
      ),
      "IDEMPOTENCY_CONFLICT",
    );
    await expectErrorCode(
      storage.write(
        commandWrite(identity, {
          expectedRevision: 2,
          idempotencyKey: "command-conflict",
          eventId: "command-conflict-event-3",
          commandType: "item.update",
          changes: [itemReplace("item-conflict", { title: "Other" })],
          commandInput,
        }),
      ),
      "IDEMPOTENCY_CONFLICT",
    );

    expect(await readRevision(db, identity.project.id)).toBe(2);
    expect(await counts()).toEqual(before);
  });

  it("denies replay after the membership is revoked", async () => {
    const { storage, db } = active();
    const identity = createIdentity();
    await bootstrap(identity);
    const commandInput = createItemCommand("item-revoked");
    await storage.write(
      commandWrite(identity, {
        expectedRevision: 1,
        idempotencyKey: "command-revoked",
        eventId: "command-revoked-event",
        changes: [itemInsert("item-revoked")],
        commandInput,
      }),
    );
    await revokeMembershipRow(db, identity.membership);
    const before = await counts();

    await expectErrorCode(
      storage.replayWrite(
        replayWriteFor(identity, {
          expectedRevision: 1,
          idempotencyKey: "command-revoked",
          commandInput,
        }),
      ),
      "AUTHORIZATION_DENIED",
    );
    await expectErrorCode(
      storage.write(
        commandWrite(identity, {
          expectedRevision: 1,
          idempotencyKey: "command-revoked",
          eventId: "command-revoked-event-2",
          changes: [
            itemInsert("item-revoked", {
              createdAt: LATER,
              updatedAt: LATER,
            }),
          ],
          commandInput,
        }),
      ),
      "AUTHORIZATION_DENIED",
    );

    expect(await readRevision(db, identity.project.id)).toBe(2);
    expect(await counts()).toEqual(before);
  });

  it("returns null for a key with no stored record and writes nothing", async () => {
    const { storage, db } = active();
    const identity = createIdentity();
    await bootstrap(identity);
    const before = await counts();

    const writeMiss = await storage.replayWrite(
      replayWriteFor(identity, {
        expectedRevision: 1,
        idempotencyKey: "command-missing",
        commandInput: createItemCommand("item-missing"),
      }),
    );
    const bootstrapMiss = await storage.replayBootstrap(
      replayBootstrapFor(identity, {
        idempotencyKey: "bootstrap-missing",
        commandInput: bootstrapCommand(identity.project.id, "Missing"),
      }),
    );

    expect(writeMiss).toBeNull();
    expect(bootstrapMiss).toBeNull();
    expect(await readRevision(db, identity.project.id)).toBe(1);
    expect(await counts()).toEqual(before);
  });

  it("commits concurrent retries of one command exactly once", async () => {
    const { storage, db } = active();
    const identity = createIdentity();
    await bootstrap(identity);
    const commandInput = createItemCommand("item-concurrent");

    const [left, right] = await Promise.all([
      storage.write(
        commandWrite(identity, {
          expectedRevision: 1,
          idempotencyKey: "command-concurrent",
          eventId: "command-concurrent-event-a",
          occurredAt: OCCURRED,
          changes: [itemInsert("item-concurrent")],
          outbox: [outboxEvent("command-concurrent-outbox-a")],
          commandInput,
        }),
      ),
      storage.write(
        commandWrite(identity, {
          expectedRevision: 1,
          idempotencyKey: "command-concurrent",
          eventId: "command-concurrent-event-b",
          occurredAt: LATER,
          changes: [
            itemInsert("item-concurrent", {
              createdAt: LATER,
              updatedAt: LATER,
            }),
          ],
          outbox: [outboxEvent("command-concurrent-outbox-b")],
          commandInput,
        }),
      ),
    ]);

    expect([left, right].filter((result) => result.idempotentReplay)).toHaveLength(
      1,
    );
    expect(new Set([left.newRevision, right.newRevision])).toEqual(new Set([2]));
    expect(new Set([left.auditEventId, right.auditEventId]).size).toBe(1);
    expect(new Set([left.outboxIds.join(), right.outboxIds.join()]).size).toBe(1);
    expect(await readRevision(db, identity.project.id)).toBe(2);
    expect(await counts()).toEqual({
      entities: 1,
      audit: 2,
      idempotency: 2,
      outbox: 1,
    });
  });

  it("keeps the legacy no-commandInput hash behaviour for M1 callers", async () => {
    const { storage, db } = active();
    const identity = createIdentity();
    await bootstrap(identity);
    await storage.write(
      writeInput(identity, {
        expectedRevision: 1,
        idempotencyKey: "legacy-write",
        eventId: "legacy-event-1",
        changes: [itemInsert("legacy-item")],
      }),
    );

    const replay = await storage.write(
      writeInput(identity, {
        expectedRevision: 1,
        idempotencyKey: "legacy-write",
        eventId: "legacy-event-1",
        audit: createAudit(identity.principal, {
          requestId: "legacy-replay-request",
          correlationId: "legacy-replay-correlation",
        }),
        changes: [itemInsert("legacy-item")],
      }),
    );
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.newRevision).toBe(2);

    // The legacy hash still covers eventId, so a re-derived event ID conflicts
    // exactly as it did before HTTP API.
    await expectErrorCode(
      storage.write(
        writeInput(identity, {
          expectedRevision: 1,
          idempotencyKey: "legacy-write",
          eventId: "legacy-event-2",
          changes: [itemInsert("legacy-item")],
        }),
      ),
      "IDEMPOTENCY_CONFLICT",
    );

    expect(await readRevision(db, identity.project.id)).toBe(2);
    expect(await counts()).toEqual({
      entities: 1,
      audit: 2,
      idempotency: 2,
      outbox: 0,
    });
  });
});

describe("command-level bootstrap replay", () => {
  it("returns null when the target project does not exist", async () => {
    const { storage, db } = active();
    const identity = createIdentity();

    const miss = await storage.replayBootstrap(
      replayBootstrapFor(identity, {
        idempotencyKey: "bootstrap-missing-project",
        commandInput: bootstrapCommand(identity.project.id, identity.project.name),
      }),
    );

    expect(miss).toBeNull();
    expect(await countRows(db, "projects")).toBe(0);
    expect(await countRows(db, "principals")).toBe(0);
    expect(await countRows(db, "memberships")).toBe(0);
    expect(await countRows(db, "audit_events")).toBe(0);
    expect(await countRows(db, "idempotency_records")).toBe(0);
  });

  it("bootstraps once and replays with fresh server timestamps and event IDs", async () => {
    const { storage, db } = active();
    const identity = createIdentity();
    const commandInput = bootstrapCommand(
      identity.project.id,
      identity.project.name,
    );

    const first = await storage.bootstrapProject(
      commandBootstrap(identity, {
        idempotencyKey: "bootstrap-command",
        eventId: "bootstrap-command-event-1",
        occurredAt: OCCURRED,
        commandInput,
      }),
    );
    expect(first.idempotentReplay).toBe(false);
    expect(first.revision).toBe(1);

    const retry = await storage.bootstrapProject(
      commandBootstrap(rederivedIdentity(identity, "bootstrap"), {
        idempotencyKey: "bootstrap-command",
        eventId: "bootstrap-command-event-2",
        occurredAt: LATER,
        commandInput,
      }),
    );
    expect(retry.idempotentReplay).toBe(true);
    expect(retry.revision).toBe(1);
    expect(retry.auditEventId).toBe(first.auditEventId);
    expect(retry.auditSequence).toBe(first.auditSequence);
    expect(retry.principalId).toBe(first.principalId);
    expect(retry.membershipId).toBe(first.membershipId);

    const replay = requireResult(
      await storage.replayBootstrap(
        replayBootstrapFor(identity, {
          idempotencyKey: "bootstrap-command",
          commandInput,
          audit: {
            requestId: "bootstrap-replay-request",
            correlationId: "bootstrap-replay-correlation",
          },
        }),
      ),
    );
    expect(replay).toEqual({ ...first, idempotentReplay: true });

    await expectErrorCode(
      storage.replayBootstrap(
        replayBootstrapFor(identity, {
          idempotencyKey: "bootstrap-command",
          commandInput: bootstrapCommand(identity.project.id, "Different name"),
        }),
      ),
      "IDEMPOTENCY_CONFLICT",
    );
    await expectErrorCode(
      storage.bootstrapProject(
        commandBootstrap(rederivedIdentity(identity, "conflict"), {
          idempotencyKey: "bootstrap-command",
          eventId: "bootstrap-command-event-3",
          occurredAt: LATER,
          commandInput: bootstrapCommand(identity.project.id, "Different name"),
        }),
      ),
      "IDEMPOTENCY_CONFLICT",
    );
    // A write command may not reuse a bootstrap idempotency key either.
    await expectErrorCode(
      storage.replayWrite(
        replayWriteFor(identity, {
          expectedRevision: 1,
          idempotencyKey: "bootstrap-command",
          commandInput: createItemCommand("bootstrap-key-item"),
        }),
      ),
      "IDEMPOTENCY_CONFLICT",
    );

    expect(await readRevision(db, identity.project.id)).toBe(1);
    expect(await countRows(db, "projects")).toBe(1);
    expect(await countRows(db, "principals")).toBe(1);
    expect(await countRows(db, "memberships")).toBe(1);
    expect(await countRows(db, "audit_events")).toBe(1);
    expect(await countRows(db, "idempotency_records")).toBe(1);
  });

  it("denies non-owner and revoked-owner bootstrap replay instead of returning null", async () => {
    const { storage, db } = active();
    const identity = createIdentity();
    const commandInput = bootstrapCommand(
      identity.project.id,
      identity.project.name,
    );
    await storage.bootstrapProject(
      commandBootstrap(identity, {
        idempotencyKey: "bootstrap-owner-only",
        eventId: "bootstrap-owner-only-event",
        occurredAt: OCCURRED,
        commandInput,
      }),
    );
    const maintainer: RoleFixture = await insertUserWithRole(
      db,
      identity,
      "maintainer",
      "bootstrap-maintainer",
    );
    const before = await counts();

    await expectErrorCode(
      storage.replayBootstrap({
        projectId: identity.project.id,
        idempotencyKey: "bootstrap-owner-only",
        audit: maintainer.audit,
        commandInput,
      }),
      "AUTHORIZATION_DENIED",
    );
    // The bootstrap input contract itself requires user + owner snapshots, so a
    // non-owner retry is rejected before the transaction. DB-level re-auth for
    // a still owner-shaped snapshot is covered by the revoked-owner case below.
    const maintainerIdentity: IdentityFixture = {
      project: identity.project,
      principal: maintainer.principal,
      membership: maintainer.membership,
      audit: maintainer.audit,
    };
    await expectErrorCode(
      storage.bootstrapProject(
        commandBootstrap(maintainerIdentity, {
          idempotencyKey: "bootstrap-owner-only",
          eventId: "bootstrap-owner-only-event-2",
          occurredAt: LATER,
          commandInput,
        }),
      ),
      "INVALID_WRITE",
    );

    await revokeMembershipRow(db, identity.membership);
    await expectErrorCode(
      storage.replayBootstrap(
        replayBootstrapFor(identity, {
          idempotencyKey: "bootstrap-owner-only",
          commandInput,
        }),
      ),
      "AUTHORIZATION_DENIED",
    );
    // A retry that still carries the old active-owner snapshot must still be
    // denied from the database membership, not replayed from the stored hash.
    await expectErrorCode(
      storage.bootstrapProject(
        commandBootstrap(identity, {
          idempotencyKey: "bootstrap-owner-only",
          eventId: "bootstrap-owner-only-event-3",
          occurredAt: LATER,
          commandInput,
        }),
      ),
      "AUTHORIZATION_DENIED",
    );

    expect(await readRevision(db, identity.project.id)).toBe(1);
    expect(await counts()).toEqual(before);
  });
});

describe("authenticated principal self-resolution", () => {
  it("resolves the database snapshot with fresh request/correlation ids and real timestamps", async () => {
    const { storage, db } = active();
    const identity = createIdentity();
    await bootstrap(identity);
    const persisted = await updatePersistedPrincipal(
      identity.principal,
      "Updated User",
      LATER,
    );
    expect(persisted.updatedAt > persisted.createdAt).toBe(true);

    const otherPrincipal = createPrincipal({
      id: "user-other",
      kind: "user",
      tenantId: identity.project.tenantId,
      displayName: "Other User",
      authSubject: "oidc|other",
      createdAt: CREATED,
    });
    await insertPrincipalRow(db, otherPrincipal);

    const resolved = requireResult(
      await storage.resolveAuthenticatedPrincipal({
        audit: createAudit(identity.principal, {
          requestId: "resolve-request-new",
          correlationId: "resolve-correlation-new",
        }),
      }),
    );
    expect(resolved).toEqual(persisted);
    expect(resolved.displayName).toBe("Updated User");
    expect(resolved.createdAt).toBe(CREATED);
    expect(resolved.updatedAt).toBe(LATER);
    expect(resolved.updatedAt > resolved.createdAt).toBe(true);

    // There is no principalId selector: an extra caller field is ignored and
    // resolution still follows only audit.actorId.
    const ignoredExtraSelector = requireResult(
      await storage.resolveAuthenticatedPrincipal({
        audit: identity.audit,
        principalId: otherPrincipal.id,
      } as unknown as ResolveAuthenticatedPrincipalInput),
    );
    expect(ignoredExtraSelector.id).toBe(identity.principal.id);
    expect(await countRows(db, "principals")).toBe(2);
  });

  it("returns null for an actor that has no persisted Principal", async () => {
    const { storage, db } = active();
    const ghost = createIdentity({ suffix: "ghost" });

    const resolved = await storage.resolveAuthenticatedPrincipal({
      audit: ghost.audit,
    });

    expect(resolved).toBeNull();
    expect(await countRows(db, "principals")).toBe(0);
    expect(await countRows(db, "projects")).toBe(0);
  });

  it("rejects forged tenant/kind/authSubject and delegated contexts", async () => {
    const { storage, db } = active();
    const identity = createIdentity();
    await bootstrap(identity);
    const before = await counts();

    const forgedTenant = {
      ...identity.audit,
      tenantId: "tenant-forged",
    };
    const forgedKind = {
      ...identity.audit,
      actorKind: "agent" as const,
    };
    const forgedAuthSubject = {
      ...identity.audit,
      authSubject: "oidc|forged",
    };
    const agent = createPrincipal({
      id: "user-agent-resolver",
      kind: "agent",
      tenantId: identity.project.tenantId,
      displayName: "Resolver Agent",
      authSubject: "oidc|agent-resolver",
      ownerPrincipalId: identity.principal.id,
      createdAt: CREATED,
    });
    await insertPrincipalRow(db, agent);
    const delegated = createAudit(agent, {
      onBehalfOf: {
        id: identity.principal.id,
        kind: "user",
        tenantId: identity.project.tenantId,
      },
    });

    for (const audit of [
      forgedTenant,
      forgedKind,
      forgedAuthSubject,
      delegated,
    ]) {
      await expectErrorCode(
        storage.resolveAuthenticatedPrincipal({ audit }),
        "AUTHORIZATION_DENIED",
      );
    }

    expect(await countRows(db, "principals")).toBe(2);
    expect(await counts()).toEqual(before);
  });

  it("bootstraps a second project for an existing principal with updatedAt > createdAt", async () => {
    const { storage, db } = active();
    const identity = createIdentity();
    await bootstrap(identity);
    const resolved = requireResult(
      await storage.resolveAuthenticatedPrincipal({
        audit: identity.audit,
      }),
    );
    expect(resolved.updatedAt).toBe(CREATED);
    const persisted = await updatePersistedPrincipal(
      identity.principal,
      "Updated User",
      LATER,
    );
    const resolvedAfterUpdate = requireResult(
      await storage.resolveAuthenticatedPrincipal({
        audit: identity.audit,
      }),
    );
    expect(resolvedAfterUpdate).toEqual(persisted);
    expect(resolvedAfterUpdate.updatedAt > resolvedAfterUpdate.createdAt).toBe(
      true,
    );

    const secondProject = createProject({
      id: "project-second",
      tenantId: identity.project.tenantId,
      name: "Second Project",
      createdAt: LATER,
    });
    const secondMembership = grantMembership({
      id: "membership-second",
      tenantId: identity.project.tenantId,
      projectId: secondProject.id,
      principalId: resolvedAfterUpdate.id,
      role: "owner",
      createdAt: LATER,
    });

    const result = await storage.bootstrapProject({
      project: secondProject,
      principal: resolvedAfterUpdate,
      membership: secondMembership,
      audit: createAudit(identity.principal, {
        requestId: "bootstrap-second-request",
        correlationId: "bootstrap-second-correlation",
      }),
      idempotencyKey: "bootstrap-second-project",
      eventId: "bootstrap-second-project-event",
      occurredAt: LATER,
    });

    expect(result.idempotentReplay).toBe(false);
    expect(result.revision).toBe(1);
    expect(result.projectId).toBe(secondProject.id);
    expect(await countRows(db, "projects")).toBe(2);
    expect(await countRows(db, "principals")).toBe(1);
    expect(await countRows(db, "memberships")).toBe(2);
    expect(await countRows(db, "audit_events")).toBe(2);
    expect(await countRows(db, "idempotency_records")).toBe(2);

    const principalRow = await db.query<{
      created_at: string;
      updated_at: string;
      data: Record<string, unknown>;
    }>("SELECT created_at, updated_at, data FROM principals WHERE id = $1", [
      identity.principal.id,
    ]);
    expect(principalRow.rows[0]?.created_at).toBe(CREATED);
    expect(principalRow.rows[0]?.updated_at).toBe(LATER);
    expect(principalRow.rows[0]?.data["displayName"]).toBe("Updated User");
    expect(principalRow.rows[0]?.data["createdAt"]).toBe(CREATED);
    expect(principalRow.rows[0]?.data["updatedAt"]).toBe(LATER);
  });
});