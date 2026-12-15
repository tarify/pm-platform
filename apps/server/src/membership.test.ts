/**
 * Unit tests for the I015 host-independent `MembershipApplication` mapping
 * layer.
 *
 * These tests deliberately use a fake `MembershipStorage`. They verify command
 * mapping, server-side audit/time/idempotency derivation, ignored identity
 * overrides, the absence of any caller-supplied authorization action, and
 * unchanged error propagation only.
 *
 * Transactional security guarantees — default-deny re-authorization against
 * the current database Membership, last-owner protection and immediate
 * revocation — are NOT implemented in this layer and are NOT simulated here.
 * They belong to the Storage/Postgres integration tests owned by the lead.
 */
import {
  DomainError,
  createAuditContext,
  createPrincipal,
  grantMembership as grantMembershipDomain,
} from "@pm-platform/core";
import type { Membership, Principal } from "@pm-platform/core";
import { StorageError } from "@pm-platform/storage";
import { describe, expect, it } from "vitest";
import type { PmRequestContext, PmWriteContext } from "./application.js";
import { deriveStorageIdempotencyKey } from "./application.js";
import { MembershipApplication, deriveMembershipId } from "./membership.js";
import type {
  ChangeMembershipRoleCommand,
  ChangeMembershipRoleStorageInput,
  GrantMembershipCommand,
  GrantMembershipStorageInput,
  ListMembershipsQuery,
  ListMembershipsStorageInput,
  MembershipListResult,
  MembershipMutationResult,
  MembershipStorage,
  ProjectCapabilitiesResult,
  ProjectCapabilitiesStorageInput,
  RevokeMembershipCommand,
  RevokeMembershipStorageInput,
} from "./membership.js";

const CREATED = "2026-12-02T00:00:00.000Z";
const NOW = new Date("2026-12-02T01:02:03.004Z");
const OCCURRED_AT = NOW.toISOString();
const SERVER_EVENT_ID = "server-event-1";
const RAW_KEY = "raw-idempotency-key";
/** SHA-256("project-1\0user-target") prefix; freezes the documented format. */
const GRANT_MEMBERSHIP_ID = "mem_4c16f4a51da35a2a239b1bef067fe7a6";

const GRANT_STORAGE_KEYS = [
  "audit",
  "commandInput",
  "eventId",
  "expectedRevision",
  "idempotencyKey",
  "membershipId",
  "occurredAt",
  "principalId",
  "projectId",
  "role",
] as const;

const CHANGE_STORAGE_KEYS = [
  "audit",
  "commandInput",
  "eventId",
  "expectedRevision",
  "idempotencyKey",
  "membershipId",
  "occurredAt",
  "projectId",
  "role",
] as const;

const REVOKE_STORAGE_KEYS = [
  "audit",
  "commandInput",
  "eventId",
  "expectedRevision",
  "idempotencyKey",
  "membershipId",
  "occurredAt",
  "projectId",
] as const;

function principal(
  overrides: { readonly id?: string; readonly tenantId?: string } = {},
): Principal {
  const id = overrides.id ?? "user-owner";
  return createPrincipal({
    id,
    kind: "user",
    tenantId: overrides.tenantId ?? "tenant-a",
    displayName: `Principal ${id}`,
    authSubject: `oidc|${id}`,
    createdAt: CREATED,
  });
}

function sampleMembership(id = "membership-1"): Membership {
  return grantMembershipDomain({
    id,
    tenantId: "tenant-a",
    projectId: "project-1",
    principalId: "user-target",
    role: "contributor",
    createdAt: CREATED,
  });
}

function mutationResult(
  overrides: Partial<MembershipMutationResult> = {},
): MembershipMutationResult {
  return {
    projectId: "project-1",
    previousRevision: 3,
    newRevision: 4,
    auditEventId: "audit-event-1",
    auditSequence: 11,
    outboxIds: ["outbox-1"],
    idempotentReplay: false,
    membership: sampleMembership(),
    ...overrides,
  };
}

function listResult(
  overrides: Partial<MembershipListResult> = {},
): MembershipListResult {
  return {
    items: [
      {
        ...sampleMembership(),
        principalDisplayName: null,
        principalKind: null,
        autoGrantedForUserId: null,
      },
    ],
    nextCursor: null,
    ...overrides,
  };
}

