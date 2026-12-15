/**
 * I015 Storage integration tests against the real PGlite schema.
 *
 * These tests exercise the transactional membership lane directly (no HTTP or
 * application service): current-Membership re-authorization, owner-only
 * management, last-active-human-owner protection, conditional revision,
 * command-level idempotency, append-only audit and rollback atomicity.
 *
 * `MembershipStorage` is imported from source on purpose: this lane is not yet
 * re-exported from the package public root (the lead wires that up separately).
 */
import {
  createPrincipal,
  createProject,
  grantMembership as grantMembershipDomain,
} from "@pm-platform/core";
import type {
  AuditContext,
  Membership,
  MembershipRole,
  Principal,
  PrincipalKind,
} from "@pm-platform/core";
import type { JsonObject } from "@pm-platform/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MembershipStorage } from "../../packages/storage/src/membership-storage.js";
import type {
  ChangeMembershipRoleInput,
  GrantMembershipInput,
  ListMembershipsInput,
  RevokeMembershipInput,
} from "../../packages/storage/src/membership-types.js";
import {
  CREATED,
  OCCURRED,
  bootstrapInput,
  countRows,
  createAudit,
  createIdentity,
  insertMembershipRow,
  insertPrincipalRow,
  insertUserWithRole,
  readRevision,
  revokeMembershipRow,
} from "./helpers/fixtures.js";
import type { IdentityFixture } from "./helpers/fixtures.js";
import { createStorageFixture } from "./helpers/pglite-runner.js";
import type { StorageFixture } from "./helpers/pglite-runner.js";

let fixture: StorageFixture | undefined;
let identity: IdentityFixture;
let memberships: MembershipStorage;

