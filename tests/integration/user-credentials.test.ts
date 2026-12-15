import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAuditContext } from "@pm-platform/core";
import type { Principal } from "@pm-platform/core";
import {
  AgentCredentialStorage,
  AgentGovernanceStorage,
  MembershipStorage,
  UserCredentialStorage,
  USER_CREDENTIAL_MAX_ACTIVE,
  USER_CREDENTIAL_TOKEN_PATTERN,
} from "@pm-platform/storage";
import { createStorageFixture } from "./helpers/pglite-runner.js";
import type { StorageFixture } from "./helpers/pglite-runner.js";
import { bootstrapInput, createIdentity } from "./helpers/fixtures.js";
import { itemInsert, writeInput } from "./helpers/fixtures.js";
import type { IdentityFixture } from "./helpers/fixtures.js";

let fixture: StorageFixture | undefined;
let users: UserCredentialStorage;
let governance: AgentGovernanceStorage;
let agents: AgentCredentialStorage;
let memberships: MembershipStorage;
let identity: IdentityFixture;

const created = "2026-12-07T00:00:00.000Z";
const later = new Date("2026-12-08T00:00:00.000Z");
const oneDay = 24 * 60 * 60;

beforeEach(async () => {
  fixture = await createStorageFixture();
  users = new UserCredentialStorage(fixture.runner);
  governance = new AgentGovernanceStorage(fixture.runner);
  agents = new AgentCredentialStorage(fixture.runner);
  memberships = new MembershipStorage(fixture.runner);
  identity = createIdentity();
  await fixture.storage.bootstrapProject(bootstrapInput(identity));
});

afterEach(async () => {
  await fixture?.cleanup();
  fixture = undefined;
});

function active(): StorageFixture {
  if (fixture === undefined) {
    throw new Error("User credential fixture is not initialized.");
  }
  return fixture;
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toHaveProperty("code", code);
}

async function auditActions(): Promise<readonly string[]> {
  const result = await active().db.query<{ action: string }>(
    "SELECT action FROM tenant_audit_events WHERE tenant_id = $1 ORDER BY sequence ASC",
    [identity.principal.tenantId],
  );
  return result.rows.map((row) => String(row.action));
}

