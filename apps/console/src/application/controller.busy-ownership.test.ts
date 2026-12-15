// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PmApiError,
  type ApiProjectSnapshot,
  type ApiWriteResult,
  type ListQuery,
  type PmClient,
} from "@pm-platform/sdk";
import { createConsoleController } from "./controller.js";
import type { ConsoleController } from "../contracts.js";
import { makeItem } from "../views/test-support.js";

const PROJECT_ID = "prj_1";
const OTHER_PROJECT_ID = "prj_2";
const T0 = "2026-01-01T00:00:00.000Z";

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function snapshot(projectId: string, revision: number): ApiProjectSnapshot {
  return {
    project: {
      id: projectId,
      tenantId: "tenant_1",
      name: `Project ${projectId}`,
      objective: null,
      createdAt: T0,
      updatedAt: T0,
    },
    revision,
  };
}

function writeResult(projectId: string, revision: number): ApiWriteResult {
  return {
    kind: "write",
    projectId,
    previousRevision: revision,
    newRevision: revision + 1,
    auditEventId: "evt_1",
    auditSequence: 1,
    outboxIds: [],
    changes: [],
    idempotentReplay: false,
  };
}

function itemRecord(projectId: string, entityId: string) {
  return {
    projectId,
    entityType: "item" as const,
    entityId,
    data: makeItem({ id: entityId, title: `Item ${entityId}` }),
    createdAt: T0,
    updatedAt: T0,
    version: 1,
  };
}

interface ClientCall {
  readonly args: readonly unknown[];
}

interface MockClient {
  client: PmClient;
  readonly calls: ClientCall[];
  readonly revisions: Readonly<Record<string, number>>;
  projectCalls: number;
  setHandler: (
    handler: (args: readonly unknown[]) => Promise<ApiWriteResult>,
  ) => void;
}

function createMock(
  revisions: Readonly<Record<string, number>> = {
    [PROJECT_ID]: 3,
    [OTHER_PROJECT_ID]: 4,
  },
): MockClient {
  const calls: ClientCall[] = [];
  let handler: (
    args: readonly unknown[],
  ) => Promise<ApiWriteResult> = () =>
    Promise.resolve(writeResult(PROJECT_ID, 3));
  const mock: MockClient = {
    client: undefined as unknown as PmClient,
    calls,
    revisions,
    projectCalls: 0,
    setHandler: (next) => {
      handler = next;
    },
  };
  const client = {
    getProject: (projectId: string) => {
      mock.projectCalls += 1;
      return Promise.resolve(
        snapshot(projectId, revisions[projectId] ?? 1),
      );
    },
    transitionItem: (...args: unknown[]) => {
      calls.push({ args });
      return handler(args);
    },
    listBriefs: (_projectId: string, query?: ListQuery) => {
      void query;
      return Promise.resolve({ items: [], nextCursor: null });
    },
    listItems: (projectId: string) =>
      Promise.resolve({
        items: [itemRecord(projectId, "item_1"), itemRecord(projectId, "item_2")],
        nextCursor: null,
      }),
    listMilestones: () => Promise.resolve({ items: [], nextCursor: null }),
    listReleases: () => Promise.resolve({ items: [], nextCursor: null }),
    listDecisions: () => Promise.resolve({ items: [], nextCursor: null }),
    listAuditEvents: () =>
      Promise.resolve({ items: [], nextCursor: null }),
    getConsoleSession: () =>
      Promise.resolve({
        principal: { kind: "user", displayName: "Test User" },
        session: { kind: "token", expiresAt: null },
        projects: [],
      }),
  } as unknown as PmClient;
  mock.client = client;
  return mock;
}

let controller: ConsoleController | null = null;

beforeEach(() => {
  window.location.hash = "";
  window.localStorage.clear();
});

afterEach(() => {
  controller?.destroy();
  controller = null;
});

async function connectReady(mock: MockClient): Promise<void> {
  controller = createConsoleController({
    clientFactory: () => mock.client,
    idGenerator: (() => {
      let sequence = 0;
      return () => {
        sequence += 1;
        return `gen-${sequence}`;
      };
    })(),
    now: () => new Date(T0),
  });
  await controller.actions.connect({
    apiBaseUrl: "https://pm.example.test",
    token: "test-token",
  });
  await controller.actions.openProject(PROJECT_ID);
}