interface RequestContextOverrides {
  readonly actor?: Principal;
  readonly clientId?: string;
  readonly requestId?: string;
  readonly correlationId?: string;
}

function requestContext(
  overrides: RequestContextOverrides = {},
): PmRequestContext {
  return {
    actor: overrides.actor ?? principal(),
    clientId: overrides.clientId ?? "client-1",
    requestId: overrides.requestId ?? "request-1",
    correlationId: overrides.correlationId ?? "correlation-1",
  };
}

function writeContext(
  overrides: RequestContextOverrides & { readonly idempotencyKey?: string } = {},
): PmWriteContext {
  return {
    ...requestContext(overrides),
    idempotencyKey: overrides.idempotencyKey ?? RAW_KEY,
  };
}

function expectedAudit(context: PmRequestContext) {
  return createAuditContext({
    actor: context.actor,
    clientId: context.clientId,
    requestId: context.requestId,
    correlationId: context.correlationId,
    onBehalfOf: null,
  });
}

function grantCommand(
  overrides: Partial<GrantMembershipCommand> = {},
): GrantMembershipCommand {
  return {
    principalId: "user-target",
    role: "contributor",
    expectedRevision: 7,
    ...overrides,
  };
}

function changeCommand(
  overrides: Partial<ChangeMembershipRoleCommand> = {},
): ChangeMembershipRoleCommand {
  return {
    membershipId: "membership-9",
    role: "maintainer",
    expectedRevision: 8,
    ...overrides,
  };
}

function revokeCommand(
  overrides: Partial<RevokeMembershipCommand> = {},
): RevokeMembershipCommand {
  return {
    membershipId: "membership-9",
    expectedRevision: 9,
    ...overrides,
  };
}

function sortedKeys(value: object): string[] {
  return Object.keys(value).sort();
}

function inputAt<T>(inputs: readonly T[], index: number): T {
  const input = inputs[index];
  if (input === undefined) {
    throw new Error(`No storage input recorded at index ${String(index)}.`);
  }
  return input;
}

function lastInput<T>(inputs: readonly T[], method: string): T {
  const input = inputs.at(-1);
  if (input === undefined) {
    throw new Error(`${method} was not called.`);
  }
  return input;
}

class FakeMembershipStorage implements MembershipStorage {
  readonly calls: string[] = [];
  readonly grants: GrantMembershipStorageInput[] = [];
  readonly changes: ChangeMembershipRoleStorageInput[] = [];
  readonly revokes: RevokeMembershipStorageInput[] = [];
  readonly lists: ListMembershipsStorageInput[] = [];

  grantResult: MembershipMutationResult = mutationResult();
  changeResult: MembershipMutationResult = mutationResult({
    previousRevision: 4,
    newRevision: 5,
    membership: sampleMembership("membership-2"),
  });
  revokeResult: MembershipMutationResult = mutationResult({
    previousRevision: 5,
    newRevision: 6,
  });
  listResult: MembershipListResult = listResult();
  capabilitiesResult: ProjectCapabilitiesResult = {
    principalId: "principal-1",
    role: "owner",
    actions: ["project.read", "release.publish"],
  };
  readonly capabilityReads: ProjectCapabilitiesStorageInput[] = [];

  grantError: Error | null = null;
  changeError: Error | null = null;
  revokeError: Error | null = null;
  listError: Error | null = null;
  capabilitiesError: Error | null = null;

  grantMembership(
    input: GrantMembershipStorageInput,
  ): Promise<MembershipMutationResult> {
    this.calls.push("grantMembership");
    this.grants.push(input);
    if (this.grantError !== null) {
      throw this.grantError;
    }
    return Promise.resolve(this.grantResult);
  }

  changeMembershipRole(
    input: ChangeMembershipRoleStorageInput,
  ): Promise<MembershipMutationResult> {
    this.calls.push("changeMembershipRole");
    this.changes.push(input);
    if (this.changeError !== null) {
      throw this.changeError;
    }
    return Promise.resolve(this.changeResult);
  }

