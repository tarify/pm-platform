import { createProject, createPrincipal } from "@pm-platform/core";
import type { Project, Principal } from "@pm-platform/core";
import { DomainError as CoreDomainError } from "@pm-platform/core";
import { StorageError } from "@pm-platform/storage";
import type {
  AuditEventList,
  AuditEventRecord,
  BootstrapProjectInput,
  BootstrapResult,
  BriefEntryList,
  BriefEntryRecord,
  EntityHistoryList,
  EntityHistoryRecord,
  EntityList,
  EntityRecord,
  GetEntityInput,
  GetProjectInput,
  JsonObject,
  ListAuditEventsInput,
  ListBriefEntriesInput,
  ListEntitiesInput,
  ListEntityHistoryInput,
  ProjectSnapshot,
  ReplayBootstrapInput,
  ReplayWriteInput,
  ResolveAuthenticatedPrincipalInput,
  WriteRequest,
  WriteResult,
} from "@pm-platform/storage";
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import type { PmStorage } from "./application.js";
import {
  deriveBootstrapProjectId,
  deriveStorageIdempotencyKey,
} from "./application.js";
import { HttpApiError } from "./errors.js";
import { createPmHttpServer } from "./http.js";
import type { HttpAuthenticator } from "./http.js";

const CREATED = "2026-12-02T00:00:00.000Z";
const NOW = new Date("2026-12-02T01:02:03.004Z");

function owner(): Principal {
  return createPrincipal({
    id: "user-owner",
    kind: "user",
    tenantId: "tenant-a",
    displayName: "Owner",
    authSubject: "oidc|owner",
    createdAt: CREATED,
  });
}

function viewer(): Principal {
  return createPrincipal({
    id: "user-viewer",
    kind: "user",
    tenantId: "tenant-a",
    displayName: "Viewer",
    authSubject: "oidc|viewer",
    createdAt: CREATED,
  });
}

function baseProject(): Project {
  return createProject({
    id: "project-1",
    tenantId: "tenant-a",
    name: "Project One",
    objective: null,
    createdAt: CREATED,
  });
}

function entityKey(entityType: string, entityId: string): string {
  return `${entityType}\u0000${entityId}`;
}

function json(value: unknown): JsonObject {
  return value as JsonObject;
}

function itemData(
  id: string,
  status: "todo" | "in_progress" | "done" | "cancelled" = "todo",
  dependencies: readonly string[] = [],
  originBriefId: string | null = null,
): JsonObject {
  return json({
    id,
    kind: "task",
    status,
    priority: "medium",
    title: `Item ${id}`,
    objective: null,
    parentId: null,
    dependencies: [...dependencies],
    originBriefId,
    milestoneId: null,
    branch: null,
    acceptance: [],
    blocked: false,
    blockReason: null,
    completion: null,
    createdAt: CREATED,
    updatedAt: CREATED,
  });
}

function storedWriteResult(
  overrides: Partial<WriteResult> = {},
): WriteResult {
  return {
    kind: "write",
    projectId: "project-1",
    previousRevision: 1,
    newRevision: 2,
    auditEventId: "stored-audit",
    auditSequence: 4,
    outboxIds: [],
    changes: [
      { entityType: "brief", entityId: "brief-1", operation: "insert" },
    ],
    idempotentReplay: true,
    ...overrides,
  };
}

class FakeStorage implements PmStorage {
  readonly calls: string[] = [];
  project: ProjectSnapshot = { project: baseProject(), revision: 1 };
  readonly entities = new Map<string, EntityRecord>();
  replayWriteResult: WriteResult | null = null;
  replayBootstrapResult: BootstrapResult | null = null;
  replayWriteQueue: (WriteResult | null)[] = [];
  replayWriteErrorQueue: (Error | null)[] = [];
  replayError: Error | null = null;
  writeError: Error | null = null;
  getProjectError: Error | null = null;
  getEntityError: Error | null = null;
  bootstrapError: Error | null = null;
  resolvedPrincipal: Principal | null = null;
  lastResolve: ResolveAuthenticatedPrincipalInput | undefined;
  lastReplayWrite: ReplayWriteInput | undefined;
  lastReplayBootstrap: ReplayBootstrapInput | undefined;
  listOverride:
    | ((input: ListEntitiesInput) => EntityList)
    | null = null;
  lastWrite: WriteRequest | undefined;
  lastBootstrap: BootstrapProjectInput | undefined;
  lastList: ListEntitiesInput | undefined;
  lastAuditList: ListAuditEventsInput | undefined;
  auditItems: readonly AuditEventRecord[] = [];
  lastHistory: ListEntityHistoryInput | undefined;
  historyItems: readonly EntityHistoryRecord[] = [];
  lastEntryList: ListBriefEntriesInput | undefined;
  entryItems: readonly BriefEntryRecord[] = [];

  getProject(input: GetProjectInput): Promise<ProjectSnapshot> {
    void input;
    this.calls.push("getProject");
    if (this.getProjectError !== null) {
      throw this.getProjectError;
    }
    return Promise.resolve(this.project);
  }

  getEntity(input: GetEntityInput): Promise<EntityRecord> {
    this.calls.push("getEntity");
    if (this.getEntityError !== null) {
      throw this.getEntityError;
    }
    const record = this.entities.get(
      entityKey(input.entityType, input.entityId),
    );
    if (record === undefined) {
      throw new StorageError(
        "ENTITY_NOT_FOUND",
        `Entity ${input.entityType}/${input.entityId} does not exist.`,
      );
    }
    return Promise.resolve(record);
  }

  listEntities(input: ListEntitiesInput): Promise<EntityList> {
    this.calls.push("listEntities");
    this.lastList = input;
    if (this.listOverride !== null) {
      return Promise.resolve(this.listOverride(input));
    }
    const limit = input.limit ?? 50;
    const all = [...this.entities.values()]
      .filter(
        (record) =>
          input.entityType === undefined ||
          record.entityType === input.entityType,
      )
      .sort((left, right) =>
        left.entityId < right.entityId ? -1 : 1,
      );
    let start = 0;
    if (input.cursor !== undefined) {
      const index = all.findIndex(
        (record) => record.entityId === input.cursor,
      );
      start = index === -1 ? 0 : index + 1;
    }
    const page = all.slice(start, start + limit);
    const last = page[page.length - 1];
    const nextCursor =
      start + limit < all.length && last !== undefined ? last.entityId : null;
    return Promise.resolve({ items: page, nextCursor });
  }

  listAuditEvents(input: ListAuditEventsInput): Promise<AuditEventList> {
    this.calls.push("listAuditEvents");
    this.lastAuditList = input;
    return Promise.resolve({ items: this.auditItems, nextCursor: null });
  }

  listEntityHistory(
    input: ListEntityHistoryInput,
  ): Promise<EntityHistoryList> {
    this.calls.push("listEntityHistory");
    this.lastHistory = input;
    return Promise.resolve({ items: this.historyItems, nextCursor: null });
  }

  listBriefEntries(input: ListBriefEntriesInput): Promise<BriefEntryList> {
    this.calls.push("listBriefEntries");
    this.lastEntryList = input;
    return Promise.resolve({ items: this.entryItems, nextCursor: null });
  }

