/**
 * Command-level replay input validation and transaction-entry unit tests.
 *
 * These complement the PGlite integration suite: they prove that commandInput
 * is validated/deep-copied inside Storage (never trusted from the caller) and
 * that invalid input is rejected before any database transaction starts, while
 * the legacy no-commandInput path still reaches the transaction unchanged.
 */
import {
  createAuditContext,
  createPrincipal,
  createProject,
  grantMembership,
} from "@pm-platform/core";
import type {
  AuditContext,
  Membership,
  Principal,
  Project,
} from "@pm-platform/core";
import { describe, expect, it } from "vitest";
import { StorageError } from "./errors.js";
import { PostgresStorage } from "./postgres-storage.js";
import type { SqlRunner, SqlTransaction } from "./sql.js";
import type { JsonObject } from "./json.js";
import type {
  BootstrapProjectInput,
  ReplayBootstrapInput,
  ReplayWriteInput,
  ResolveAuthenticatedPrincipalInput,
  WriteRequest,
} from "./types.js";

const CREATED = "2026-12-02T00:00:00.000Z";
const OCCURRED = "2026-12-02T00:00:01.000Z";

interface UnitIdentity {
  readonly project: Project;
  readonly principal: Principal;
  readonly membership: Membership;
  readonly audit: AuditContext;
}

function createUnitIdentity(): UnitIdentity {
  const project = createProject({
    id: "unit-project",
    tenantId: "unit-tenant",
    name: "Unit Project",
    createdAt: CREATED,
  });
  const principal = createPrincipal({
    id: "unit-user",
    kind: "user",
    tenantId: "unit-tenant",
    displayName: "Unit User",
    authSubject: "oidc|unit",
    createdAt: CREATED,
  });
  const membership = grantMembership({
    id: "unit-membership",
    tenantId: "unit-tenant",
    projectId: project.id,
    principalId: principal.id,
    role: "owner",
    createdAt: CREATED,
  });
  const audit = createAuditContext({
    actor: principal,
    clientId: "unit-client",
    requestId: "unit-request",
    correlationId: "unit-correlation",
  });
  return { project, principal, membership, audit };
}

interface CountingRunner {
  readonly runner: SqlRunner;
  readonly started: () => number;
}

function createCountingRunner(): CountingRunner {
  let count = 0;
  return {
    started: () => count,
    runner: {
      transaction: () => {
        count += 1;
        return Promise.reject(new Error("transaction reached"));
      },
    },
  };
}

function baseWrite(): WriteRequest {
  const identity = createUnitIdentity();
  return {
    projectId: identity.project.id,
    expectedRevision: 1,
    idempotencyKey: "unit-write",
    commandType: "item.write",
    action: "item.write",
    audit: identity.audit,
    eventId: "unit-event",
    occurredAt: OCCURRED,
  };
}

function baseReplayWrite(): ReplayWriteInput {
  const identity = createUnitIdentity();
  return {
    projectId: identity.project.id,
    expectedRevision: 1,
    idempotencyKey: "unit-replay-write",
    commandType: "item.write",
    action: "item.write",
    audit: identity.audit,
    commandInput: { type: "item.create", itemId: "unit-item" },
  };
}

function baseBootstrap(): BootstrapProjectInput {
  const identity = createUnitIdentity();
  return {
    project: identity.project,
    principal: identity.principal,
    membership: identity.membership,
    audit: identity.audit,
    idempotencyKey: "unit-bootstrap",
    eventId: "unit-bootstrap-event",
    occurredAt: OCCURRED,
  };
}

function baseReplayBootstrap(): ReplayBootstrapInput {
  const identity = createUnitIdentity();
  return {
    projectId: identity.project.id,
    idempotencyKey: "unit-replay-bootstrap",
    audit: identity.audit,
    commandInput: { type: "project.bootstrap", projectId: identity.project.id },
  };
}

async function expectStorageError(
  promise: Promise<unknown>,
  code: string,
  field?: string,
): Promise<StorageError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(StorageError);
    const storageError = error as StorageError;
    expect(storageError.code).toBe(code);
    if (field !== undefined) {
      expect(storageError.field).toBe(field);
    }
    return storageError;
  }
  throw new Error(`Expected storage error ${code}.`);
}