  revokeMembership(
    input: RevokeMembershipStorageInput,
  ): Promise<MembershipMutationResult> {
    this.calls.push("revokeMembership");
    this.revokes.push(input);
    if (this.revokeError !== null) {
      throw this.revokeError;
    }
    return Promise.resolve(this.revokeResult);
  }

  listMemberships(
    input: ListMembershipsStorageInput,
  ): Promise<MembershipListResult> {
    this.calls.push("listMemberships");
    this.lists.push(input);
    if (this.listError !== null) {
      throw this.listError;
    }
    return Promise.resolve(this.listResult);
  }

  getProjectCapabilities(
    input: ProjectCapabilitiesStorageInput,
  ): Promise<ProjectCapabilitiesResult> {
    this.calls.push("getProjectCapabilities");
    this.capabilityReads.push(input);
    if (this.capabilitiesError !== null) {
      throw this.capabilitiesError;
    }
    return Promise.resolve(this.capabilitiesResult);
  }

  get lastGrant(): GrantMembershipStorageInput {
    return lastInput(this.grants, "grantMembership");
  }

  get lastChange(): ChangeMembershipRoleStorageInput {
    return lastInput(this.changes, "changeMembershipRole");
  }

  get lastRevoke(): RevokeMembershipStorageInput {
    return lastInput(this.revokes, "revokeMembership");
  }

  get lastList(): ListMembershipsStorageInput {
    return lastInput(this.lists, "listMemberships");
  }
}

function createApplication(storage: FakeMembershipStorage): MembershipApplication {
  return new MembershipApplication({
    storage,
    clock: () => NOW,
    idGenerator: () => SERVER_EVENT_ID,
  });
}

describe("MembershipApplication.grant", () => {
  it("maps the command and server context onto one storage call", async () => {
    const storage = new FakeMembershipStorage();
    const application = createApplication(storage);
    const context = writeContext();

    const result = await application.grant(
      "project-1",
      context,
      grantCommand(),
    );

    expect(result).toBe(storage.grantResult);
    expect(storage.calls).toEqual(["grantMembership"]);

    const input = storage.lastGrant;
    expect(sortedKeys(input)).toEqual([...GRANT_STORAGE_KEYS].sort());
    expect(input.projectId).toBe("project-1");
    expect(input.expectedRevision).toBe(7);
    expect(input).not.toHaveProperty("action");
    expect(input.membershipId).toBe(GRANT_MEMBERSHIP_ID);
    expect(input.membershipId).toBe(
      deriveMembershipId("project-1", "user-target"),
    );
    expect(input.principalId).toBe("user-target");
    expect(input.role).toBe("contributor");
    expect(input.idempotencyKey).toBe(
      deriveStorageIdempotencyKey("user-owner", RAW_KEY),
    );
    expect(input.idempotencyKey).toMatch(/^http_[0-9a-f]{64}$/u);
    expect(input.idempotencyKey).not.toBe(RAW_KEY);
    expect(input.eventId).toBe(SERVER_EVENT_ID);
    expect(input.occurredAt).toBe(OCCURRED_AT);
    expect(input.audit).toEqual(expectedAudit(context));
    expect(input.audit.onBehalfOf).toBeNull();
    expect(input.commandInput).toEqual({
      principalId: "user-target",
      role: "contributor",
    });
    expect(sortedKeys(input.commandInput)).toEqual([
      "principalId",
      "role",
    ]);
  });
});