describe("agent credentials user credentials", () => {
  it("issues, authenticates, lists and revokes multiple active credentials", async () => {
    const laptop = await users.issue({
      tenantId: identity.principal.tenantId,
      actor: identity.principal,
      label: "laptop",
      ttlSeconds: 90 * oneDay,
      now: new Date(created),
    });
    const desktop = await users.issue({
      tenantId: identity.principal.tenantId,
      actor: identity.principal,
      label: "desktop",
      ttlSeconds: 90 * oneDay,
      now: new Date(created),
    });
    expect(laptop.token).toMatch(USER_CREDENTIAL_TOKEN_PATTERN);
    expect(laptop.token).not.toBe(desktop.token);

    const authentication = await users.authenticate(laptop.token, later);
    expect(authentication).not.toBeNull();
    expect(authentication?.actor.id).toBe(identity.principal.id);
    expect(authentication?.actor.kind).toBe("user");
    expect(authentication?.clientId).toBe(
      `user-credential:${laptop.credentialId}`,
    );

    const listed = await users.list({
      tenantId: identity.principal.tenantId,
      actor: identity.principal,
      now: new Date(created),
    });
    expect(listed).toHaveLength(2);
    expect(listed.every((entry) => entry.state === "active" || entry.state === "unused")).toBe(true);

    await users.revoke({
      tenantId: identity.principal.tenantId,
      actor: identity.principal,
      credentialId: laptop.credentialId,
      now: new Date(created),
    });
    expect(await users.authenticate(laptop.token, later)).toBeNull();
    expect(await users.authenticate(desktop.token, later)).not.toBeNull();

    const actions = await auditActions();
    expect(actions).toContain("user.credential.issued");
    expect(actions).toContain("user.credential.revoked");
  });

  it("rotates atomically and rejects expired credentials", async () => {
    const original = await users.issue({
      tenantId: identity.principal.tenantId,
      actor: identity.principal,
      label: "laptop",
      ttlSeconds: 90 * oneDay,
      now: new Date(created),
    });
    const rotated = await users.rotate({
      tenantId: identity.principal.tenantId,
      actor: identity.principal,
      credentialId: original.credentialId,
      ttlSeconds: 90 * oneDay,
      now: new Date(created),
    });
    expect(rotated.rotated).toBe(true);
    expect(rotated.label).toBe("laptop");
    expect(await users.authenticate(original.token, later)).toBeNull();
    expect(await users.authenticate(rotated.token, later)).not.toBeNull();
    expect(await auditActions()).toContain("user.credential.rotated");

    const shortLived = await users.issue({
      tenantId: identity.principal.tenantId,
      actor: identity.principal,
      label: "short",
      ttlSeconds: 60,
      now: new Date(created),
    });
    expect(
      await users.authenticate(
        shortLived.token,
        new Date("2026-12-07T00:02:00.000Z"),
      ),
    ).toBeNull();
  });

  it("caps active credentials and rejects non-user actors", async () => {
    for (let index = 0; index < USER_CREDENTIAL_MAX_ACTIVE; index += 1) {
      await users.issue({
        tenantId: identity.principal.tenantId,
        actor: identity.principal,
        label: `device-${String(index)}`,
        ttlSeconds: 90 * oneDay,
        now: new Date(created),
      });
    }
    await expectCode(
      users.issue({
        tenantId: identity.principal.tenantId,
        actor: identity.principal,
        label: "overflow",
        ttlSeconds: 90 * oneDay,
        now: new Date(created),
      }),
      "INVALID_WRITE",
    );
    const agent = await governance.requestAgentCreation({
      tenantId: identity.principal.tenantId,
      actor: identity.principal,
      displayName: "Builder",
      now: new Date(created),
    });
    if (agent.kind !== "agent") {
      throw new Error("Expected auto registration to create an agent.");
    }
    const result = await governance.resolveAgentForUser({
      tenantId: identity.principal.tenantId,
      user: identity.principal,
      agentId: agent.agent.agentId,
    });
    expect(result?.id).toBe(agent.agent.agentId);
    await expectCode(
      users.issue({
        tenantId: identity.principal.tenantId,
        actor: { ...identity.principal, kind: "agent" },
        label: "forged",
        ttlSeconds: 90 * oneDay,
        now: new Date(created),
      }),
      "AUTHORIZATION_DENIED",
    );
  });
});

