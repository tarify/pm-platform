/**
 * I015 end-to-end membership HTTP integration.
 *
 * Real PGlite storage, a real node:http server bound to 127.0.0.1:0, the
 * injected test authenticator and the shared SDK/raw fetch. Covers:
 *
 * - owner bootstrap then grant/change/revoke through the HTTP membership lane;
 * - the role matrix (viewer/contributor/maintainer/agent/service), including
 *   that membership management is human-only and owner grants are owner-only;
 * - immediate revocation: an old token can no longer read, write or replay an
 *   old idempotent command, and the last active human owner stays protected;
 * - strict body/query schema, actor-scoped idempotency, revision/ETag/replay,
 *   and same-revision concurrency conflict metadata;
 * - the safe ordinary audit projection versus the manager-only
 *   `/audit-events/details` projection with actor filters.
 *
 * Scope limitation: PGlite is a single-connection test adapter. The
 * "concurrent" case verifies queued single-connection conflict semantics, not
 * real PostgreSQL multi-connection isolation or a production deployment.
 */
import type { PGlite } from "@electric-sql/pglite";
import { createPrincipal } from "@pm-platform/core";
import type {
  Membership,
  MembershipRole,
  Principal,
  PrincipalKind,
} from "@pm-platform/core";
import { createPmClient, PmApiError } from "@pm-platform/sdk";
import type {
  ApiAuditEventDetailsRecord,
  ApiBootstrapResult,
  ApiMembershipMutationResult,
  PmClient,
  SdkFetch,
  SdkRequest,
} from "@pm-platform/sdk";
import { createPmHttpServer } from "@pm-platform/server";
import type { HttpAuthenticator } from "@pm-platform/server";
import { createHash } from "node:crypto";
import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CREATED,
  createIdentity,
  insertPrincipalRow,
} from "./helpers/fixtures.js";
import type { IdentityFixture } from "./helpers/fixtures.js";
import type { StorageFixture } from "./helpers/pglite-runner.js";
import { createStorageFixture } from "./helpers/pglite-runner.js";

let fixture: StorageFixture | undefined;
let identity: IdentityFixture;
let activeProjectId = "";
let baseUrl = "";
let ownerClient: PmClient;
let clockValue = 0;

const authPrincipals = new Map<string, Principal>();
const servers: Server[] = [];
const recorded: SdkRequest[] = [];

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
    return `membership-http-id-${String(count)}`;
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
      const principal = authPrincipals.get(token);
      return principal === undefined
        ? null
        : { actor: principal, clientId: `client-${token}` };
    },
  };
}

/**
 * Records the exact JSON URL/headers/body the shared SDK sends, then forwards
 * it to the real loopback HTTP server. No fake transport sits between the SDK
 * and the server.
 */
const recordingFetch: SdkFetch = async (request) => {
  recorded.push(request);
  const init: RequestInit = {
    method: request.method,
    headers: { ...request.headers },
    redirect: request.redirect,
  };
  if (request.body !== undefined) {
    init.body = request.body;
  }
  if (request.credentials !== undefined) {
    init.credentials = request.credentials;
  }
  return fetch(request.url, init);
};

function clientFor(token: string): PmClient {
  return createPmClient({
    baseUrl,
    tokenProvider: () => token,
    fetchImpl: recordingFetch,
  });
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}