describe("grant membership id derivation", () => {
  it("uses the documented mem_<32 hex> format over a NUL-separated digest", () => {
    expect(deriveMembershipId("project-1", "user-target")).toBe(
      GRANT_MEMBERSHIP_ID,
    );
    expect(deriveMembershipId("project-1", "user-target")).toMatch(
      /^mem_[0-9a-f]{32}$/u,
    );
    // The NUL separator keeps ("ab","c") and ("a","bc") distinct.
    expect(deriveMembershipId("ab", "c")).not.toBe(
      deriveMembershipId("a", "bc"),
    );
  });

  it("is stable for the same project and principal across retries and actors", async () => {
    const storage = new FakeMembershipStorage();
    const application = createApplication(storage);

    await application.grant("project-1", writeContext(), grantCommand());
    await application.grant(
      "project-1",
      writeContext({
        actor: principal({ id: "user-other" }),
        idempotencyKey: "another-key",
      }),
      grantCommand(),
    );

    const first = inputAt(storage.grants, 0);
    const second = inputAt(storage.grants, 1);
    expect(first.membershipId).toBe(GRANT_MEMBERSHIP_ID);
    expect(second.membershipId).toBe(GRANT_MEMBERSHIP_ID);
    expect(second.principalId).toBe(first.principalId);
  });

  it("differs for a different project or a different principal", async () => {
    const storage = new FakeMembershipStorage();
    const application = createApplication(storage);

    await application.grant("project-1", writeContext(), grantCommand());
    await application.grant("project-2", writeContext(), grantCommand());
    await application.grant(
      "project-1",
      writeContext(),
      grantCommand({ principalId: "user-other" }),
    );

    const sameProject = inputAt(storage.grants, 0).membershipId;
    const otherProject = inputAt(storage.grants, 1).membershipId;
    const otherPrincipal = inputAt(storage.grants, 2).membershipId;
    expect(otherProject).toBe("mem_eb956be48529bf3b282fb5ce37b9cf20");
    expect(otherPrincipal).toBe("mem_82670b248c0e27aaeed547af65584584");
    expect(otherProject).not.toBe(sameProject);
    expect(otherPrincipal).not.toBe(sameProject);
    expect(otherProject).not.toBe(otherPrincipal);
  });
});

describe("MembershipApplication.changeRole", () => {
  it("maps the role change without leaking derived or identity fields", async () => {
    const storage = new FakeMembershipStorage();
    const application = createApplication(storage);
    const context = writeContext();

    const result = await application.changeRole(
      "project-1",
      context,
      changeCommand(),
    );

    expect(result).toBe(storage.changeResult);
    expect(storage.calls).toEqual(["changeMembershipRole"]);

    const input = storage.lastChange;
    expect(sortedKeys(input)).toEqual([...CHANGE_STORAGE_KEYS].sort());
    expect(input.projectId).toBe("project-1");
    expect(input.expectedRevision).toBe(8);
    expect(input).not.toHaveProperty("action");
    expect(input.membershipId).toBe("membership-9");
    expect(input.role).toBe("maintainer");
    expect(input.idempotencyKey).toBe(
      deriveStorageIdempotencyKey("user-owner", RAW_KEY),
    );
    expect(input.eventId).toBe(SERVER_EVENT_ID);
    expect(input.occurredAt).toBe(OCCURRED_AT);
    expect(input.audit).toEqual(expectedAudit(context));
    expect(input.audit.onBehalfOf).toBeNull();
    expect(input.commandInput).toEqual({
      membershipId: "membership-9",
      role: "maintainer",
    });
    expect(sortedKeys(input.commandInput)).toEqual(["membershipId", "role"]);
  });
});

describe("MembershipApplication.revoke", () => {
  it("maps the revocation without inventing a role or identity override", async () => {
    const storage = new FakeMembershipStorage();
    const application = createApplication(storage);
    const context = writeContext();

    const result = await application.revoke(
      "project-1",
      context,
      revokeCommand(),
    );

    expect(result).toBe(storage.revokeResult);
    expect(storage.calls).toEqual(["revokeMembership"]);

    const input = storage.lastRevoke;
    expect(sortedKeys(input)).toEqual([...REVOKE_STORAGE_KEYS].sort());
    expect(input.projectId).toBe("project-1");
    expect(input.expectedRevision).toBe(9);
    expect(input).not.toHaveProperty("action");
    expect(input.membershipId).toBe("membership-9");
    expect(input.idempotencyKey).toBe(
      deriveStorageIdempotencyKey("user-owner", RAW_KEY),
    );
    expect(input.eventId).toBe(SERVER_EVENT_ID);
    expect(input.occurredAt).toBe(OCCURRED_AT);
    expect(input.audit).toEqual(expectedAudit(context));
    expect(input.audit.onBehalfOf).toBeNull();
    expect(input.commandInput).toEqual({ membershipId: "membership-9" });
    expect(sortedKeys(input.commandInput)).toEqual(["membershipId"]);
  });
});

