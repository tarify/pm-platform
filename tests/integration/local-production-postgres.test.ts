/**
 * I025 opt-in real PostgreSQL deployment verification.
 *
 * Requires PM_TEST_DATABASE_URL pointing to an EMPTY local database whose name
 * contains "test" or "restore". The normal integration command skips this file;
 * `pnpm test:postgres` builds and runs it against the real production runner.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PM_MCP_TOOLS } from "@pm-platform/mcp";
import { createPmClient, PmApiError } from "@pm-platform/sdk";
import type { PmClient } from "@pm-platform/sdk";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
} from "vitest";
import {
  readLocalProductionConfig,
} from "../../apps/server/src/local-config.js";
import type { LocalProductionConfig } from "../../apps/server/src/local-config.js";
import { createLocalProductionRuntime } from "../../apps/server/src/local-production.js";
import type { LocalProductionRuntime } from "../../apps/server/src/local-production.js";
import { legacySnapshotV2 } from "./helpers/legacy-fixtures.js";

const databaseUrl = process.env["PM_TEST_DATABASE_URL"];
const enabled = typeof databaseUrl === "string" && databaseUrl.length > 0;
const token = "postgres-test-token_".repeat(3);
let config: LocalProductionConfig;
let runtime: LocalProductionRuntime;
let client: PmClient;
let stateDir: string;
let baseUrl: string;
let projectId = "";
let currentRevision = 0;

async function unusedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected an ephemeral TCP port.");
  }
  const port = address.port;
  await new Promise<void>((resolveClose, rejectClose) => {
    server.close((error) => error === undefined ? resolveClose() : rejectClose(error));
  });
  return port;
}

async function startRuntime(): Promise<void> {
  runtime = await createLocalProductionRuntime(config);
  await runtime.listen();
}

interface McpResult {
  readonly tools?: readonly unknown[];
  readonly isError?: boolean;
  readonly structuredContent?: Record<string, unknown>;
}

interface McpResponse {
  readonly error?: unknown;
  readonly result: McpResult;
}

async function mcp(method: string, params?: Record<string, unknown>): Promise<McpResponse> {
  const response = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: method, method, ...(params === undefined ? {} : { params }) }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as McpResponse;
}

async function rawStatus(
  path: string,
  headers: Record<string, string>,
): Promise<number> {
  const url = new URL(baseUrl);
  return new Promise<number>((resolveStatus, rejectStatus) => {
    const request = httpRequest({
      hostname: url.hostname,
      port: Number(url.port),
      path,
      method: "GET",
      headers,
    }, (response) => {
      response.resume();
      response.once("end", () => resolveStatus(response.statusCode ?? 0));
    });
    request.once("error", rejectStatus);
    request.end();
  });
}

beforeAll(async () => {
  if (!enabled) {
    return;
  }
  const parsed = new URL(databaseUrl);
  const databaseName = parsed.pathname.toLowerCase();
  if (!databaseName.includes("test") && !databaseName.includes("restore")) {
    throw new Error("PM_TEST_DATABASE_URL must name a test or restore database.");
  }
  stateDir = await mkdtemp(join(tmpdir(), "pm-local-postgres-test-"));
  const port = await unusedPort();
  baseUrl = `http://127.0.0.1:${String(port)}`;
  config = readLocalProductionConfig({
    PM_DATABASE_URL: databaseUrl,
    PM_LOCAL_OWNER_TOKEN: token,
    PM_STATE_DIR: stateDir,
    PM_CONSOLE_ROOT: resolve("apps/console/dist/web"),
    PM_PORT: String(port),
  });
  await startRuntime();
  client = createPmClient({ baseUrl, tokenProvider: () => token });
});

afterAll(async () => {
  if (!enabled) {
    return;
  }
  if (runtime !== undefined) {
    await runtime.close();
  }
  await rm(stateDir, { recursive: true, force: true });
});

describe.runIf(enabled)("I025 real PostgreSQL local production", () => {
  it("serves Console, health and readiness while rejecting unsafe or unauthenticated requests", async () => {
    expect(runtime.migration.currentVersion).toBe(11);
    const consoleResponse = await fetch(`${baseUrl}/`);
    expect(consoleResponse.status).toBe(200);
    expect(await consoleResponse.text()).toContain("<div id=\"app\">");
    expect((await fetch(`${baseUrl}/healthz`)).status).toBe(200);
    const readyResponse = await fetch(`${baseUrl}/readyz`);
    expect(readyResponse.status).toBe(200);
    expect(await readyResponse.json()).toEqual({ status: "ready", schemaVersion: 7 });
    expect((await fetch(`${baseUrl}/v1/projects/missing`)).status).toBe(401);
    expect(await rawStatus("/healthz", { host: "evil.example" })).toBe(400);
    const badOrigin = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { origin: "http://evil.example", host: new URL(baseUrl).host },
    });
    expect(badOrigin.status).toBe(400);
    await expect(createLocalProductionRuntime(config)).rejects.toThrow(
      "Another local PM server is already running.",
    );

    const failedStateDir = join(stateDir, "failed-listen");
    const failedRuntime = await createLocalProductionRuntime({
      ...config,
      stateDir: failedStateDir,
    });
    await expect(failedRuntime.listen()).rejects.toMatchObject({
      code: "EADDRINUSE",
    });
    expect(failedRuntime.server.listening).toBe(false);
    await expect(readFile(join(failedStateDir, "server.lock"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(failedRuntime.listen()).rejects.toThrow("runtime is closed");
    await failedRuntime.close();

    const corruptStateDir = join(stateDir, "corrupt-lock");
    await mkdir(corruptStateDir, { recursive: true });
    await writeFile(join(corruptStateDir, "server.lock"), "", "utf8");
    await expect(createLocalProductionRuntime({
      ...config,
      stateDir: corruptStateDir,
    })).rejects.toThrow("lock is unreadable");
    expect(await readFile(join(corruptStateDir, "server.lock"), "utf8")).toBe("");
  });

  it("runs concurrent revision rejection and the complete core PM flow", async () => {
    const bootstrapped = await client.bootstrapProject({
      name: "Real PostgreSQL Local Production",
      objective: "I025 verification",
      idempotencyKey: "pg-bootstrap-1",
    });
    projectId = bootstrapped.projectId;
    expect(bootstrapped.revision).toBe(1);

    const writes = await Promise.allSettled([
      client.captureBrief(projectId, {
        id: "B-PG-A",
        title: "Concurrent A",
        statement: "One writer must win.",
        expectedRevision: 1,
        idempotencyKey: "pg-concurrent-a",
      }),
      client.captureBrief(projectId, {
        id: "B-PG-B",
        title: "Concurrent B",
        statement: "The other writer must conflict.",
        expectedRevision: 1,
        idempotencyKey: "pg-concurrent-b",
      }),
    ]);
    expect(writes.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = writes.find((result) => result.status === "rejected");
    expect(rejected).toBeDefined();
    if (rejected?.status !== "rejected") {
      throw new Error("Expected one concurrent write to fail.");
    }
    expect(rejected.reason).toBeInstanceOf(PmApiError);
    expect((rejected.reason as PmApiError).status).toBe(409);
    expect((rejected.reason as PmApiError).code).toBe("REVISION_CONFLICT");

    await client.createItem(projectId, {
      id: "I-PG-LOCAL",
      title: "Verify real PostgreSQL",
      kind: "task",
      acceptance: [{ id: "AC-PG-RESTART", description: "Persists after restart" }],
      expectedRevision: 2,
      idempotencyKey: "pg-item-create-1",
    });
    await client.createMilestone(projectId, {
      id: "M-PG-LOCAL",
      name: "Local production",
      expectedRevision: 3,
      idempotencyKey: "pg-milestone-create-1",
    });
    await client.updateItem(projectId, "I-PG-LOCAL", {
      milestoneId: "M-PG-LOCAL",
      expectedRevision: 4,
      idempotencyKey: "pg-item-update-1",
    });
    await client.transitionItem(projectId, "I-PG-LOCAL", {
      to: "in_progress",
      expectedRevision: 5,
      idempotencyKey: "pg-item-start-1",
    });
    await client.transitionItem(projectId, "I-PG-LOCAL", {
      to: "done",
      completion: { resolution: "completed", evidenceRefs: ["pnpm test:postgres"] },
      expectedRevision: 6,
      idempotencyKey: "pg-item-done-1",
    });
    const release = await client.prepareRelease(projectId, {
      id: "R-PG-LOCAL",
      milestoneId: "M-PG-LOCAL",
      version: "0.1.0",
      tag: "v0.1.0",
      includedItemIds: ["I-PG-LOCAL"],
      excludedItems: [],
      expectedRevision: 7,
      idempotencyKey: "pg-release-prepare-1",
    });
    expect(release.newRevision).toBe(8);
    currentRevision = 8;
  });

  it("uses the same database and actor through MCP", async () => {
    const listed = await mcp("tools/list", {});
    expect(listed.error).toBeUndefined();
    expect(listed.result.tools).toHaveLength(PM_MCP_TOOLS.length);
    const called = await mcp("tools/call", {
      name: "pm_get_project",
      arguments: { projectId },
    });
    expect(called.error).toBeUndefined();
    expect(called.result.isError).not.toBe(true);
    expect(called.result.structuredContent?.["revision"]).toBe(currentRevision);
    const unauthenticated = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(unauthenticated.status).toBe(401);
  });

  it("registers a repository binding on real PostgreSQL", async () => {
    const base = `/v1/projects/${projectId}`;
    const ownerRequest = async (path: string, method: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
      const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": `pg-binding-${Math.random()}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    };
    const registered = await ownerRequest(`${base}/repository-bindings`, "POST", {
      expectedRevision: currentRevision,
      repository: { id: "repo-pg-binding", provider: "git", providerRepositoryId: "repo-pg-binding" },
      binding: { id: "binding-pg-binding", displayName: "PostgreSQL binding" },
    });
    expect(registered.status, JSON.stringify(registered.body)).toBe(200);
    const listed = await ownerRequest(`${base}/repository-bindings`, "GET");
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    expect(listed.body["items"]).toContainEqual(
      expect.objectContaining({ id: "binding-pg-binding", displayName: "PostgreSQL binding" }),
    );
    currentRevision += 1;
  });

  it("preserves revision, entities and idempotent replay after a real restart", async () => {
    await runtime.close();
    await startRuntime();
    const snapshot = await client.getProject(projectId);
    expect(snapshot.revision).toBe(currentRevision);
    const item = await client.getItem(projectId, "I-PG-LOCAL");
    expect(item.data.status).toBe("done");
    const replay = await client.createItem(projectId, {
      id: "I-PG-LOCAL",
      title: "Verify real PostgreSQL",
      kind: "task",
      acceptance: [{ id: "AC-PG-RESTART", description: "Persists after restart" }],
      expectedRevision: 2,
      idempotencyKey: "pg-item-create-1",
    });
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.newRevision).toBe(3);
    expect((await client.getProject(projectId)).revision).toBe(currentRevision);
  });

  it("imports a valid legacy v2 snapshot without rewriting the source", async () => {
    const snapshotPath = join(stateDir, "legacy-snapshot.json");
    await writeFile(snapshotPath, JSON.stringify(legacySnapshotV2()), "utf8");
    const before = await readFile(snapshotPath, "utf8");
    const report = await runtime.importLegacySnapshot({
      projectId,
      expectedRevision: currentRevision,
      idempotencyKey: "pg-legacy-import-1",
      snapshot: before,
    });
    expect(report.targetProjectId).toBe(projectId);
    expect(report.centralRevision).toBe(currentRevision + 1);
    expect(report.entityCounts.item).toBeGreaterThan(0);
    expect(report.legacyEventCount).toBeGreaterThan(0);
    expect(report.unmappedActorCount).toBeGreaterThan(0);
    currentRevision = report.centralRevision;
    expect(await readFile(snapshotPath, "utf8")).toBe(before);
    expect((await client.getProject(projectId)).revision).toBe(currentRevision);
  });
});
