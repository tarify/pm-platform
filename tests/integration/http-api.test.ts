/**
 * I010 end-to-end integration: real PGlite storage, real node:http server bound
 * to 127.0.0.1:0, the injected test authenticator and the shared SDK.
 *
 * Covers the HTTP API hardening: server-derived bootstrap project IDs,
 * actor-scoped Storage idempotency keys, compensation replay, ETag suppression
 * for replays, audit safe projection, fatal UTF-8/NUL/surrogate rejection,
 * dependency/snapshot bounds and sanitized authentication failures.
 *
 * Scope limitation: PGlite is a single-connection test adapter. This does not
 * verify a production PostgreSQL daemon, multi-instance concurrency, a real
 * OIDC/PAT provider or deployment.
 */
import type { PGlite } from "@electric-sql/pglite";
import { createPrincipal } from "@pm-platform/core";
import type { Principal } from "@pm-platform/core";
import { createPmClient, PmApiError } from "@pm-platform/sdk";
import type { PmClient } from "@pm-platform/sdk";
import { createPmHttpServer, HttpApiError } from "@pm-platform/server";
import type { HttpAuthenticator, PmStorage } from "@pm-platform/server";
import { StorageError } from "@pm-platform/storage";
import type {
  BootstrapResult,
  EntityChange,
  JsonObject,
} from "@pm-platform/storage";
import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CREATED,
  LATER,
  createIdentity,
  insertUserWithRole,
} from "./helpers/fixtures.js";
import type { IdentityFixture } from "./helpers/fixtures.js";
import type { StorageFixture } from "./helpers/pglite-runner.js";
import { createStorageFixture } from "./helpers/pglite-runner.js";

let fixture: StorageFixture | undefined;
let identity: IdentityFixture;
let viewer: Principal;
let otherPrincipal: Principal;
let activeProjectId = "";
let baseUrl = "";
let client: PmClient;
let clockValue = 0;

const authPrincipals = new Map<string, Principal>();
const servers: Server[] = [];

function activeFixture(): StorageFixture {
  if (fixture === undefined) {
    throw new Error("Storage fixture is not initialized.");
  }
  return fixture;
}

function db(): PGlite {
  return activeFixture().db;
}

function projectId(): string {
  if (activeProjectId.length === 0) {
    throw new Error("Bootstrap has not created a project yet.");
  }
  return activeProjectId;
}

function testClock(): Date {
  const base = Date.parse(CREATED);
  clockValue += 1;
  return new Date(base + clockValue * 1000);
}

function idFactory(): () => string {
  let count = 0;
  return () => {
    count += 1;
    return `server-id-${String(count)}`;
  };
}

function testAuthenticator(): HttpAuthenticator {
  return {
    authenticate(request) {
      const header = request.headers["authorization"];
      if (typeof header !== "string" || !header.startsWith("Bearer ")) {
        return null;
      }
      const token = header.slice("Bearer ".length);
      if (token === "boom-token") {
        throw new Error(
          "Authorization: Bearer secret-token password=hunter2 postgres://db",
        );
      }
      if (token === "reject-token") {
        throw new HttpApiError(401, "UNAUTHENTICATED", "Credential rejected.");
      }
      const principal = authPrincipals.get(token);
      return principal === undefined
        ? null
        : { actor: principal, clientId: `client-${token}` };
    },
  };
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}

async function listen(storage: PmStorage = activeFixture().storage): Promise<void> {
  const server = createPmHttpServer({
    storage,
    authenticator: testAuthenticator(),
    clock: testClock,
    idGenerator: idFactory(),
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("The test server did not bind a TCP port.");
  }
  servers.push(server);
  baseUrl = `http://127.0.0.1:${String(address.port)}`;
  client = createPmClient({
    baseUrl,
    tokenProvider: () => "owner-token",
  });
}

interface RawResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
}

async function rawRequest(
  path: string,
  options: {
    readonly method?: string;
    readonly token?: string | null;
    readonly body?: string | Uint8Array;
    readonly contentType?: string | null;
    readonly idempotencyKey?: string | null;
  } = {},
): Promise<RawResponse> {
  const headers: Record<string, string> = {};
  if (options.token !== null) {
    headers["authorization"] = `Bearer ${options.token ?? "owner-token"}`;
  }
  if (options.body !== undefined) {
    if (options.contentType !== null) {
      headers["content-type"] = options.contentType ?? "application/json";
    }
    if (options.idempotencyKey !== null) {
      headers["idempotency-key"] =
        options.idempotencyKey ?? "raw-idempotency-key";
    }
  }
  const requestBody =
    typeof options.body === "string" || options.body === undefined
      ? options.body
      : new Uint8Array(options.body).buffer;
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? (options.body === undefined ? "GET" : "POST"),
    headers,
    ...(requestBody === undefined ? {} : { body: requestBody }),
  });
  return {
    status: response.status,
    headers: response.headers,
    text: await response.text(),
  };
}

async function expectApiError(
  promise: Promise<unknown>,
  status: number,
  code: string,
): Promise<PmApiError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(PmApiError);
    const apiError = error as PmApiError;
    expect(apiError.status).toBe(status);
    expect(apiError.code).toBe(code);
    return apiError;
  }
  throw new Error(`Expected PmApiError ${String(status)}/${code}.`);
}