describe("MembershipApplication.list", () => {
  it("forwards the bounded query and server-side audit only", async () => {
    const storage = new FakeMembershipStorage();
    const application = createApplication(storage);
    const context = writeContext();

    const result = await application.list("project-1", context, {
      limit: 25,
      cursor: "cursor-1",
    });

    expect(result).toBe(storage.listResult);
    expect(storage.calls).toEqual(["listMemberships"]);

    const input = storage.lastList;
    expect(sortedKeys(input)).toEqual([
      "audit",
      "cursor",
      "limit",
      "projectId",
    ]);
    expect(input.projectId).toBe("project-1");
    expect(input.limit).toBe(25);
    expect(input.cursor).toBe("cursor-1");
    expect(input.audit).toEqual(expectedAudit(context));
    expect(input.audit.onBehalfOf).toBeNull();
  });

  it("omits absent optional query fields", async () => {
    const storage = new FakeMembershipStorage();
    const application = createApplication(storage);

    await application.list("project-1", writeContext());

    const input = storage.lastList;
    expect(sortedKeys(input)).toEqual(["audit", "projectId"]);
    expect(input).not.toHaveProperty("limit");
    expect(input).not.toHaveProperty("cursor");
  });

  it("ignores forged identity and audit fields on the query", async () => {
    const storage = new FakeMembershipStorage();
    const application = createApplication(storage);
    const context = writeContext();
    const forgedQuery = {
      limit: 10,
      cursor: "cursor-1",
      actor: principal({ id: "attacker", tenantId: "tenant-b" }),
      tenantId: "tenant-b",
      allowed: true,
      projectId: "project-forged",
      audit: { actorId: "attacker", tenantId: "tenant-b" },
    } as unknown as ListMembershipsQuery;

    await application.list("project-1", context, forgedQuery);

    const input = storage.lastList;
    expect(sortedKeys(input)).toEqual([
      "audit",
      "cursor",
      "limit",
      "projectId",
    ]);
    expect(input.projectId).toBe("project-1");
    expect(input.audit).toEqual(expectedAudit(context));
    expect(input.audit.actorId).toBe("user-owner");
    expect(input.audit.tenantId).toBe("tenant-a");
  });
});

describe("idempotency key derivation", () => {
  it("is stable for the same actor and raw key across request IDs", async () => {
    const storage = new FakeMembershipStorage();
    const application = createApplication(storage);

    await application.grant(
      "project-1",
      writeContext(),
      grantCommand(),
    );
    await application.grant(
      "project-1",
      writeContext({
        requestId: "request-2",
        correlationId: "correlation-2",
      }),
      grantCommand(),
    );

    const first = inputAt(storage.grants, 0);
    const second = inputAt(storage.grants, 1);
    expect(first.idempotencyKey).toBe(second.idempotencyKey);
    expect(first.idempotencyKey).toBe(
      deriveStorageIdempotencyKey("user-owner", RAW_KEY),
    );
  });

  it("does not collide for different actors reusing the same raw key", async () => {
    const storage = new FakeMembershipStorage();
    const application = createApplication(storage);

    await application.grant(
      "project-1",
      writeContext({ actor: principal({ id: "user-owner" }) }),
      grantCommand(),
    );
    await application.grant(
      "project-1",
      writeContext({
        actor: principal({ id: "user-other" }),
        idempotencyKey: RAW_KEY,
      }),
      grantCommand(),
    );

    const first = inputAt(storage.grants, 0);
    const second = inputAt(storage.grants, 1);
    expect(first.idempotencyKey).not.toBe(second.idempotencyKey);
    expect(first.idempotencyKey).toBe(
      deriveStorageIdempotencyKey("user-owner", RAW_KEY),
    );
    expect(second.idempotencyKey).toBe(
      deriveStorageIdempotencyKey("user-other", RAW_KEY),
    );
  });

  it("differs for different raw keys from the same actor", async () => {
    const storage = new FakeMembershipStorage();
    const application = createApplication(storage);

    await application.grant(
      "project-1",
      writeContext({ idempotencyKey: "key-one" }),
      grantCommand(),
    );
    await application.grant(
      "project-1",
      writeContext({ idempotencyKey: "key-two" }),
      grantCommand(),
    );

    const first = inputAt(storage.grants, 0);
    const second = inputAt(storage.grants, 1);
    expect(first.idempotencyKey).not.toBe(second.idempotencyKey);
  });
});

