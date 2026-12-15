/**
 * D066: the membership list and the administrator audit details carry the
 * principal's directory display name; the ordinary audit projection stays
 * minimal and never carries a name.
 */
import {
  createPrincipal,
  grantMembership as grantMembershipDomain,
} from "@pm-platform/core";
import type { Principal } from "@pm-platform/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MembershipStorage } from "../../packages/storage/src/membership-storage.js";
import {
  CREATED,
  OCCURRED,
  bootstrapInput,
  createAudit,
  createIdentity,
  insertMembershipRow,
  insertPrincipalRow,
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

async function insertAgent(): Promise<Principal> {
  const agent = createPrincipal({
    id: "agent-alpha",
    kind: "agent",
    tenantId: identity.project.tenantId,
    displayName: "Agent alpha",
    authSubject: "agent|alpha",
    ownerPrincipalId: identity.principal.id,
    createdAt: CREATED,
  });
  await insertPrincipalRow(active().db, agent);
  await insertMembershipRow(
    active().db,
    grantMembershipDomain({
      id: "membership-agent-alpha",
      tenantId: identity.project.tenantId,
      projectId: identity.project.id,
      principalId: agent.id,
      role: "agent",
      createdAt: CREATED,
    }),
  );
  return agent;
}

/** A principal whose stored snapshot has no usable display name. */
async function insertUnnamedMember(): Promise<void> {
  const principal = createPrincipal({
    id: "user-unnamed",
    kind: "user",
    tenantId: identity.project.tenantId,
    displayName: "placeholder",
    authSubject: "oidc|unnamed",
    createdAt: CREATED,
  });
  await active().db.query(
    `INSERT INTO principals (id, tenant_id, data, created_at, updated_at)
     VALUES ($1, $2, $3::jsonb, $4, $5)`,
    [
      principal.id,
      principal.tenantId,
      JSON.stringify({ ...principal, displayName: "" }),
      CREATED,
      CREATED,
    ],
  );
  await insertMembershipRow(
    active().db,
    grantMembershipDomain({
      id: "membership-user-unnamed",
      tenantId: identity.project.tenantId,
      projectId: identity.project.id,
      principalId: principal.id,
      role: "viewer",
      createdAt: CREATED,
    }),
  );
}

describe("principal display names (D066)", () => {
  it("lists each membership with its principal display name and kind", async () => {
    await insertAgent();

    const list = await memberships.listMemberships({
      projectId: identity.project.id,
      audit: identity.audit,
      limit: 100,
    });

    expect(
      list.items.find((item) => item.principalId === identity.principal.id),
    ).toMatchObject({
      principalDisplayName: "User one",
      principalKind: "user",
    });
    expect(
      list.items.find((item) => item.principalId === "agent-alpha"),
    ).toMatchObject({
      principalDisplayName: "Agent alpha",
      principalKind: "agent",
    });
  });

  it("returns a null name instead of inventing one for an unnamed principal", async () => {
    await insertUnnamedMember();

    const list = await memberships.listMemberships({
      projectId: identity.project.id,
      audit: identity.audit,
      limit: 100,
    });

    expect(
      list.items.find((item) => item.principalId === "user-unnamed"),
    ).toMatchObject({ principalDisplayName: null, principalKind: "user" });
  });

  it("never leaks a name from another project", async () => {
    const other = createIdentity({ suffix: "two" });
    await fixture?.storage.bootstrapProject(bootstrapInput(other));

    const list = await memberships.listMemberships({
      projectId: identity.project.id,
      audit: identity.audit,
      limit: 100,
    });

    expect(
      list.items.some((item) => item.principalId === other.principal.id),
    ).toBe(false);
  });

  it("adds actor and represented names to the audit details only", async () => {
    const agent = await insertAgent();
    const actor = createAudit(agent, {
      onBehalfOf: {
        id: identity.principal.id,
        kind: "user",
        tenantId: identity.project.tenantId,
      },
      requestId: "request-delegated",
    });
    await active().db.query(
      `INSERT INTO audit_events (
         event_id, project_id, revision, action, actor, entity_type, entity_id,
         details, occurred_at
       ) VALUES ($1, $2, $3, $4, $5::jsonb, NULL, NULL, NULL, $6)`,
      [
        "event-delegated",
        identity.project.id,
        1,
        "item.write",
        JSON.stringify(actor),
        OCCURRED,
      ],
    );

    const details = await active().storage.listAuditEventDetails({
      projectId: identity.project.id,
      audit: identity.audit,
      limit: 100,
    });
    const delegated = details.items.find(
      (event) => event.eventId === "event-delegated",
    );
    expect(delegated).toMatchObject({
      actorDisplayName: "Agent alpha",
      onBehalfOfDisplayName: "User one",
    });

    const safe = await active().storage.listAuditEvents({
      projectId: identity.project.id,
      audit: identity.audit,
      limit: 100,
    });
    expect(
      safe.items.some((event) => "actorDisplayName" in event),
    ).toBe(false);
  });
});