  replayWrite(input: ReplayWriteInput): Promise<WriteResult | null> {
    this.calls.push("replayWrite");
    this.lastReplayWrite = input;
    const queuedError =
      this.replayWriteErrorQueue.length > 0
        ? this.replayWriteErrorQueue.shift()
        : this.replayError;
    if (queuedError !== null && queuedError !== undefined) {
      throw queuedError;
    }
    if (this.replayWriteQueue.length > 0) {
      return Promise.resolve(this.replayWriteQueue.shift() ?? null);
    }
    return Promise.resolve(this.replayWriteResult);
  }

  replayBootstrap(
    input: ReplayBootstrapInput,
  ): Promise<BootstrapResult | null> {
    this.calls.push("replayBootstrap");
    this.lastReplayBootstrap = input;
    if (this.replayError !== null) {
      throw this.replayError;
    }
    return Promise.resolve(this.replayBootstrapResult);
  }

  resolveAuthenticatedPrincipal(
    input: ResolveAuthenticatedPrincipalInput,
  ): Promise<Principal | null> {
    this.calls.push("resolveAuthenticatedPrincipal");
    this.lastResolve = input;
    return Promise.resolve(this.resolvedPrincipal);
  }

  bootstrapProject(
    input: BootstrapProjectInput,
  ): Promise<BootstrapResult> {
    this.calls.push("bootstrapProject");
    if (this.bootstrapError !== null) {
      throw this.bootstrapError;
    }
    this.lastBootstrap = input;
    this.project = { project: input.project, revision: 1 };
    return Promise.resolve({
      kind: "bootstrap",
      projectId: input.project.id,
      principalId: input.principal.id,
      membershipId: input.membership.id,
      revision: 1,
      auditEventId: input.eventId,
      auditSequence: 1,
      outboxIds: [],
      idempotentReplay: false,
    });
  }

  write(input: WriteRequest): Promise<WriteResult> {
    this.calls.push("write");
    if (this.writeError !== null) {
      throw this.writeError;
    }
    this.lastWrite = input;
    const expectedRevision = input.expectedRevision ?? this.project.revision;
    const newRevision = expectedRevision + 1;
    const changed = [];
    for (const change of input.changes ?? []) {
      const key = entityKey(change.entityType, change.entityId);
      const existing = this.entities.get(key);
      if (change.op === "insert") {
        if (existing !== undefined) {
          throw new StorageError("ENTITY_EXISTS", "Entity already exists.");
        }
        this.entities.set(key, {
          projectId: input.projectId,
          entityType: change.entityType,
          entityId: change.entityId,
          data: change.data,
          createdAt: change.createdAt,
          updatedAt: change.updatedAt,
          version: 1,
        });
      } else if (change.op === "replace") {
        if (existing === undefined) {
          throw new StorageError("ENTITY_NOT_FOUND", "Entity does not exist.");
        }
        this.entities.set(key, {
          ...existing,
          data: change.data,
          updatedAt: change.updatedAt,
          version: existing.version + 1,
        });
      } else {
        if (existing === undefined) {
          throw new StorageError("ENTITY_NOT_FOUND", "Entity does not exist.");
        }
        this.entities.delete(key);
      }
      changed.push({
        entityType: change.entityType,
        entityId: change.entityId,
        operation: change.op,
      });
    }
    let project = this.project.project;
    if (input.projectUpdate !== undefined) {
      project = {
        ...project,
        name: input.projectUpdate.name ?? project.name,
        objective:
          input.projectUpdate.objective === undefined
            ? project.objective
            : input.projectUpdate.objective,
        updatedAt: input.projectUpdate.updatedAt,
      };
    }
    this.project = { project, revision: newRevision };
    return Promise.resolve({
      kind: "write",
      projectId: input.projectId,
      previousRevision: expectedRevision,
      newRevision,
      auditEventId: input.eventId,
      auditSequence: 1,
      outboxIds: [],
      changes: changed,
      idempotentReplay: false,
    });
  }
}

const authenticator: HttpAuthenticator = {
  authenticate(request) {
    const header = request.headers["authorization"];
    if (header === "Bearer owner-token") {
      return { actor: owner(), clientId: "client-owner" };
    }
    if (header === "Bearer viewer-token") {
      return { actor: viewer(), clientId: "client-viewer" };
    }
    if (header === "Bearer throwing-token") {
      throw new Error(
        "Authorization: Bearer secret-token password=hunter2 postgres://db",
      );
    }
    if (header === "Bearer unauthorized-token") {
      throw new HttpApiError(
        401,
        "UNAUTHENTICATED",
        "Credential rejected: Bearer unauthorized-token.",
      );
    }
    return null;
  },
};

interface RunningServer {
  readonly baseUrl: string;
  readonly server: Server;
}

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        }),
    ),
  );
});

let idCounter = 0;

async function startServer(
  storage: FakeStorage,
  options: {
    readonly clock?: () => Date;
    readonly idGenerator?: () => string;
  } = {},
): Promise<RunningServer> {
  const server = createPmHttpServer({
    storage,
    authenticator,
    clock: options.clock ?? (() => NOW),
    idGenerator:
      options.idGenerator ??
      (() => {
        idCounter += 1;
        return `server-id-${String(idCounter)}`;
      }),
  });
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("The test server did not bind a TCP port.");
  }
  return { baseUrl: `http://127.0.0.1:${String(address.port)}`, server };
}

interface ApiResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly body: unknown;
  readonly text: string;
}

async function request(
  baseUrl: string,
  path: string,
  options: {
    readonly method?: string;
    readonly token?: string | null;
    readonly body?: string | Uint8Array;
    readonly contentType?: string | null;
    readonly idempotencyKey?: string | null;
    readonly headers?: Readonly<Record<string, string>>;
  } = {},
): Promise<ApiResponse> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token !== null) {
    headers["authorization"] = `Bearer ${options.token ?? "owner-token"}`;
  }
  if (options.body !== undefined) {
    const contentType =
      options.contentType === null
        ? undefined
        : (options.contentType ?? "application/json");
    if (contentType !== undefined) {
      headers["content-type"] = contentType;
    }
    if (options.idempotencyKey !== null) {
      headers["idempotency-key"] = options.idempotencyKey ?? "key-default";
    }
  }
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? (options.body === undefined ? "GET" : "POST"),
    headers,
    ...(options.body === undefined ? {} : { body: options.body }),
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return {
    status: response.status,
    headers: response.headers,
    body,
    text,
  };
}

function errorBody(response: ApiResponse): {
  code: string;
  message: string;
  field?: string;
  requestId: string;
  retryable: boolean;
  expectedRevision?: number;
  actualRevision?: number;
  conflicts?: readonly {
    entityType: string;
    entityId: string;
    expectedVersion: number;
    actualVersion: number | null;
  }[];
} {
  const body = response.body as {
    error: {
      code: string;
      message: string;
      field?: string;
      requestId: string;
      retryable: boolean;
      expectedRevision?: number;
      actualRevision?: number;
    };
  };
  return body.error;
}