async function bootstrapOwner(key = "bootstrap-1"): Promise<BootstrapResult> {
  const result = await client.bootstrapProject({
    name: "HTTP Project",
    objective: "Exercise the HTTP pipeline",
    idempotencyKey: key,
  });
  activeProjectId = result.projectId;
  // The fixtures must follow the server-derived project id; never fall back to
  // the old client-supplied id notion.
  identity = {
    ...identity,
    project: { ...identity.project, id: activeProjectId },
  };
  return result;
}

async function addViewer(): Promise<void> {
  await insertUserWithRole(db(), identity, "viewer", "viewer");
}

async function addMaintainer(): Promise<PmClient> {
  const maintainer = await insertUserWithRole(
    db(),
    identity,
    "maintainer",
    "maint",
  );
  authPrincipals.set("maintainer-token", maintainer.principal);
  return createPmClient({
    baseUrl,
    tokenProvider: () => "maintainer-token",
  });
}

async function countAuditEvents(project: string): Promise<number> {
  const result = await db().query<{ count: number }>(
    "SELECT COUNT(*)::integer AS count FROM audit_events WHERE project_id = $1",
    [project],
  );
  return result.rows[0]?.count ?? -1;
}

async function readProjectRevision(project: string): Promise<number> {
  const result = await db().query<{ revision: number }>(
    "SELECT revision FROM projects WHERE id = $1",
    [project],
  );
  return Number(result.rows[0]?.revision ?? -1);
}

beforeEach(async () => {
  clockValue = 0;
  activeProjectId = "";
  authPrincipals.clear();
  fixture = await createStorageFixture();
  identity = createIdentity({ suffix: "http" });
  viewer = createPrincipal({
    id: "user-viewer",
    kind: "user",
    tenantId: identity.project.tenantId,
    displayName: "Viewer",
    authSubject: "oidc|viewer",
    createdAt: CREATED,
  });
  // Same authSubject as the owner but a different tenant/principal id: the two
  // tenants must remain independent.
  otherPrincipal = createPrincipal({
    id: "user-other",
    kind: "user",
    tenantId: "tenant-other",
    displayName: "Other Tenant Owner",
    authSubject: identity.principal.authSubject,
    createdAt: CREATED,
  });
  authPrincipals.set("owner-token", identity.principal);
  authPrincipals.set("viewer-token", viewer);
  authPrincipals.set("other-token", otherPrincipal);
  await listen();
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map(closeServer));
  await fixture?.cleanup();
  fixture = undefined;
});