describe("commandInput validation before any transaction", () => {
  it("rejects non-object commandInput for writes and replay lookups", async () => {
    const invalidValues: readonly unknown[] = [
      null,
      [],
      "not-an-object",
      42,
      true,
    ];
    for (const commandInput of invalidValues) {
      const writeRunner = createCountingRunner();
      const writeStorage = new PostgresStorage(writeRunner.runner);
      const writeRequest = {
        ...baseWrite(),
        commandInput,
      } as unknown as WriteRequest;
      await expectStorageError(
        writeStorage.write(writeRequest),
        "INVALID_WRITE",
        "commandInput",
      );
      expect(writeRunner.started()).toBe(0);

      const replayRunner = createCountingRunner();
      const replayStorage = new PostgresStorage(replayRunner.runner);
      const replayRequest = {
        ...baseReplayWrite(),
        commandInput,
      } as unknown as ReplayWriteInput;
      await expectStorageError(
        replayStorage.replayWrite(replayRequest),
        "INVALID_WRITE",
        "commandInput",
      );
      expect(replayRunner.started()).toBe(0);
    }
  });

  it("rejects credential-like keys without echoing the value", async () => {
    const secret = "unit-super-secret-value";
    const invalidCommandInputs: readonly JsonObject[] = [
      { authorization: secret },
      { nested: { password: secret } },
      { nested: { private_key: secret } },
      { items: [{ apiKey: secret }] },
    ];
    for (const commandInput of invalidCommandInputs) {
      const { runner, started } = createCountingRunner();
      const storage = new PostgresStorage(runner);
      const error = await expectStorageError(
        storage.write({
          ...baseWrite(),
          commandInput,
        }),
        "INVALID_WRITE",
      );
      expect(error.message).not.toContain(secret);
      expect(started()).toBe(0);
    }
  });

  it("rejects oversized and excessively deep commandInput", async () => {
    const oversized: JsonObject = { blob: "x".repeat(300 * 1024) };
    const oversizedRunner = createCountingRunner();
    await expectStorageError(
      new PostgresStorage(oversizedRunner.runner).write({
        ...baseWrite(),
        commandInput: oversized,
      }),
      "INVALID_WRITE",
      "commandInput",
    );
    expect(oversizedRunner.started()).toBe(0);

    let deep: unknown = "leaf";
    for (let depth = 0; depth < 70; depth += 1) {
      deep = [deep];
    }
    const tooDeep: JsonObject = { nested: deep as JsonObject };
    const deepRunner = createCountingRunner();
    const error = await expectStorageError(
      new PostgresStorage(deepRunner.runner).write({
        ...baseWrite(),
        commandInput: tooDeep,
      }),
      "INVALID_WRITE",
    );
    expect(error.field?.startsWith("commandInput")).toBe(true);
    expect(deepRunner.started()).toBe(0);
  });

  it("requires commandInput on replayWrite and replayBootstrap", async () => {
    const missingReplayWrite = {
      ...baseReplayWrite(),
    } as unknown as Record<string, unknown>;
    delete missingReplayWrite["commandInput"];
    const writeRunner = createCountingRunner();
    await expectStorageError(
      new PostgresStorage(writeRunner.runner).replayWrite(
        missingReplayWrite as unknown as ReplayWriteInput,
      ),
      "INVALID_WRITE",
      "commandInput",
    );
    expect(writeRunner.started()).toBe(0);

    const missingReplayBootstrap = {
      ...baseReplayBootstrap(),
    } as unknown as Record<string, unknown>;
    delete missingReplayBootstrap["commandInput"];
    const bootstrapRunner = createCountingRunner();
    await expectStorageError(
      new PostgresStorage(bootstrapRunner.runner).replayBootstrap(
        missingReplayBootstrap as unknown as ReplayBootstrapInput,
      ),
      "INVALID_WRITE",
      "commandInput",
    );
    expect(bootstrapRunner.started()).toBe(0);
  });

  it("lets valid commandInput and legacy requests reach the transaction", async () => {
    const writeRunner = createCountingRunner();
    const writeStorage = new PostgresStorage(writeRunner.runner);
    await expectStorageError(
      writeStorage.write({
        ...baseWrite(),
        commandInput: { type: "item.create", itemId: "unit-item" },
      }),
      "STORAGE_FAILURE",
    );
    expect(writeRunner.started()).toBe(1);

    const replayRunner = createCountingRunner();
    await expectStorageError(
      new PostgresStorage(replayRunner.runner).replayWrite(baseReplayWrite()),
      "STORAGE_FAILURE",
    );
    expect(replayRunner.started()).toBe(1);

    const bootstrapRunner = createCountingRunner();
    await expectStorageError(
      new PostgresStorage(bootstrapRunner.runner).bootstrapProject({
        ...baseBootstrap(),
        commandInput: {
          type: "project.bootstrap",
          projectId: "unit-project",
        },
      }),
      "STORAGE_FAILURE",
    );
    expect(bootstrapRunner.started()).toBe(1);

    // Legacy callers that never send commandInput keep the old transaction
    // entry path.
    const legacyRunner = createCountingRunner();
    await expectStorageError(
      new PostgresStorage(legacyRunner.runner).write(baseWrite()),
      "STORAGE_FAILURE",
    );
    expect(legacyRunner.started()).toBe(1);
  });
});