async function reconnectAndOpen(): Promise<void> {
  await controller?.actions.connect({
    apiBaseUrl: "https://pm.example.test",
    token: "test-token-2",
  });
  await controller?.actions.openProject(PROJECT_ID);
}

describe("mutation owner / busy ownership", () => {
  it("releases an old project write lock and never clears a newer project's lock", async () => {
    const mock = createMock();
    const oldWrite = deferred<ApiWriteResult>();
    const newWrite = deferred<ApiWriteResult>();
    let calls = 0;
    mock.setHandler(() => {
      calls += 1;
      return calls === 1 ? oldWrite.promise : newWrite.promise;
    });
    await connectReady(mock);

    const oldProjectWrite = controller?.actions.transitionItem(
      "item_1",
      "in_progress",
    );
    expect(controller?.getModel().busy).toBe("item:transition");

    await controller?.actions.openProject(OTHER_PROJECT_ID);
    expect(controller?.getModel().projectId).toBe(OTHER_PROJECT_ID);
    expect(controller?.getModel().busy).toBeNull();

    const newProjectWrite = controller?.actions.transitionItem(
      "item_2",
      "in_progress",
    );
    expect(controller?.getModel().busy).toBe("item:transition");

    oldWrite.resolve(writeResult(PROJECT_ID, 3));
    await oldProjectWrite;

    expect(controller?.getModel().projectId).toBe(OTHER_PROJECT_ID);
    expect(controller?.getModel().busy).not.toBeNull();
    expect(controller?.getModel().notice).toBeNull();

    newWrite.resolve(writeResult(OTHER_PROJECT_ID, 4));
    await newProjectWrite;

    expect(controller?.getModel().busy).toBeNull();
    expect(controller?.getModel().notice?.tone).toBe("success");
  });

  it("does not let a pre-reconnect completion clear the new write lock", async () => {
    const mock = createMock();
    const oldWrite = deferred<ApiWriteResult>();
    const newWrite = deferred<ApiWriteResult>();
    let calls = 0;
    mock.setHandler(() => {
      calls += 1;
      return calls === 1 ? oldWrite.promise : newWrite.promise;
    });
    await connectReady(mock);

    const oldProjectWrite = controller?.actions.transitionItem(
      "item_1",
      "in_progress",
    );
    expect(controller?.getModel().busy).not.toBeNull();

    controller?.actions.disconnect();
    expect(controller?.getModel().busy).toBeNull();
    expect(controller?.getModel().projectId).toBeNull();

    await reconnectAndOpen();
    expect(controller?.getModel().busy).toBeNull();

    const newProjectWrite = controller?.actions.transitionItem(
      "item_1",
      "in_progress",
    );
    expect(controller?.getModel().busy).not.toBeNull();

    oldWrite.resolve(writeResult(PROJECT_ID, 5));
    await oldProjectWrite;

    expect(controller?.getModel().busy).not.toBeNull();
    expect(controller?.getModel().notice).toBeNull();
    expect(controller?.getModel().projectId).toBe(PROJECT_ID);

    newWrite.resolve(writeResult(PROJECT_ID, 6));
    await newProjectWrite;
    expect(controller?.getModel().busy).toBeNull();
  });

  it("invalidates an in-flight lock when reconnecting", async () => {
    const mock = createMock();
    const oldWrite = deferred<ApiWriteResult>();
    const newWrite = deferred<ApiWriteResult>();
    let calls = 0;
    mock.setHandler(() => {
      calls += 1;
      return calls === 1 ? oldWrite.promise : newWrite.promise;
    });
    await connectReady(mock);

    const oldProjectWrite = controller?.actions.transitionItem(
      "item_1",
      "in_progress",
    );
    expect(controller?.getModel().busy).not.toBeNull();

    await controller?.actions.connect({
      apiBaseUrl: "https://pm.example.test",
      token: "fresh-token",
    });
    expect(controller?.getModel().busy).toBeNull();
    expect(controller?.getModel().projectId).toBe(PROJECT_ID);

    const newProjectWrite = controller?.actions.transitionItem(
      "item_1",
      "in_progress",
    );
    expect(controller?.getModel().busy).not.toBeNull();

    oldWrite.resolve(writeResult(PROJECT_ID, 8));
    await oldProjectWrite;
    expect(controller?.getModel().busy).not.toBeNull();
    expect(controller?.getModel().notice).toBeNull();

    newWrite.resolve(writeResult(PROJECT_ID, 9));
    await newProjectWrite;
    expect(controller?.getModel().busy).toBeNull();
  });

  it("invalidates a pending write on destroy and clears the visible lock", async () => {
    const mock = createMock();
    const pending = deferred<ApiWriteResult>();
    mock.setHandler(() => pending.promise);
    await connectReady(mock);

    const write = controller?.actions.transitionItem(
      "item_1",
      "in_progress",
    );
    expect(controller?.getModel().busy).not.toBeNull();

    controller?.destroy();
    expect(controller?.getModel().busy).toBeNull();

    pending.resolve(writeResult(PROJECT_ID, 10));
    await write;
    expect(controller?.getModel().busy).toBeNull();
  });
it("ignores a stale conflict from an old project", async () => {
    const mock = createMock();
    const oldWrite = deferred<ApiWriteResult>();
    const newWrite = deferred<ApiWriteResult>();
    let calls = 0;
    mock.setHandler(() => {
      calls += 1;
      return calls === 1 ? oldWrite.promise : newWrite.promise;
    });
    await connectReady(mock);

    const oldProjectWrite = controller?.actions.transitionItem(
      "item_1",
      "in_progress",
    );
    await controller?.actions.openProject(OTHER_PROJECT_ID);
    const newProjectWrite = controller?.actions.transitionItem(
      "item_2",
      "in_progress",
    );

    oldWrite.reject(
      new PmApiError({
        status: 409,
        code: "REVISION_CONFLICT",
        message: "Project revision changed.",
        field: "expectedRevision",
        expectedRevision: 3,
        actualRevision: 9,
      }),
    );
    await oldProjectWrite;

    expect(controller?.getModel().busy).not.toBeNull();
    expect(controller?.getModel().conflict).toBeNull();
    expect(controller?.getModel().issue).toBeNull();
    expect(controller?.getModel().projectId).toBe(OTHER_PROJECT_ID);

    newWrite.resolve(writeResult(OTHER_PROJECT_ID, 4));
    await newProjectWrite;
    expect(controller?.getModel().busy).toBeNull();
  });

  it("gives retries a new owner, keeps body/key, and ignores their stale completion", async () => {
    const mock = createMock();
    const retryWrite = deferred<ApiWriteResult>();
    const freshWrite = deferred<ApiWriteResult>();
    let calls = 0;
    mock.setHandler(() => {
      calls += 1;
      if (calls === 1) {
        return Promise.reject(new Error("connection reset"));
      }
      if (calls === 2) {
        return retryWrite.promise;
      }
      return freshWrite.promise;
    });
    await connectReady(mock);

    await controller?.actions.transitionItem("item_1", "in_progress");
    expect(controller?.getModel().retryAvailable).toBe(true);
    expect(mock.calls).toHaveLength(1);
    const firstArgs = mock.calls[0]?.args;

    const retryPromise = controller?.actions.retryMutation();
    expect(controller?.getModel().busy).toBe("item:transition");
    expect(mock.calls).toHaveLength(2);
    expect(mock.calls[1]?.args).toEqual(firstArgs);

    controller?.actions.disconnect();
    expect(controller?.getModel().busy).toBeNull();
    await reconnectAndOpen();

    const freshPromise = controller?.actions.transitionItem(
      "item_1",
      "in_progress",
    );
    expect(controller?.getModel().busy).not.toBeNull();
    expect(mock.calls).toHaveLength(3);

    retryWrite.resolve(writeResult(PROJECT_ID, 3));
    await retryPromise;

    expect(controller?.getModel().busy).not.toBeNull();
    expect(controller?.getModel().notice).toBeNull();
    expect(controller?.getModel().retryAvailable).toBe(false);

    freshWrite.resolve(writeResult(PROJECT_ID, 7));
    await freshPromise;
    expect(controller?.getModel().busy).toBeNull();
  });
});