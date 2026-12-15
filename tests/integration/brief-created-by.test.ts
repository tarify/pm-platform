/**
 * D067: Brief reads append a read-only createdBy projection derived from the
 * earliest capture audit event. Updates do not replace it, and legacy-imported
 * briefs without a central capture event report null instead of a fake creator.
 */
import {
  createPrincipal,
  grantMembership as grantMembershipDomain,
} from "@pm-platform/core";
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
  insertMembershipRow,
  insertPrincipalRow,
} from "./helpers/fixtures.js";
import type { IdentityFixture } from "./helpers/fixtures.js";

let fixture: StorageFixture | undefined;
let identity: IdentityFixture;
let application: PmApplication;
let requestCount = 0;

beforeEach(async () => {
  fixture = await createStorageFixture();
  identity = createIdentity({ suffix: "createdby" });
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
      return `createdby-id-${String(idCount)}`;
    },
  });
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

function readContext(): PmRequestContext {
  requestCount += 1;
  return {
    actor: identity.principal,
    clientId: "client-createdby",
    requestId: `request-createdby-${String(requestCount)}`,
    correlationId: "correlation-createdby",
  };
}

function writeContext(
  idempotencyKey: string,
  actor = identity.principal,
): PmWriteContext {
  return {
    actor,
    clientId: "client-createdby",
    requestId: `request-createdby-${String(requestCount += 1)}`,
    correlationId: "correlation-createdby",
    idempotencyKey,
  };
}

async function revision(): Promise<number> {
  const snapshot = await application.getProject(
    readContext(),
    identity.project.id,
  );
  return snapshot.revision;
}

async function addContributor(): Promise<ReturnType<typeof createPrincipal>> {
  const contributor = createPrincipal({
    id: "user-contributor",
    kind: "user",
    tenantId: identity.project.tenantId,
    displayName: "Contributor One",
    authSubject: "oidc|contributor",
    createdAt: CREATED,
  });
  await insertPrincipalRow(active().db, contributor);
  await insertMembershipRow(
    active().db,
    grantMembershipDomain({
      id: "membership-contributor",
      tenantId: identity.project.tenantId,
      projectId: identity.project.id,
      principalId: contributor.id,
      role: "contributor",
      createdAt: CREATED,
    }),
  );
  return contributor;
}

describe("brief createdBy projection (D067)", () => {
  it("reports the capture actor and keeps it after later updates", async () => {
    const projectId = identity.project.id;
    await application.captureBrief(writeContext("createdby-capture"), projectId, {
      expectedRevision: await revision(),
      id: "brief-one",
      title: "First brief",
      statement: "Created by the owner.",
    });

    const captured = await application.getEntity(
      readContext(),
      projectId,
      "brief",
      "brief-one",
    );
    expect(captured.createdBy).toEqual({
      actorId: identity.principal.id,
      actorKind: "user",
      displayName: "User createdby",
      ownerActorId: null,
      ownerDisplayName: null,
    });

    await application.updateBrief(writeContext("createdby-update"), projectId, "brief-one", {
      expectedRevision: await revision(),
      title: "Renamed brief",
    });

    const updated = await application.getEntity(
      readContext(),
      projectId,
      "brief",
      "brief-one",
    );
    expect(updated.createdBy).toEqual(captured.createdBy);
  });

  it("lists each brief with the creator that captured it", async () => {
    const projectId = identity.project.id;
    const contributor = await addContributor();

    await application.captureBrief(writeContext("createdby-owner"), projectId, {
      expectedRevision: await revision(),
      id: "brief-owner",
      title: "Owner brief",
      statement: "Captured by the owner.",
    });
    await application.captureBrief(
      writeContext("createdby-contributor", contributor),
      projectId,
      {
        expectedRevision: await revision(),
        id: "brief-contributor",
        title: "Contributor brief",
        statement: "Captured by a contributor.",
      },
    );

    const list = await application.listEntities(readContext(), projectId, {
      entityType: "brief",
      limit: 100,
    });
    const byId = new Map(list.items.map((item) => [item.entityId, item.createdBy]));

    expect(byId.get("brief-owner")).toEqual({
      actorId: identity.principal.id,
      actorKind: "user",
      displayName: "User createdby",
      ownerActorId: null,
      ownerDisplayName: null,
    });
    expect(byId.get("brief-contributor")).toEqual({
      actorId: contributor.id,
      actorKind: "user",
      displayName: "Contributor One",
      ownerActorId: null,
      ownerDisplayName: null,
    });
  });

  it("reports the owning user for an agent creator", async () => {
    const projectId = identity.project.id;
    const agent = createPrincipal({
      id: "agent-capturer",
      kind: "agent",
      tenantId: identity.project.tenantId,
      displayName: "Capture Agent",
      authSubject: "agent|agent-capturer",
      ownerPrincipalId: identity.principal.id,
      createdAt: CREATED,
    });
    await insertPrincipalRow(active().db, agent);
    await insertMembershipRow(
      active().db,
      grantMembershipDomain({
        id: "membership-agent-capturer",
        tenantId: identity.project.tenantId,
        projectId,
        principalId: agent.id,
        role: "agent",
        createdAt: CREATED,
      }),
    );

    await application.captureBrief(
      writeContext("createdby-agent", agent),
      projectId,
      {
        expectedRevision: await revision(),
        id: "brief-agent",
        title: "Agent brief",
        statement: "Captured by an agent on behalf of its owner.",
      },
    );

    const captured = await application.getEntity(
      readContext(),
      projectId,
      "brief",
      "brief-agent",
    );
    expect(captured.createdBy).toEqual({
      actorId: "agent-capturer",
      actorKind: "agent",
      displayName: "Capture Agent",
      ownerActorId: identity.principal.id,
      ownerDisplayName: "User createdby",
    });
  });

  it("returns null for a brief without a central capture event", async () => {
    const projectId = identity.project.id;
    await application.captureBrief(writeContext("createdby-source"), projectId, {
      expectedRevision: await revision(),
      id: "brief-source",
      title: "Source brief",
      statement: "Template data for the legacy row.",
    });
    const source = await application.getEntity(
      readContext(),
      projectId,
      "brief",
      "brief-source",
    );

    await active().db.query(
      `INSERT INTO entities (
         project_id, entity_type, entity_id, data, version, created_at, updated_at
       ) VALUES ($1, 'brief', $2, $3::jsonb, 1, $4, $5)`,
      [
        projectId,
        "brief-legacy",
        JSON.stringify({ ...source.data, id: "brief-legacy", title: "Legacy brief" }),
        CREATED,
        CREATED,
      ],
    );

    const legacy = await application.getEntity(
      readContext(),
      projectId,
      "brief",
      "brief-legacy",
    );
    expect(legacy.createdBy).toBeNull();

    const list = await application.listEntities(readContext(), projectId, {
      entityType: "brief",
      limit: 100,
    });
    expect(
      list.items.find((item) => item.entityId === "brief-legacy")?.createdBy,
    ).toBeNull();
  });
});