describe("HTTP authentication and routing", () => {
  it("returns a generic 401 for missing credentials and explicit HttpApiError(401)", async () => {
    const fake = new FakeStorage();
    const { baseUrl } = await startServer(fake);
    const unauthenticatedResponse = await request(
      baseUrl,
      "/v1/projects/project-1",
      { token: null },
    );
    expect(unauthenticatedResponse.status).toBe(401);
    expect(errorBody(unauthenticatedResponse).code).toBe("UNAUTHENTICATED");
    expect(unauthenticatedResponse.headers.get("x-request-id")).toBeTruthy();
    expect(
      unauthenticatedResponse.headers.get("x-pm-api-version"),
    ).toBe("1");
    expect(unauthenticatedResponse.text).not.toContain("stack");
    expect(fake.calls).toEqual([]);

    const explicit = await request(baseUrl, "/v1/projects/project-1", {
      token: "unauthorized-token",
    });
    expect(explicit.status).toBe(401);
    expect(errorBody(explicit).code).toBe("UNAUTHENTICATED");
    expect(errorBody(explicit).message).toBe("Authentication is required.");
    expect(explicit.text).not.toContain("unauthorized-token");
  });

  it("maps an authenticator internal failure to a sanitized 500", async () => {
    const { baseUrl } = await startServer(new FakeStorage());
    const response = await request(baseUrl, "/v1/projects/project-1", {
      token: "throwing-token",
    });
    expect(response.status).toBe(500);
    expect(errorBody(response).code).toBe("INTERNAL_ERROR");
    expect(errorBody(response).retryable).toBe(false);
    expect(response.text).not.toContain("secret-token");
    expect(response.text).not.toContain("hunter2");
    expect(response.text).not.toContain("postgres://");
    expect(response.text).not.toContain("Authorization");
    expect(response.text).not.toContain("at ");
  });

  it("returns 404 for unknown paths and owner-only/unsupported surfaces", async () => {
    const { baseUrl } = await startServer(new FakeStorage());
    for (const path of [
      "/v1/projects/project-1/policy",
      "/v1/projects/project-1/briefs/brief-1/expectations/confirm",
      "/v1/projects/project-1/outbox",
      "/v2/projects",
    ]) {
      const response = await request(baseUrl, path);
      expect(response.status).toBe(404);
      expect(errorBody(response).code).toBe("NOT_FOUND");
    }
  });

  it("returns 405 with Allow for known paths with unsupported methods", async () => {
    const { baseUrl } = await startServer(new FakeStorage());
    const response = await request(baseUrl, "/v1/projects/project-1", {
      method: "DELETE",
    });
    expect(response.status).toBe(405);
    expect(errorBody(response).code).toBe("METHOD_NOT_ALLOWED");
    expect(response.headers.get("allow")).toContain("GET");
    expect(response.headers.get("allow")).toContain("PATCH");
  });

  it("reads a project with ETag and rejects unsupported query parameters", async () => {
    const fake = new FakeStorage();
    fake.project = { project: baseProject(), revision: 7 };
    const { baseUrl } = await startServer(fake);
    const response = await request(baseUrl, "/v1/projects/project-1");
    expect(response.status).toBe(200);
    expect(response.headers.get("etag")).toBe('"rev-7"');
    const body = response.body as { project: Project; revision: number };
    expect(body.revision).toBe(7);
    expect(body.project.id).toBe("project-1");

    const withQuery = await request(
      baseUrl,
      "/v1/projects/project-1?revision=7",
    );
    expect(withQuery.status).toBe(400);
    expect(errorBody(withQuery).code).toBe("INVALID_REQUEST");
  });
});

