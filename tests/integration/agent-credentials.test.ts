import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAuditContext, createPrincipal } from "@pm-platform/core";
import type { AuditContext, Principal } from "@pm-platform/core";
import {
  AGENT_CREDENTIAL_TOKEN_PATTERN,
  AgentCredentialStorage,
  IdentityStorage,
  MembershipStorage,
} from "@pm-platform/storage";
import { createStorageFixture } from "./helpers/pglite-runner.js";
import type { StorageFixture } from "./helpers/pglite-runner.js";
import { bootstrapInput, createIdentity } from "./helpers/fixtures.js";
import { itemInsert, writeInput } from "./helpers/fixtures.js";
import type { IdentityFixture } from "./helpers/fixtures.js";

let fixture: StorageFixture | undefined;
let agents: AgentCredentialStorage;
let memberships: MembershipStorage;
let identityStorage: IdentityStorage;
let identity: IdentityFixture;

const tenantId = "tenant-one";
const created = "2026-12-05T00:00:02.000Z";
const issuedAt = "2026-12-05T00:00:03.000Z";
const later = new Date("2026-12-06T00:00:00.000Z");
const oneDay = 24 * 60 * 60;

beforeEach(async () => {
  fixture = await createStorageFixture();
  agents = new AgentCredentialStorage(fixture.runner);
  memberships = new MembershipStorage(fixture.runner);
  identityStorage = new IdentityStorage(fixture.runner);
  identity = createIdentity();
  await fixture.storage.bootstrapProject(bootstrapInput(identity));
});

afterEach(async () => {
  await fixture?.cleanup();
  fixture = undefined;
});

function active(): StorageFixture {
  if (fixture === undefined) {
    throw new Error("Agent fixture is not initialized.");
  }
  return fixture;
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toHaveProperty("code", code);
}

function userPrincipal(
  suffix: string,
  kind: Principal["kind"] = "user",
): Principal {
  return createPrincipal({
    id: `user-${suffix}`,
    kind,
    tenantId,
    displayName: `User ${suffix}`,
    authSubject: `oidc|${suffix}`,
    createdAt: created,
  });
}

async function persistUser(suffix: string): Promise<Principal> {
  const principal = userPrincipal(suffix);
  await active().db.query(
    `INSERT INTO principals (id, tenant_id, data, created_at, updated_at)
     VALUES ($1, $2, $3::jsonb, $4, $5)`,
    [
      principal.id,
      principal.tenantId,
      JSON.stringify(principal),
      principal.createdAt,
      principal.updatedAt,
    ],
  );
  return principal;
}

function grantAgentMembership(input: {
  readonly agentId: string;
  readonly expectedRevision: number;
  readonly key: string;
  readonly role?: "agent" | "viewer" | "maintainer";
  readonly principalId?: string;
}): Promise<unknown> {
  const principalId = input.principalId ?? input.agentId;
  const role = input.role ?? (input.principalId === undefined ? "agent" : "viewer");
  return memberships.grantMembership({
    projectId: identity.project.id,
    expectedRevision: input.expectedRevision,
    idempotencyKey: input.key,
    audit: identity.audit,
    eventId: `event-${input.key}`,
    occurredAt: created,
    commandInput: {
      membershipId: `membership-${input.key}`,
      principalId,
      role,
    },
    membershipId: `membership-${input.key}`,
    principalId,
    role,
  });
}