describe("HTTP API + SDK over PGlite", () => {
  it("runs bootstrap → Brief → Item → Milestone → Release prepare through the SDK", async () => {
    const bootstrapped = await bootstrapOwner();
    expect(bootstrapped.kind).toBe("bootstrap");
    expect(bootstrapped.projectId).toBe(projectId());
    expect(bootstrapped.projectId).toMatch(/^prj_[0-9a-f]{32}$/u);
    let revision = bootstrapped.revision;

    const brief = await client.captureBrief(projectId(), {
      expectedRevision: revision,
      idempotencyKey: "brief-capture-1",
      id: "brief-1",
      title: "Adopt a shared HTTP contract",
      statement: "We need one transport for the console and agents.",
      expectations: [
        {
          id: "expectation-1",
          description: "One command-level replay path",
          kind: "outcome",
        },
      ],
    });
    revision = brief.newRevision;

    revision = (
      await client.transitionBrief(projectId(), "brief-1", {
        expectedRevision: revision,
        idempotencyKey: "brief-transition-0",
        to: "discussing",
      })
    ).newRevision;

    revision = (
      await client.transitionBrief(projectId(), "brief-1", {
        expectedRevision: revision,
        idempotencyKey: "brief-transition-1",
        to: "shaped",
      })
    ).newRevision;

    revision = (
      await client.createMilestone(projectId(), {
        expectedRevision: revision,
        idempotencyKey: "milestone-create-1",
        id: "milestone-1",
        name: "M1",
        objective: "Ship the API",
        targetDate: CREATED,
      })
    ).newRevision;

    revision = (
      await client.createItem(projectId(), {
        expectedRevision: revision,
        idempotencyKey: "item-create-1",
        id: "item-1",
        title: "Implement the HTTP API",
        kind: "feature",
        priority: "high",
        objective: "Serve HTTP API endpoints",
        originBriefId: "brief-1",
        acceptance: [{ id: "criterion-1", description: "Tests pass" }],
      })
    ).newRevision;

    revision = (
      await client.linkBrief(projectId(), "brief-1", {
        expectedRevision: revision,
        idempotencyKey: "brief-link-1",
        milestoneId: "milestone-1",
      })
    ).newRevision;

    revision = (
      await client.transitionBrief(projectId(), "brief-1", {
        expectedRevision: revision,
        idempotencyKey: "brief-transition-2",
        to: "adopted",
      })
    ).newRevision;

    revision = (
      await client.transitionItem(projectId(), "item-1", {
        expectedRevision: revision,
        idempotencyKey: "item-transition-1",
        to: "in_progress",
      })
    ).newRevision;

    revision = (
      await client.transitionItem(projectId(), "item-1", {
        expectedRevision: revision,
        idempotencyKey: "item-transition-2",
        to: "done",
        completion: {
          resolution: "completed",
          evidenceRefs: ["tests/integration/http-api.test.ts"],
        },
      })
    ).newRevision;

    const doneItem = await client.getItem(projectId(), "item-1");
    expect(doneItem.data.status).toBe("done");
    expect(doneItem.data.completion?.closedAt).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u,
    );

    revision = (
      await client.prepareRelease(projectId(), {
        expectedRevision: revision,
        idempotencyKey: "release-prepare-1",
        id: "release-1",
        milestoneId: "milestone-1",
        version: "1.0.0",
        includedBriefIds: ["brief-1"],
        excludedBriefs: [],
      })
    ).newRevision;

    const storedRelease = await client.getRelease(projectId(), "release-1");
    expect(storedRelease.data.status).toBe("prepared");
    expect(storedRelease.data.tag).toBe("v1.0.0");
    expect(storedRelease.data.includedBriefIds).toEqual(["brief-1"]);
    expect(storedRelease.data.excludedBriefs).toEqual([]);
    expect(storedRelease.data.includedItemIds).toEqual([]);

    const capabilities = await client.getCapabilities(projectId());
    expect(capabilities.principalId).toBe(identity.principal.id);
    expect(capabilities.role).toBe("owner");
    expect(capabilities.actions).toContain("release.publish");
    expect(capabilities.actions).toContain("release.discard");
    expect(capabilities).not.toHaveProperty("members");

    const beforePublishItem = await client.getItem(projectId(), "item-1");
    const publishResult = await client.publishRelease(
      projectId(),
      "release-1",
      {
        expectedRevision: revision,
        idempotencyKey: "release-publish-1",
      },
    );
    expect(publishResult.outboxIds).toEqual([]);
    revision = publishResult.newRevision;

    const publishedRelease = await client.getRelease(projectId(), "release-1");
    expect(publishedRelease.data.status).toBe("published");
    expect(publishedRelease.data).not.toHaveProperty("publishedAt");
    const releasedMilestone = await client.getMilestone(
      projectId(),
      "milestone-1",
    );
    expect(releasedMilestone.data.status).toBe("released");
    const afterPublishItem = await client.getItem(projectId(), "item-1");
    expect(afterPublishItem.data).toEqual(beforePublishItem.data);

    await expectApiError(
      client.publishRelease(projectId(), "release-1", {
        expectedRevision: revision,
        idempotencyKey: "release-publish-again",
      }),
      409,
      "RELEASE_ALREADY_PUBLISHED",
    );

    const snapshot = await client.getProject(projectId());
    expect(snapshot.revision).toBe(revision);
    expect(snapshot.project.id).toBe(projectId());

    const briefRecord = await client.getBrief(projectId(), "brief-1");
    expect(briefRecord.data.status).toBe("adopted");
    expect(briefRecord.data.itemIds).toEqual(["item-1"]);

    const items = await client.listItems(projectId(), { limit: 100 });
    expect(items.items.map((record) => record.entityId)).toEqual(["item-1"]);

    const auditEvents = await client.listAuditEvents(projectId(), { limit: 100 });
    const actions = auditEvents.items.map((event) => event.action);
    expect(actions).toContain("brief.write");
    expect(actions).toContain("item.write");
    expect(actions).toContain("milestone.write");
    expect(actions).toContain("release.prepare");
    expect(actions).toContain("release.publish");
    for (const event of auditEvents.items) {
      expect(event.actor.onBehalfOf).toBeNull();
      expect(event.actor.actorId).toBe(identity.principal.id);
      expect(event.actor).not.toHaveProperty("authSubject");
      expect(event).not.toHaveProperty("details");
    }
  });

  it("filters entity lists by data fields and returns only the summary projection", async () => {
    const bootstrapped = await bootstrapOwner("bootstrap-list-view");
    let revision = bootstrapped.revision;

    revision = (
      await client.captureBrief(projectId(), {
        expectedRevision: revision,
        idempotencyKey: "list-view-brief-open",
        id: "brief-open",
        title: "Still captured",
        statement: "Not shaped yet.",
      })
    ).newRevision;

    revision = (
      await client.captureBrief(projectId(), {
        expectedRevision: revision,
        idempotencyKey: "list-view-brief-ready",
        id: "brief-ready",
        title: "Ready for shaping",
        statement: "Long statement that the summary projection must omit.",
        expectations: [
          { id: "e1", description: "Bounded reads", kind: "outcome" },
        ],
      })
    ).newRevision;

    await client.transitionBrief(projectId(), "brief-ready", {
      expectedRevision: revision,
      idempotencyKey: "list-view-shape",
      to: "shaped",
    });

    const summaryResponse = await rawRequest(
      `/v1/projects/${projectId()}/entities?type=brief&status=shaped&view=summary`,
    );
    expect(summaryResponse.status).toBe(200);
    const summary = JSON.parse(summaryResponse.text) as {
      readonly items: readonly Record<string, unknown>[];
      readonly nextCursor: string | null;
    };
    expect(summary.nextCursor).toBeNull();
    expect(summary.items).toHaveLength(1);
    const [summaryRecord] = summary.items;
    expect(summaryRecord).toMatchObject({
      projectId: projectId(),
      entityType: "brief",
      entityId: "brief-ready",
      data: {
        id: "brief-ready",
        title: "Ready for shaping",
        status: "shaped",
      },
    });
    expect(Object.keys(summaryRecord ?? {}).sort()).toEqual([
      "createdAt",
      "data",
      "entityId",
      "entityType",
      "projectId",
      "updatedAt",
      "version",
    ]);
    expect(summaryRecord?.["createdBy"]).toBeUndefined();
    expect(summaryRecord?.["data"]).not.toHaveProperty("statement");
    expect(summaryRecord?.["data"]).not.toHaveProperty("expectations");

    const fullResponse = await rawRequest(
      `/v1/projects/${projectId()}/entities?type=brief&status=shaped`,
    );
    expect(fullResponse.status).toBe(200);
    const full = JSON.parse(fullResponse.text) as {
      readonly items: readonly Record<string, unknown>[];
    };
    expect(full.items).toHaveLength(1);
    expect(full.items[0]?.["data"]).toMatchObject({
      statement: "Long statement that the summary projection must omit.",
    });
    expect(full.items[0]).toHaveProperty("createdBy");

    const emptyResponse = await rawRequest(
      `/v1/projects/${projectId()}/entities?type=brief&status=parked`,
    );
    expect(emptyResponse.status).toBe(200);
    expect(
      (JSON.parse(emptyResponse.text) as { readonly items: unknown[] }).items,
    ).toEqual([]);

    const invalidResponse = await rawRequest(
      `/v1/projects/${projectId()}/entities?type=brief&status=%20shaped`,
    );
    expect(invalidResponse.status).toBe(400);
  });

  it("refuses a second release for a milestone and a duplicate tag across milestones", async () => {
    const bootstrapped = await bootstrapOwner("bootstrap-release-unique");
    let revision = bootstrapped.revision;
    revision = (
      await client.createMilestone(projectId(), {
        expectedRevision: revision,
        idempotencyKey: "release-unique-milestone-1",
        id: "milestone-1",
        name: "M1",
      })
    ).newRevision;
    revision = (
      await client.createMilestone(projectId(), {
        expectedRevision: revision,
        idempotencyKey: "release-unique-milestone-2",
        id: "milestone-2",
        name: "M2",
      })
    ).newRevision;

    const first = await client.prepareRelease(projectId(), {
      expectedRevision: revision,
      idempotencyKey: "release-unique-1",
      id: "release-1",
      milestoneId: "milestone-1",
      version: "1.0.0",
      includedBriefIds: [],
      excludedBriefs: [],
    });
    expect(first.newRevision).toBe(revision + 1);

    await expectApiError(
      client.prepareRelease(projectId(), {
        expectedRevision: first.newRevision,
        idempotencyKey: "release-unique-2",
        id: "release-2",
        milestoneId: "milestone-1",
        version: "1.0.1",
        includedBriefIds: [],
        excludedBriefs: [],
      }),
      409,
      "RELEASE_MILESTONE_HAS_RELEASE",
    );

    await expectApiError(
      client.prepareRelease(projectId(), {
        expectedRevision: first.newRevision,
        idempotencyKey: "release-unique-3",
        id: "release-3",
        milestoneId: "milestone-2",
        version: "1.0.0",
        includedBriefIds: [],
        excludedBriefs: [],
      }),
      409,
      "RELEASE_TAG_CONFLICT",
    );
  });

  it("publishes and discards only for an owner and reports capabilities minimally", async () => {
    const bootstrapped = await bootstrapOwner("bootstrap-release-state");
    let revision = bootstrapped.revision;
    revision = (
      await client.createMilestone(projectId(), {
        expectedRevision: revision,
        idempotencyKey: "state-milestone",
        id: "milestone-1",
        name: "M1",
      })
    ).newRevision;
    revision = (
      await client.captureBrief(projectId(), {
        expectedRevision: revision,
        idempotencyKey: "state-brief",
        id: "brief-1",
        title: "Release state brief",
        statement: "Cover publish and discard.",
      })
    ).newRevision;
    revision = (
      await client.transitionBrief(projectId(), "brief-1", {
        expectedRevision: revision,
        idempotencyKey: "state-brief-discuss",
        to: "discussing",
      })
    ).newRevision;
    revision = (
      await client.transitionBrief(projectId(), "brief-1", {
        expectedRevision: revision,
        idempotencyKey: "state-brief-shape",
        to: "shaped",
      })
    ).newRevision;
    revision = (
      await client.createItem(projectId(), {
        expectedRevision: revision,
        idempotencyKey: "state-item",
        id: "item-1",
        title: "Ship it",
        kind: "feature",
        priority: "medium",
        originBriefId: "brief-1",
        acceptance: [{ id: "criterion-1", description: "Works" }],
      })
    ).newRevision;
    revision = (
      await client.linkBrief(projectId(), "brief-1", {
        expectedRevision: revision,
        idempotencyKey: "state-brief-link",
        milestoneId: "milestone-1",
      })
    ).newRevision;
    revision = (
      await client.transitionBrief(projectId(), "brief-1", {
        expectedRevision: revision,
        idempotencyKey: "state-brief-adopt",
        to: "adopted",
      })
    ).newRevision;
    revision = (
      await client.transitionItem(projectId(), "item-1", {
        expectedRevision: revision,
        idempotencyKey: "state-item-start",
        to: "in_progress",
      })
    ).newRevision;
    revision = (
      await client.transitionItem(projectId(), "item-1", {
        expectedRevision: revision,
        idempotencyKey: "state-item-done",
        to: "done",
        completion: {
          resolution: "completed",
          evidenceRefs: ["tests/integration/http-api.test.ts"],
        },
      })
    ).newRevision;
    revision = (
      await client.prepareRelease(projectId(), {
        expectedRevision: revision,
        idempotencyKey: "state-release-1",
        id: "release-1",
        milestoneId: "milestone-1",
        version: "1.0.0",
        includedBriefIds: ["brief-1"],
        excludedBriefs: [],
      })
    ).newRevision;

    const maintainer = await addMaintainer();
    const maintainerCaps = await maintainer.getCapabilities(projectId());
    expect(maintainerCaps.role).toBe("maintainer");
    expect(maintainerCaps.actions).toContain("release.prepare");
    expect(maintainerCaps.actions).not.toContain("release.publish");
    expect(maintainerCaps.actions).not.toContain("release.discard");
    await expectApiError(
      maintainer.publishRelease(projectId(), "release-1", {
        expectedRevision: revision,
        idempotencyKey: "maintainer-publish",
      }),
      403,
      "AUTHORIZATION_DENIED",
    );
    await expectApiError(
      maintainer.discardRelease(projectId(), "release-1", {
        expectedRevision: revision,
        idempotencyKey: "maintainer-discard",
      }),
      403,
      "AUTHORIZATION_DENIED",
    );

    revision = (
      await client.discardRelease(projectId(), "release-1", {
        expectedRevision: revision,
        idempotencyKey: "owner-discard",
      })
    ).newRevision;
    expect(
      (await client.getRelease(projectId(), "release-1")).data.status,
    ).toBe("discarded");
    expect(
      (await client.getMilestone(projectId(), "milestone-1")).data.status,
    ).toBe("open");
    const discardAudit = await client.listAuditEvents(projectId(), {
      limit: 100,
    });
    expect(discardAudit.items.map((event) => event.action)).toContain(
      "release.discard",
    );

    revision = (
      await client.prepareRelease(projectId(), {
        expectedRevision: revision,
        idempotencyKey: "state-release-2",
        id: "release-2",
        milestoneId: "milestone-1",
        version: "1.0.1",
        includedBriefIds: ["brief-1"],
        excludedBriefs: [],
      })
    ).newRevision;

    const capabilities = await client.getCapabilities(projectId());
    expect(capabilities.principalId).toBe(identity.principal.id);
    expect(capabilities.actions).toEqual(
      expect.arrayContaining([
        "release.publish",
        "release.discard",
        "release.prepare",
      ]),
    );
    expect(revision).toBeGreaterThan(bootstrapped.revision);
  });

  it("replays the same key/input without advancing revision or audit and omits the replay ETag", async () => {
    const bootstrapped = await bootstrapOwner();
    const captureInput = {
      expectedRevision: bootstrapped.revision,
      idempotencyKey: "brief-capture-replay",
      id: "brief-replay",
      title: "Replay me",
      statement: "Same command input",
    } as const;
    const first = await client.captureBrief(projectId(), captureInput);
    const auditAfterFirst = await countAuditEvents(projectId());

    await client.createItem(projectId(), {
      expectedRevision: first.newRevision,
      idempotencyKey: "item-after-replay",
      id: "item-after",
      title: "Later item",
    });
    const revisionAfterLater = await readProjectRevision(projectId());

    const replay = await client.captureBrief(projectId(), captureInput);
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.newRevision).toBe(first.newRevision);
    expect(replay.auditEventId).toBe(first.auditEventId);
    expect(replay.auditSequence).toBe(first.auditSequence);
    expect(await readProjectRevision(projectId())).toBe(revisionAfterLater);
    expect(await countAuditEvents(projectId())).toBe(auditAfterFirst + 1);

    // Raw HTTP replay after later state changes: no stale ETag.
    const lateReplay = await rawRequest(
      `/v1/projects/${projectId()}/briefs`,
      {
        body: JSON.stringify({
          expectedRevision: captureInput.expectedRevision,
          id: captureInput.id,
          title: captureInput.title,
          statement: captureInput.statement,
        }),
        idempotencyKey: captureInput.idempotencyKey,
      },
    );
    expect(lateReplay.status).toBe(200);
    expect(lateReplay.headers.get("etag")).toBeNull();
    expect(JSON.parse(lateReplay.text)).toMatchObject({
      idempotentReplay: true,
      newRevision: first.newRevision,
    });

    await expectApiError(
      client.captureBrief(projectId(), {
        ...captureInput,
        title: "Different title",
      }),
      409,
      "IDEMPOTENCY_CONFLICT",
    );

    const bootstrapReplay = await bootstrapOwner();
    expect(bootstrapReplay.idempotentReplay).toBe(true);
    expect(bootstrapReplay.revision).toBe(1);
    expect(await readProjectRevision(projectId())).toBe(revisionAfterLater);
  });

  it("rejects a stale expectedRevision with 409 and the actual revision", async () => {
    const bootstrapped = await bootstrapOwner();
    await client.createItem(projectId(), {
      expectedRevision: bootstrapped.revision,
      idempotencyKey: "item-first",
      id: "item-first",
      title: "First",
    });
    const actual = await readProjectRevision(projectId());
    const error = await expectApiError(
      client.createItem(projectId(), {
        expectedRevision: bootstrapped.revision,
        idempotencyKey: "item-stale",
        id: "item-stale",
        title: "Stale",
      }),
      409,
      "REVISION_CONFLICT",
    );
    expect(error.expectedRevision).toBe(bootstrapped.revision);
    expect(error.actualRevision).toBe(actual);
    expect(error.field).toBe("expectedRevision");

    const items = await client.listItems(projectId(), { limit: 100 });
    expect(items.items.map((record) => record.entityId)).toEqual(["item-first"]);
  });

  it("denies viewer writes, cross-tenant reads and forged identity fields", async () => {
    const bootstrapped = await bootstrapOwner();
    await addViewer();

    const viewerClient = createPmClient({
      baseUrl,
      tokenProvider: () => "viewer-token",
    });
    expect((await viewerClient.getProject(projectId())).revision).toBe(
      bootstrapped.revision,
    );
    await expectApiError(
      viewerClient.captureBrief(projectId(), {
        expectedRevision: bootstrapped.revision,
        idempotencyKey: "viewer-brief",
        id: "viewer-brief",
        title: "Denied",
        statement: "Denied",
      }),
      403,
      "AUTHORIZATION_DENIED",
    );

    const crossTenantClient = createPmClient({
      baseUrl,
      tokenProvider: () => "other-token",
    });
    await expectApiError(
      crossTenantClient.getProject(projectId()),
      403,
      "AUTHORIZATION_DENIED",
    );

    const forged = await rawRequest(`/v1/projects/${projectId()}/briefs`, {
      body: JSON.stringify({
        expectedRevision: bootstrapped.revision,
        id: "forged-brief",
        title: "Forged",
        statement: "Forged",
        actor: { id: "forged-user" },
        actorId: "forged-user",
        actorKind: "user",
        tenantId: "tenant-forged",
        role: "owner",
        allowed: true,
        onBehalfOf: { id: "forged", kind: "user", tenantId: "tenant-forged" },
        requestHash: "deadbeef",
        requestId: "forged-request",
      }),
      idempotencyKey: "forged-brief-key",
    });
    expect(forged.status).toBe(400);
    expect(forged.text).not.toContain("tenant-forged");
    expect(forged.text).not.toContain("forged-request");
  });

  it("projects audit actors for owner and viewer without sensitive fields", async () => {
    await bootstrapOwner();
    await addViewer();
    await client.captureBrief(projectId(), {
      expectedRevision: 1,
      idempotencyKey: "audit-projection-brief",
      id: "audit-brief",
      title: "Audited",
      statement: "Audited",
    });
    const viewerClient = createPmClient({
      baseUrl,
      tokenProvider: () => "viewer-token",
    });
    for (const auditClient of [client, viewerClient]) {
      const response = await auditClient.listAuditEvents(projectId(), {
        limit: 100,
      });
      expect(response.items.length).toBeGreaterThan(0);
      for (const event of response.items) {
        expect(Object.keys(event.actor).sort()).toEqual([
          "actorId",
          "actorKind",
          "onBehalfOf",
        ]);
        expect(event).not.toHaveProperty("details");
      }
      const text = JSON.stringify(response);
      expect(text).not.toContain("oidc|");
      expect(text).not.toContain("client-owner");
      expect(text).not.toContain("client-viewer");
      expect(text).not.toContain("correlation-");
      expect(text).not.toContain("request-");
    }
  });

  it("scopes bootstrap ids by tenant/actor and rejects a client project id", async () => {
    const first = await bootstrapOwner("tenant-shared-key");
    const otherClient = createPmClient({
      baseUrl,
      tokenProvider: () => "other-token",
    });
    const second = await otherClient.bootstrapProject({
      name: "Other Tenant Project",
      idempotencyKey: "tenant-shared-key",
    });
    expect(second.projectId).not.toBe(first.projectId);
    expect((await otherClient.getProject(second.projectId)).project.tenantId).toBe(
      "tenant-other",
    );
    await expectApiError(
      otherClient.getProject(first.projectId),
      403,
      "AUTHORIZATION_DENIED",
    );

    const clientId = await rawRequest("/v1/projects", {
      body: JSON.stringify({ id: "client-chosen", name: "Rejected" }),
      idempotencyKey: "client-id-key",
    });
    expect(clientId.status).toBe(400);
    expect(JSON.parse(clientId.text)).toMatchObject({
      error: { code: "INVALID_REQUEST", field: "id" },
    });
  });

  it("creates two projects for one user despite a stale authenticator snapshot and DB principal updates", async () => {
    const first = await bootstrapOwner("user-project-one");
    await db().query(
      `UPDATE principals
       SET updated_at = $2,
           data = jsonb_set(data, '{updatedAt}', to_jsonb($2::text))
       WHERE id = $1`,
      [identity.principal.id, LATER],
    );
    // Simulate an authenticator snapshot whose createdAt/displayName differ
    // from the persisted Principal; Storage must use the DB snapshot.
    authPrincipals.set(
      "owner-token",
      createPrincipal({
        id: identity.principal.id,
        kind: "user",
        tenantId: identity.principal.tenantId,
        displayName: "Stale Authenticator Name",
        authSubject: identity.principal.authSubject,
        createdAt: "2020-01-01T00:00:00.000Z",
      }),
    );
    const second = await client.bootstrapProject({
      name: "Second Project",
      idempotencyKey: "user-project-two",
    });
    expect(second.projectId).not.toBe(first.projectId);
    const secondSnapshot = await client.getProject(second.projectId);
    expect(secondSnapshot.project.id).toBe(second.projectId);
    expect(await client.getProject(first.projectId)).toMatchObject({
      project: { id: first.projectId },
    });
  });

  it("does not let two writers sharing a raw key poison each other, while same-actor key reuse conflicts", async () => {
    await bootstrapOwner();
    const maintainerClient = await addMaintainer();
    const revision = (await client.getProject(projectId())).revision;

    const ownerWrite = await client.captureBrief(projectId(), {
      expectedRevision: revision,
      idempotencyKey: "shared-raw-key",
      id: "brief-owner",
      title: "Owner brief",
      statement: "Owner statement",
    });
    const maintainerWrite = await maintainerClient.captureBrief(projectId(), {
      expectedRevision: ownerWrite.newRevision,
      idempotencyKey: "shared-raw-key",
      id: "brief-maintainer",
      title: "Maintainer brief",
      statement: "Maintainer statement",
    });
    expect(maintainerWrite.newRevision).toBeGreaterThan(ownerWrite.newRevision);

    const listed = await client.listBriefs(projectId(), { limit: 100 });
    expect(listed.items.map((record) => record.entityId).sort()).toEqual([
      "brief-maintainer",
      "brief-owner",
    ]);

    // Same actor + same raw key + different command is still a conflict.
    await expectApiError(
      client.captureBrief(projectId(), {
        expectedRevision: maintainerWrite.newRevision,
        idempotencyKey: "shared-raw-key",
        id: "brief-owner",
        title: "Different command",
        statement: "Different statement",
      }),
      409,
      "IDEMPOTENCY_CONFLICT",
    );
  });

  it("returns structured 400/413/415 errors and bounded pagination", async () => {
    await bootstrapOwner();
    const invalidJson = await rawRequest(
      `/v1/projects/${projectId()}/briefs`,
      { body: "{", idempotencyKey: "invalid-json-key" },
    );
    expect(invalidJson.status).toBe(400);
    expect(JSON.parse(invalidJson.text)).toMatchObject({
      error: { code: "INVALID_JSON" },
    });

    const invalidUtf8 = await rawRequest(
      `/v1/projects/${projectId()}/briefs`,
      {
        body: Buffer.concat([
          Buffer.from('{"expectedRevision":1,"id":"b","title":"'),
          Buffer.from([0xc3, 0x28]),
          Buffer.from('","statement":"S"}'),
        ]),
        idempotencyKey: "invalid-utf8-key",
      },
    );
    expect(invalidUtf8.status).toBe(400);
    expect(JSON.parse(invalidUtf8.text)).toMatchObject({
      error: { code: "INVALID_JSON" },
    });

    for (const [key, body] of [
      ["nul-key", JSON.stringify({ expectedRevision: 1, id: "b", title: "a\u0000b", statement: "S" })],
      [
        "surrogate-key",
        '{"expectedRevision":1,"id":"b","title":"\\ud800","statement":"S"}',
      ],
    ] as const) {
      const response = await rawRequest(`/v1/projects/${projectId()}/briefs`, {
        body,
        idempotencyKey: key,
      });
      expect(response.status).toBe(400);
    }

    const validPair = await client.captureBrief(projectId(), {
      expectedRevision: 1,
      idempotencyKey: "valid-surrogate-pair",
      id: "brief-emoji",
      title: "\u{1F600} brief",
      statement: "Valid pair",
    });
    expect(validPair.newRevision).toBe(2);

    const oversized = await rawRequest(
      `/v1/projects/${projectId()}/briefs`,
      {
        body: JSON.stringify({
          expectedRevision: 2,
          id: "large",
          title: "Large",
          statement: "x".repeat(300 * 1024),
        }),
        idempotencyKey: "oversized-key",
      },
    );
    expect(oversized.status).toBe(413);

    const wrongMediaType = await rawRequest(
      `/v1/projects/${projectId()}/briefs`,
      {
        body: JSON.stringify({
          expectedRevision: 2,
          id: "media",
          title: "Media",
          statement: "Media",
        }),
        contentType: "text/plain",
        idempotencyKey: "media-key",
      },
    );
    expect(wrongMediaType.status).toBe(415);

    const dependencies = Array.from(
      { length: 101 },
      (_, index) => `dep-${String(index)}`,
    );
    const tooManyDependencies = await rawRequest(
      `/v1/projects/${projectId()}/items`,
      {
        body: JSON.stringify({
          expectedRevision: 2,
          id: "item-deps",
          title: "Deps",
          dependencies,
        }),
        idempotencyKey: "deps-key",
      },
    );
    expect(tooManyDependencies.status).toBe(400);

    let revision = (await client.getProject(projectId())).revision;
    for (const suffix of ["a", "b", "c"]) {
      revision = (
        await client.captureBrief(projectId(), {
          expectedRevision: revision,
          idempotencyKey: `pagination-brief-${suffix}`,
          id: `brief-${suffix}`,
          title: `Brief ${suffix}`,
          statement: `Statement ${suffix}`,
        })
      ).newRevision;
    }
    const firstPage = await client.listBriefs(projectId(), { limit: 2 });
    expect(firstPage.items).toHaveLength(2);
    expect(firstPage.nextCursor).toBeTypeOf("string");
    const secondPage = await client.listBriefs(projectId(), {
      limit: 2,
      ...(firstPage.nextCursor === null
        ? {}
        : { cursor: firstPage.nextCursor }),
    });
    expect(secondPage.items).toHaveLength(2);
    expect(secondPage.nextCursor).toBeNull();
    const allIds = [...firstPage.items, ...secondPage.items].map(
      (record) => record.entityId,
    );
    expect(new Set(allIds).size).toBe(4);
  });

  it("rejects a snapshot whose cumulative entity JSON exceeds 16 MiB", async () => {
    await bootstrapOwner();
    const milestone = await client.createMilestone(projectId(), {
      expectedRevision: 1,
      idempotencyKey: "bytes-milestone",
      id: "milestone-bytes",
      name: "Bytes",
    });
    const largeTitle = "x".repeat(250 * 1024);
    const entityJson = (id: string): JsonObject =>
      ({
        id,
        kind: "task",
        status: "done",
        priority: "medium",
        title: largeTitle,
        objective: null,
        parentId: null,
        dependencies: [],
        milestoneId: "milestone-bytes",
        branch: null,
        acceptance: [],
        blocked: false,
        blockReason: null,
        completion: null,
        createdAt: CREATED,
        updatedAt: CREATED,
      });
    const changes: EntityChange[] = Array.from({ length: 66 }, (_, index) => {
      const id = `bytes-item-${String(index)}`;
      return {
        op: "insert",
        entityType: "item",
        entityId: id,
        data: entityJson(id),
        createdAt: CREATED,
        updatedAt: CREATED,
      };
    });
    // Storage hashes each write payload with a 4 MiB bound, so seed the large
    // snapshot in bounded batches; the Release scan still sees the full set.
    let revision = milestone.newRevision;
    for (let start = 0; start < changes.length; start += 10) {
      await activeFixture().storage.write({
        projectId: projectId(),
        expectedRevision: revision,
        idempotencyKey: `seed-bytes-key-${String(start)}`,
        commandType: "item.create",
        action: "item.write",
        audit: identity.audit,
        eventId: `seed-bytes-event-${String(start)}`,
        occurredAt: CREATED,
        changes: changes.slice(start, start + 10),
      });
      revision += 1;
    }
    const response = await rawRequest(
      `/v1/projects/${projectId()}/releases`,
      {
        body: JSON.stringify({
          expectedRevision: revision,
          id: "release-bytes",
          milestoneId: "milestone-bytes",
          version: "1.0.0",
          includedBriefIds: [],
          excludedBriefs: [],
        }),
        idempotencyKey: "release-bytes-key",
      },
    );
    expect(response.status).toBe(409);
    expect(JSON.parse(response.text)).toMatchObject({
      error: { code: "SNAPSHOT_TOO_LARGE" },
    });
  });

  it("maps authenticator null to 401, explicit HttpApiError(401) to 401 and internal failures to sanitized 500", async () => {
    await bootstrapOwner();
    const anonymous = await rawRequest(`/v1/projects/${projectId()}`, {
      token: null,
    });
    expect(anonymous.status).toBe(401);

    const rejected = await rawRequest(`/v1/projects/${projectId()}`, {
      token: "reject-token",
    });
    expect(rejected.status).toBe(401);

    const internal = await rawRequest(`/v1/projects/${projectId()}`, {
      token: "boom-token",
    });
    expect(internal.status).toBe(500);
    expect(JSON.parse(internal.text)).toMatchObject({
      error: { code: "INTERNAL_ERROR", retryable: false },
    });
    expect(internal.text).not.toContain("secret-token");
    expect(internal.text).not.toContain("hunter2");
    expect(internal.text).not.toContain("postgres://");
  });

  it("does not expose unimplemented owner-only surfaces and maps unknown methods", async () => {
    await bootstrapOwner();
    for (const path of [
      `/v1/projects/${projectId()}/briefs/brief-1/expectations/confirm`,
      `/v1/projects/${projectId()}/policy`,
      `/v1/projects/${projectId()}/outbox`,
    ]) {
      const response = await rawRequest(path, {
        method: path.includes("policy") ? "PATCH" : "POST",
        body: JSON.stringify({ expectedRevision: 1 }),
        idempotencyKey: "unimplemented-key",
      });
      expect(response.status).toBe(404);
    }
    const deleted = await rawRequest(`/v1/projects/${projectId()}`, {
      method: "DELETE",
    });
    expect(deleted.status).toBe(405);
  });

  it("returns a fixed 500 for storage failures without SQL, Authorization or stack traces", async () => {
    await bootstrapOwner();
    const base = activeFixture().storage;
    const failing: PmStorage = {
      getProject: () =>
        Promise.reject(
          new StorageError(
            "STORAGE_FAILURE",
            "password=hunter2 postgres://user:pass@db/pm SELECT * FROM projects",
          ),
        ),
      getEntity: (input) => base.getEntity(input),
      listEntities: (input) => base.listEntities(input),
      listAuditEvents: (input) => base.listAuditEvents(input),
      listEntityHistory: (input) => base.listEntityHistory(input),
      listBriefEntries: (input) => base.listBriefEntries(input),
      write: (input) => base.write(input),
      bootstrapProject: (input) => base.bootstrapProject(input),
      replayWrite: (input) => base.replayWrite(input),
      replayBootstrap: (input) => base.replayBootstrap(input),
      resolveAuthenticatedPrincipal: (input) =>
        base.resolveAuthenticatedPrincipal(input),
    };
    await listen(failing);
    const response = await rawRequest(`/v1/projects/${projectId()}`);
    expect(response.status).toBe(500);
    expect(JSON.parse(response.text)).toMatchObject({
      error: { code: "STORAGE_FAILURE", retryable: true },
    });
    expect(response.text).not.toContain("hunter2");
    expect(response.text).not.toContain("postgres://");
    expect(response.text).not.toContain("SELECT");
  });
});