describe("server-side identity boundary", () => {
  it("ignores forged actor/tenant/audit/onBehalfOf fields in the command", async () => {
    const storage = new FakeMembershipStorage();
    const application = createApplication(storage);
    const context = writeContext();
    const forgedCommand = {
      ...grantCommand(),
      membershipId: "membership-attacker",
      actor: principal({ id: "attacker", tenantId: "tenant-b" }),
      actorId: "attacker",
      tenantId: "tenant-b",
      authSubject: "forged-auth-subject",
      onBehalfOf: {
        id: "forged-user",
        kind: "user",
        tenantId: "tenant-b",
      },
      allowed: true,
      roleOverride: "owner",
      actorRole: "owner",
      action: "project.policy.update",
      audit: {
        actorId: "attacker",
        actorKind: "user",
        tenantId: "tenant-b",
        authSubject: "forged-auth-subject",
        onBehalfOf: {
          id: "forged-user",
          kind: "user",
          tenantId: "tenant-b",
        },
        clientId: "forged-client",
        requestId: "forged-request",
        correlationId: "forged-correlation",
      },
      eventId: "forged-event",
      occurredAt: "1999-01-01T00:00:00.000Z",
      idempotencyKey: "forged-key",
      projectId: "project-forged",
      commandInput: { membershipId: "membership-9", role: "owner" },
    } as unknown as GrantMembershipCommand;

    await application.grant("project-1", context, forgedCommand);

    const input = storage.lastGrant;
    expect(sortedKeys(input)).toEqual([...GRANT_STORAGE_KEYS].sort());
    expect(input.projectId).toBe("project-1");
    expect(input.membershipId).toBe(GRANT_MEMBERSHIP_ID);
    expect(input.membershipId).not.toBe("membership-attacker");
    expect(input.eventId).toBe(SERVER_EVENT_ID);
    expect(input.occurredAt).toBe(OCCURRED_AT);
    expect(input.idempotencyKey).toBe(
      deriveStorageIdempotencyKey("user-owner", RAW_KEY),
    );
    expect(input.audit).toEqual(expectedAudit(context));
    expect(input.audit.actorId).toBe("user-owner");
    expect(input.audit.tenantId).toBe("tenant-a");
    expect(input.audit.authSubject).toBe("oidc|user-owner");
    expect(input.audit.onBehalfOf).toBeNull();
    expect(input).not.toHaveProperty("actor");
    expect(input).not.toHaveProperty("tenantId");
    expect(input).not.toHaveProperty("onBehalfOf");
    expect(input).not.toHaveProperty("allowed");
    expect(input).not.toHaveProperty("action");
    expect(input).not.toHaveProperty("actorRole");
    expect(input.commandInput).toEqual({
      principalId: "user-target",
      role: "contributor",
    });
    expect(input.commandInput).not.toHaveProperty("membershipId");
    expect(input.commandInput).not.toHaveProperty("action");
    expect(input.commandInput).not.toHaveProperty("allowed");
  });
});

/**
 * The application layer must not choose the authorization action. These are
 * structural assertions only: the fake Storage records what it received, while
 * the actual `project.update` decision and re-authorization remain Storage's
 * responsibility and are covered by Storage/integration tests, not here.
 */
describe("authorization ownership", () => {
  it("forwards no action, so Storage fixes project.update per write method", async () => {
    const storage = new FakeMembershipStorage();
    const application = createApplication(storage);
    const context = writeContext();

    await application.grant("project-1", context, grantCommand());
    await application.changeRole("project-1", context, changeCommand());
    await application.revoke("project-1", context, revokeCommand());

    const inputs = [storage.lastGrant, storage.lastChange, storage.lastRevoke];
    for (const input of inputs) {
      expect(input).not.toHaveProperty("action");
      expect(input).not.toHaveProperty("allowed");
      expect(input).not.toHaveProperty("actorRole");
      expect(input.commandInput).not.toHaveProperty("action");
      expect(input.commandInput).not.toHaveProperty("allowed");
      expect(input.audit).toEqual(expectedAudit(context));
    }
    expect(storage.calls).toEqual([
      "grantMembership",
      "changeMembershipRole",
      "revokeMembership",
    ]);
  });
});