async function listen(): Promise<void> {
  const server = createPmHttpServer({
    storage: activeFixture().storage,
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
  ownerClient = clientFor("owner-token");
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
    readonly body?: string;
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
        options.idempotencyKey ?? "raw-membership-key";
    }
  }
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? (options.body === undefined ? "GET" : "POST"),
    headers,
    ...(options.body === undefined ? {} : { body: options.body }),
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

interface ErrorEnvelope {
  readonly error: {
    readonly code: string;
    readonly field?: string;
    readonly message?: string;
    readonly expectedRevision?: number;
    readonly actualRevision?: number;
  };
}

function parseErrorEnvelope(text: string): ErrorEnvelope["error"] {
  return (JSON.parse(text) as ErrorEnvelope).error;
}

async function bootstrapOwner(): Promise<ApiBootstrapResult> {
  const result = await ownerClient.bootstrapProject({
    name: "Membership HTTP Project",
    objective: "Exercise the membership and audit-details HTTP lanes",
    idempotencyKey: "bootstrap-membership-http",
  });
  activeProjectId = result.projectId;
  // The Server derives the project id; fixture helpers only need the tenant.
  identity = {
    ...identity,
    project: { ...identity.project, id: activeProjectId },
  };
  return result;
}

interface TestPrincipal {
  readonly principal: Principal;
  readonly token: string;
}

async function insertTestPrincipal(
  suffix: string,
  kind: PrincipalKind = "user",
  tenantId: string = identity.project.tenantId,
): Promise<TestPrincipal> {
  const principal = createPrincipal({
    id: `${kind}-${suffix}`,
    kind,
    tenantId,
    displayName: `Principal ${suffix}`,
    authSubject: kind === "user" ? `oidc|${suffix}` : `${kind}|${suffix}`,
    ...(kind === "agent" ? { ownerPrincipalId: identity.principal.id } : {}),
    createdAt: CREATED,
  });
  await insertPrincipalRow(db(), principal);
  const token = `${suffix}-token`;
  authPrincipals.set(token, principal);
  return { principal, token };
}

/** Independent copy of the Server contract: the client never chooses the ID. */
function deriveExpectedMembershipId(
  projectIdValue: string,
  principalIdValue: string,
): string {
  const digest = createHash("sha256")
    .update(`${projectIdValue}\u0000${principalIdValue}`, "utf8")
    .digest("hex");
  return `mem_${digest.slice(0, 32)}`;
}

interface GrantOptions {
  readonly idempotencyKey: string;
  readonly expectedRevision: number;
}

async function grantMembership(
  target: Principal,
  role: MembershipRole,
  options: GrantOptions,
): Promise<ApiMembershipMutationResult> {
  return ownerClient.grantMembership(projectId(), {
    expectedRevision: options.expectedRevision,
    idempotencyKey: options.idempotencyKey,
    principalId: target.id,
    role,
  });
}

async function currentRevision(): Promise<number> {
  return (await ownerClient.getProject(projectId())).revision;
}

async function ownerMembership(): Promise<Membership> {
  const list = await ownerClient.listMemberships(projectId(), { limit: 100 });
  const membership = list.items.find(
    (item) => item.principalId === identity.principal.id && item.role === "owner",
  );
  if (membership === undefined) {
    throw new Error("The bootstrapped owner membership is missing.");
  }
  return membership;
}

async function expectManagementDenied(
  authClient: PmClient,
  label: string,
  expectedRevision: number,
  targetPrincipalId: string,
  targetMembershipId: string,
): Promise<void> {
  await expectApiError(
    authClient.grantMembership(projectId(), {
      expectedRevision,
      idempotencyKey: `${label}-grant-denied`,
      principalId: targetPrincipalId,
      role: "viewer",
    }),
    403,
    "AUTHORIZATION_DENIED",
  );
  await expectApiError(
    authClient.changeMembershipRole(projectId(), targetMembershipId, {
      expectedRevision,
      idempotencyKey: `${label}-change-denied`,
      role: "contributor",
    }),
    403,
    "AUTHORIZATION_DENIED",
  );
  await expectApiError(
    authClient.revokeMembership(projectId(), targetMembershipId, {
      expectedRevision,
      idempotencyKey: `${label}-revoke-denied`,
    }),
    403,
    "AUTHORIZATION_DENIED",
  );
}

function membershipBasePath(): string {
  return `/v1/projects/${projectId()}/memberships`;
}

beforeEach(async () => {
  clockValue = 0;
  activeProjectId = "";
  baseUrl = "";
  authPrincipals.clear();
  recorded.length = 0;
  fixture = await createStorageFixture();
  identity = createIdentity({ suffix: "membership-http" });
  authPrincipals.set("owner-token", identity.principal);
  await listen();
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map(closeServer));
  await fixture?.cleanup();
  fixture = undefined;
});