describe("I060 agent identities and credentials", () => {
  it("creates an agent owned by the calling user and authenticates with delegation", async () => {
    const agent = await agents.createAgent({
      tenantId,
      actor: identity.principal,
      displayName: "Builder",
      now: new Date(created),
    });
    expect(agent).toMatchObject({
      displayName: "Builder",
      credentials: [],
    });
    expect(agent.agentId).toMatch(/^agent-[0-9a-f-]{36}$/u);

    const before = await agents.listAgents({
      tenantId,
      actor: identity.principal,
      now: new Date(created),
    });
    expect(before[0]?.credentials).toEqual([]);

    const issued = await agents.issue({
      tenantId,
      actor: identity.principal,
      agentId: agent.agentId,
      now: new Date(issuedAt),
      ttlSeconds: 90 * oneDay,
    });
    expect(issued.token).toMatch(AGENT_CREDENTIAL_TOKEN_PATTERN);
    expect(issued.token.startsWith(`${issued.credentialId}_`)).toBe(true);
    expect(issued.rotated).toBe(false);

    const unused = await agents.listAgents({
      tenantId,
      actor: identity.principal,
      now: new Date(issuedAt),
    });
    expect(unused[0]?.credentials[0]?.state).toBe("unused");

    const authentication = await agents.authenticate(issued.token, later);
    expect(authentication).not.toBeNull();
    expect(authentication?.actor).toMatchObject({
      id: agent.agentId,
      kind: "agent",
      ownerPrincipalId: identity.principal.id,
    });
    expect(authentication?.onBehalfOf).toEqual({
      id: identity.principal.id,
      kind: "user",
      tenantId,
    });
    expect(authentication?.credentialId).toBe(issued.credentialId);

    const used = await agents.listAgents({
      tenantId,
      actor: identity.principal,
      now: new Date("2026-12-06T00:00:01.000Z"),
    });
    expect(used[0]?.credentials[0]).toMatchObject({
      credentialId: issued.credentialId,
      state: "active",
    });
    expect(used[0]?.credentials[0]?.lastUsedAt).toBe(
      "2026-12-06T00:00:00.000Z",
    );
  });

  it("rotates, revokes and expires credentials without returning plaintext again", async () => {
    const agent = await agents.createAgent({
      tenantId,
      actor: identity.principal,
      displayName: "Rotator",
      now: new Date(created),
    });
    const first = await agents.issue({
      tenantId,
      actor: identity.principal,
      agentId: agent.agentId,
      now: new Date(issuedAt),
      ttlSeconds: 90 * oneDay,
    });
    const second = await agents.issue({
      tenantId,
      actor: identity.principal,
      agentId: agent.agentId,
      now: new Date("2026-12-05T00:00:04.000Z"),
      ttlSeconds: 90 * oneDay,
    });
    expect(second.rotated).toBe(true);
    expect(await agents.authenticate(first.token, later)).toBeNull();
    expect(await agents.authenticate(second.token, later)).not.toBeNull();

    const listed = await agents.listAgents({
      tenantId,
      actor: identity.principal,
      now: later,
    });
    expect(listed[0]?.credentials.map((entry) => entry.state).sort()).toEqual([
      "active",
      "revoked",
    ]);

    await agents.revoke({
      tenantId,
      actor: identity.principal,
      agentId: agent.agentId,
      credentialId: second.credentialId,
      now: new Date("2026-12-05T00:00:05.000Z"),
    });
    expect(await agents.authenticate(second.token, later)).toBeNull();

    const expiring = await agents.issue({
      tenantId,
      actor: identity.principal,
      agentId: agent.agentId,
      now: new Date("2026-12-05T00:00:06.000Z"),
      ttlSeconds: 60,
    });
    expect(
      await agents.authenticate(expiring.token, new Date("2026-12-05T00:02:00.000Z")),
    ).toBeNull();
    const states = await agents.listAgents({
      tenantId,
      actor: identity.principal,
      now: new Date("2026-12-05T00:02:00.000Z"),
    });
    expect(states[0]?.credentials.map((entry) => entry.state)).toContain(
      "expired",
    );
  });

  it("keeps agents private to their owning user and rejects agent self-service", async () => {
    const agent = await agents.createAgent({
      tenantId,
      actor: identity.principal,
      displayName: "Private",
      now: new Date(created),
    });
    const issued = await agents.issue({
      tenantId,
      actor: identity.principal,
      agentId: agent.agentId,
      now: new Date(issuedAt),
      ttlSeconds: 90 * oneDay,
    });
    const otherUser = userPrincipal("other");

    await expectCode(
      agents.issue({
        tenantId,
        actor: otherUser,
        agentId: agent.agentId,
        now: later,
        ttlSeconds: 90 * oneDay,
      }),
      "AUTHORIZATION_DENIED",
    );
    await expectCode(
      agents.revoke({
        tenantId,
        actor: otherUser,
        agentId: agent.agentId,
        credentialId: issued.credentialId,
        now: later,
      }),
      "AUTHORIZATION_DENIED",
    );
    expect(
      await agents.listAgents({ tenantId, actor: otherUser, now: later }),
    ).toEqual([]);

    const authentication = await agents.authenticate(issued.token, later);
    if (authentication === null) {
      throw new Error("Expected the issued agent credential to authenticate.");
    }
    await expectCode(
      agents.createAgent({
        tenantId,
        actor: authentication.actor,
        displayName: "Nested",
        now: later,
      }),
      "AUTHORIZATION_DENIED",
    );

    // Even the owner cannot grant the human-only owner role to an agent.
    await expectCode(
      memberships.grantMembership({
        projectId: identity.project.id,
        expectedRevision: 1,
        idempotencyKey: "grant-agent-owner",
        audit: identity.audit,
        eventId: "event-grant-agent-owner",
        occurredAt: created,
        commandInput: {
          membershipId: "membership-agent-owner",
          principalId: agent.agentId,
          role: "owner",
        },
        membershipId: "membership-agent-owner",
        principalId: agent.agentId,
        role: "owner",
      }),
      "ROLE_KIND_MISMATCH",
    );
  });

  it("intersects agent permissions with the owning user and records both subjects", async () => {
    const viewer = await persistUser("viewer");
    await grantAgentMembership({
      agentId: viewer.id,
      expectedRevision: 1,
      key: "grant-viewer",
      role: "viewer",
      principalId: viewer.id,
    });
    const agent = await agents.createAgent({
      tenantId,
      actor: viewer,
      displayName: "Viewer Agent",
      now: new Date(created),
    });
    const issued = await agents.issue({
      tenantId,
      actor: viewer,
      agentId: agent.agentId,
      now: new Date(issuedAt),
      ttlSeconds: 90 * oneDay,
    });
    await grantAgentMembership({
      agentId: agent.agentId,
      expectedRevision: 2,
      key: "grant-agent",
    });
    const authentication = await agents.authenticate(issued.token, later);
    if (authentication === null) {
      throw new Error("Expected the issued agent credential to authenticate.");
    }
    const audit: AuditContext = createAuditContext({
      actor: authentication.actor,
      clientId: authentication.clientId,
      requestId: "request-agent-write",
      correlationId: "correlation-agent-write",
      onBehalfOf: authentication.onBehalfOf,
    });

    // The agent role and the owner's viewer role intersect without item.write.
    await expectCode(
      active().storage.write(
        writeInput(identity, {
          expectedRevision: 3,
          idempotencyKey: "agent-write-denied",
          eventId: "event-agent-write-denied",
          audit,
          changes: [itemInsert("item-agent-denied")],
        }),
      ),
      "AUTHORIZATION_DENIED",
    );

    // Grant the owner a maintainer role instead, then the same agent may write.
    const maintainer = await persistUser("maintainer");
    await grantAgentMembership({
      agentId: maintainer.id,
      expectedRevision: 3,
      key: "grant-maintainer",
      role: "maintainer",
      principalId: maintainer.id,
    });
    const maintainerAgent = await agents.createAgent({
      tenantId,
      actor: maintainer,
      displayName: "Maintainer Agent",
      now: new Date(created),
    });
    const maintainerCredential = await agents.issue({
      tenantId,
      actor: maintainer,
      agentId: maintainerAgent.agentId,
      now: new Date(issuedAt),
      ttlSeconds: 90 * oneDay,
    });
    await grantAgentMembership({
      agentId: maintainerAgent.agentId,
      expectedRevision: 4,
      key: "grant-maintainer-agent",
    });
    const maintainerAuthentication = await agents.authenticate(
      maintainerCredential.token,
      later,
    );
    if (maintainerAuthentication === null) {
      throw new Error("Expected the maintainer agent credential to authenticate.");
    }
    const maintainerAudit = createAuditContext({
      actor: maintainerAuthentication.actor,
      clientId: maintainerAuthentication.clientId,
      requestId: "request-maintainer-write",
      correlationId: "correlation-maintainer-write",
      onBehalfOf: maintainerAuthentication.onBehalfOf,
    });
    const written = await active().storage.write(
      writeInput(identity, {
        expectedRevision: 5,
        idempotencyKey: "agent-write-allowed",
        eventId: "event-agent-write-allowed",
        audit: maintainerAudit,
        changes: [itemInsert("item-agent-allowed")],
      }),
    );
    expect(written.newRevision).toBe(6);

    // The audit trail names both the agent and the represented user.
    const auditRow = await active().db.query<{
      actor: { actorId: string; actorKind: string; onBehalfOf: { id: string } | null };
    }>(
      `SELECT actor FROM audit_events WHERE event_id = 'event-agent-write-allowed'`,
    );
    expect(auditRow.rows[0]?.actor.actorId).toBe(maintainerAgent.agentId);
    expect(auditRow.rows[0]?.actor.actorKind).toBe("agent");
    expect(auditRow.rows[0]?.actor.onBehalfOf?.id).toBe(maintainer.id);

    const tenantEvents = await identityStorage.listAuditEvents({
      tenantId,
      action: null,
      limit: 50,
      cursor: null,
    });
    const actions = tenantEvents.events.map((event) => event.action);
    expect(actions).toContain("agent.created");
    expect(actions).toContain("agent.credential.issued");
    for (const event of tenantEvents.events) {
      expect(JSON.stringify(event.details)).not.toContain(issued.token);
    }
  });

  it("lists every tenant agent for the admin view and revokes across owners", async () => {
    const other = await persistUser("tenant-two");
    const ownAgent = await agents.createAgent({
      tenantId,
      actor: identity.principal,
      displayName: "Own Agent",
      now: new Date(created),
    });
    const otherAgent = await agents.createAgent({
      tenantId,
      actor: other,
      displayName: "Other Agent",
      now: new Date(created),
    });
    const issued = await agents.issue({
      tenantId,
      actor: other,
      agentId: otherAgent.agentId,
      now: new Date(issuedAt),
      ttlSeconds: 90 * oneDay,
    });

    const ownView = await agents.listAgents({
      tenantId,
      actor: other,
      now: later,
    });
    expect(ownView.map((entry) => entry.agentId)).toEqual([otherAgent.agentId]);

    // The self-service path still denies another owner's credential.
    await expectCode(
      agents.revoke({
        tenantId,
        actor: identity.principal,
        agentId: otherAgent.agentId,
        credentialId: issued.credentialId,
        now: later,
      }),
      "AUTHORIZATION_DENIED",
    );

    const all = await agents.listTenantAgents({
      tenantId,
      actor: identity.principal,
      now: later,
    });
    expect(all.map((entry) => entry.agentId).sort()).toEqual(
      [ownAgent.agentId, otherAgent.agentId].sort(),
    );
    const target = all.find((entry) => entry.agentId === otherAgent.agentId);
    expect(target).toMatchObject({
      ownerPrincipalId: other.id,
      ownerDisplayName: "User tenant-two",
    });
    expect(target?.credentials.map((entry) => entry.state)).toEqual(["unused"]);

    // The tenant-admin adapter authorizes before setting allowAnyOwner.
    await agents.revoke({
      tenantId,
      actor: identity.principal,
      agentId: otherAgent.agentId,
      credentialId: issued.credentialId,
      now: later,
      allowAnyOwner: true,
    });
    expect(await agents.authenticate(issued.token, later)).toBeNull();
    const audit = await identityStorage.listAuditEvents({
      tenantId,
      action: "agent.credential.revoked",
      limit: 10,
      cursor: null,
    });
    expect(audit.events[0]?.targetPrincipalId).toBe(otherAgent.agentId);
  });

  it("records agent authorization denials at the tenant level", async () => {
    const agent = await agents.createAgent({
      tenantId,
      actor: identity.principal,
      displayName: "Denied Agent",
      now: new Date(created),
    });
    const issued = await agents.issue({
      tenantId,
      actor: identity.principal,
      agentId: agent.agentId,
      now: new Date(issuedAt),
      ttlSeconds: 90 * oneDay,
    });
    const authentication = await agents.authenticate(issued.token, later);
    if (authentication === null) {
      throw new Error("Expected the issued agent credential to authenticate.");
    }
    await agents.recordAuthorizationDenied({
      tenantId,
      actor: authentication.actor,
      onBehalfOf: authentication.onBehalfOf,
      projectId: "prj_missing",
      requestedAction: "pm_get_project",
      now: later,
    });
    // A human principal is not an agent credential and writes no event.
    await agents.recordAuthorizationDenied({
      tenantId,
      actor: identity.principal,
      onBehalfOf: null,
      projectId: "prj_missing",
      requestedAction: "pm_get_project",
      now: later,
    });

    const events = await identityStorage.listAuditEvents({
      tenantId,
      action: "agent.authorization.denied",
      limit: 10,
      cursor: null,
    });
    expect(events.events).toHaveLength(1);
    expect(events.events[0]).toMatchObject({
      action: "agent.authorization.denied",
      targetPrincipalId: agent.agentId,
      actor: { id: agent.agentId, kind: "agent" },
      details: {
        projectId: "prj_missing",
        requestedAction: "pm_get_project",
        onBehalfOfId: identity.principal.id,
      },
    });
  });
});
