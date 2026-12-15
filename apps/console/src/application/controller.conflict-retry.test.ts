// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PmApiError,
  type ApiWriteResult,
  type ListQuery,
  type PmClient,
} from "@pm-platform/sdk";
import { createConsoleController } from "./controller.js";
import type { ConsoleController } from "../contracts.js";

const PROJECT_ID = "prj_1";
const T0 = "2026-01-01T00:00:00.000Z";

interface WriteCall {
  readonly method: string;
  readonly args: readonly unknown[];
}

interface MockClient {
  client: PmClient;
  readonly writes: WriteCall[];
  revision: number;
  projectCalls: number;
  capture: (args: readonly unknown[]) => Promise<ApiWriteResult>;
}

function writeResult(
  revision: number,
  idempotentReplay = false,
): ApiWriteResult {
  return {
    kind: "write",
    projectId: PROJECT_ID,
    previousRevision: revision,
    newRevision: revision + 1,
    auditEventId: "evt_1",
    auditSequence: 1,
    outboxIds: [],
    changes: [],
    idempotentReplay,
  };
}

function createMock(
  capture: (args: readonly unknown[]) => Promise<ApiWriteResult>,
  revision = 3,
): MockClient {
  const mock: MockClient = {
    revision,
    writes: [],
    projectCalls: 0,
    capture,
    client: undefined as unknown as PmClient,
  };
  const client = {
    getProject: () => {
      mock.projectCalls += 1;
      return Promise.resolve({
        project: {
          id: PROJECT_ID,
          tenantId: "tenant_1",
          name: "Project",
          objective: null,
          createdAt: T0,
          updatedAt: T0,
        },
        revision: mock.revision,
      });
    },
    captureBrief: (...args: unknown[]) => {
      mock.writes.push({ method: "captureBrief", args });
      return mock.capture(args);
    },
    listBriefs: (_projectId: string, query?: ListQuery) => {
      void query;
      return Promise.resolve({ items: [], nextCursor: null });
    },
    listItems: () => Promise.resolve({ items: [], nextCursor: null }),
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
let counter = 0;

beforeEach(() => {
  window.location.hash = "";
  window.localStorage.clear();
  counter = 0;
});

afterEach(() => {
  controller?.destroy();
  controller = null;
});

async function connectReady(mock: MockClient): Promise<void> {
  controller = createConsoleController({
    clientFactory: () => mock.client,
    idGenerator: () => {
      counter += 1;
      return `gen-${counter}`;
    },
    now: () => new Date(T0),
  });
  await controller.actions.connect({
    apiBaseUrl: "https://pm.example.test",
    token: "test-token",
  });
  await controller.actions.openProject(PROJECT_ID);
}

function openBriefDraft(title: string, statement: string): void {
  controller?.actions.openDialog({ type: "brief-create" });
  controller?.actions.updateDraft("brief", {
    title,
    statement,
  });
}

function inputOf(call: WriteCall): {
  id: string;
  title: string;
  statement: string;
  expectedRevision: number;
  idempotencyKey: string;
} {
  return call.args[1] as {
    id: string;
    title: string;
    statement: string;
    expectedRevision: number;
    idempotencyKey: string;
  };
}

describe("revision conflicts and draft preservation", () => {
  it("keeps every draft and the open dialog, then refreshes with a new key", async () => {
    let attempts = 0;
    const mock = createMock((args) => {
      attempts += 1;
      if (attempts === 1) {
        return Promise.reject(
          new PmApiError({
            status: 409,
            code: "REVISION_CONFLICT",
            message: "Project revision changed.",
            field: "expectedRevision",
            expectedRevision: 3,
            actualRevision: 5,
          }),
        );
      }
      const input = args[1] as { expectedRevision: number };
      mock.revision = input.expectedRevision + 1;
      return Promise.resolve(writeResult(input.expectedRevision));
    });
    await connectReady(mock);

    controller?.actions.openDialog({ type: "brief-create" });
    const briefDraftId = controller?.getModel().drafts.brief.id;
    controller?.actions.updateDraft("brief", {
      title: "Keep me",
      statement: "Draft survives conflicts.",
    });
    controller?.actions.updateDraft("item", {
      title: "Other draft",
    });

    await controller?.actions.submitBrief();

    const conflicted = controller?.getModel();
    expect(conflicted?.conflict?.code).toBe("REVISION_CONFLICT");
    expect(conflicted?.conflict?.expectedRevision).toBe(3);
    expect(conflicted?.conflict?.actualRevision).toBe(5);
    expect(conflicted?.issue).toBeNull();
    expect(conflicted?.dialog).toEqual({ type: "brief-create" });
    expect(conflicted?.drafts.brief.id).toBe(briefDraftId);
    expect(conflicted?.drafts.brief.title).toBe("Keep me");
    expect(conflicted?.drafts.brief.statement).toBe(
      "Draft survives conflicts.",
    );
    expect(conflicted?.drafts.item.title).toBe("Other draft");
    expect(conflicted?.retryAvailable).toBe(false);
    expect(mock.writes).toHaveLength(1);
    const firstKey = inputOf(mock.writes[0] as WriteCall).idempotencyKey;

    mock.revision = 5;
    await controller?.actions.refreshKeepDraft();

    const refreshed = controller?.getModel();
    expect(refreshed?.snapshot?.revision).toBe(5);
    expect(refreshed?.conflict).toBeNull();
    expect(refreshed?.dialog).toEqual({ type: "brief-create" });
    expect(refreshed?.drafts.brief.id).toBe(briefDraftId);
    expect(refreshed?.drafts.brief.title).toBe("Keep me");
    expect(refreshed?.drafts.item.title).toBe("Other draft");

    await controller?.actions.submitBrief();

    expect(mock.writes).toHaveLength(2);
    const second = inputOf(mock.writes[1] as WriteCall);
    expect(second.expectedRevision).toBe(5);
    expect(second.idempotencyKey).not.toBe(firstKey);
    expect(second.title).toBe("Keep me");
    expect(controller?.getModel().dialog).toBeNull();
  });

  it("preserves the draft for ordinary validation, permission and 500 errors", async () => {
    const failures = [
      new PmApiError({
        status: 400,
        code: "INVALID_TEXT",
        message: "title must be a non-empty string.",
        field: "title",
      }),
      new PmApiError({
        status: 403,
        code: "AUTHORIZATION_DENIED",
        message: "You are not allowed to write this project.",
      }),
      new PmApiError({
        status: 500,
        code: "STORAGE_FAILURE",
        message: "The request could not be completed.",
        retryable: false,
      }),
    ];

    for (const failure of failures) {
      controller?.destroy();
      const mock = createMock(() => Promise.reject(failure));
      await connectReady(mock);
      openBriefDraft("Valid draft", "Do not clear me.");
      const dialogDraftId = controller?.getModel().drafts.brief.id;

      await controller?.actions.submitBrief();

      const model = controller?.getModel();
      expect(model?.issue?.code).toBe(failure.code);
      // The server's message is data: it reaches the UI unchanged.
      expect(model?.issue?.message).toBe(failure.message);
      expect(model?.retryAvailable).toBe(false);
      expect(model?.dialog).toEqual({ type: "brief-create" });
      expect(model?.drafts.brief.id).toBe(dialogDraftId);
      expect(model?.drafts.brief.title).toBe("Valid draft");
      expect(model?.conflict).toBeNull();
      controller?.actions.closeDialog();
    }
    // Keep the shared afterEach teardown valid after the loop destroys itself.
    controller = null;
  });
});

describe("ambiguous network retries", () => {
  it("replays the exact same body and idempotency key", async () => {
    let attempts = 0;
    const mock = createMock((args) => {
      attempts += 1;
      if (attempts === 1) {
        return Promise.reject(new Error("socket hang up"));
      }
      const input = args[1] as { expectedRevision: number };
      mock.revision = input.expectedRevision + 1;
      return Promise.resolve(writeResult(input.expectedRevision));
    });
    await connectReady(mock);
    openBriefDraft("Network draft", "Retry exactly.");

    await controller?.actions.submitBrief();

    const failed = controller?.getModel();
    expect(failed?.issue?.code).toBe("NETWORK_ERROR");
    expect(failed?.issue?.message).toBe(
      "请求未能完成。请检查网络连接后重试。",
    );
    expect(failed?.retryAvailable).toBe(true);
    expect(failed?.dialog).toEqual({ type: "brief-create" });
    expect(failed?.drafts.brief.title).toBe("Network draft");
    expect(mock.writes).toHaveLength(1);
    expect(mock.projectCalls).toBe(1);

    await controller?.actions.retryMutation();

    expect(mock.writes).toHaveLength(2);
    expect(inputOf(mock.writes[0] as WriteCall)).toEqual(
      inputOf(mock.writes[1] as WriteCall),
    );
    expect(controller?.getModel().retryAvailable).toBe(false);
    expect(controller?.getModel().dialog).toBeNull();
    expect(controller?.getModel().notice?.tone).toBe("success");
    expect(controller?.getModel().snapshot?.revision).toBe(4);
    expect(mock.projectCalls).toBe(2);
  });

  it("invalidates the old retry when the user changes the draft", async () => {
    let attempts = 0;
    const mock = createMock((args) => {
      attempts += 1;
      if (attempts === 1) {
        return Promise.reject(new Error("connection reset"));
      }
      const input = args[1] as { expectedRevision: number };
      return Promise.resolve(writeResult(input.expectedRevision));
    });
    await connectReady(mock);
    openBriefDraft("Original", "Old body.");

    await controller?.actions.submitBrief();
    expect(controller?.getModel().retryAvailable).toBe(true);

    controller?.actions.updateDraft("brief", { title: "Changed" });
    expect(controller?.getModel().retryAvailable).toBe(false);

    await controller?.actions.retryMutation();
    expect(mock.writes).toHaveLength(1);

    await controller?.actions.submitBrief();
    expect(mock.writes).toHaveLength(2);
    const first = inputOf(mock.writes[0] as WriteCall);
    const second = inputOf(mock.writes[1] as WriteCall);
    expect(second.title).toBe("Changed");
    expect(second.idempotencyKey).not.toBe(first.idempotencyKey);
    expect(second.expectedRevision).toBe(3);
  });

  it("treats an explicitly retryable 5xx as ambiguous and replays the same key", async () => {
    let attempts = 0;
    const mock = createMock((args) => {
      attempts += 1;
      if (attempts === 1) {
        return Promise.reject(
          new PmApiError({
            status: 503,
            code: "STORAGE_FAILURE",
            message: "Temporary storage failure.",
            retryable: true,
          }),
        );
      }
      const input = args[1] as { expectedRevision: number };
      return Promise.resolve(writeResult(input.expectedRevision));
    });
    await connectReady(mock);
    openBriefDraft("Retryable", "Server said retry.");

    await controller?.actions.submitBrief();
    expect(controller?.getModel().retryAvailable).toBe(true);

    await controller?.actions.retryMutation();
    expect(mock.writes).toHaveLength(2);
    expect(inputOf(mock.writes[0] as WriteCall).idempotencyKey).toBe(
      inputOf(mock.writes[1] as WriteCall).idempotencyKey,
    );
  });

  it("clears the retry intent and draft only on explicit cancel", async () => {
    const mock = createMock(() =>
      Promise.reject(new Error("socket closed")),
    );
    await connectReady(mock);
    openBriefDraft("Cancel me", "Only an explicit cancel clears this.");

    await controller?.actions.submitBrief();
    expect(controller?.getModel().retryAvailable).toBe(true);
    expect(controller?.getModel().drafts.brief.title).toBe("Cancel me");

    controller?.actions.closeDialog();

    expect(controller?.getModel().dialog).toBeNull();
    expect(controller?.getModel().drafts.brief.title).toBe("");
    expect(controller?.getModel().retryAvailable).toBe(false);
    expect(controller?.getModel().issue).toBeNull();
    expect(controller?.getModel().conflict).toBeNull();

    await controller?.actions.retryMutation();
    expect(mock.writes).toHaveLength(1);
  });
});