describe("membership HTTP and SDK", () => {
  it("grants an existing same-tenant principal and keeps revision/ETag/replay semantics", async () => {
    const bootstrapped = await bootstrapOwner();
    expect(bootstrapped.revision).toBe(1);

    const contributorA = await insertTestPrincipal("contributor-a");
    const contributorB = await insertTestPrincipal("contributor-b");
    const contributorC = await insertTestPrincipal("contributor-c");
    const membershipA = deriveExpectedMembershipId(
      projectId(),
      contributorA.principal.id,
    );
    const membershipB = deriveExpectedMembershipId(
      projectId(),
      contributorB.principal.id,
    );
    const membershipC = deriveExpectedMembershipId(
      projectId(),
      contributorC.principal.id,
    );
    expect(await currentRevision()).toBe(1);

    const recordStart = recorded.length;
    const first = await ownerClient.grantMembership(projectId(), {
      expectedRevision: 1,
      idempotencyKey: "grant-contributor-a",
      principalId: contributorA.principal.id,
      role: "contributor",
    });
    expect(first.projectId).toBe(projectId());
    expect(first.previousRevision).toBe(1);
    expect(first.newRevision).toBe(2);
    expect(first.idempotentReplay).toBe(false);
    expect(first.auditEventId.length).toBeGreaterThan(0);
    expect(first.auditSequence).toBeGreaterThan(0);
    expect(first.outboxIds).toEqual([]);
    expect(first.membership).toMatchObject({
      id: membershipA,
      tenantId: identity.project.tenantId,
      projectId: projectId(),
      principalId: contributorA.principal.id,
      role: "contributor",
      status: "active",
      revokedAt: null,
    });

    const grantRequest = recorded
      .slice(recordStart)
      .find(
        (request) =>
          request.method === "POST" &&
          request.url === `${baseUrl}${membershipBasePath()}`,
      );
    if (grantRequest === undefined) {
      throw new Error("The SDK did not issue the membership grant request.");
    }
    expect(grantRequest.redirect).toBe("error");
    expect(grantRequest.headers["Authorization"]).toBe("Bearer owner-token");
    expect(grantRequest.headers["Idempotency-Key"]).toBe(
      "grant-contributor-a",
    );
    expect(grantRequest.headers["Content-Type"]).toBe("application/json");
    const sentBody =
      grantRequest.body === undefined
        ? undefined
        : (JSON.parse(grantRequest.body) as Record<string, unknown>);
    expect(sentBody).toEqual({
      expectedRevision: 1,
      principalId: contributorA.principal.id,
      role: "contributor",
    });
    expect(sentBody).not.toHaveProperty("membershipId");
    expect(sentBody).not.toHaveProperty("idempotencyKey");
    expect(sentBody).not.toHaveProperty("actor");
    expect(sentBody).not.toHaveProperty("tenantId");

    const listed = await ownerClient.listMemberships(projectId(), {
      limit: 100,
    });
    expect(listed.items).toHaveLength(2);
    expect(listed.items.find((item) => item.id === membershipA)?.role).toBe(
      "contributor",
    );
    expect(
      listed.items.find((item) => item.principalId === identity.principal.id)
        ?.role,
    ).toBe("owner");
    const listRequest = recorded
      .slice(recordStart)
      .find(
        (request) =>
          request.method === "GET" &&
          request.url ===
            `${baseUrl}${membershipBasePath()}?limit=100`,
      );
    expect(listRequest).toBeDefined();

    const rawGrantBody = JSON.stringify({
      expectedRevision: 2,
      principalId: contributorB.principal.id,
      role: "viewer",
    });
    const rawGrant = await rawRequest(membershipBasePath(), {
      body: rawGrantBody,
      idempotencyKey: "grant-contributor-b",
    });
    expect(rawGrant.status).toBe(200);
    expect(rawGrant.headers.get("etag")).toBe('"rev-3"');
    expect(JSON.parse(rawGrant.text)).toMatchObject({
      previousRevision: 2,
      newRevision: 3,
      idempotentReplay: false,
      membership: { id: membershipB, role: "viewer" },
    });

    const rawGrantC = await rawRequest(membershipBasePath(), {
      body: JSON.stringify({
        expectedRevision: 3,
        principalId: contributorC.principal.id,
        role: "viewer",
      }),
      idempotencyKey: "grant-contributor-c",
    });
    expect(rawGrantC.status).toBe(200);
    expect(rawGrantC.headers.get("etag")).toBe('"rev-4"');
    expect(JSON.parse(rawGrantC.text)).toMatchObject({
      membership: { id: membershipC, role: "viewer" },
    });

    // Replay after a later write: same original revision in the body, no ETag.
    const replay = await rawRequest(membershipBasePath(), {
      body: rawGrantBody,
      idempotencyKey: "grant-contributor-b",
    });
    expect(replay.status).toBe(200);
    expect(replay.headers.get("etag")).toBeNull();
    expect(JSON.parse(replay.text)).toMatchObject({
      previousRevision: 2,
      newRevision: 3,
      idempotentReplay: true,
    });
    expect(await currentRevision()).toBe(4);

    const conflicting = await rawRequest(membershipBasePath(), {
      body: JSON.stringify({
        expectedRevision: 4,
        principalId: contributorA.principal.id,
        role: "contributor",
      }),
      idempotencyKey: "grant-contributor-b",
    });
    expect(conflicting.status).toBe(409);
    expect(parseErrorEnvelope(conflicting.text).code).toBe(
      "IDEMPOTENCY_CONFLICT",
    );

    const all = await ownerClient.listMemberships(projectId(), { limit: 100 });
    expect(all.items).toHaveLength(4);
    expect(
      all.items.filter((item) => item.role === "viewer"),
    ).toHaveLength(2);
  });

  it("denies viewer and contributor grant/change/revoke management", async () => {
    await bootstrapOwner();
    const viewer = await insertTestPrincipal("viewer");
    const contributor = await insertTestPrincipal("contributor");
    const target = await insertTestPrincipal("denial-target");

    const viewerGrant = await grantMembership(viewer.principal, "viewer", {
      idempotencyKey: "grant-viewer",
      expectedRevision: 1,
    });
    let revision = viewerGrant.newRevision;
    const viewerMembershipId = viewerGrant.membership.id;
    revision = (
      await grantMembership(contributor.principal, "contributor", {
        idempotencyKey: "grant-contributor",
        expectedRevision: revision,
      })
    ).newRevision;

    const viewerClient = clientFor(viewer.token);
    const contributorClient = clientFor(contributor.token);
    await expectManagementDenied(
      viewerClient,
      "viewer",
      revision,
      target.principal.id,
      viewerMembershipId,
    );
    await expectManagementDenied(
      contributorClient,
      "contributor",
      revision,
      target.principal.id,
      viewerMembershipId,
    );

    expect(await currentRevision()).toBe(revision);
  });

  it("lets a maintainer manage non-owner roles but denies owner grants and non-human managers", async () => {
    await bootstrapOwner();
    const maintainer = await insertTestPrincipal("maintainer");
    const agent = await insertTestPrincipal("agent", "agent");
    const service = await insertTestPrincipal("service", "service");
    const managedTarget = await insertTestPrincipal("managed-target");
    const ownerTarget = await insertTestPrincipal("owner-target");

    const maintainerGrant = await grantMembership(
      maintainer.principal,
      "maintainer",
      {
        idempotencyKey: "grant-maintainer",
        expectedRevision: 1,
      },
    );
    let revision = maintainerGrant.newRevision;
    const maintainerMembershipId = maintainerGrant.membership.id;
    revision = (
      await grantMembership(agent.principal, "agent", {
        idempotencyKey: "grant-agent",
        expectedRevision: revision,
      })
    ).newRevision;
    revision = (
      await grantMembership(service.principal, "maintainer", {
        idempotencyKey: "grant-service",
        expectedRevision: revision,
      })
    ).newRevision;

    const members = await ownerClient.listMemberships(projectId(), {
      limit: 100,
    });
    expect(
      members.items.find((item) => item.principalId === agent.principal.id)
        ?.role,
    ).toBe("agent");
    expect(
      members.items.find((item) => item.principalId === service.principal.id)
        ?.role,
    ).toBe("maintainer");

    const maintainerClient = clientFor(maintainer.token);
    const granted = await maintainerClient.grantMembership(projectId(), {
      expectedRevision: revision,
      idempotencyKey: "maintainer-grant-managed",
      principalId: managedTarget.principal.id,
      role: "viewer",
    });
    expect(granted.newRevision).toBe(revision + 1);
    const managedMembershipId = granted.membership.id;
    revision = granted.newRevision;

    const changed = await maintainerClient.changeMembershipRole(
      projectId(),
      managedMembershipId,
      {
        expectedRevision: revision,
        idempotencyKey: "maintainer-change-managed",
        role: "contributor",
      },
    );
    expect(changed.membership.role).toBe("contributor");
    revision = changed.newRevision;

    const revoked = await maintainerClient.revokeMembership(
      projectId(),
      managedMembershipId,
      {
        expectedRevision: revision,
        idempotencyKey: "maintainer-revoke-managed",
      },
    );
    expect(revoked.membership.status).toBe("revoked");
    revision = revoked.newRevision;

    // A maintainer can manage every non-owner role but cannot mint an owner.
    await expectApiError(
      maintainerClient.grantMembership(projectId(), {
        expectedRevision: revision,
        idempotencyKey: "maintainer-grant-owner-denied",
        principalId: ownerTarget.principal.id,
        role: "owner",
      }),
      403,
      "AUTHORIZATION_DENIED",
    );

    const agentClient = clientFor(agent.token);
    const serviceClient = clientFor(service.token);
    await expectManagementDenied(
      agentClient,
      "agent",
      revision,
      managedTarget.principal.id,
      maintainerMembershipId,
    );
    await expectManagementDenied(
      serviceClient,
      "service",
      revision,
      managedTarget.principal.id,
      maintainerMembershipId,
    );

    expect(await currentRevision()).toBe(revision);
  });

  it("applies change/revoke immediately, rejects old-token reads/writes/replays and protects the last owner", async () => {
    await bootstrapOwner();
    const revokedUser = await insertTestPrincipal("revoked");
    const revokedGrant = await grantMembership(
      revokedUser.principal,
      "contributor",
      {
        idempotencyKey: "grant-revoked",
        expectedRevision: 1,
      },
    );
    const revision = revokedGrant.newRevision;
    const revokedMembershipId = revokedGrant.membership.id;
    const revokedClient = clientFor(revokedUser.token);

    const originalWrite = {
      expectedRevision: revision,
      idempotencyKey: "revoked-write",
      id: "item-before-revoke",
      title: "Before revocation",
    } as const;
    const write = await revokedClient.createItem(projectId(), originalWrite);
    expect(write.newRevision).toBe(revision + 1);

    const changed = await ownerClient.changeMembershipRole(
      projectId(),
      revokedMembershipId,
      {
        expectedRevision: revision + 1,
        idempotencyKey: "change-revoked-role",
        role: "viewer",
      },
    );
    expect(changed.membership.role).toBe("viewer");
    expect(changed.membership.status).toBe("active");
    expect(changed.newRevision).toBe(revision + 2);

    const revoked = await ownerClient.revokeMembership(
      projectId(),
      revokedMembershipId,
      {
        expectedRevision: revision + 2,
        idempotencyKey: "revoke-member",
      },
    );
    expect(revoked.membership.status).toBe("revoked");
    expect(revoked.membership.revokedAt).not.toBeNull();
    expect(revoked.newRevision).toBe(revision + 3);

    // Immediate revocation: even the still-valid old token is re-authorized
    // against the current database Membership on every read/write/replay.
    await expectApiError(
      revokedClient.getProject(projectId()),
      403,
      "AUTHORIZATION_DENIED",
    );
    await expectApiError(
      revokedClient.listAuditEvents(projectId(), { limit: 10 }),
      403,
      "AUTHORIZATION_DENIED",
    );
    await expectApiError(
      revokedClient.createItem(projectId(), {
        expectedRevision: revision + 3,
        idempotencyKey: "revoked-new-write",
        id: "item-after-revoke",
        title: "After revocation",
      }),
      403,
      "AUTHORIZATION_DENIED",
    );
    // The original command is an old idempotency hit, but replay must still
    // re-authorize the revoked actor first.
    await expectApiError(
      revokedClient.createItem(projectId(), originalWrite),
      403,
      "AUTHORIZATION_DENIED",
    );
    expect((await ownerClient.getProject(projectId())).revision).toBe(
      revision + 3,
    );

    const owner = await ownerMembership();
    const lastOwnerRevoke = await rawRequest(
      `${membershipBasePath()}/${encodeURIComponent(owner.id)}/revoke`,
      {
        body: JSON.stringify({ expectedRevision: revision + 3 }),
        idempotencyKey: "revoke-last-owner",
      },
    );
    expect(lastOwnerRevoke.status).toBe(409);
    expect(parseErrorEnvelope(lastOwnerRevoke.text).code).toBe(
      "LAST_OWNER_REQUIRED",
    );
    expect((await ownerClient.getProject(projectId())).revision).toBe(
      revision + 3,
    );
  });

  it("enforces strict membership schema and does not disclose cross-tenant principals", async () => {
    await bootstrapOwner();
    const target = await insertTestPrincipal("schema-target");
    const outsider = await insertTestPrincipal(
      "outsider",
      "user",
      "tenant-other",
    );
    const owner = await ownerMembership();

    const validGrant = {
      expectedRevision: 1,
      principalId: target.principal.id,
      role: "contributor",
    } as const;

    const missingKey = await rawRequest(membershipBasePath(), {
      body: JSON.stringify(validGrant),
      idempotencyKey: null,
    });
    expect(missingKey.status).toBe(400);
    expect(parseErrorEnvelope(missingKey.text)).toMatchObject({
      code: "INVALID_REQUEST",
      field: "Idempotency-Key",
    });

    const missingKeyCases = [
      {
        method: "PATCH",
        path: `${membershipBasePath()}/${encodeURIComponent(owner.id)}`,
        body: JSON.stringify({ expectedRevision: 1, role: "viewer" }),
      },
      {
        method: "POST",
        path: `${membershipBasePath()}/${encodeURIComponent(owner.id)}/revoke`,
        body: JSON.stringify({ expectedRevision: 1 }),
      },
    ] as const;
    for (const request of missingKeyCases) {
      const response = await rawRequest(request.path, {
        method: request.method,
        body: request.body,
        idempotencyKey: null,
      });
      expect(response.status).toBe(400);
      expect(parseErrorEnvelope(response.text)).toMatchObject({
        code: "INVALID_REQUEST",
        field: "Idempotency-Key",
      });
    }

    const unsupportedFields: readonly (readonly [string, unknown])[] = [
      ["actor", { id: "evil-actor", kind: "user" }],
      ["tenantId", "tenant-evil"],
      ["authSubject", "oidc|evil"],
      ["allowed", true],
      [
        "onBehalfOf",
        { id: "evil-represented", kind: "user", tenantId: "tenant-evil" },
      ],
      ["clientId", "evil-client"],
      ["requestId", "evil-request"],
      ["correlationId", "evil-correlation"],
      ["membershipId", "mem_evilen0000000000000000000000000"],
    ];
    for (const [field, value] of unsupportedFields) {
      const body: Record<string, unknown> = {
        ...validGrant,
        [field]: value,
      };
      const response = await rawRequest(membershipBasePath(), {
        body: JSON.stringify(body),
        idempotencyKey: `unknown-${field}`,
      });
      expect(response.status).toBe(400);
      expect(parseErrorEnvelope(response.text)).toMatchObject({
        code: "INVALID_REQUEST",
        field,
      });
      expect(response.text).not.toContain("evil");
    }

    const invalidRole = await rawRequest(membershipBasePath(), {
      body: JSON.stringify({
        ...validGrant,
        role: "superuser",
      }),
      idempotencyKey: "invalid-role",
    });
    expect(invalidRole.status).toBe(400);
    expect(parseErrorEnvelope(invalidRole.text)).toMatchObject({
      code: "INVALID_REQUEST",
      field: "role",
    });

    for (const limit of ["0", "101", "1000"]) {
      const response = await rawRequest(
        `${membershipBasePath()}?limit=${limit}`,
      );
      expect(response.status).toBe(400);
      expect(parseErrorEnvelope(response.text)).toMatchObject({
        code: "INVALID_REQUEST",
        field: "limit",
      });
    }

    const changeWithUnknownField = await rawRequest(
      `${membershipBasePath()}/${encodeURIComponent(owner.id)}`,
      {
        method: "PATCH",
        body: JSON.stringify({
          expectedRevision: 1,
          role: "maintainer",
          actor: { id: "evil-actor" },
        }),
        idempotencyKey: "change-unknown-field",
      },
    );
    expect(changeWithUnknownField.status).toBe(400);
    expect(parseErrorEnvelope(changeWithUnknownField.text)).toMatchObject({
      code: "INVALID_REQUEST",
      field: "actor",
    });

    const revokeWithUnknownField = await rawRequest(
      `${membershipBasePath()}/${encodeURIComponent(owner.id)}/revoke`,
      {
        body: JSON.stringify({ expectedRevision: 1, allowed: true }),
        idempotencyKey: "revoke-unknown-field",
      },
    );
    expect(revokeWithUnknownField.status).toBe(400);
    expect(parseErrorEnvelope(revokeWithUnknownField.text)).toMatchObject({
      code: "INVALID_REQUEST",
      field: "allowed",
    });

    const outsiderClient = clientFor(outsider.token);
    const outsiderBootstrap = await outsiderClient.bootstrapProject({
      name: "Other Tenant Project",
      idempotencyKey: "bootstrap-outsider-tenant",
    });
    const outsiderMemberships = await outsiderClient.listMemberships(
      outsiderBootstrap.projectId,
      { limit: 100 },
    );
    const outsiderMembership = outsiderMemberships.items.find(
      (item) => item.principalId === outsider.principal.id,
    );
    if (outsiderMembership === undefined) {
      throw new Error("The other-tenant owner membership is missing.");
    }
    // The derived ID exists in another tenant, but a client-supplied
    // membershipId is an unsupported field: it must be a 400 schema rejection,
    // never a 200 grant or a 409 MEMBERSHIP_CONFLICT existence oracle.
    const crossTenantIdProbe = await rawRequest(membershipBasePath(), {
      body: JSON.stringify({
        ...validGrant,
        membershipId: outsiderMembership.id,
      }),
      idempotencyKey: "probe-cross-tenant-membership-id",
    });
    expect(crossTenantIdProbe.status).toBe(400);
    expect(parseErrorEnvelope(crossTenantIdProbe.text)).toMatchObject({
      code: "INVALID_REQUEST",
      field: "membershipId",
    });
    expect(crossTenantIdProbe.text).not.toContain(outsiderMembership.id);
    expect(crossTenantIdProbe.text).not.toContain("MEMBERSHIP_CONFLICT");

    const crossTenant = await rawRequest(membershipBasePath(), {
      body: JSON.stringify({
        ...validGrant,
        principalId: outsider.principal.id,
      }),
      idempotencyKey: "grant-cross-tenant",
    });
    const missingPrincipal = await rawRequest(membershipBasePath(), {
      body: JSON.stringify({
        ...validGrant,
        principalId: "user-does-not-exist",
      }),
      idempotencyKey: "grant-missing-principal",
    });
    expect(crossTenant.status).toBe(403);
    expect(missingPrincipal.status).toBe(403);
    const crossError = parseErrorEnvelope(crossTenant.text);
    const missingError = parseErrorEnvelope(missingPrincipal.text);
    expect(crossError.code).toBe("AUTHORIZATION_DENIED");
    expect(crossError.message).toBe(missingError.message);
    expect(crossTenant.text).not.toContain(outsider.principal.id);
    expect(crossTenant.text).not.toContain("tenant-other");
    expect(crossTenant.text).not.toContain(outsider.principal.authSubject);

    expect(await currentRevision()).toBe(1);
  });

  it("keeps ordinary audit safe while human managers query and filter full actor details", async () => {
    await bootstrapOwner();
    const maintainer = await insertTestPrincipal("audit-maintainer");
    const viewer = await insertTestPrincipal("audit-viewer");
    const agent = await insertTestPrincipal("audit-agent", "agent");
    const service = await insertTestPrincipal("audit-service", "service");
    const target = await insertTestPrincipal("audit-target");

    let revision = (
      await grantMembership(maintainer.principal, "maintainer", {
        idempotencyKey: "grant-audit-maintainer",
        expectedRevision: 1,
      })
    ).newRevision;
    revision = (
      await grantMembership(viewer.principal, "viewer", {
        idempotencyKey: "grant-audit-viewer",
        expectedRevision: revision,
      })
    ).newRevision;
    revision = (
      await grantMembership(agent.principal, "agent", {
        idempotencyKey: "grant-audit-agent",
        expectedRevision: revision,
      })
    ).newRevision;
    revision = (
      await grantMembership(service.principal, "maintainer", {
        idempotencyKey: "grant-audit-service",
        expectedRevision: revision,
      })
    ).newRevision;

    const maintainerClient = clientFor(maintainer.token);
    const viewerClient = clientFor(viewer.token);
    const agentClient = clientFor(agent.token);
    const serviceClient = clientFor(service.token);
    const auditTargetGrant = await maintainerClient.grantMembership(
      projectId(),
      {
        expectedRevision: revision,
        idempotencyKey: "maintainer-audit-grant",
        principalId: target.principal.id,
        role: "viewer",
      },
    );
    const auditTargetMembershipId = auditTargetGrant.membership.id;

    const safe = await ownerClient.listAuditEvents(projectId(), {
      limit: 100,
    });
    expect(safe.items).toHaveLength(6);
    for (const event of safe.items) {
      expect(Object.keys(event.actor).sort()).toEqual([
        "actorId",
        "actorKind",
        "onBehalfOf",
      ]);
      expect(event).not.toHaveProperty("details");
      expect(event).not.toHaveProperty("authSubject");
      expect(event).not.toHaveProperty("clientId");
      expect(event).not.toHaveProperty("requestId");
      expect(event).not.toHaveProperty("correlationId");
    }
    const safeText = JSON.stringify(safe);
    for (const forbidden of [
      "authSubject",
      "clientId",
      "requestId",
      "correlationId",
      "details",
      "oidc|",
      "agent|",
      "service|",
      "client-owner-token",
      "client-audit-maintainer-token",
      auditTargetMembershipId,
    ]) {
      expect(safeText).not.toContain(forbidden);
    }
    const viewerSafe = await viewerClient.listAuditEvents(projectId(), {
      limit: 100,
    });
    expect(viewerSafe.items).toEqual(safe.items);

    const details = await ownerClient.listAuditEventDetails(projectId(), {
      limit: 100,
    });
    expect(details.items).toHaveLength(6);
    const maintainerEvent = details.items.find(
      (item) => item.actor.actorId === maintainer.principal.id,
    );
    if (maintainerEvent === undefined) {
      throw new Error("The maintainer audit event is missing.");
    }
    expect(maintainerEvent.action).toBe("membership.grant");
    expect(Object.keys(maintainerEvent.actor).sort()).toEqual([
      "actorDisplayName",
      "actorId",
      "actorKind",
      "authSubject",
      "clientId",
      "correlationId",
      "onBehalfOf",
      "onBehalfOfDisplayName",
      "requestId",
      "tenantId",
    ]);
    expect(maintainerEvent.actor).toMatchObject({
      actorId: maintainer.principal.id,
      actorKind: "user",
      tenantId: identity.project.tenantId,
      authSubject: "oidc|audit-maintainer",
      actorDisplayName: maintainer.principal.displayName,
      onBehalfOf: null,
      onBehalfOfDisplayName: null,
      clientId: "client-audit-maintainer-token",
    });
    expect(maintainerEvent.actor.requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
    );
    expect(maintainerEvent.actor.correlationId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
    );
    expect(maintainerEvent).not.toHaveProperty("details");
    const detailsText = JSON.stringify(details);
    expect(detailsText).not.toContain('"details"');
    expect(detailsText).not.toContain(auditTargetMembershipId);

    const byActor = await ownerClient.listAuditEventDetails(projectId(), {
      actorId: maintainer.principal.id,
      limit: 100,
    });
    expect(byActor.items.map((item) => item.eventId)).toEqual([
      maintainerEvent.eventId,
    ]);
    const byClient = await ownerClient.listAuditEventDetails(projectId(), {
      clientId: "client-audit-maintainer-token",
      limit: 100,
    });
    expect(byClient.items.map((item) => item.eventId)).toEqual([
      maintainerEvent.eventId,
    ]);
    const byRequest = await ownerClient.listAuditEventDetails(projectId(), {
      requestId: maintainerEvent.actor.requestId,
      limit: 100,
    });
    expect(byRequest.items.map((item) => item.eventId)).toEqual([
      maintainerEvent.eventId,
    ]);

    const detailRequestUrl = `${baseUrl}/v1/projects/${projectId()}/audit-events/details?actorId=${encodeURIComponent(maintainer.principal.id)}&limit=100`;
    const detailRequest = recorded.find(
      (request) =>
        request.method === "GET" && request.url === detailRequestUrl,
    );
    expect(detailRequest).toBeDefined();

    const rawDetails = await rawRequest(
      `/v1/projects/${projectId()}/audit-events/details?actorId=${encodeURIComponent(maintainer.principal.id)}&limit=100`,
    );
    expect(rawDetails.status).toBe(200);
    const rawDetailsBody = JSON.parse(rawDetails.text) as {
      readonly items: readonly ApiAuditEventDetailsRecord[];
      readonly nextCursor: string | null;
    };
    expect(rawDetailsBody.items).toHaveLength(1);
    const firstRawItem = rawDetailsBody.items[0];
    if (firstRawItem === undefined) {
      throw new Error("The raw audit details response is empty.");
    }
    expect(firstRawItem.actor).toMatchObject({
      actorId: maintainer.principal.id,
      authSubject: "oidc|audit-maintainer",
      onBehalfOf: null,
      clientId: "client-audit-maintainer-token",
    });
    expect(firstRawItem).not.toHaveProperty("details");
    expect(rawDetails.text).not.toContain(auditTargetMembershipId);

    const maintainerView = await maintainerClient.listAuditEventDetails(
      projectId(),
      { limit: 100 },
    );
    expect(maintainerView.items).toHaveLength(6);
    expect(
      maintainerView.items.some(
        (item) => item.actor.actorId === maintainer.principal.id,
      ),
    ).toBe(true);

    for (const deniedClient of [viewerClient, agentClient, serviceClient]) {
      await expectApiError(
        deniedClient.listAuditEventDetails(projectId(), { limit: 10 }),
        403,
        "AUTHORIZATION_DENIED",
      );
    }
  });

  it("lets at most one of two users commit the same revision and preserves conflict metadata", async () => {
    await bootstrapOwner();
    const alice = await insertTestPrincipal("alice");
    const bob = await insertTestPrincipal("bob");
    const targetA = await insertTestPrincipal("concurrent-a");
    const targetB = await insertTestPrincipal("concurrent-b");
    const staleTarget = await insertTestPrincipal("stale-target");
    const concurrentMembershipA = deriveExpectedMembershipId(
      projectId(),
      targetA.principal.id,
    );
    const concurrentMembershipB = deriveExpectedMembershipId(
      projectId(),
      targetB.principal.id,
    );

    let revision = (
      await grantMembership(alice.principal, "maintainer", {
        idempotencyKey: "grant-alice",
        expectedRevision: 1,
      })
    ).newRevision;
    revision = (
      await grantMembership(bob.principal, "maintainer", {
        idempotencyKey: "grant-bob",
        expectedRevision: revision,
      })
    ).newRevision;

    const aliceClient = clientFor(alice.token);
    const bobClient = clientFor(bob.token);
    const results = await Promise.allSettled([
      aliceClient.grantMembership(projectId(), {
        expectedRevision: revision,
        idempotencyKey: "concurrent-alice",
        principalId: targetA.principal.id,
        role: "viewer",
      }),
      bobClient.grantMembership(projectId(), {
        expectedRevision: revision,
        idempotencyKey: "concurrent-bob",
        principalId: targetB.principal.id,
        role: "viewer",
      }),
    ]);
    const fulfilled = results.filter(
      (result): result is PromiseFulfilledResult<ApiMembershipMutationResult> =>
        result.status === "fulfilled",
    );
    const rejected = results.filter(
      (result): result is PromiseRejectedResult =>
        result.status === "rejected",
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const winner = fulfilled[0];
    if (winner === undefined) {
      throw new Error("The concurrent write did not produce a winner.");
    }
    expect(winner.value.newRevision).toBe(revision + 1);
    expect([
      concurrentMembershipA,
      concurrentMembershipB,
    ]).toContain(winner.value.membership.id);

    const failure = rejected[0];
    if (failure === undefined) {
      throw new Error("The concurrent write did not produce a conflict.");
    }
    const conflict: unknown = failure.reason;
    expect(conflict).toBeInstanceOf(PmApiError);
    const conflictError = conflict as PmApiError;
    expect(conflictError.status).toBe(409);
    expect(conflictError.code).toBe("REVISION_CONFLICT");
    expect(conflictError.field).toBe("expectedRevision");
    expect(conflictError.expectedRevision).toBe(revision);
    expect(conflictError.actualRevision).toBe(revision + 1);
    expect(conflictError.retryable).toBe(false);

    const listed = await ownerClient.listMemberships(projectId(), {
      limit: 100,
    });
    expect(listed.items).toHaveLength(4);
    const concurrentIds = listed.items
      .map((item) => item.id)
      .filter(
        (id) =>
          id === concurrentMembershipA || id === concurrentMembershipB,
      );
    expect(concurrentIds).toEqual([winner.value.membership.id]);

    const stale = await rawRequest(membershipBasePath(), {
      body: JSON.stringify({
        expectedRevision: revision,
        principalId: staleTarget.principal.id,
        role: "viewer",
      }),
      idempotencyKey: "stale-after-concurrency",
    });
    expect(stale.status).toBe(409);
    expect(parseErrorEnvelope(stale.text)).toMatchObject({
      code: "REVISION_CONFLICT",
      field: "expectedRevision",
      expectedRevision: revision,
      actualRevision: revision + 1,
    });
    expect((await ownerClient.getProject(projectId())).revision).toBe(
      revision + 1,
    );
  });
});