interface ExecutingRunner {
  readonly runner: SqlRunner;
  readonly started: () => number;
  readonly queries: () => number;
}

function createExecutingRunner(): ExecutingRunner {
  let started = 0;
  let queries = 0;
  return {
    started: () => started,
    queries: () => queries,
    runner: {
      transaction: <T>(
        work: (tx: SqlTransaction) => Promise<T>,
      ): Promise<T> => {
        started += 1;
        const tx: SqlTransaction = {
          query: () => {
            queries += 1;
            return Promise.reject(new Error("unexpected query"));
          },
        };
        return work(tx);
      },
    },
  };
}

describe("authenticated principal self-resolution", () => {
  it("validates the audit inside the transaction before reading principals", async () => {
    const identity = createUnitIdentity();
    const invalidAuditRunner = createExecutingRunner();
    await expectStorageError(
      new PostgresStorage(
        invalidAuditRunner.runner,
      ).resolveAuthenticatedPrincipal({
        audit: { ...identity.audit, authSubject: "" },
      }),
      "INVALID_WRITE",
      "audit.authSubject",
    );
    expect(invalidAuditRunner.started()).toBe(1);
    expect(invalidAuditRunner.queries()).toBe(0);

    const validRunner = createExecutingRunner();
    await expectStorageError(
      new PostgresStorage(validRunner.runner).resolveAuthenticatedPrincipal({
        audit: identity.audit,
      }),
      "STORAGE_FAILURE",
    );
    expect(validRunner.started()).toBe(1);
    expect(validRunner.queries()).toBe(1);
  });

  it("exposes a self-resolution port without arbitrary principal lookup", () => {
    const storage = new PostgresStorage(createCountingRunner().runner);
    expect(typeof storage.resolveAuthenticatedPrincipal).toBe("function");
    const prototype = PostgresStorage.prototype as unknown as Record<
      string,
      unknown
    >;
    expect(typeof prototype["resolveAuthenticatedPrincipal"]).toBe("function");
    expect(prototype["getPrincipal"]).toBeUndefined();
    expect(prototype["findPrincipal"]).toBeUndefined();
    expect(prototype["rawQuery"]).toBeUndefined();
  });

  it("accepts only the audit field at the type level", () => {
    const input: ResolveAuthenticatedPrincipalInput = {
      audit: createUnitIdentity().audit,
    };
    expect(Object.keys(input)).toEqual(["audit"]);
  });

  it("denies an unknown delegated actor before any principal lookup", async () => {
    const identity = createUnitIdentity();
    const agent = createPrincipal({
      id: "unknown-agent",
      kind: "agent",
      tenantId: identity.principal.tenantId,
      displayName: "Unknown agent",
      authSubject: "agent|unknown",
      ownerPrincipalId: identity.principal.id,
      createdAt: CREATED,
    });
    const audit = createAuditContext({
      actor: agent,
      clientId: "unit-client",
      requestId: "unit-delegated-request",
      correlationId: "unit-delegated-correlation",
      onBehalfOf: {
        id: identity.principal.id,
        kind: "user",
        tenantId: identity.principal.tenantId,
      },
    });
    const runner = createExecutingRunner();
    try {
      await new PostgresStorage(runner.runner).resolveAuthenticatedPrincipal({
        audit,
      });
      throw new Error("Expected delegated resolution to be denied.");
    } catch (error) {
      expect(error).toHaveProperty("code", "AUTHORIZATION_DENIED");
    }
    expect(runner.started()).toBe(1);
    expect(runner.queries()).toBe(0);
  });
});