describe("storage failure propagation", () => {
  it("propagates a grant StorageError unchanged without retrying", async () => {
    const storage = new FakeMembershipStorage();
    const error = new StorageError(
      "MEMBERSHIP_CONFLICT",
      "The membership already exists.",
    );
    storage.grantError = error;
    const application = createApplication(storage);

    await expect(
      application.grant("project-1", writeContext(), grantCommand()),
    ).rejects.toBe(error);
    expect(storage.calls).toEqual(["grantMembership"]);
  });

  it("propagates a changeRole DomainError unchanged without retrying", async () => {
    const storage = new FakeMembershipStorage();
    const error = new DomainError(
      "AUTHORIZATION_DENIED",
      "Project action is not authorized for the supplied actor context.",
    );
    storage.changeError = error;
    const application = createApplication(storage);

    await expect(
      application.changeRole("project-1", writeContext(), changeCommand()),
    ).rejects.toBe(error);
    expect(storage.calls).toEqual(["changeMembershipRole"]);
  });

  it("propagates a revoke revision conflict unchanged without retrying", async () => {
    const storage = new FakeMembershipStorage();
    const error = new StorageError(
      "REVISION_CONFLICT",
      "Expected revision 9 but the project is at revision 10.",
      { field: "expectedRevision", expectedRevision: 9, actualRevision: 10 },
    );
    storage.revokeError = error;
    const application = createApplication(storage);

    await expect(
      application.revoke("project-1", writeContext(), revokeCommand()),
    ).rejects.toBe(error);
    expect(storage.calls).toEqual(["revokeMembership"]);
  });

  it("propagates a list StorageError unchanged without retrying", async () => {
    const storage = new FakeMembershipStorage();
    const error = new StorageError(
      "INVALID_READ",
      "The membership list cursor is invalid.",
      { field: "cursor" },
    );
    storage.listError = error;
    const application = createApplication(storage);

    await expect(
      application.list("project-1", writeContext(), { cursor: "bad-cursor" }),
    ).rejects.toBe(error);
    expect(storage.calls).toEqual(["listMemberships"]);
  });
});

describe("clock and event id generation", () => {
  it("uses real server time and a UUID by default", async () => {
    const storage = new FakeMembershipStorage();
    const application = new MembershipApplication({ storage });

    await application.grant("project-1", writeContext(), grantCommand());

    const input = storage.lastGrant;
    expect(input.occurredAt).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u,
    );
    expect(new Date(input.occurredAt).toISOString()).toBe(input.occurredAt);
    expect(input.eventId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
    );
  });

  it("rejects an invalid clock date before calling Storage", async () => {
    const storage = new FakeMembershipStorage();
    const application = new MembershipApplication({
      storage,
      clock: () => new Date(Number.NaN),
      idGenerator: () => SERVER_EVENT_ID,
    });

    await expect(
      application.grant("project-1", writeContext(), grantCommand()),
    ).rejects.toThrow("The server clock returned an invalid date.");
    expect(storage.calls).toEqual([]);
  });

  it("rejects a non-Date clock value before calling Storage", async () => {
    const storage = new FakeMembershipStorage();
    const application = new MembershipApplication({
      storage,
      clock: () => "not-a-date" as unknown as Date,
      idGenerator: () => SERVER_EVENT_ID,
    });

    await expect(
      application.revoke("project-1", writeContext(), revokeCommand()),
    ).rejects.toThrow("The server clock returned an invalid date.");
    expect(storage.calls).toEqual([]);
  });

  it("rejects an invalid generated event id before calling Storage", async () => {
    const storage = new FakeMembershipStorage();
    const application = new MembershipApplication({
      storage,
      clock: () => NOW,
      idGenerator: () => "",
    });

    await expect(
      application.changeRole("project-1", writeContext(), changeCommand()),
    ).rejects.toThrow("The server ID generator returned an invalid event id.");
    expect(storage.calls).toEqual([]);
  });
});