describe("write pipeline, replay and revision checks", () => {
  it("captures a brief using server-generated audit/time/event IDs", async () => {
    const fake = new FakeStorage();
    const { baseUrl } = await startServer(fake);
    const response = await request(baseUrl, "/v1/projects/project-1/briefs", {
      body: JSON.stringify({
        expectedRevision: 1,
        id: "brief-1",
        title: "Brief",
        statement: "Verbatim statement",
      }),
      idempotencyKey: "brief-key-1",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("etag")).toBe('"rev-2"');
    const result = response.body as WriteResult;
    expect(result.kind).toBe("write");
    expect(result.newRevision).toBe(2);
    expect(result.idempotentReplay).toBe(false);

    const write = fake.lastWrite;
    expect(write).toBeDefined();
    expect(write?.commandType).toBe("brief.capture");
    expect(write?.action).toBe("brief.write");
    expect(write?.idempotencyKey).toBe(
      deriveStorageIdempotencyKey("user-owner", "brief-key-1"),
    );
    expect(write?.idempotencyKey).toMatch(/^http_[0-9a-f]{64}$/u);
    expect(write?.idempotencyKey).not.toBe("brief-key-1");
    expect(write?.commandInput).toEqual({
      id: "brief-1",
      title: "Brief",
      statement: "Verbatim statement",
    });
    expect(write?.occurredAt).toBe(NOW.toISOString());
    expect(write?.eventId).toMatch(/^server-id-/u);
    expect(write?.audit.requestId).toBe(
      response.headers.get("x-request-id") ?? "",
    );
    expect(write?.audit.correlationId).toBeTruthy();
    expect(write?.audit.onBehalfOf).toBeNull();
    expect(write?.audit.actorId).toBe("user-owner");
    const stored = fake.entities.get(entityKey("brief", "brief-1"));
    expect(stored?.data).toMatchObject({
      status: "captured",
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
    });
  });

  it("returns a stored replay without re-reading the project or writing", async () => {
    const fake = new FakeStorage();
    fake.replayWriteResult = {
      kind: "write",
      projectId: "project-1",
      previousRevision: 1,
      newRevision: 2,
      auditEventId: "stored-audit",
      auditSequence: 4,
      outboxIds: [],
      changes: [
        { entityType: "brief", entityId: "brief-1", operation: "insert" },
      ],
      idempotentReplay: true,
    };
    fake.project = { project: baseProject(), revision: 9 };
    const { baseUrl } = await startServer(fake);
    const response = await request(baseUrl, "/v1/projects/project-1/briefs", {
      body: JSON.stringify({
        expectedRevision: 1,
        id: "brief-1",
        title: "Brief",
        statement: "Statement",
      }),
      idempotencyKey: "brief-key-1",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("etag")).toBeNull();
    expect((response.body as WriteResult).idempotentReplay).toBe(true);
    expect(fake.calls).toEqual(["replayWrite"]);
    expect(fake.lastWrite).toBeUndefined();
  });

  it("rejects a stale expectedRevision with the original 409 metadata", async () => {
    const fake = new FakeStorage();
    fake.project = { project: baseProject(), revision: 5 };
    const { baseUrl } = await startServer(fake);
    const response = await request(baseUrl, "/v1/projects/project-1/briefs", {
      body: JSON.stringify({
        expectedRevision: 4,
        id: "brief-1",
        title: "Brief",
        statement: "Statement",
      }),
      idempotencyKey: "brief-key-1",
    });
    expect(response.status).toBe(409);
    const error = errorBody(response);
    expect(error.code).toBe("REVISION_CONFLICT");
    expect(error.expectedRevision).toBe(4);
    expect(error.actualRevision).toBe(5);
    expect(error.field).toBe("expectedRevision");
    expect(fake.lastWrite).toBeUndefined();
    expect(fake.calls).toEqual(["replayWrite", "getProject", "replayWrite"]);
  });

  it("fixes the REVISION_CONFLICT field to expectedRevision even for Storage-originated conflicts", async () => {
    const fake = new FakeStorage();
    fake.writeError = new StorageError(
      "REVISION_CONFLICT",
      "The conditional update lost the race.",
    );
    const { baseUrl } = await startServer(fake);
    const response = await request(baseUrl, "/v1/projects/project-1/items", {
      body: JSON.stringify({
        expectedRevision: 1,
        id: "item-race",
        title: "Race",
      }),
      idempotencyKey: "item-race-key",
    });
    expect(response.status).toBe(409);
    expect(errorBody(response).code).toBe("REVISION_CONFLICT");
    expect(errorBody(response).field).toBe("expectedRevision");
  });

  it("returns the original error for a different key instead of masking it as a replay", async () => {
    const fake = new FakeStorage();
    fake.writeError = new CoreDomainError(
      "INVALID_ITEM_TRANSITION",
      "Item status cannot transition from todo to done.",
      "status",
    );
    const { baseUrl } = await startServer(fake);
    const response = await request(baseUrl, "/v1/projects/project-1/items", {
      body: JSON.stringify({
        expectedRevision: 1,
        id: "item-1",
        title: "Item",
      }),
      idempotencyKey: "different-key",
    });
    expect(response.status).toBe(409);
    expect(errorBody(response).code).toBe("INVALID_ITEM_TRANSITION");
    expect(fake.calls).toEqual([
      "replayWrite",
      "getProject",
      "write",
      "replayWrite",
    ]);
  });

  it("returns a concurrent same-key commit when it lands between replay and getProject", async () => {
    const fake = new FakeStorage();
    const stored = storedWriteResult();
    fake.replayWriteQueue = [null, stored];
    fake.getProjectError = new StorageError(
      "REVISION_CONFLICT",
      "Another write committed first.",
    );
    const { baseUrl } = await startServer(fake);
    const response = await request(baseUrl, "/v1/projects/project-1/briefs", {
      body: JSON.stringify({
        expectedRevision: 1,
        id: "brief-1",
        title: "Brief",
        statement: "Statement",
      }),
      idempotencyKey: "brief-key-window-1",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("etag")).toBeNull();
    expect((response.body as WriteResult).idempotentReplay).toBe(true);
    expect(fake.calls).toEqual(["replayWrite", "getProject", "replayWrite"]);
    expect(fake.lastReplayWrite?.idempotencyKey).toBe(
      deriveStorageIdempotencyKey("user-owner", "brief-key-window-1"),
    );
  });

  it("returns a concurrent same-key commit when it lands between getProject and prepare", async () => {
    const fake = new FakeStorage();
    fake.replayWriteQueue = [null, storedWriteResult()];
    fake.getEntityError = new StorageError(
      "ENTITY_NOT_FOUND",
      "The entity was replaced concurrently.",
    );
    const { baseUrl } = await startServer(fake);
    const response = await request(
      baseUrl,
      "/v1/projects/project-1/briefs/brief-1",
      {
        method: "PATCH",
        body: JSON.stringify({ expectedRevision: 1, title: "Renamed" }),
        idempotencyKey: "brief-key-window-2",
      },
    );
    expect(response.status).toBe(200);
    expect((response.body as WriteResult).idempotentReplay).toBe(true);
    expect(fake.calls).toEqual([
      "replayWrite",
      "getProject",
      "getEntity",
      "replayWrite",
    ]);
    expect(fake.lastWrite).toBeUndefined();
  });

  it("returns a concurrent same-key commit when it lands between prepare and write", async () => {
    const fake = new FakeStorage();
    fake.replayWriteQueue = [null, storedWriteResult()];
    fake.writeError = new StorageError(
      "REVISION_CONFLICT",
      "Another writer committed first.",
    );
    const { baseUrl } = await startServer(fake);
    const response = await request(baseUrl, "/v1/projects/project-1/items", {
      body: JSON.stringify({
        expectedRevision: 1,
        id: "item-window-3",
        title: "Item",
      }),
      idempotencyKey: "item-key-window-3",
    });
    expect(response.status).toBe(200);
    expect((response.body as WriteResult).idempotentReplay).toBe(true);
    expect(fake.calls).toEqual([
      "replayWrite",
      "getProject",
      "write",
      "replayWrite",
    ]);
  });

  it("lets an authorization/conflict error from the compensation lookup win", async () => {
    const fake = new FakeStorage();
    fake.replayWriteQueue = [null];
    fake.replayWriteErrorQueue = [
      null,
      new CoreDomainError(
        "AUTHORIZATION_DENIED",
        "Project action is not authorized for the supplied actor context.",
      ),
    ];
    fake.writeError = new Error("original write failure");
    const { baseUrl } = await startServer(fake);
    const response = await request(baseUrl, "/v1/projects/project-1/items", {
      body: JSON.stringify({
        expectedRevision: 1,
        id: "item-priority",
        title: "Item",
      }),
      idempotencyKey: "item-key-priority",
    });
    expect(response.status).toBe(403);
    expect(errorBody(response).code).toBe("AUTHORIZATION_DENIED");
  });

  it("creates with the client's expectedRevision, never the latest revision", async () => {
    const fake = new FakeStorage();
    fake.project = { project: baseProject(), revision: 2 };
    const { baseUrl } = await startServer(fake);
    const response = await request(baseUrl, "/v1/projects/project-1/items", {
      body: JSON.stringify({
        expectedRevision: 2,
        id: "item-1",
        title: "Item",
      }),
      idempotencyKey: "item-key-1",
    });
    expect(response.status).toBe(200);
    expect(fake.lastWrite?.expectedRevision).toBe(2);
    expect(fake.lastWrite?.commandType).toBe("item.create");
  });

  it("updates a project through projectUpdate with a server timestamp", async () => {
    const fake = new FakeStorage();
    const { baseUrl } = await startServer(fake);
    const response = await request(baseUrl, "/v1/projects/project-1", {
      method: "PATCH",
      body: JSON.stringify({ expectedRevision: 1, name: "Renamed" }),
      idempotencyKey: "project-key-1",
    });
    expect(response.status).toBe(200);
    expect(fake.lastWrite?.commandType).toBe("project.update");
    expect(fake.lastWrite?.projectUpdate).toMatchObject({
      id: "project-1",
      tenantId: "tenant-a",
      name: "Renamed",
      updatedAt: NOW.toISOString(),
    });
    expect(fake.project.project.name).toBe("Renamed");
  });

  it("bootstraps with a derived project id, the authenticated principal and a server-generated membership id", async () => {
    const fake = new FakeStorage();
    const { baseUrl } = await startServer(fake, {
      clock: () => NOW,
      idGenerator: ((counter: number) => () => {
        counter += 1;
        return `generated-${String(counter)}`;
      })(0),
    });
    const projectId = deriveBootstrapProjectId(
      "tenant-a",
      "user-owner",
      "bootstrap-key-1",
    );
    const response = await request(baseUrl, "/v1/projects", {
      body: JSON.stringify({
        name: "New Project",
        objective: "Deliver",
      }),
      idempotencyKey: "bootstrap-key-1",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("etag")).toBe('"rev-1"');
    const result = response.body as BootstrapResult;
    expect(result.kind).toBe("bootstrap");
    expect(result.projectId).toBe(projectId);
    expect(projectId).toMatch(/^prj_[0-9a-f]{32}$/u);
    expect(result.revision).toBe(1);
    const bootstrap = fake.lastBootstrap;
    expect(bootstrap).toBeDefined();
    expect(bootstrap?.project.id).toBe(projectId);
    expect(bootstrap?.principal.id).toBe("user-owner");
    expect(bootstrap?.idempotencyKey).toBe(
      deriveStorageIdempotencyKey("user-owner", "bootstrap-key-1"),
    );
    expect(bootstrap?.idempotencyKey).toMatch(/^http_[0-9a-f]{64}$/u);
    expect(bootstrap?.membership).toMatchObject({
      role: "owner",
      status: "active",
      tenantId: "tenant-a",
      projectId,
      principalId: "user-owner",
    });
    expect(bootstrap?.membership.id).toBe("generated-1");
    expect(bootstrap?.eventId).toBe("generated-2");
    expect(bootstrap?.commandInput).toEqual({
      name: "New Project",
      objective: "Deliver",
    });
    expect(bootstrap?.occurredAt).toBe(NOW.toISOString());
    expect(fake.calls).toEqual([
      "replayBootstrap",
      "resolveAuthenticatedPrincipal",
      "bootstrapProject",
    ]);
  });

  it("uses the persisted Principal snapshot for an existing bootstrap principal", async () => {
    const fake = new FakeStorage();
    const persisted = createPrincipal({
      id: "user-owner",
      kind: "user",
      tenantId: "tenant-a",
      displayName: "Persisted Owner",
      authSubject: "oidc|owner",
      createdAt: "2026-11-01T00:00:00.000Z",
    });
    fake.resolvedPrincipal = persisted;
    const { baseUrl } = await startServer(fake);
    const response = await request(baseUrl, "/v1/projects", {
      body: JSON.stringify({ name: "Existing Principal Project" }),
      idempotencyKey: "bootstrap-existing",
    });
    expect(response.status).toBe(200);
    expect(fake.lastBootstrap?.principal).toEqual(persisted);
    expect(fake.lastResolve?.audit.actorId).toBe("user-owner");
  });

  it("rejects a client-supplied project id", async () => {
    const { baseUrl } = await startServer(new FakeStorage());
    const response = await request(baseUrl, "/v1/projects", {
      body: JSON.stringify({ id: "client-id", name: "Project" }),
      idempotencyKey: "bootstrap-client-id",
    });
    expect(response.status).toBe(400);
    expect(errorBody(response).code).toBe("INVALID_REQUEST");
    expect(errorBody(response).field).toBe("id");
  });

  it("returns a stored bootstrap replay without bootstrapping again or an ETag", async () => {
    const fake = new FakeStorage();
    fake.replayBootstrapResult = {
      kind: "bootstrap",
      projectId: "prj_existing",
      principalId: "user-owner",
      membershipId: "membership-1",
      revision: 1,
      auditEventId: "audit-bootstrap",
      auditSequence: 1,
      outboxIds: [],
      idempotentReplay: true,
    };
    const { baseUrl } = await startServer(fake);
    const response = await request(baseUrl, "/v1/projects", {
      body: JSON.stringify({ name: "New Project" }),
      idempotencyKey: "bootstrap-key-1",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("etag")).toBeNull();
    expect((response.body as BootstrapResult).idempotentReplay).toBe(true);
    expect(fake.lastBootstrap).toBeUndefined();
    expect(fake.calls).toEqual(["replayBootstrap"]);
    expect(fake.lastReplayBootstrap?.idempotencyKey).toBe(
      deriveStorageIdempotencyKey("user-owner", "bootstrap-key-1"),
    );
  });
});

describe("request shape, limits and sensitive error handling", () => {
  it("requires Idempotency-Key and a JSON content type on writes", async () => {
    const { baseUrl } = await startServer(new FakeStorage());
    const missingKey = await request(
      baseUrl,
      "/v1/projects/project-1/briefs",
      {
        body: JSON.stringify({
          expectedRevision: 1,
          id: "b",
          title: "T",
          statement: "S",
        }),
        idempotencyKey: null,
      },
    );
    expect(missingKey.status).toBe(400);
    expect(errorBody(missingKey).field).toBe("Idempotency-Key");

    const wrongMediaType = await request(
      baseUrl,
      "/v1/projects/project-1/briefs",
      {
        body: JSON.stringify({
          expectedRevision: 1,
          id: "b",
          title: "T",
          statement: "S",
        }),
        idempotencyKey: "key",
        contentType: "text/plain",
      },
    );
    expect(wrongMediaType.status).toBe(415);
    expect(errorBody(wrongMediaType).code).toBe("UNSUPPORTED_MEDIA_TYPE");
  });

  it("rejects invalid JSON, duplicate/dangerous keys and unknown fields", async () => {
    const { baseUrl } = await startServer(new FakeStorage());
    const invalid = await request(baseUrl, "/v1/projects/project-1/briefs", {
      body: "{",
      idempotencyKey: "key-1",
    });
    expect(invalid.status).toBe(400);
    expect(errorBody(invalid).code).toBe("INVALID_JSON");

    const duplicate = await request(
      baseUrl,
      "/v1/projects/project-1/briefs",
      {
        body:
          '{"expectedRevision":1,"expectedRevision":2,"id":"b","title":"T","statement":"S"}',
        idempotencyKey: "key-2",
      },
    );
    expect(duplicate.status).toBe(400);
    expect(errorBody(duplicate).code).toBe("INVALID_JSON");

    const dangerous = await request(
      baseUrl,
      "/v1/projects/project-1/briefs",
      {
        body:
          '{"expectedRevision":1,"id":"b","title":"T","statement":"S","__proto__":{"polluted":true}}',
        idempotencyKey: "key-3",
      },
    );
    expect(dangerous.status).toBe(400);
    expect(errorBody(dangerous).code).toBe("INVALID_JSON");

    const forged = await request(baseUrl, "/v1/projects/project-1/briefs", {
      body: JSON.stringify({
        expectedRevision: 1,
        id: "b",
        title: "T",
        statement: "S",
        actor: { id: "forged" },
        role: "owner",
        tenantId: "tenant-b",
        allowed: true,
        onBehalfOf: { id: "x", kind: "user", tenantId: "tenant-b" },
        requestHash: "deadbeef",
      }),
      idempotencyKey: "key-4",
    });
    expect(forged.status).toBe(400);
    expect(errorBody(forged).code).toBe("INVALID_REQUEST");
    expect(forged.text).not.toContain("tenant-b");
  });

  it("rejects bodies over 256 KiB with 413", async () => {
    const { baseUrl } = await startServer(new FakeStorage());
    const response = await request(baseUrl, "/v1/projects/project-1/briefs", {
      body: JSON.stringify({
        expectedRevision: 1,
        id: "b",
        title: "T",
        statement: "x".repeat(300 * 1024),
      }),
      idempotencyKey: "key-large",
    });
    expect(response.status).toBe(413);
    expect(errorBody(response).code).toBe("PAYLOAD_TOO_LARGE");
  });

  it("maps authorization denial to 403 and missing entities to 404", async () => {
    const denied = new FakeStorage();
    denied.replayError = new CoreDomainError(
      "AUTHORIZATION_DENIED",
      "Project action is not authorized for the supplied actor context.",
    );
    const deniedServer = await startServer(denied);
    const deniedResponse = await request(
      deniedServer.baseUrl,
      "/v1/projects/project-1/briefs",
      {
        token: "viewer-token",
        body: JSON.stringify({
          expectedRevision: 1,
          id: "b",
          title: "T",
          statement: "S",
        }),
        idempotencyKey: "key-denied",
      },
    );
    expect(deniedResponse.status).toBe(403);
    expect(errorBody(deniedResponse).code).toBe("AUTHORIZATION_DENIED");
    expect(deniedResponse.text).not.toContain("membership");

    const missing = new FakeStorage();
    const missingServer = await startServer(missing);
    const missingResponse = await request(
      missingServer.baseUrl,
      "/v1/projects/project-1/entities/brief/missing",
    );
    expect(missingResponse.status).toBe(404);
    expect(errorBody(missingResponse).code).toBe("ENTITY_NOT_FOUND");
  });

  it("maps Core input validation to 400 and state conflicts to 409", async () => {
    const inputFailure = new FakeStorage();
    inputFailure.writeError = new CoreDomainError(
      "RELEASE_PARTITION_INCOMPLETE",
      "Snapshot item X is neither included nor excluded.",
      "includedItemIds",
    );
    const inputServer = await startServer(inputFailure);
    const inputResponse = await request(
      inputServer.baseUrl,
      "/v1/projects/project-1/items",
      {
        body: JSON.stringify({
          expectedRevision: 1,
          id: "item-1",
          title: "Item",
        }),
        idempotencyKey: "input-failure-key",
      },
    );
    expect(inputResponse.status).toBe(400);
    expect(errorBody(inputResponse).code).toBe("RELEASE_PARTITION_INCOMPLETE");
    expect(errorBody(inputResponse).field).toBe("includedItemIds");

    const conflict = new FakeStorage();
    conflict.writeError = new CoreDomainError(
      "INVALID_ITEM_TRANSITION",
      "Item status cannot transition from todo to done.",
      "status",
    );
    const conflictServer = await startServer(conflict);
    const conflictResponse = await request(
      conflictServer.baseUrl,
      "/v1/projects/project-1/items",
      {
        body: JSON.stringify({
          expectedRevision: 1,
          id: "item-1",
          title: "Item",
        }),
        idempotencyKey: "conflict-key",
      },
    );
    expect(conflictResponse.status).toBe(409);
    expect(errorBody(conflictResponse).code).toBe("INVALID_ITEM_TRANSITION");
  });

  it("rejects invalid UTF-8, NUL and isolated surrogates but accepts a valid pair", async () => {
    const { baseUrl } = await startServer(new FakeStorage());
    const base = {
      expectedRevision: 1,
      id: "brief-utf8",
      title: "Valid title",
      statement: "Statement",
    };
    const invalidUtf8 = await request(
      baseUrl,
      "/v1/projects/project-1/briefs",
      {
        body: Buffer.concat([
          Buffer.from('{"expectedRevision":1,"id":"b","title":"'),
          Buffer.from([0xc3, 0x28]),
          Buffer.from('","statement":"S"}'),
        ]),
        idempotencyKey: "utf8-key-1",
      },
    );
    expect(invalidUtf8.status).toBe(400);
    expect(errorBody(invalidUtf8).code).toBe("INVALID_JSON");

    const nul = await request(baseUrl, "/v1/projects/project-1/briefs", {
      body: JSON.stringify({ ...base, title: "a\u0000b" }),
      idempotencyKey: "utf8-key-2",
    });
    expect(nul.status).toBe(400);

    const loneSurrogate = await request(
      baseUrl,
      "/v1/projects/project-1/briefs",
      {
        body: '{"expectedRevision":1,"id":"b","title":"\\ud800","statement":"S"}',
        idempotencyKey: "utf8-key-3",
      },
    );
    expect(loneSurrogate.status).toBe(400);
    expect(errorBody(loneSurrogate).code).toBe("INVALID_JSON");

    const validPair = await request(baseUrl, "/v1/projects/project-1/briefs", {
      body: JSON.stringify({ ...base, title: "\u{1F600}" }),
      idempotencyKey: "utf8-key-4",
    });
    expect(validPair.status).toBe(200);
    const escapedPair = await request(
      baseUrl,
      "/v1/projects/project-1/briefs",
      {
        body:
          '{"expectedRevision":2,"id":"brief-escaped","title":"\\ud83d\\ude00","statement":"S"}',
        idempotencyKey: "utf8-key-5",
      },
    );
    expect(escapedPair.status).toBe(200);
  });

  it("rejects more than 100 Item dependencies with 400", async () => {
    const { baseUrl } = await startServer(new FakeStorage());
    const dependencies = Array.from(
      { length: 101 },
      (_, index) => `item-${String(index)}`,
    );
    const response = await request(baseUrl, "/v1/projects/project-1/items", {
      body: JSON.stringify({
        expectedRevision: 1,
        id: "item-deps",
        title: "Item",
        dependencies,
      }),
      idempotencyKey: "deps-key-1",
    });
    expect(response.status).toBe(400);
    expect(errorBody(response).field).toBe("dependencies");
  });

  it("never echoes SQL, connection strings or stack traces on 500", async () => {
    const storageFailure = new FakeStorage();
    storageFailure.getProjectError = new StorageError(
      "STORAGE_FAILURE",
      "password=hunter2 postgres://user:secret@db.internal/pm SELECT * FROM projects",
    );
    const storageServer = await startServer(storageFailure);
    const storageResponse = await request(
      storageServer.baseUrl,
      "/v1/projects/project-1",
    );
    expect(storageResponse.status).toBe(500);
    const storageError = errorBody(storageResponse);
    expect(storageError.code).toBe("STORAGE_FAILURE");
    expect(storageError.retryable).toBe(true);
    expect(storageResponse.text).not.toContain("hunter2");
    expect(storageResponse.text).not.toContain("postgres://");
    expect(storageResponse.text).not.toContain("SELECT");
    expect(storageResponse.text).not.toContain("at ");

    const unexpected = new FakeStorage();
    unexpected.getProjectError = new Error(
      "Authorization: Bearer secret-token password=hunter2 at handler",
    );
    const unexpectedServer = await startServer(unexpected);
    const unexpectedResponse = await request(
      unexpectedServer.baseUrl,
      "/v1/projects/project-1",
    );
    expect(unexpectedResponse.status).toBe(500);
    expect(errorBody(unexpectedResponse).code).toBe("INTERNAL_ERROR");
    expect(unexpectedResponse.text).not.toContain("secret-token");
    expect(unexpectedResponse.text).not.toContain("hunter2");
    expect(unexpectedResponse.text).not.toContain("at handler");
  });
});

describe("pagination", () => {
  it("defaults limit to 50, accepts 100 and forwards the opaque cursor", async () => {
    const fake = new FakeStorage();
    const { baseUrl } = await startServer(fake);
    const first = await request(
      baseUrl,
      "/v1/projects/project-1/entities?type=item",
    );
    expect(first.status).toBe(200);
    expect(fake.lastList?.limit).toBe(50);
    expect(fake.lastList?.entityType).toBe("item");

    const capped = await request(
      baseUrl,
      "/v1/projects/project-1/entities?type=item&limit=100&cursor=opaque-value",
    );
    expect(capped.status).toBe(200);
    expect(fake.lastList?.limit).toBe(100);
    expect(fake.lastList?.cursor).toBe("opaque-value");
  });

  it("rejects missing type, limit over 100, zero and repeated query keys", async () => {
    const { baseUrl } = await startServer(new FakeStorage());
    for (const path of [
      "/v1/projects/project-1/entities",
      "/v1/projects/project-1/entities?type=item&limit=101",
      "/v1/projects/project-1/entities?type=item&limit=0",
      "/v1/projects/project-1/entities?type=item&limit=1&limit=2",
      "/v1/projects/project-1/entities?type=project",
    ]) {
      const response = await request(baseUrl, path);
      expect(response.status).toBe(400);
      expect(errorBody(response).code).toBe("INVALID_REQUEST");
    }
  });

  it("forwards entity data filters and the summary view projection", async () => {
    const fake = new FakeStorage();
    const { baseUrl } = await startServer(fake);
    const filtered = await request(
      baseUrl,
      "/v1/projects/project-1/entities?type=brief&status=adopted&milestoneId=M030&originBriefId=B057&view=summary",
    );
    expect(filtered.status).toBe(200);
    expect(fake.lastList).toMatchObject({
      entityType: "brief",
      status: "adopted",
      milestoneId: "M030",
      originBriefId: "B057",
      view: "summary",
    });

    const unfiltered = await request(
      baseUrl,
      "/v1/projects/project-1/entities?type=item",
    );
    expect(unfiltered.status).toBe(200);
    for (const key of [
      "status",
      "milestoneId",
      "originBriefId",
      "view",
    ] as const) {
      expect(fake.lastList).not.toHaveProperty(key);
    }
  });

  it("rejects malformed entity filters and an unknown view", async () => {
    const { baseUrl } = await startServer(new FakeStorage());
    for (const path of [
      "/v1/projects/project-1/entities?type=item&status=",
      "/v1/projects/project-1/entities?type=item&status=%20todo",
      "/v1/projects/project-1/entities?type=item&milestoneId=a%0Ab",
      `/v1/projects/project-1/entities?type=item&originBriefId=${"a".repeat(201)}`,
      "/v1/projects/project-1/entities?type=item&view=compact",
      "/v1/projects/project-1/entities?type=item&view=FULL",
    ]) {
      const response = await request(baseUrl, path);
      expect(response.status).toBe(400);
      expect(errorBody(response).code).toBe("INVALID_REQUEST");
    }
  });

  it("projects audit events without credential/correlation fields or details", async () => {
    const fake = new FakeStorage();
    fake.auditItems = [
      {
        sequence: 1,
        eventId: "event-1",
        projectId: "project-1",
        revision: 1,
        action: "brief.write",
        actor: {
          actorId: "user-owner",
          actorKind: "user",
          tenantId: "tenant-a",
          authSubject: "oidc|owner",
          onBehalfOf: null,
          clientId: "client-secret",
          requestId: "request-secret",
          correlationId: "correlation-secret",
        },
        entityType: "brief",
        entityId: "brief-1",
        details: { token: "details-secret" },
        occurredAt: CREATED,
      },
    ];
    const { baseUrl } = await startServer(fake);
    const response = await request(
      baseUrl,
      "/v1/projects/project-1/audit-events",
    );
    expect(response.status).toBe(200);
    const body = response.body as {
      items: readonly {
        actor: Readonly<Record<string, unknown>>;
        details?: unknown;
      }[];
    };
    const event = body.items[0];
    expect(event).toBeDefined();
    expect(Object.keys(event?.actor ?? {}).sort()).toEqual([
      "actorId",
      "actorKind",
      "onBehalfOf",
    ]);
    expect(event).not.toHaveProperty("details");
    expect(response.text).not.toContain("oidc|owner");
    expect(response.text).not.toContain("client-secret");
    expect(response.text).not.toContain("request-secret");
    expect(response.text).not.toContain("correlation-secret");
    expect(response.text).not.toContain("details-secret");
    expect(response.text).not.toContain("tenant-a");
  });

  it("defaults audit-event pagination to 50 and forwards the cursor", async () => {
    const fake = new FakeStorage();
    const { baseUrl } = await startServer(fake);
    const response = await request(
      baseUrl,
      "/v1/projects/project-1/audit-events?cursor=abc",
    );
    expect(response.status).toBe(200);
    expect(fake.lastAuditList?.limit).toBe(50);
    expect(fake.lastAuditList?.cursor).toBe("abc");
  });
});

describe("item transition dependencies are loaded from storage", () => {
  function seedItem(
    fake: FakeStorage,
    id: string,
    status: "todo" | "in_progress" | "done" | "cancelled",
    dependencies: readonly string[] = [],
  ): void {
    fake.entities.set(entityKey("item", id), {
      projectId: "project-1",
      entityType: "item",
      entityId: id,
      data: itemData(id, status, dependencies),
      createdAt: CREATED,
      updatedAt: CREATED,
      version: 1,
    });
  }

  it("uses the current dependency status instead of a body-supplied snapshot", async () => {
    const fake = new FakeStorage();
    seedItem(fake, "item-1", "todo", ["item-2"]);
    seedItem(fake, "item-2", "done");
    const { baseUrl } = await startServer(fake);
    const response = await request(
      baseUrl,
      "/v1/projects/project-1/items/item-1/transitions",
      {
        body: JSON.stringify({ expectedRevision: 1, to: "in_progress" }),
        idempotencyKey: "item-transition-1",
      },
    );
    expect(response.status).toBe(200);
    expect(fake.lastWrite?.commandInput).toEqual({
      itemId: "item-1",
      to: "in_progress",
    });
    expect(fake.entities.get(entityKey("item", "item-1"))?.data).toMatchObject({
      status: "in_progress",
    });
  });

  it("rejects an unsatisfied dependency with ITEM_DEPENDENCY_UNSATISFIED", async () => {
    const fake = new FakeStorage();
    seedItem(fake, "item-1", "todo", ["item-2"]);
    seedItem(fake, "item-2", "todo");
    const { baseUrl } = await startServer(fake);
    const response = await request(
      baseUrl,
      "/v1/projects/project-1/items/item-1/transitions",
      {
        body: JSON.stringify({ expectedRevision: 1, to: "in_progress" }),
        idempotencyKey: "item-transition-2",
      },
    );
    expect(response.status).toBe(409);
    expect(errorBody(response).code).toBe("ITEM_DEPENDENCY_UNSATISFIED");
    expect(fake.lastWrite).toBeUndefined();
  });
});

describe("entity-version expectedVersions read-set mode", () => {
  function seedVersionedItem(fake: FakeStorage, version: number): void {
    fake.entities.set(entityKey("item", "item-1"), {
      projectId: "project-1",
      entityType: "item",
      entityId: "item-1",
      data: itemData("item-1"),
      createdAt: CREATED,
      updatedAt: CREATED,
      version,
    });
  }

  it("ignores a stale project revision and forwards the merged entity read set", async () => {
    const fake = new FakeStorage();
    fake.project = { project: baseProject(), revision: 7 };
    seedVersionedItem(fake, 3);
    const { baseUrl } = await startServer(fake);
    const response = await request(
      baseUrl,
      "/v1/projects/project-1/items/item-1",
      {
        method: "PATCH",
        body: JSON.stringify({
          expectedRevision: 1,
          expectedVersions: [
            { entityType: "item", entityId: "item-1", version: 3 },
          ],
          title: "Renamed",
        }),
        idempotencyKey: "versioned-item-update-1",
      },
    );
    expect(response.status).toBe(200);
    expect(fake.lastWrite?.expectedRevision).toBeUndefined();
    expect(fake.lastWrite?.readSet).toEqual([
      { entityType: "item", entityId: "item-1", version: 3 },
    ]);
    expect(fake.lastWrite?.commandInput).toMatchObject({
      itemId: "item-1",
      expectedVersions: [
        { entityType: "item", entityId: "item-1", version: 3 },
      ],
    });
  });

  it("reports entity-level conflicts when the client version is stale", async () => {
    const fake = new FakeStorage();
    seedVersionedItem(fake, 3);
    const { baseUrl } = await startServer(fake);
    const response = await request(
      baseUrl,
      "/v1/projects/project-1/items/item-1",
      {
        method: "PATCH",
        body: JSON.stringify({
          expectedRevision: 1,
          expectedVersions: [
            { entityType: "item", entityId: "item-1", version: 99 },
          ],
          title: "Renamed",
        }),
        idempotencyKey: "versioned-item-update-2",
      },
    );
    expect(response.status).toBe(409);
    const error = errorBody(response);
    expect(error.code).toBe("REVISION_CONFLICT");
    expect(error.conflicts).toEqual([
      {
        entityType: "item",
        entityId: "item-1",
        expectedVersion: 99,
        actualVersion: 3,
      },
    ]);
    expect(fake.lastWrite).toBeUndefined();
  });
});

describe("release prepare scans the complete milestone snapshot", () => {
  it("filters the bounded scan to milestone briefs and lets Core partition them", async () => {
    const fake = new FakeStorage();
    fake.entities.set(entityKey("milestone", "m1"), {
      projectId: "project-1",
      entityType: "milestone",
      entityId: "m1",
      data: milestoneData("m1"),
      createdAt: CREATED,
      updatedAt: CREATED,
      version: 1,
    });
    fake.entities.set(entityKey("brief", "brief-done"), {
      projectId: "project-1",
      entityType: "brief",
      entityId: "brief-done",
      data: briefData("brief-done", "m1"),
      createdAt: CREATED,
      updatedAt: CREATED,
      version: 1,
    });
    fake.entities.set(entityKey("brief", "brief-todo"), {
      projectId: "project-1",
      entityType: "brief",
      entityId: "brief-todo",
      data: briefData("brief-todo", "m1"),
      createdAt: CREATED,
      updatedAt: CREATED,
      version: 1,
    });
    fake.entities.set(entityKey("item", "done-item"), {
      projectId: "project-1",
      entityType: "item",
      entityId: "done-item",
      data: itemData("done-item", "done", [], "brief-done"),
      createdAt: CREATED,
      updatedAt: CREATED,
      version: 1,
    });
    fake.entities.set(entityKey("item", "todo-item"), {
      projectId: "project-1",
      entityType: "item",
      entityId: "todo-item",
      data: itemData("todo-item", "todo", [], "brief-todo"),
      createdAt: CREATED,
      updatedAt: CREATED,
      version: 1,
    });
    fake.entities.set(entityKey("item", "other-item"), {
      projectId: "project-1",
      entityType: "item",
      entityId: "other-item",
      data: itemData("other-item", "done", [], null),
      createdAt: CREATED,
      updatedAt: CREATED,
      version: 1,
    });
    const { baseUrl } = await startServer(fake);
    const response = await request(
      baseUrl,
      "/v1/projects/project-1/releases",
      {
        body: JSON.stringify({
          expectedRevision: 1,
          id: "release-1",
          milestoneId: "m1",
          version: "1.0.0",
          includedBriefIds: ["brief-done"],
          excludedBriefs: [
            { briefId: "brief-todo", reason: "Not finished" },
          ],
        }),
        idempotencyKey: "release-key-1",
      },
    );
    expect(response.status).toBe(200);
    const stored = fake.entities.get(
      entityKey("release", "release-1"),
    )?.data as {
      includedBriefIds: readonly string[];
      excludedBriefs: readonly { briefId: string; reason: string }[];
      includedItemIds: readonly string[];
      excludedItems: readonly unknown[];
      tag: string;
      status: string;
    };
    expect(stored.includedBriefIds).toEqual(["brief-done"]);
    expect(stored.excludedBriefs).toEqual([
      { briefId: "brief-todo", reason: "Not finished" },
    ]);
    expect(stored.includedItemIds).toEqual([]);
    expect(stored.excludedItems).toEqual([]);
    expect(stored.tag).toBe("v1.0.0");
    expect(stored.status).toBe("prepared");
    expect(fake.lastWrite?.commandInput).not.toHaveProperty("items");
  });

  it("returns SNAPSHOT_TOO_LARGE instead of passing a partial snapshot to Core", async () => {
    const fake = new FakeStorage();
    fake.entities.set(entityKey("milestone", "m1"), {
      projectId: "project-1",
      entityType: "milestone",
      entityId: "m1",
      data: milestoneData("m1"),
      createdAt: CREATED,
      updatedAt: CREATED,
      version: 1,
    });
    let pageNumber = 0;
    fake.listOverride = (input) => {
      if (input.entityType !== "item") {
        return { items: [], nextCursor: null };
      }
      const page = pageNumber;
      pageNumber += 1;
      const items = Array.from({ length: input.limit ?? 100 }, (_, index) => {
        const entityId = `item-${String(page)}-${String(index)}`;
        return {
          projectId: "project-1",
          entityType: "item" as const,
          entityId,
          data: itemData(entityId, "done", [], "brief-1"),
          createdAt: CREATED,
          updatedAt: CREATED,
          version: 1,
        };
      });
      return { items, nextCursor: `cursor-${String(page + 1)}` };
    };
    const { baseUrl } = await startServer(fake);
    const response = await request(
      baseUrl,
      "/v1/projects/project-1/releases",
      {
        body: JSON.stringify({
          expectedRevision: 1,
          id: "release-large",
          milestoneId: "m1",
          version: "1.0.0",
          includedBriefIds: [],
          excludedBriefs: [],
        }),
        idempotencyKey: "release-key-large",
      },
    );
    expect(response.status).toBe(409);
    expect(errorBody(response).code).toBe("SNAPSHOT_TOO_LARGE");
    expect(fake.lastWrite).toBeUndefined();
  });

  it("stops scanning when cumulative entity JSON exceeds 16 MiB", async () => {
    const fake = new FakeStorage();
    fake.entities.set(entityKey("milestone", "m1"), {
      projectId: "project-1",
      entityType: "milestone",
      entityId: "m1",
      data: milestoneData("m1"),
      createdAt: CREATED,
      updatedAt: CREATED,
      version: 1,
    });
    const largeTitle = "x".repeat(300 * 1024);
    fake.listOverride = (input) => {
      if (input.entityType !== "item") {
        return { items: [], nextCursor: null };
      }
      return {
        items: Array.from({ length: 60 }, (_, index) => {
          const entityId = `item-bytes-${String(index)}`;
          return {
            projectId: "project-1",
            entityType: "item" as const,
            entityId,
            data: json({
              ...itemData(entityId, "done", [], "brief-1"),
              title: largeTitle,
            }),
            createdAt: CREATED,
            updatedAt: CREATED,
            version: 1,
          };
        }),
        nextCursor: null,
      };
    };
    const { baseUrl } = await startServer(fake);
    const response = await request(
      baseUrl,
      "/v1/projects/project-1/releases",
      {
        body: JSON.stringify({
          expectedRevision: 1,
          id: "release-bytes",
          milestoneId: "m1",
          version: "1.0.0",
          includedBriefIds: [],
          excludedBriefs: [],
        }),
        idempotencyKey: "release-key-bytes",
      },
    );
    expect(response.status).toBe(409);
    expect(errorBody(response).code).toBe("SNAPSHOT_TOO_LARGE");
    expect(fake.lastWrite).toBeUndefined();
  });
});

function briefData(id: string, milestoneId: string): JsonObject {
  return json({
    id,
    title: `Brief ${id}`,
    statement: `Statement ${id}`,
    summary: null,
    status: "shaped",
    expectations: [],
    itemIds: [],
    decisionIds: [],
    milestoneId,
    createdAt: CREATED,
    updatedAt: CREATED,
  });
}

function milestoneData(id: string): JsonObject {
  return json({
    id,
    name: id,
    objective: null,
    targetDate: null,
    status: "open",
    createdAt: CREATED,
    updatedAt: CREATED,
  });
}