describe("agent credentials agent governance", () => {
  it("creates agents directly under auto policy and denies frozen agents on write", async () => {
    const createdAgent = await governance.requestAgentCreation({
      tenantId: identity.principal.tenantId,
      actor: identity.principal,
      displayName: "Builder",
      now: new Date(created),
    });
    if (createdAgent.kind !== "agent") {
      throw new Error("Expected auto registration to create an agent.");
    }
    const agentId = createdAgent.agent.agentId;
    expect(createdAgent.agent.frozenAt).toBeNull();

    await memberships.grantMembership({
      projectId: identity.project.id,
      expectedRevision: 1,
      idempotencyKey: "grant-agent",
      audit: identity.audit,
      eventId: "event-grant-agent",
      occurredAt: created,
      commandInput: {
        membershipId: "membership-agent",
        principalId: agentId,
        role: "agent",
      },
      membershipId: "membership-agent",
      principalId: agentId,
      role: "agent",
    });
    const owner = await active().db.query<{ data: Principal }>(
      "SELECT data FROM principals WHERE id = $1",
      [agentId],
    );
    const agentPrincipal = owner.rows[0]?.data;
    if (agentPrincipal === undefined) {
      throw new Error("Expected the agent principal row.");
    }
    const agentAudit = createAuditContext({
      actor: agentPrincipal,
      clientId: "agent-client",
      requestId: "request-agent-1",
      correlationId: "correlation-agent-1",
      onBehalfOf: {
        id: identity.principal.id,
        kind: "user",
        tenantId: identity.principal.tenantId,
      },
    });

    const writeOnce = (key: string) =>
      active().storage.write(
        writeInput(identity, {
          expectedRevision: 2,
          idempotencyKey: key,
          eventId: `event-${key}`,
          occurredAt: created,
          audit: agentAudit,
          changes: [itemInsert(`item-${key}`)],
          commandInput: { itemId: `item-${key}` },
        }),
      );

    const frozen = await governance.setAgentFrozen({
      tenantId: identity.principal.tenantId,
      actor: identity.principal,
      agentId,
      frozen: true,
      now: new Date(created),
    });
    expect(frozen.frozenAt).toBe(created);
    expect(
      await governance.resolveAgentForUser({
        tenantId: identity.principal.tenantId,
        user: identity.principal,
        agentId,
      }),
    ).toBeNull();
    await expectCode(writeOnce("frozen-attempt"), "AUTHORIZATION_DENIED");

    const summaries = await agents.listAgents({
      tenantId: identity.principal.tenantId,
      actor: identity.principal,
      now: new Date(created),
    });
    expect(summaries[0]?.frozenAt).toBe(created);

    await governance.setAgentFrozen({
      tenantId: identity.principal.tenantId,
      actor: identity.principal,
      agentId,
      frozen: false,
      now: new Date(created),
    });
    const written = await writeOnce("after-unfreeze");
    expect(written.newRevision).toBeGreaterThan(2);
    expect(await auditActions()).toContain("agent.frozen");
    expect(await auditActions()).toContain("agent.unfrozen");
  });

  it("queues applications under review policy and lets an admin decide", async () => {
    await governance.setRegistrationPolicy({
      tenantId: identity.principal.tenantId,
      actor: identity.principal,
      policy: "review",
      now: new Date(created),
    });

    const pending = await governance.requestAgentCreation({
      tenantId: identity.principal.tenantId,
      actor: identity.principal,
      displayName: "Reviewed",
      now: new Date(created),
    });
    expect(pending.kind).toBe("application");
    if (pending.kind !== "application") {
      throw new Error("Expected a pending application.");
    }
    await expectCode(
      governance.requestAgentCreation({
        tenantId: identity.principal.tenantId,
        actor: identity.principal,
        displayName: "Reviewed",
        now: new Date(created),
      }),
      "ENTITY_EXISTS",
    );

    const listed = await governance.listApplications({
      tenantId: identity.principal.tenantId,
      actor: identity.principal,
      scope: "self",
      now: new Date(created),
    });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.status).toBe("pending");

    const approved = await governance.decideApplication({
      tenantId: identity.principal.tenantId,
      actor: identity.principal,
      applicationId: pending.application.applicationId,
      decision: "approve",
      now: new Date(created),
    });
    expect(approved.application.status).toBe("approved");
    expect(approved.agent?.displayName).toBe("Reviewed");
    if (approved.agent === null) {
      throw new Error("Expected approval to create an agent.");
    }
    expect(
      await governance.resolveAgentForUser({
        tenantId: identity.principal.tenantId,
        user: identity.principal,
        agentId: approved.agent.agentId,
      }),
    ).not.toBeNull();
    expect((await auditActions()).filter((action) => action === "agent.created")).toHaveLength(1);

    const rejectedPending = await governance.requestAgentCreation({
      tenantId: identity.principal.tenantId,
      actor: identity.principal,
      displayName: "Rejected",
      now: new Date(created),
    });
    if (rejectedPending.kind !== "application") {
      throw new Error("Expected a pending application.");
    }
    const rejected = await governance.decideApplication({
      tenantId: identity.principal.tenantId,
      actor: identity.principal,
      applicationId: rejectedPending.application.applicationId,
      decision: "reject",
      now: new Date(created),
    });
    expect(rejected.application.status).toBe("rejected");
    expect(rejected.agent).toBeNull();
    expect(await auditActions()).toContain("agent.application.rejected");
  });
});