beforeEach(async () => {
  fixture = await createStorageFixture();
  identity = createIdentity();
  await fixture.storage.bootstrapProject(bootstrapInput(identity));
  memberships = new MembershipStorage(fixture.runner);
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
  readonly expectedRevision?: number;
  readonly actualRevision?: number;
}

async function expectCode(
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

async function revision(): Promise<number | undefined> {
  return readRevision(active().db, identity.project.id);
}

async function membershipRow(
  membershipId: string,
): Promise<{ role: string; status: string; revoked_at: string | null }> {
  const result = await active().db.query<{
    role: string;
    status: string;
    revoked_at: string | null;
  }>("SELECT role, status, revoked_at FROM memberships WHERE id = $1", [
    membershipId,
  ]);
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error(`Membership ${membershipId} does not exist.`);
  }
  return row;
}

function base(
  audit: AuditContext,
  expectedRevision: number,
  idempotencyKey: string,
  commandInput: JsonObject,
): {
  readonly projectId: string;
  readonly expectedRevision: number;
  readonly idempotencyKey: string;
  readonly audit: AuditContext;
  readonly eventId: string;
  readonly occurredAt: string;
  readonly commandInput: JsonObject;
} {
  return {
    projectId: identity.project.id,
    expectedRevision,
    idempotencyKey,
    audit,
    eventId: `event-${idempotencyKey}`,
    occurredAt: OCCURRED,
    commandInput,
  };
}

interface GrantOptions {
  readonly expectedRevision: number;
  readonly key: string;
  readonly membershipId: string;
  readonly principalId: string;
  readonly role: MembershipRole;
  readonly occurredAt?: string;
}

function grantInput(
  audit: AuditContext,
  options: GrantOptions,
): GrantMembershipInput {
  return {
    ...base(audit, options.expectedRevision, options.key, {
      membershipId: options.membershipId,
      principalId: options.principalId,
      role: options.role,
    }),
    membershipId: options.membershipId,
    principalId: options.principalId,
    role: options.role,
  };
}

interface ChangeOptions {
  readonly expectedRevision: number;
  readonly key: string;
  readonly membershipId: string;
  readonly role: MembershipRole;
}

function changeInput(
  audit: AuditContext,
  options: ChangeOptions,
): ChangeMembershipRoleInput {
  return {
    ...base(audit, options.expectedRevision, options.key, {
      membershipId: options.membershipId,
      role: options.role,
    }),
    membershipId: options.membershipId,
    role: options.role,
  };
}

interface RevokeOptions {
  readonly expectedRevision: number;
  readonly key: string;
  readonly membershipId: string;
}

function revokeInput(
  audit: AuditContext,
  options: RevokeOptions,
): RevokeMembershipInput {
  return {
    ...base(audit, options.expectedRevision, options.key, {
      membershipId: options.membershipId,
    }),
    membershipId: options.membershipId,
  };
}

async function createPrincipalRow(
  tenantId: string,
  suffix: string,
  kind: PrincipalKind,
): Promise<Principal> {
  const principal = createPrincipal({
    id: `${kind}-${suffix}`,
    kind,
    tenantId,
    displayName: `Principal ${suffix}`,
    authSubject: `oidc|${suffix}`,
    ...(kind === "agent" ? { ownerPrincipalId: identity.principal.id } : {}),
    createdAt: CREATED,
  });
  await insertPrincipalRow(active().db, principal);
  return principal;
}

interface MemberRow {
  readonly principal: Principal;
  readonly membership: Membership;
  readonly audit: AuditContext;
}

async function createMemberRow(
  suffix: string,
  role: MembershipRole,
  kind: PrincipalKind = "user",
  tenantId: string = identity.project.tenantId,
  projectId: string = identity.project.id,
): Promise<MemberRow> {
  const principal = await createPrincipalRow(tenantId, suffix, kind);
  const membership = grantMembershipDomain({
    id: `membership-${suffix}`,
    tenantId,
    projectId,
    principalId: principal.id,
    role,
    createdAt: CREATED,
  });
  await insertMembershipRow(active().db, membership);
  return {
    principal,
    membership,
    audit: createAudit(principal, {
      requestId: `request-${suffix}`,
      correlationId: `correlation-${suffix}`,
    }),
  };
}

async function bootstrapSiblingProject(
  projectId: string,
  suffix: string,
  tenantId: string,
): Promise<void> {
  const project = createProject({
    id: projectId,
    tenantId,
    name: `Project ${suffix}`,
    createdAt: CREATED,
  });
  const membership = grantMembershipDomain({
    id: `membership-owner-${suffix}`,
    tenantId,
    projectId,
    principalId: identity.principal.id,
    role: "owner",
    createdAt: CREATED,
  });
  await active().storage.bootstrapProject({
    project,
    principal: identity.principal,
    membership,
    audit: identity.audit,
    idempotencyKey: `bootstrap-${suffix}`,
    eventId: `bootstrap-event-${suffix}`,
    occurredAt: OCCURRED,
    outbox: [],
  });
}

describe("membership grant", () => {
  it("lets the human owner grant user and agent principals atomically", async () => {
    const { db } = active();
    const targetUser = await createPrincipalRow(
      identity.project.tenantId,
      "target-user",
      "user",
    );
    const targetAgent = await createPrincipalRow(
      identity.project.tenantId,
      "target-agent",
      "agent",
    );

    const first = await memberships.grantMembership(
      grantInput(identity.audit, {
        expectedRevision: 1,
        key: "grant-user",
        membershipId: "membership-target-user",
        principalId: targetUser.id,
        role: "contributor",
      }),
    );
    expect(first.idempotentReplay).toBe(false);
    expect(first.previousRevision).toBe(1);
    expect(first.newRevision).toBe(2);
    expect(first.outboxIds).toEqual([]);
    expect(first.membership).toMatchObject({
      id: "membership-target-user",
      tenantId: identity.project.tenantId,
      projectId: identity.project.id,
      principalId: targetUser.id,
      role: "contributor",
      status: "active",
      revokedAt: null,
    });

    const second = await memberships.grantMembership(
      grantInput(identity.audit, {
        expectedRevision: 2,
        key: "grant-agent",
        membershipId: "membership-target-agent",
        principalId: targetAgent.id,
        role: "agent",
      }),
    );
    expect(second.newRevision).toBe(3);
    expect(second.membership.role).toBe("agent");
    expect(second.membership.status).toBe("active");

    expect(await revision()).toBe(3);
    expect(await countRows(db, "memberships")).toBe(3);
    expect(await countRows(db, "audit_events")).toBe(3);
    expect(await countRows(db, "idempotency_records")).toBe(3);
    expect(await countRows(db, "outbox_events")).toBe(0);

    const audit = await active().storage.listAuditEvents({
      projectId: identity.project.id,
      audit: identity.audit,
    });
    const latest = audit.items[0];
    expect(latest).toMatchObject({ action: "membership.grant", revision: 3 });
    expect(latest?.details).toEqual({
      membershipId: "membership-target-agent",
      principalId: targetAgent.id,
      role: "agent",
      status: "active",
    });
    expect(JSON.stringify(latest?.details)).not.toContain(
      identity.audit.authSubject,
    );
  });

  it("rejects missing and cross-tenant target principals with the same safe error", async () => {
    const { db } = active();
    const outsider = await createPrincipalRow(
      "tenant-other",
      "outsider",
      "user",
    );

    const crossTenant = await expectCode(
      memberships.grantMembership(
        grantInput(identity.audit, {
          expectedRevision: 1,
          key: "grant-cross-tenant",
          membershipId: "membership-cross-tenant",
          principalId: outsider.id,
          role: "viewer",
        }),
      ),
      "AUTHORIZATION_DENIED",
    );
    const missing = await expectCode(
      memberships.grantMembership(
        grantInput(identity.audit, {
          expectedRevision: 1,
          key: "grant-missing-principal",
          membershipId: "membership-missing-principal",
          principalId: "principal-does-not-exist",
          role: "viewer",
        }),
      ),
      "AUTHORIZATION_DENIED",
    );

    expect(crossTenant.message).toBe(missing.message);
    expect(await revision()).toBe(1);
    expect(await countRows(db, "memberships")).toBe(1);
    expect(await countRows(db, "audit_events")).toBe(1);
    expect(await countRows(db, "idempotency_records")).toBe(1);
  });

  it("rejects role/kind mismatches without consuming a revision", async () => {
    const { db } = active();
    const agentPrincipal = await createPrincipalRow(
      identity.project.tenantId,
      "mismatch-agent",
      "agent",
    );
    const servicePrincipal = await createPrincipalRow(
      identity.project.tenantId,
      "mismatch-service",
      "service",
    );
    const userPrincipal = await createPrincipalRow(
      identity.project.tenantId,
      "mismatch-user",
      "user",
    );
    const userMember = await createMemberRow("mismatch-member", "contributor");

    const cases: readonly GrantMembershipInput[] = [
      grantInput(identity.audit, {
        expectedRevision: 1,
        key: "mismatch-owner-agent",
        membershipId: "membership-mismatch-1",
        principalId: agentPrincipal.id,
        role: "owner",
      }),
      grantInput(identity.audit, {
        expectedRevision: 1,
        key: "mismatch-maintainer-agent",
        membershipId: "membership-mismatch-2",
        principalId: agentPrincipal.id,
        role: "maintainer",
      }),
      grantInput(identity.audit, {
        expectedRevision: 1,
        key: "mismatch-agent-user",
        membershipId: "membership-mismatch-3",
        principalId: userPrincipal.id,
        role: "agent",
      }),
      grantInput(identity.audit, {
        expectedRevision: 1,
        key: "mismatch-owner-service",
        membershipId: "membership-mismatch-4",
        principalId: servicePrincipal.id,
        role: "owner",
      }),
    ];
    for (const input of cases) {
      await expectCode(
        memberships.grantMembership(input),
        "ROLE_KIND_MISMATCH",
      );
    }
    await expectCode(
      memberships.changeMembershipRole(
        changeInput(identity.audit, {
          expectedRevision: 1,
          key: "mismatch-change-agent",
          membershipId: userMember.membership.id,
          role: "agent",
        }),
      ),
      "ROLE_KIND_MISMATCH",
    );

    expect(await revision()).toBe(1);
    expect(await countRows(db, "memberships")).toBe(2);
    expect(await countRows(db, "audit_events")).toBe(1);
    expect(await countRows(db, "idempotency_records")).toBe(1);
  });
});

describe("maintainer management", () => {
  it("lets a maintainer manage maintainer/contributor/viewer/agent roles", async () => {
    const maintainer = await insertUserWithRole(
      active().db,
      identity,
      "maintainer",
      "manager",
    );
    const contributor = await createMemberRow("managed-contributor", "contributor");
    const viewerTarget = await createPrincipalRow(
      identity.project.tenantId,
      "granted-viewer",
      "user",
    );
    const maintainerTarget = await createPrincipalRow(
      identity.project.tenantId,
      "granted-maintainer",
      "user",
    );
    const agentTarget = await createPrincipalRow(
      identity.project.tenantId,
      "granted-agent",
      "agent",
    );

    const changed = await memberships.changeMembershipRole(
      changeInput(maintainer.audit, {
        expectedRevision: 1,
        key: "maintainer-change",
        membershipId: contributor.membership.id,
        role: "viewer",
      }),
    );
    expect(changed.newRevision).toBe(2);
    expect(changed.membership.role).toBe("viewer");

    const grantedViewer = await memberships.grantMembership(
      grantInput(maintainer.audit, {
        expectedRevision: 2,
        key: "maintainer-grant-viewer",
        membershipId: "membership-granted-viewer",
        principalId: viewerTarget.id,
        role: "viewer",
      }),
    );
    expect(grantedViewer.newRevision).toBe(3);

    const grantedMaintainer = await memberships.grantMembership(
      grantInput(maintainer.audit, {
        expectedRevision: 3,
        key: "maintainer-grant-maintainer",
        membershipId: "membership-granted-maintainer",
        principalId: maintainerTarget.id,
        role: "maintainer",
      }),
    );
    expect(grantedMaintainer.newRevision).toBe(4);

    const grantedAgent = await memberships.grantMembership(
      grantInput(maintainer.audit, {
        expectedRevision: 4,
        key: "maintainer-grant-agent",
        membershipId: "membership-granted-agent",
        principalId: agentTarget.id,
        role: "agent",
      }),
    );
    expect(grantedAgent.newRevision).toBe(5);
    expect(grantedAgent.membership.role).toBe("agent");

    const revokedContributor = await memberships.revokeMembership(
      revokeInput(maintainer.audit, {
        expectedRevision: 5,
        key: "maintainer-revoke",
        membershipId: contributor.membership.id,
      }),
    );
    expect(revokedContributor.newRevision).toBe(6);
    expect(revokedContributor.membership.status).toBe("revoked");
    expect(revokedContributor.outboxIds).toEqual([]);

    const audit = await active().storage.listAuditEvents({
      projectId: identity.project.id,
      audit: identity.audit,
    });
    expect(audit.items[0]?.actor.actorId).toBe(maintainer.principal.id);
    expect(audit.items[0]?.action).toBe("membership.revoke");
    expect(audit.items[0]?.details).toEqual({
      membershipId: contributor.membership.id,
      principalId: contributor.principal.id,
      role: "viewer",
      status: "revoked",
    });
  });

  it("denies a maintainer every owner-only management path", async () => {
    const { db } = active();
    const maintainer = await insertUserWithRole(
      active().db,
      identity,
      "maintainer",
      "denied-manager",
    );
    const ownerB = await createMemberRow("owner-two", "owner");
    const contributor = await createMemberRow("plain-contributor", "contributor");
    const promotionTarget = await createPrincipalRow(
      identity.project.tenantId,
      "promotion-target",
      "user",
    );

    await expectCode(
      memberships.grantMembership(
        grantInput(maintainer.audit, {
          expectedRevision: 1,
          key: "maint-grant-owner",
          membershipId: "membership-maint-owner",
          principalId: promotionTarget.id,
          role: "owner",
        }),
      ),
      "AUTHORIZATION_DENIED",
    );
    await expectCode(
      memberships.changeMembershipRole(
        changeInput(maintainer.audit, {
          expectedRevision: 1,
          key: "maint-promote-owner",
          membershipId: contributor.membership.id,
          role: "owner",
        }),
      ),
      "AUTHORIZATION_DENIED",
    );
    await expectCode(
      memberships.changeMembershipRole(
        changeInput(maintainer.audit, {
          expectedRevision: 1,
          key: "maint-demote-owner",
          membershipId: ownerB.membership.id,
          role: "maintainer",
        }),
      ),
      "AUTHORIZATION_DENIED",
    );
    await expectCode(
      memberships.revokeMembership(
        revokeInput(maintainer.audit, {
          expectedRevision: 1,
          key: "maint-revoke-owner",
          membershipId: ownerB.membership.id,
        }),
      ),
      "AUTHORIZATION_DENIED",
    );

    expect(await revision()).toBe(1);
    expect(await countRows(db, "memberships")).toBe(4);
    expect(await countRows(db, "audit_events")).toBe(1);
    expect(await countRows(db, "idempotency_records")).toBe(1);
    expect((await membershipRow(ownerB.membership.id)).role).toBe("owner");
    expect((await membershipRow(contributor.membership.id)).role).toBe(
      "contributor",
    );
  });

  it("rejects agent, service, viewer and forged audits even for project.update", async () => {
    const { db } = active();
    const agentActor = await createMemberRow("agent-actor", "agent", "agent");
    const serviceActor = await createMemberRow(
      "service-actor",
      "maintainer",
      "service",
    );
    const viewer = await insertUserWithRole(
      active().db,
      identity,
      "viewer",
      "viewer-actor",
    );
    const target = await createPrincipalRow(
      identity.project.tenantId,
      "denial-target",
      "user",
    );

    const targetIds = [
      ["grant-by-agent", "membership-by-agent"],
      ["grant-by-service", "membership-by-service"],
      ["grant-by-viewer", "membership-by-viewer"],
      ["grant-by-forged", "membership-by-forged"],
    ] as const;

    await expectCode(
      memberships.grantMembership(
        grantInput(agentActor.audit, {
          expectedRevision: 1,
          key: targetIds[0][0],
          membershipId: targetIds[0][1],
          principalId: target.id,
          role: "viewer",
        }),
      ),
      "AUTHORIZATION_DENIED",
    );
    await expectCode(
      memberships.grantMembership(
        grantInput(serviceActor.audit, {
          expectedRevision: 1,
          key: targetIds[1][0],
          membershipId: targetIds[1][1],
          principalId: target.id,
          role: "viewer",
        }),
      ),
      "AUTHORIZATION_DENIED",
    );
    await expectCode(
      memberships.grantMembership(
        grantInput(viewer.audit, {
          expectedRevision: 1,
          key: targetIds[2][0],
          membershipId: targetIds[2][1],
          principalId: target.id,
          role: "viewer",
        }),
      ),
      "AUTHORIZATION_DENIED",
    );
    const forgedAudit: AuditContext = {
      ...identity.audit,
      actorKind: "agent",
    };
    await expectCode(
      memberships.grantMembership(
        grantInput(forgedAudit, {
          expectedRevision: 1,
          key: targetIds[3][0],
          membershipId: targetIds[3][1],
          principalId: target.id,
          role: "viewer",
        }),
      ),
      "AUTHORIZATION_DENIED",
    );

    expect(await revision()).toBe(1);
    expect(await countRows(db, "memberships")).toBe(4);
    expect(await countRows(db, "audit_events")).toBe(1);
    expect(await countRows(db, "idempotency_records")).toBe(1);
  });
});

describe("owner safety", () => {
  it("protects the last active human owner on demote and revoke with full rollback", async () => {
    const { db } = active();

    const demote = await expectCode(
      memberships.changeMembershipRole(
        changeInput(identity.audit, {
          expectedRevision: 1,
          key: "last-owner-demote",
          membershipId: identity.membership.id,
          role: "maintainer",
        }),
      ),
      "LAST_OWNER_REQUIRED",
    );
    expect(demote.code).toBe("LAST_OWNER_REQUIRED");
    const revoke = await expectCode(
      memberships.revokeMembership(
        revokeInput(identity.audit, {
          expectedRevision: 1,
          key: "last-owner-revoke",
          membershipId: identity.membership.id,
        }),
      ),
      "LAST_OWNER_REQUIRED",
    );
    expect(revoke.code).toBe("LAST_OWNER_REQUIRED");

    const row = await membershipRow(identity.membership.id);
    expect(row.role).toBe("owner");
    expect(row.status).toBe("active");
    expect(row.revoked_at).toBeNull();
    expect(await revision()).toBe(1);
    expect(await countRows(db, "memberships")).toBe(1);
    expect(await countRows(db, "audit_events")).toBe(1);
    expect(await countRows(db, "idempotency_records")).toBe(1);
    expect(await countRows(db, "outbox_events")).toBe(0);
  });

  it("allows one of two owners to revoke the other, then blocks the last one", async () => {
    const { db } = active();
    const ownerB = await createMemberRow("owner-second", "owner");

    const revoked = await memberships.revokeMembership(
      revokeInput(identity.audit, {
        expectedRevision: 1,
        key: "revoke-second-owner",
        membershipId: ownerB.membership.id,
      }),
    );
    expect(revoked.idempotentReplay).toBe(false);
    expect(revoked.newRevision).toBe(2);
    expect(revoked.membership.status).toBe("revoked");
    expect(revoked.membership.revokedAt).toBe(OCCURRED);
    expect(revoked.outboxIds).toEqual([]);
    expect((await membershipRow(ownerB.membership.id)).status).toBe("revoked");

    await expectCode(
      memberships.changeMembershipRole(
        changeInput(identity.audit, {
          expectedRevision: 2,
          key: "demote-remaining-owner",
          membershipId: identity.membership.id,
          role: "maintainer",
        }),
      ),
      "LAST_OWNER_REQUIRED",
    );
    expect(await revision()).toBe(2);
    expect(await countRows(db, "memberships")).toBe(2);
    expect(await countRows(db, "audit_events")).toBe(2);
  });

  it("rejects the revoked actor's later writes and old-key replay", async () => {
    const { db } = active();
    const userC = await createPrincipalRow(
      identity.project.tenantId,
      "revoked-actor",
      "user",
    );
    const targetD = await createPrincipalRow(
      identity.project.tenantId,
      "replay-target",
      "user",
    );

    await memberships.grantMembership(
      grantInput(identity.audit, {
        expectedRevision: 1,
        key: "grant-revoked-actor",
        membershipId: "membership-revoked-actor",
        principalId: userC.id,
        role: "contributor",
      }),
    );
    await memberships.changeMembershipRole(
      changeInput(identity.audit, {
        expectedRevision: 2,
        key: "promote-revoked-actor",
        membershipId: "membership-revoked-actor",
        role: "maintainer",
      }),
    );

    const actorCAudit = createAudit(userC, {
      requestId: "request-revoked-actor-write",
      correlationId: "correlation-revoked-actor-write",
    });
    const priorGrant = grantInput(actorCAudit, {
      expectedRevision: 3,
      key: "grant-by-revoked-actor",
      membershipId: "membership-replay-target",
      principalId: targetD.id,
      role: "viewer",
    });
    const inserted = await memberships.grantMembership(priorGrant);
    expect(inserted.newRevision).toBe(4);

    await memberships.revokeMembership(
      revokeInput(identity.audit, {
        expectedRevision: 4,
        key: "revoke-actor",
        membershipId: "membership-revoked-actor",
      }),
    );
    expect(await revision()).toBe(5);
    const auditsBefore = await countRows(db, "audit_events");

    await expectCode(
      memberships.grantMembership(priorGrant),
      "AUTHORIZATION_DENIED",
    );
    await expectCode(
      memberships.grantMembership(
        grantInput(actorCAudit, {
          expectedRevision: 5,
          key: "grant-after-revocation",
          membershipId: "membership-after-revocation",
          principalId: targetD.id,
          role: "viewer",
        }),
      ),
      "AUTHORIZATION_DENIED",
    );

    expect(await revision()).toBe(5);
    expect(await countRows(db, "audit_events")).toBe(auditsBefore);
    expect((await membershipRow("membership-replay-target")).status).toBe(
      "active",
    );
  });
});

describe("revision, idempotency and concurrency", () => {
  it("replays the same key/command without revision, membership or audit growth", async () => {
    const { db } = active();
    const target = await createPrincipalRow(
      identity.project.tenantId,
      "idempotent-target",
      "user",
    );
    const input = grantInput(identity.audit, {
      expectedRevision: 1,
      key: "idempotent-grant",
      membershipId: "membership-idempotent",
      principalId: target.id,
      role: "contributor",
    });

    const first = await memberships.grantMembership(input);
    const replay = await memberships.grantMembership(input);

    expect(replay.idempotentReplay).toBe(true);
    expect(replay.previousRevision).toBe(first.previousRevision);
    expect(replay.newRevision).toBe(first.newRevision);
    expect(replay.membership).toEqual(first.membership);
    expect(replay.outboxIds).toEqual([]);
    expect(await revision()).toBe(2);
    expect(await countRows(db, "memberships")).toBe(2);
    expect(await countRows(db, "audit_events")).toBe(2);
    expect(await countRows(db, "idempotency_records")).toBe(2);

    await expectCode(
      memberships.grantMembership({
        ...input,
        role: "viewer",
        commandInput: {
          membershipId: "membership-idempotent",
          principalId: target.id,
          role: "viewer",
        },
      }),
      "IDEMPOTENCY_CONFLICT",
    );
    await expectCode(
      memberships.changeMembershipRole(
        changeInput(identity.audit, {
          expectedRevision: 1,
          key: "idempotent-grant",
          membershipId: "membership-idempotent",
          role: "viewer",
        }),
      ),
      "IDEMPOTENCY_CONFLICT",
    );

    expect(await revision()).toBe(2);
    expect(await countRows(db, "memberships")).toBe(2);
    expect(await countRows(db, "audit_events")).toBe(2);
    expect(await countRows(db, "idempotency_records")).toBe(2);
  });

  it("lets at most one of two same-revision writes commit", async () => {
    const { db } = active();
    const firstTarget = await createPrincipalRow(
      identity.project.tenantId,
      "concurrent-first",
      "user",
    );
    const secondTarget = await createPrincipalRow(
      identity.project.tenantId,
      "concurrent-second",
      "user",
    );

    const results = await Promise.allSettled([
      memberships.grantMembership(
        grantInput(identity.audit, {
          expectedRevision: 1,
          key: "concurrent-first",
          membershipId: "membership-concurrent-first",
          principalId: firstTarget.id,
          role: "viewer",
        }),
      ),
      memberships.grantMembership(
        grantInput(identity.audit, {
          expectedRevision: 1,
          key: "concurrent-second",
          membershipId: "membership-concurrent-second",
          principalId: secondTarget.id,
          role: "viewer",
        }),
      ),
    ]);

    const fulfilled = results.filter(
      (result) => result.status === "fulfilled",
    );
    const rejected = results.filter((result) => result.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const reason = (rejected[0] as PromiseRejectedResult)
      .reason as CodedError;
    expect(reason.code).toBe("REVISION_CONFLICT");
    expect(await revision()).toBe(2);
    expect(await countRows(db, "memberships")).toBe(2);
    expect(await countRows(db, "audit_events")).toBe(2);
    expect(await countRows(db, "idempotency_records")).toBe(2);
  });

  it("rejects a stale expectedRevision with conflict metadata", async () => {
    const target = await createPrincipalRow(
      identity.project.tenantId,
      "stale-target",
      "user",
    );
    const error = await expectCode(
      memberships.grantMembership(
        grantInput(identity.audit, {
          expectedRevision: 42,
          key: "stale-revision",
          membershipId: "membership-stale",
          principalId: target.id,
          role: "viewer",
        }),
      ),
      "REVISION_CONFLICT",
    );
    expect(error.expectedRevision).toBe(42);
    expect(error.actualRevision).toBe(1);
    expect(await revision()).toBe(1);
  });

  it("freezes revoked memberships and propagates Core's not-active error", async () => {
    const { db } = active();
    const target = await createPrincipalRow(
      identity.project.tenantId,
      "frozen-target",
      "user",
    );
    const other = await createPrincipalRow(
      identity.project.tenantId,
      "frozen-other",
      "user",
    );
    const revokeRequest = revokeInput(identity.audit, {
      expectedRevision: 2,
      key: "freeze-revoke",
      membershipId: "membership-frozen",
    });

    await memberships.grantMembership(
      grantInput(identity.audit, {
        expectedRevision: 1,
        key: "freeze-grant",
        membershipId: "membership-frozen",
        principalId: target.id,
        role: "contributor",
      }),
    );
    const revoked = await memberships.revokeMembership(revokeRequest);
    expect(revoked.membership.status).toBe("revoked");

    const replayed = await memberships.revokeMembership(revokeRequest);
    expect(replayed.idempotentReplay).toBe(true);
    expect(replayed.membership.status).toBe("revoked");
    expect(await revision()).toBe(3);

    await expectCode(
      memberships.grantMembership(
        grantInput(identity.audit, {
          expectedRevision: 3,
          key: "freeze-regrant-principal",
          membershipId: "membership-frozen-new",
          principalId: target.id,
          role: "viewer",
        }),
      ),
      "MEMBERSHIP_CONFLICT",
    );
    await expectCode(
      memberships.grantMembership(
        grantInput(identity.audit, {
          expectedRevision: 3,
          key: "freeze-reuse-id",
          membershipId: "membership-frozen",
          principalId: other.id,
          role: "viewer",
        }),
      ),
      "MEMBERSHIP_CONFLICT",
    );
    await expectCode(
      memberships.revokeMembership(
        revokeInput(identity.audit, {
          expectedRevision: 3,
          key: "freeze-revoke-again",
          membershipId: "membership-frozen",
        }),
      ),
      "MEMBERSHIP_NOT_ACTIVE",
    );
    await expectCode(
      memberships.changeMembershipRole(
        changeInput(identity.audit, {
          expectedRevision: 3,
          key: "freeze-change-again",
          membershipId: "membership-frozen",
          role: "viewer",
        }),
      ),
      "MEMBERSHIP_NOT_ACTIVE",
    );

    expect(await revision()).toBe(3);
    expect((await membershipRow("membership-frozen")).status).toBe("revoked");
    expect(await countRows(db, "memberships")).toBe(2);
    expect(await countRows(db, "outbox_events")).toBe(0);
  });
});

describe("bounded membership listing", () => {
  it("paginates by id ascending, includes revoked rows and isolates tenants/projects", async () => {
    const { db } = active();
    const memberA = await createMemberRow("list-a", "contributor");
    const memberB = await createMemberRow("list-b", "viewer");
    await createMemberRow("list-c", "maintainer");
    await createMemberRow("list-d", "agent", "agent");
    const viewer = await insertUserWithRole(
      active().db,
      identity,
      "viewer",
      "list-viewer",
    );
    await revokeMembershipRow(db, memberB.membership);

    await bootstrapSiblingProject(
      "project-two",
      "two",
      identity.project.tenantId,
    );
    const otherTenant = createIdentity({ suffix: "other-tenant" });
    await active().storage.bootstrapProject(bootstrapInput(otherTenant));

    const expectedIds = [
      "membership-list-a",
      "membership-list-b",
      "membership-list-c",
      "membership-list-d",
      identity.membership.id,
      viewer.membership.id,
    ].sort();

    const pageOne = await memberships.listMemberships({
      projectId: identity.project.id,
      audit: identity.audit,
      limit: 2,
    });
    expect(pageOne.items.map((item) => item.id)).toEqual(
      expectedIds.slice(0, 2),
    );
    if (pageOne.nextCursor === null) {
      throw new Error("Expected a next cursor.");
    }

    const pageTwo = await memberships.listMemberships({
      projectId: identity.project.id,
      audit: identity.audit,
      limit: 2,
      cursor: pageOne.nextCursor,
    });
    expect(pageTwo.items.map((item) => item.id)).toEqual(
      expectedIds.slice(2, 4),
    );
    if (pageTwo.nextCursor === null) {
      throw new Error("Expected a next cursor.");
    }

    const pageThree = await memberships.listMemberships({
      projectId: identity.project.id,
      audit: identity.audit,
      limit: 2,
      cursor: pageTwo.nextCursor,
    });
    expect(pageThree.items.map((item) => item.id)).toEqual(
      expectedIds.slice(4, 6),
    );
    expect(pageThree.nextCursor).toBeNull();

    const all = await memberships.listMemberships({
      projectId: identity.project.id,
      audit: identity.audit,
      limit: 100,
    });
    expect(all.items.map((item) => item.id)).toEqual(expectedIds);
    expect(
      all.items.find((item) => item.id === memberB.membership.id)?.status,
    ).toBe("revoked");
    expect(
      all.items.some((item) => item.id === memberA.membership.id),
    ).toBe(true);

    // Tenant is derived from the authorized Project, never from the caller.
    const sneaky = {
      projectId: identity.project.id,
      audit: identity.audit,
      tenantId: otherTenant.project.tenantId,
    } as unknown as ListMembershipsInput;
    expect((await memberships.listMemberships(sneaky)).items).toHaveLength(
      expectedIds.length,
    );

    // A viewer may read the list; revoked rows remain visible for audit.
    const viewerList = await memberships.listMemberships({
      projectId: identity.project.id,
      audit: viewer.audit,
    });
    expect(viewerList.items).toHaveLength(expectedIds.length);

    await expectCode(
      memberships.listMemberships({
        projectId: "project-two",
        audit: viewer.audit,
      }),
      "AUTHORIZATION_DENIED",
    );
    await expectCode(
      memberships.listMemberships({
        projectId: otherTenant.project.id,
        audit: identity.audit,
      }),
      "AUTHORIZATION_DENIED",
    );
    await expectCode(
      memberships.listMemberships({
        projectId: identity.project.id,
        audit: identity.audit,
        limit: 0,
      }),
      "INVALID_READ",
    );
    await expectCode(
      memberships.listMemberships({
        projectId: identity.project.id,
        audit: identity.audit,
        limit: 101,
      }),
      "INVALID_READ",
    );
    await expectCode(
      memberships.listMemberships({
        projectId: identity.project.id,
        audit: identity.audit,
        cursor: "not-a-valid-cursor",
      }),
      "INVALID_READ",
    );
  });
});