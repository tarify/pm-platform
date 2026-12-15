// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ApiAgent,
  ApiAgentApplication,
  ApiAgentCredentialIssue,
  ApiBrief,
  ApiEntityRecord,
  ApiItem,
  ApiMembershipMutationResult,
  ApiMilestone,
  ApiProjectCapabilities,
  ApiRelease,
  ApiUserCredential,
  ApiUserCredentialIssue,
  ApiWriteResult,
  ListQuery,
  Membership,
  PmClient,
} from "@pm-platform/sdk";
import { PmApiError } from "@pm-platform/sdk";
import { createConsoleController } from "./controller.js";
import type { ConsoleController } from "../contracts.js";
import { MAX_LIST_PAGES } from "./loader.js";

const PROJECT_ID = "prj_1";
const T0 = "2026-01-01T00:00:00.000Z";

interface WriteCall {
  readonly method: string;
  readonly args: readonly unknown[];
}

interface MockOptions {
  readonly revision?: number;
  readonly briefs?: readonly ApiBrief[];
  readonly items?: readonly ApiItem[];
  readonly milestones?: readonly ApiMilestone[];
  readonly releases?: readonly ApiRelease[];
  readonly memberships?: readonly Membership[];
  readonly itemsIncomplete?: boolean;
  readonly releasesIncomplete?: boolean;
  readonly onWrite?: (
    method: string,
    args: readonly unknown[],
    state: MockState,
  ) => Promise<ApiWriteResult>;
  readonly onMembershipWrite?: (
    method: string,
    args: readonly unknown[],
    state: MockState,
  ) => Promise<ApiMembershipMutationResult>;
  readonly auditReadStatus?: number;
  readonly capabilities?: ApiProjectCapabilities | null;
  readonly agents?: readonly ApiAgent[];
  readonly listAgentsStatus?: number;
  readonly issueAgentStatus?: number;
  readonly createAgentResult?: "agent" | "pending";
  readonly userCredentials?: readonly ApiUserCredential[];
  readonly listUserCredentialsStatus?: number;
  readonly governancePolicy?: "auto" | "review";
  readonly agentApplications?: readonly ApiAgentApplication[];
  readonly governanceStatus?: number;
}

interface MockState {
  revision: number;
  readonly writes: WriteCall[];
  readonly agentCalls: WriteCall[];
  agents: readonly ApiAgent[];
  userCredentials: readonly ApiUserCredential[];
  policy: "auto" | "review";
  applications: readonly ApiAgentApplication[];
}

interface MockClient {
  readonly client: PmClient;
  readonly state: MockState;
}

function entityRecord<T>(
  entityType: "brief" | "item" | "milestone" | "release",
  data: T & { readonly id: string },
): ApiEntityRecord<T> {
  return {
    projectId: PROJECT_ID,
    entityType,
    entityId: data.id,
    data,
    createdAt: T0,
    updatedAt: T0,
    version: 1,
  };
}

function item(
  id: string,
  milestoneId: string | null,
  status: ApiItem["status"] = "todo",
): ApiItem {
  return {
    id,
    kind: "feature",
    status,
    priority: "medium",
    title: `Item ${id}`,
    objective: null,
    parentId: null,
    originBriefId: milestoneId === null ? null : `brief_${id}`,
    dependencies: [],
    milestoneId,
    branch: null,
    acceptance: [],
    blocked: false,
    blockReason: null,
    completion: null,
    createdAt: T0,
    updatedAt: T0,
  };
}

function brief(id: string, status: ApiBrief["status"] = "shaped"): ApiBrief {
  return {
    id,
    title: `Brief ${id}`,
    statement: "The original words.",
    summary: null,
    status,
    expectations: [],
    itemIds: [],
    decisionIds: [],
    milestoneId: null,
    createdAt: T0,
    updatedAt: T0,
  };
}

function milestone(id: string, status: ApiMilestone["status"] = "open"): ApiMilestone {
  return {
    id,
    name: `Milestone ${id}`,
    objective: null,
    targetDate: null,
    status,
    createdAt: T0,
    updatedAt: T0,
  };
}

function release(
  id: string,
  milestoneId: string,
  version = "1.0.0",
  status: ApiRelease["status"] = "prepared",
): ApiRelease {
  return {
    id,
    milestoneId,
    version,
    tag: `v${version}`,
    notes: null,
    status,
    includedItemIds: [],
    excludedItems: [],
    createdAt: T0,
    updatedAt: T0,
  };
}

function writeResult(
  revision: number,
  options: {
    readonly idempotentReplay?: boolean;
    readonly newRevision?: number;
  } = {},
): ApiWriteResult {
  return {
    kind: "write",
    projectId: PROJECT_ID,
    previousRevision: revision,
    newRevision: options.newRevision ?? revision,
    auditEventId: "evt_1",
    auditSequence: 1,
    outboxIds: [],
    changes: [],
    idempotentReplay: options.idempotentReplay ?? false,
  };
}

function membership(
  id: string,
  principalId: string,
  role: Membership["role"] = "contributor",
): Membership {
  return {
    id,
    tenantId: "tenant_1",
    projectId: PROJECT_ID,
    principalId,
    role,
    status: "active",
    createdAt: T0,
    updatedAt: T0,
    revokedAt: null,
  };
}

function agent(
  id: string,
  credentials: ApiAgent["credentials"] = [],
  frozenAt: ApiAgent["frozenAt"] = null,
): ApiAgent {
  return {
    agentId: id,
    displayName: `Agent ${id}`,
    ownerPrincipalId: "prn_1",
    ownerDisplayName: "Test Owner",
    createdAt: T0,
    frozenAt,
    credentials,
  };
}

function membershipResult(
  previousRevision: number,
  newRevision: number,
  record: Membership,
): ApiMembershipMutationResult {
  return {
    projectId: PROJECT_ID,
    previousRevision,
    newRevision,
    auditEventId: "evt_1",
    auditSequence: 1,
    outboxIds: [],
    idempotentReplay: false,
    membership: record,
  };
}

function userCredential(
  id: string,
  label: string,
  state: ApiUserCredential["state"] = "active",
): ApiUserCredential {
  return {
    credentialId: id,
    label,
    state,
    createdAt: T0,
    expiresAt: "2027-03-01T00:00:00.000Z",
    revokedAt: state === "revoked" ? T0 : null,
    lastUsedAt: null,
  };
}

function agentApplication(
  id: string,
  displayName: string,
): ApiAgentApplication {
  return {
    applicationId: id,
    tenantId: "tenant_1",
    applicantPrincipalId: "prn_1",
    applicantDisplayName: "Test Owner",
    displayName,
    status: "pending",
    agentId: null,
    createdAt: T0,
    decidedAt: null,
    decidedBy: null,
  };
}

function createMock(options: MockOptions = {}): MockClient {
  const state: MockState = {
    revision: options.revision ?? 3,
    writes: [],
    agentCalls: [],
    agents: options.agents ?? [],
    userCredentials: options.userCredentials ?? [],
    policy: options.governancePolicy ?? "auto",
    applications: options.agentApplications ?? [],
  };
  const mutation = (method: string, args: readonly unknown[]) => {
    state.writes.push({ method, args });
    if (options.onWrite !== undefined) {
      return options.onWrite(method, args, state);
    }
    const previous = state.revision;
    state.revision += 1;
    return Promise.resolve(writeResult(previous, { newRevision: state.revision }));
  };
  const items = options.items ?? [];
  // Brief-based release partitions fixtures: each item's legacy milestone implies a shaped Brief in
  // the same milestone, so the controller can derive its release partition.
  const briefs = [...(options.briefs ?? [])];
  for (const entry of items) {
    if (
      entry.originBriefId !== null &&
      entry.milestoneId !== null &&
      !briefs.some((candidate) => candidate.id === entry.originBriefId)
    ) {
      briefs.push({
        ...brief(entry.originBriefId),
        milestoneId: entry.milestoneId,
        itemIds: [entry.id],
      });
    }
  }
  const itemsIncomplete = options.itemsIncomplete === true;
  const itemPages: ApiEntityRecord<ApiItem>[] = items.map((entry) =>
    entityRecord("item", entry),
  );
  const memberships = options.memberships ?? [];
  const membershipMutation = (
    method: string,
    args: readonly unknown[],
  ): Promise<ApiMembershipMutationResult> => {
    state.writes.push({ method, args });
    if (options.onMembershipWrite !== undefined) {
      return options.onMembershipWrite(method, args, state);
    }
    const previous = state.revision;
    state.revision += 1;
    return Promise.resolve(
      membershipResult(previous, state.revision, memberships[0] ?? membership("mem_1", "prn_1")),
    );
  };

  const client = {
    bootstrapProject: (...args: unknown[]) => mutation("bootstrapProject", args),
    getProject: () =>
      Promise.resolve({
        project: {
          id: PROJECT_ID,
          tenantId: "tenant_1",
          name: "Project",
          objective: "Console",
          createdAt: T0,
          updatedAt: T0,
        },
        revision: state.revision,
      }),
    captureBrief: (...args: unknown[]) => mutation("captureBrief", args),
    createItem: (...args: unknown[]) => mutation("createItem", args),
    createMilestone: (...args: unknown[]) =>
      mutation("createMilestone", args),
    prepareRelease: (...args: unknown[]) =>
      mutation("prepareRelease", args),
    publishRelease: (...args: unknown[]) =>
      mutation("publishRelease", args),
    discardRelease: (...args: unknown[]) =>
      mutation("discardRelease", args),
    cancelMilestone: (...args: unknown[]) =>
      mutation("cancelMilestone", args),
    getCapabilities: () =>
      Promise.resolve(
        options.capabilities === undefined
          ? {
              principalId: "prn_1",
              role: "owner" as const,
              actions: [
                "project.read",
                "release.prepare",
                "release.publish",
              ] as const,
            }
          : options.capabilities,
      ),
    transitionItem: (...args: unknown[]) => mutation("transitionItem", args),
    blockItem: (...args: unknown[]) => mutation("blockItem", args),
    transitionBrief: (...args: unknown[]) =>
      mutation("transitionBrief", args),
    linkBrief: (...args: unknown[]) => mutation("linkBrief", args),
    listBriefs: (_projectId: string, query?: ListQuery) => {
      void query;
      return Promise.resolve({
        items: briefs.map((entry) => entityRecord("brief", entry)),
        nextCursor: null,
      });
    },
    listItems: (_projectId: string, query?: ListQuery) => {
      if (!itemsIncomplete) {
        return Promise.resolve({
          items: itemPages,
          nextCursor: null,
        });
      }
      const page =
        query?.cursor === undefined
          ? 0
          : Number(query.cursor.replace("page-", ""));
      return Promise.resolve({
        items: [itemPages[page] ?? itemPages[0] ?? entityRecord("item", item("i_pad", null))],
        nextCursor: `page-${page + 1}`,
      });
    },
    listMilestones: () =>
      Promise.resolve({
        items: (options.milestones ?? []).map((entry) =>
          entityRecord("milestone", entry),
        ),
        nextCursor: null,
      }),
    listDecisions: () => Promise.resolve({ items: [], nextCursor: null }),
    listReleases: (_projectId: string, query?: ListQuery) => {
      const pages = (options.releases ?? []).map((entry) =>
        entityRecord("release", entry),
      );
      if (options.releasesIncomplete !== true) {
        return Promise.resolve({ items: pages, nextCursor: null });
      }
      const page =
        query?.cursor === undefined
          ? 0
          : Number(query.cursor.replace("page-", ""));
      return Promise.resolve({
        items: [
          pages[page] ??
            pages[0] ??
            entityRecord("release", release("release_pad", "milestone_pad")),
        ],
        nextCursor: `page-${page + 1}`,
      });
    },
    listAuditEvents: () =>
      Promise.resolve({ items: [], nextCursor: null }),
    listMemberships: () =>
      Promise.resolve({ items: memberships, nextCursor: null }),
    grantMembership: (...args: unknown[]) =>
      membershipMutation("grantMembership", args),
    changeMembershipRole: (...args: unknown[]) =>
      membershipMutation("changeMembershipRole", args),
    revokeMembership: (...args: unknown[]) =>
      membershipMutation("revokeMembership", args),
    listAuditEventDetails: () =>
      options.auditReadStatus === undefined
        ? Promise.resolve({ items: [], nextCursor: null })
        : Promise.reject(
            new PmApiError({
              status: options.auditReadStatus,
              code: "AUTHORIZATION_DENIED",
              message: "Audit details require project.update.",
            }),
          ),
    listAgents: () => {
      if (options.listAgentsStatus !== undefined) {
        return Promise.reject(
          new PmApiError({
            status: options.listAgentsStatus,
            code: "AUTHORIZATION_DENIED",
            message: "Agent list rejected.",
          }),
        );
      }
      return Promise.resolve({ agents: state.agents });
    },
    createAgent: (input: { readonly displayName: string }) => {
      state.agentCalls.push({ method: "createAgent", args: [input] });
      if (options.createAgentResult === "pending") {
        return Promise.resolve({
          applicationId: "app_pending_1",
          tenantId: "tenant_1",
          applicantPrincipalId: "prn_1",
          applicantDisplayName: "Test Owner",
          displayName: input.displayName,
          status: "pending",
          agentId: null,
          createdAt: T0,
          decidedAt: null,
          decidedBy: null,
        });
      }
      const created: ApiAgent = {
        agentId: `agent_new_${String(state.agentCalls.length)}`,
        displayName: input.displayName,
        ownerPrincipalId: "prn_1",
        ownerDisplayName: "Test Owner",
        createdAt: T0,
        frozenAt: null,
        credentials: [],
      };
      state.agents = [...state.agents, created];
      return Promise.resolve(created);
    },
    issueAgentCredential: (agentId: string) => {
      state.agentCalls.push({ method: "issueAgentCredential", args: [agentId] });
      if (options.issueAgentStatus !== undefined) {
        return Promise.reject(
          new PmApiError({
            status: options.issueAgentStatus,
            code: "AUTHORIZATION_DENIED",
            message: "Issue rejected.",
          }),
        );
      }
      const issued: ApiAgentCredentialIssue = {
        agentId,
        credentialId: "agt-issued-1",
        token: `agt-issued-1_${"s".repeat(43)}`,
        expiresAt: "2027-03-01T00:00:00.000Z",
        rotated: false,
      };
      return Promise.resolve(issued);
    },
    revokeAgentCredential: (agentId: string, credentialId: string) => {
      state.agentCalls.push({
        method: "revokeAgentCredential",
        args: [agentId, credentialId],
      });
      return Promise.resolve({ credentialId, revokedAt: T0 });
    },
    freezeAgent: (agentId: string) => {
      state.agentCalls.push({ method: "freezeAgent", args: [agentId] });
      state.agents = state.agents.map((record) =>
        record.agentId === agentId ? { ...record, frozenAt: T0 } : record,
      );
      return Promise.resolve({ agentId, frozenAt: T0 });
    },
    unfreezeAgent: (agentId: string) => {
      state.agentCalls.push({ method: "unfreezeAgent", args: [agentId] });
      state.agents = state.agents.map((record) =>
        record.agentId === agentId ? { ...record, frozenAt: null } : record,
      );
      return Promise.resolve({ agentId, frozenAt: null });
    },
    getAgentRegistrationPolicy: () => {
      if (options.governanceStatus !== undefined) {
        return Promise.reject(
          new PmApiError({
            status: options.governanceStatus,
            code: "AUTHORIZATION_DENIED",
            message: "Policy rejected.",
          }),
        );
      }
      state.agentCalls.push({
        method: "getAgentRegistrationPolicy",
        args: [],
      });
      return Promise.resolve({ registrationPolicy: state.policy });
    },
    updateAgentRegistrationPolicy: (policy: "auto" | "review") => {
      state.agentCalls.push({
        method: "updateAgentRegistrationPolicy",
        args: [policy],
      });
      state.policy = policy;
      return Promise.resolve({ registrationPolicy: policy });
    },
    listAgentApplications: (query?: { readonly scope?: "tenant" }) => {
      state.agentCalls.push({
        method: "listAgentApplications",
        args: [query ?? {}],
      });
      return Promise.resolve({ applications: state.applications });
    },
    approveAgentApplication: (applicationId: string) => {
      state.agentCalls.push({
        method: "approveAgentApplication",
        args: [applicationId],
      });
      const application = state.applications.find(
        (record) => record.applicationId === applicationId,
      );
      state.applications = state.applications.filter(
        (record) => record.applicationId !== applicationId,
      );
      return Promise.resolve({
        application: { ...application!, status: "approved" as const },
        agent: null,
      });
    },
    rejectAgentApplication: (applicationId: string) => {
      state.agentCalls.push({
        method: "rejectAgentApplication",
        args: [applicationId],
      });
      const application = state.applications.find(
        (record) => record.applicationId === applicationId,
      );
      state.applications = state.applications.filter(
        (record) => record.applicationId !== applicationId,
      );
      return Promise.resolve({
        application: { ...application!, status: "rejected" as const },
        agent: null,
      });
    },
    listUserCredentials: () => {
      if (options.listUserCredentialsStatus !== undefined) {
        return Promise.reject(
          new PmApiError({
            status: options.listUserCredentialsStatus,
            code: "AUTHORIZATION_DENIED",
            message: "User credential list rejected.",
          }),
        );
      }
      return Promise.resolve({ credentials: state.userCredentials });
    },
    issueUserCredential: (input: { readonly label: string }) => {
      state.agentCalls.push({ method: "issueUserCredential", args: [input] });
      const issued: ApiUserCredentialIssue = {
        credentialId: "ucr_issued_1",
        label: input.label,
        token: `uat-ucr_issued_1_${"s".repeat(43)}`,
        expiresAt: "2027-03-01T00:00:00.000Z",
        rotated: false,
      };
      return Promise.resolve(issued);
    },
    rotateUserCredential: (credentialId: string, input?: { label?: string }) => {
      state.agentCalls.push({
        method: "rotateUserCredential",
        args: [credentialId, input ?? {}],
      });
      const issued: ApiUserCredentialIssue = {
        credentialId: "ucr_rotated_1",
        label: input?.label ?? "笔记本",
        token: `uat-ucr_rotated_1_${"s".repeat(43)}`,
        expiresAt: "2027-03-01T00:00:00.000Z",
        rotated: true,
      };
      return Promise.resolve(issued);
    },
    revokeUserCredential: (credentialId: string) => {
      state.agentCalls.push({
        method: "revokeUserCredential",
        args: [credentialId],
      });
      return Promise.resolve({ credentialId, revokedAt: T0 });
    },
    getConsoleSession: () =>
      Promise.resolve({
        principal: { kind: "user", displayName: "Test User" },
        session: { kind: "token", expiresAt: null },
        projects: [],
      }),
  } as unknown as PmClient;

  return { client, state };
}

let controller: ConsoleController | null = null;

beforeEach(() => {
  window.location.hash = "";
  window.localStorage.clear();
});

afterEach(() => {
  controller?.destroy();
  controller = null;
  vi.useRealTimers();
});

let counter = 0;

async function connectReady(mock: MockClient): Promise<void> {
  counter = 0;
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

function writeCall(
  mock: MockClient,
  method: string,
): WriteCall {
  const call = mock.state.writes.find((entry) => entry.method === method);
  if (call === undefined) {
    throw new Error(`Expected a ${method} call.`);
  }
  return call;
}

function writeCalls(mock: MockClient, method: string): readonly WriteCall[] {
  return mock.state.writes.filter((entry) => entry.method === method);
}

describe("console write mappings", () => {
  it("maps the brief draft to captureBrief and refreshes the authoritative revision", async () => {
    const mock = createMock();
    await connectReady(mock);

    controller?.actions.openDialog({ type: "brief-create" });
    const draftId = controller?.getModel().drafts.brief.id;
    controller?.actions.updateDraft("brief", {
      title: "Unified console",
      statement: "One controller for the flow.",
      summary: "   ",
    });
    await controller?.actions.submitBrief();

    const call = writeCall(mock, "captureBrief");
    expect(call.args[0]).toBe(PROJECT_ID);
    const input = call.args[1] as {
      id: string;
      title: string;
      statement: string;
      summary: unknown;
      expectedRevision: number;
      idempotencyKey: string;
    };
    expect(input).toMatchObject({
      id: draftId,
      title: "Unified console",
      statement: "One controller for the flow.",
      summary: null,
      expectedRevision: 3,
    });
    expect(input.idempotencyKey).toMatch(/^idem_/u);
    expect(input.idempotencyKey.length).toBeGreaterThan(10);

    const model = controller?.getModel();
    expect(model?.dialog).toBeNull();
    expect(model?.drafts.brief.title).toBe("");
    expect(model?.notice?.tone).toBe("success");
    expect(model?.notice?.message).toBe("前置资产已记录。");
    expect(model?.busy).toBeNull();
    expect(model?.snapshot?.revision).toBe(4);
  });

  it("maps the item draft, splitting acceptance lines with stable criterion IDs", async () => {
    const mock = createMock({ briefs: [brief("brief_1")] });
    await connectReady(mock);
    controller?.actions.openDialog({ type: "item-create" });
    const draftId = controller?.getModel().drafts.item.id ?? "";
    controller?.actions.updateDraft("item", {
      title: "Router",
      originBriefId: "brief_1",
      kind: "task",
      priority: "high",
      objective: "",
      branch: "feature/router",
      acceptanceText: "  first criterion \n\n second criterion\r\n",
    });

    await controller?.actions.submitItem();

    const input = writeCall(mock, "createItem").args[1] as {
      id: string;
      kind: string;
      priority: string;
      objective: unknown;
      originBriefId: unknown;
      branch: unknown;
      milestoneId: unknown;
      acceptance: readonly { id: string; description: string }[];
      expectedRevision: number;
      expectedVersions: readonly {
        entityType: string;
        entityId: string;
        version: number;
      }[];
    };
    expect(input.id).toBe(draftId);
    expect(input.kind).toBe("task");
    expect(input.priority).toBe("high");
    expect(input.objective).toBeNull();
    expect(input.originBriefId).toBe("brief_1");
    expect(input.branch).toBe("feature/router");
    expect(input).not.toHaveProperty("milestoneId");
    expect(input.expectedRevision).toBe(3);
    expect(input.expectedVersions).toEqual([
      { entityType: "brief", entityId: "brief_1", version: 1 },
    ]);
    expect(input.acceptance).toEqual([
      { id: `${draftId}_ac_1`, description: "first criterion" },
      { id: `${draftId}_ac_2`, description: "second criterion" },
    ]);
    expect(controller?.getModel().notice?.message).toBe("工作项已创建。");
  });

  it("rejects item creation without a reviewed requirement before any write", async () => {
    const mock = createMock({
      briefs: [brief("brief_captured", "captured"), brief("brief_shaped")],
    });
    await connectReady(mock);
    controller?.actions.openDialog({ type: "item-create" });
    controller?.actions.updateDraft("item", {
      title: "Router",
      originBriefId: "brief_captured",
    });
    await controller?.actions.submitItem();
    expect(writeCalls(mock, "createItem")).toHaveLength(0);
    expect(controller?.getModel().issue?.code).toBe(
      "ITEM_ORIGIN_BRIEF_NOT_REVIEWED",
    );

    controller?.actions.updateDraft("item", { originBriefId: "" });
    await controller?.actions.submitItem();
    expect(writeCalls(mock, "createItem")).toHaveLength(0);
    expect(controller?.getModel().issue?.code).toBe(
      "ITEM_ORIGIN_BRIEF_REQUIRED",
    );
  });

  it("sends the loaded item version on completion, block and transition writes", async () => {
    const mock = createMock({
      briefs: [brief("brief_1")],
      items: [item("item_1", null, "in_progress")],
    });
    await connectReady(mock);

    controller?.actions.updateDraft("completion", {
      itemId: "item_1",
      resolution: "completed",
      evidenceText: "commit 123",
      duplicateOf: "",
    });
    await controller?.actions.submitCompletion();
    const completion = writeCall(mock, "transitionItem").args[2] as {
      to: string;
      expectedVersions: readonly {
        entityType: string;
        entityId: string;
        version: number;
      }[];
    };
    expect(completion.to).toBe("done");
    expect(completion.expectedVersions).toEqual([
      { entityType: "item", entityId: "item_1", version: 1 },
    ]);

    controller?.actions.updateDraft("block", {
      itemId: "item_1",
      blocked: true,
      reason: "waiting",
    });
    await controller?.actions.submitBlock();
    const block = writeCall(mock, "blockItem").args[2] as {
      expectedVersions: readonly { entityId: string; version: number }[];
    };
    expect(block.expectedVersions).toEqual([
      { entityType: "item", entityId: "item_1", version: 1 },
    ]);

    await controller?.actions.transitionItem("item_1", "todo");
    const transitions = writeCalls(mock, "transitionItem");
    const reopen = transitions[transitions.length - 1]?.args[2] as {
      to: string;
      expectedVersions: readonly { entityId: string; version: number }[];
    };
    expect(reopen.to).toBe("todo");
    expect(reopen.expectedVersions).toEqual([
      { entityType: "item", entityId: "item_1", version: 1 },
    ]);
  });

  it("converts the empty or invalid milestone date correctly", async () => {
    const mock = createMock();
    await connectReady(mock);
    controller?.actions.openDialog({ type: "milestone-create" });
    controller?.actions.updateDraft("milestone", {
      name: "Launch",
      objective: " ",
      targetDate: "2026-05-04",
    });
    await controller?.actions.submitMilestone();

    const input = writeCall(mock, "createMilestone").args[1] as {
      objective: unknown;
      targetDate: unknown;
    };
    expect(input.objective).toBeNull();
    expect(input.targetDate).toBe("2026-05-04T00:00:00.000Z");
    expect(controller?.getModel().notice?.message).toBe("里程碑已创建。");

    controller?.actions.openDialog({ type: "milestone-create" });
    controller?.actions.updateDraft("milestone", {
      name: "Broken",
      targetDate: "2026-02-31",
    });
    const before = writeCalls(mock, "createMilestone").length;
    await controller?.actions.submitMilestone();

    expect(writeCalls(mock, "createMilestone")).toHaveLength(before);
    expect(controller?.getModel().issue?.code).toBe("INVALID_DATE");
    expect(controller?.getModel().issue?.message).toBe("目标日期不是有效日期。");
    expect(controller?.getModel().drafts.milestone.targetDate).toBe(
      "2026-02-31",
    );
  });

  it("prepares a release only from a complete, exact milestone partition", async () => {
    const mock = createMock({
      items: [
        item("item_1", "milestone_1", "done"),
        item("item_2", "milestone_1", "in_progress"),
        item("item_3", "milestone_2", "done"),
      ],
      milestones: [milestone("milestone_1"), milestone("milestone_2")],
    });
    await connectReady(mock);

    controller?.actions.openDialog({
      type: "release-prepare",
      milestoneId: "milestone_1",
    });
    expect(controller?.getModel().drafts.release.briefDecisions).toEqual({
      brief_item_1: { disposition: "include", reason: "" },
      brief_item_2: { disposition: "exclude", reason: "" },
    });

    controller?.actions.updateDraft("release", {
      version: "1.2.3",
      tag: "  ",
      notes: " ",
      briefDecisions: {
        brief_item_1: { disposition: "include", reason: "" },
        brief_item_2: {
          disposition: "exclude",
          reason: "Deferred to the next cut.",
        },
      },
    });
    await controller?.actions.submitRelease();

    const input = writeCall(mock, "prepareRelease").args[1] as {
      id: string;
      milestoneId: string;
      version: string;
      tag?: string;
      notes: unknown;
      includedBriefIds: readonly string[];
      excludedBriefs: readonly { briefId: string; reason: string }[];
      expectedRevision: number;
    };
    expect(input.milestoneId).toBe("milestone_1");
    expect(input.version).toBe("1.2.3");
    expect(input).not.toHaveProperty("tag");
    expect(input.notes).toBeNull();
    expect(input.includedBriefIds).toEqual(["brief_item_1"]);
    expect(input.excludedBriefs).toEqual([
      { briefId: "brief_item_2", reason: "Deferred to the next cut." },
    ]);
    expect(input.expectedRevision).toBe(3);
    expect(controller?.getModel().notice?.message).toBe("发布已准备。");
  });

  it("defaults a release dialog without an explicit milestone to an open milestone", async () => {
    const mock = createMock({
      items: [
        item("item_1", "milestone_1", "done"),
        item("item_2", "milestone_1", "todo"),
      ],
      milestones: [
        milestone("milestone_0", "released"),
        milestone("milestone_1", "open"),
      ],
    });
    await connectReady(mock);

    controller?.actions.openDialog({ type: "release-prepare" });

    const draft = controller?.getModel().drafts.release;
    expect(draft?.milestoneId).toBe("milestone_1");
    expect(draft?.briefDecisions).toEqual({
      brief_item_1: { disposition: "include", reason: "" },
      brief_item_2: { disposition: "exclude", reason: "" },
    });
  });

  it("refuses release preparation with an incomplete or non-exact snapshot", async () => {
    const mock = createMock({
      items: [
        item("item_1", "milestone_1", "done"),
        item("item_2", "milestone_1", "todo"),
      ],
      milestones: [milestone("milestone_1")],
    });
    await connectReady(mock);
    controller?.actions.openDialog({
      type: "release-prepare",
      milestoneId: "milestone_1",
    });

    // Missing one current item.
    controller?.actions.updateDraft("release", {
      briefDecisions: {
        brief_item_1: { disposition: "include", reason: "" },
      },
    });
    await controller?.actions.submitRelease();
    expect(controller?.getModel().issue?.code).toBe(
      "RELEASE_PARTITION_INCOMPLETE",
    );

    // Extra brief outside the milestone snapshot.
    controller?.actions.updateDraft("release", {
      briefDecisions: {
        brief_item_1: { disposition: "include", reason: "" },
        brief_item_2: { disposition: "exclude", reason: "later" },
        brief_extra: { disposition: "include", reason: "" },
      },
    });
    await controller?.actions.submitRelease();
    expect(controller?.getModel().issue?.code).toBe(
      "RELEASE_PARTITION_INCOMPLETE",
    );

    // Empty exclusion reason.
    controller?.actions.updateDraft("release", {
      briefDecisions: {
        brief_item_1: { disposition: "include", reason: "" },
        brief_item_2: { disposition: "exclude", reason: " " },
      },
    });
    await controller?.actions.submitRelease();
    expect(controller?.getModel().issue?.code).toBe(
      "RELEASE_EXCLUSION_REASON_REQUIRED",
    );
    expect(controller?.getModel().issue?.message).toBe(
      "被排除的需求需要填写非空原因。",
    );

    expect(writeCalls(mock, "prepareRelease")).toHaveLength(0);
    expect(controller?.getModel().dialog?.type).toBe("release-prepare");
  });

  it("refuses release preparation while the item snapshot is incomplete", async () => {
    const mock = createMock({
      items: [item("item_1", "milestone_1", "done")],
      itemsIncomplete: true,
      milestones: [milestone("milestone_1")],
    });
    await connectReady(mock);
    expect(controller?.getModel().items.complete).toBe(false);
    expect(controller?.getModel().items.records.length).toBe(MAX_LIST_PAGES);

    controller?.actions.openDialog({
      type: "release-prepare",
      milestoneId: "milestone_1",
    });
    await controller?.actions.submitRelease();

    expect(writeCalls(mock, "prepareRelease")).toHaveLength(0);
    expect(controller?.getModel().issue?.code).toBe(
      "RELEASE_SNAPSHOT_INCOMPLETE",
    );
  });

  it("defaults the release dialog to an open milestone without a slice", async () => {
    const mock = createMock({
      items: [item("item_1", "milestone_2", "done")],
      milestones: [
        milestone("milestone_0", "released"),
        milestone("milestone_1"),
        milestone("milestone_2"),
      ],
      releases: [release("release_1", "milestone_1")],
    });
    await connectReady(mock);

    controller?.actions.openDialog({ type: "release-prepare" });

    const draft = controller?.getModel().drafts.release;
    expect(draft?.milestoneId).toBe("milestone_2");
    expect(draft?.briefDecisions).toEqual({
      brief_item_1: { disposition: "include", reason: "" },
    });
  });

  it("refuses a second release for the same milestone", async () => {
    const mock = createMock({
      items: [
        item("item_1", "milestone_1", "done"),
        item("item_2", "milestone_2", "done"),
      ],
      milestones: [milestone("milestone_1"), milestone("milestone_2")],
      releases: [release("release_1", "milestone_1")],
    });
    await connectReady(mock);
    controller?.actions.openDialog({
      type: "release-prepare",
      milestoneId: "milestone_2",
    });
    controller?.actions.updateDraft("release", {
      milestoneId: "milestone_1",
      briefDecisions: {
        brief_item_1: { disposition: "include", reason: "" },
      },
    });

    await controller?.actions.submitRelease();

    expect(writeCalls(mock, "prepareRelease")).toHaveLength(0);
    expect(controller?.getModel().issue?.code).toBe(
      "RELEASE_MILESTONE_HAS_RELEASE",
    );
    expect(controller?.getModel().drafts.release.milestoneId).toBe(
      "milestone_1",
    );
  });

  it("refuses a tag that another release already uses", async () => {
    const mock = createMock({
      items: [item("item_1", "milestone_1", "done")],
      milestones: [milestone("milestone_1"), milestone("milestone_2")],
      releases: [release("release_1", "milestone_2", "1.0.0")],
    });
    await connectReady(mock);
    controller?.actions.openDialog({
      type: "release-prepare",
      milestoneId: "milestone_1",
    });
    controller?.actions.updateDraft("release", {
      version: "1.0.0",
      briefDecisions: {
        brief_item_1: { disposition: "include", reason: "" },
      },
    });

    await controller?.actions.submitRelease();

    expect(writeCalls(mock, "prepareRelease")).toHaveLength(0);
    expect(controller?.getModel().issue?.code).toBe("RELEASE_TAG_CONFLICT");
  });

  it("refuses release preparation while the release snapshot is incomplete", async () => {
    const mock = createMock({
      items: [item("item_1", "milestone_1", "done")],
      milestones: [milestone("milestone_1")],
      releases: [release("release_1", "milestone_1")],
      releasesIncomplete: true,
    });
    await connectReady(mock);
    expect(controller?.getModel().releases.complete).toBe(false);

    controller?.actions.openDialog({
      type: "release-prepare",
      milestoneId: "milestone_1",
    });
    await controller?.actions.submitRelease();

    expect(writeCalls(mock, "prepareRelease")).toHaveLength(0);
    expect(controller?.getModel().issue?.code).toBe(
      "RELEASE_SNAPSHOT_INCOMPLETE",
    );
  });

  it("maps completion and block drafts to their dedicated commands", async () => {
    const mock = createMock({
      items: [item("item_1", "milestone_1", "in_progress")],
      milestones: [milestone("milestone_1")],
    });
    await connectReady(mock);

    controller?.actions.openDialog({
      type: "item-complete",
      itemId: "item_1",
    });
    controller?.actions.updateDraft("completion", {
      resolution: "duplicate",
      evidenceText: "https://example.test/one\n\nhttps://example.test/two\n",
      duplicateOf: " item_2 ",
    });
    await controller?.actions.submitCompletion();

    const completionInput = writeCall(mock, "transitionItem").args[2] as {
      to: string;
      completion: {
        resolution: string;
        evidenceRefs: readonly string[];
        duplicateOf: unknown;
      };
      expectedRevision: number;
    };
    expect(completionInput.to).toBe("done");
    expect(completionInput.completion.resolution).toBe("duplicate");
    expect(completionInput.completion.evidenceRefs).toEqual([
      "https://example.test/one",
      "https://example.test/two",
    ]);
    expect(completionInput.completion.duplicateOf).toBe("item_2");
    expect(completionInput.expectedRevision).toBe(3);
    expect(controller?.getModel().notice?.message).toBe("工作项已完成。");

    controller?.actions.openDialog({
      type: "item-block",
      itemId: "item_1",
      blocked: true,
    });
    controller?.actions.updateDraft("block", { reason: " waiting on review " });
    await controller?.actions.submitBlock();

    const blockInput = writeCall(mock, "blockItem").args[2] as {
      blocked: boolean;
      reason: unknown;
    };
    expect(blockInput.blocked).toBe(true);
    expect(blockInput.reason).toBe(" waiting on review ");
    expect(controller?.getModel().notice?.message).toBe("工作项已阻塞。");

    controller?.actions.openDialog({
      type: "item-block",
      itemId: "item_1",
      blocked: false,
    });
    await controller?.actions.submitBlock();
    expect(controller?.getModel().notice?.message).toBe("工作项已解除阻塞。");
  });

  it("supports brief and item transitions", async () => {
    const mock = createMock({
      items: [item("item_1", null, "todo")],
    });
    await connectReady(mock);

    await controller?.actions.transitionBrief("brief_1", "shaped");
    await controller?.actions.transitionItem("item_1", "in_progress");

    expect(writeCall(mock, "transitionBrief").args[2]).toMatchObject({
      to: "shaped",
      expectedRevision: 3,
    });
    expect(writeCall(mock, "transitionItem").args[2]).toMatchObject({
      to: "in_progress",
      expectedRevision: 4,
    });
    expect(controller?.getModel().notice?.message).toBe(
      "工作项已移至「进行中」。",
    );
  });

  it("notices a localized status label for brief transitions", async () => {
    const mock = createMock();
    await connectReady(mock);

    await controller?.actions.transitionBrief("brief_1", "shaped");
    expect(controller?.getModel().notice?.message).toBe(
      "前置资产已移至「已成形」。",
    );

    controller?.actions.openDialog({ type: "brief-create" });
    expect(controller?.getModel().notice).toBeNull();
  });

  it("auto-dismisses a transient notice and keeps the manual close working (I121)", async () => {
    vi.useFakeTimers();
    const mock = createMock();
    await connectReady(mock);
    const seen: (string | null)[] = [];
    controller?.subscribe((model) => {
      seen.push(model.notice?.message ?? null);
    });

    controller?.actions.openDialog({ type: "brief-create" });
    controller?.actions.updateDraft("brief", {
      title: "自动消失",
      statement: "提示不应永久停留。",
    });
    await controller?.actions.submitBrief();

    expect(controller?.getModel().notice?.message).toBe("前置资产已记录。");

    // Nothing disappears before the window elapses.
    vi.advanceTimersByTime(4999);
    expect(controller?.getModel().notice?.message).toBe("前置资产已记录。");

    vi.advanceTimersByTime(1);
    expect(controller?.getModel().notice).toBeNull();
    expect(seen).toContain(null);
  });

  it("replaces the notice instead of stacking expired ones (I121)", async () => {
    vi.useFakeTimers();
    const mock = createMock();
    await connectReady(mock);

    controller?.actions.openDialog({ type: "brief-create" });
    controller?.actions.updateDraft("brief", {
      title: "第一条",
      statement: "第一条提示。",
    });
    await controller?.actions.submitBrief();

    // A second notice replaces the first; the first clock must not clear it.
    controller?.actions.openDialog({ type: "milestone-create" });
    controller?.actions.updateDraft("milestone", { name: "第二条" });
    await controller?.actions.submitMilestone();

    expect(controller?.getModel().notice?.message).toBe("里程碑已创建。");
    vi.advanceTimersByTime(5000);
    expect(controller?.getModel().notice).toBeNull();

    // The manual close path is untouched by the automatic one.
    controller?.actions.openDialog({ type: "brief-create" });
    controller?.actions.updateDraft("brief", {
      title: "手动关闭",
      statement: "手动关闭仍然有效。",
    });
    await controller?.actions.submitBrief();
    expect(controller?.getModel().notice?.message).toBe("前置资产已记录。");
    controller?.actions.dismissFeedback();
    expect(controller?.getModel().notice).toBeNull();
  });

  it("serializes writes through busy and ignores a duplicate submit", async () => {
    let resolveWrite!: (result: ApiWriteResult) => void;
    const pending = new Promise<ApiWriteResult>((resolve) => {
      resolveWrite = resolve;
    });
    const mock = createMock({
      onWrite: (method) => {
        if (method === "captureBrief") {
          return pending;
        }
        return Promise.resolve(writeResult(3, { newRevision: 4 }));
      },
    });
    await connectReady(mock);
    controller?.actions.openDialog({ type: "brief-create" });
    controller?.actions.updateDraft("brief", {
      title: "Slow",
      statement: "Still one write.",
    });

    const first = controller?.actions.submitBrief();
    const second = controller?.actions.submitBrief();
    expect(controller?.getModel().busy).toBe("brief:create");
    expect(writeCalls(mock, "captureBrief")).toHaveLength(1);

    resolveWrite(writeResult(3, { newRevision: 4 }));
    await Promise.all([first, second]);
    expect(writeCalls(mock, "captureBrief")).toHaveLength(1);
    expect(controller?.getModel().busy).toBeNull();
  });

  it("never treats an idempotent replay newRevision as the project revision", async () => {
    const mock = createMock({
      onWrite: (_method, _args, state) =>
        Promise.resolve(
          writeResult(state.revision, {
            newRevision: 999,
            idempotentReplay: true,
          }),
        ),
    });
    await connectReady(mock);
    controller?.actions.openDialog({ type: "brief-create" });
    controller?.actions.updateDraft("brief", {
      title: "Replay",
      statement: "Old command.",
    });

    await controller?.actions.submitBrief();

    expect(controller?.getModel().snapshot?.revision).toBe(3);
    expect(controller?.getModel().busy).toBeNull();
  });

  it("does not let an in-flight write from the old project pollute a new project", async () => {
    let resolveWrite!: (result: ApiWriteResult) => void;
    const pendingWrite = new Promise<ApiWriteResult>((resolve) => {
      resolveWrite = resolve;
    });
    const revisions: Record<string, number> = { prj_1: 3, prj_2: 4 };
    const client = {
      getProject: (projectId: string) =>
        Promise.resolve({
          project: {
            id: projectId,
            tenantId: "tenant_1",
            name: `Project ${projectId}`,
            objective: null,
            createdAt: T0,
            updatedAt: T0,
          },
          revision: revisions[projectId] ?? 1,
        }),
      captureBrief: () => pendingWrite,
      listBriefs: () => Promise.resolve({ items: [], nextCursor: null }),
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

    controller = createConsoleController({
      clientFactory: () => client,
      idGenerator: () => "gen",
      now: () => new Date(T0),
    });
    await controller.actions.connect({
      apiBaseUrl: "https://pm.example.test",
      token: "test-token",
    });
    await controller.actions.openProject("prj_1");
    controller.actions.openDialog({ type: "brief-create" });
    controller.actions.updateDraft("brief", {
      title: "Old project",
      statement: "Must not land on prj_2.",
    });

    const write = controller.actions.submitBrief();
    // The dirty-draft guard intentionally blocks switching projects while the
    // drawer has edits; cancel explicitly to exercise the stale-write path.
    controller.actions.closeDialog();
    await controller.actions.openProject("prj_2");
    resolveWrite(writeResult(3));
    await write;

    const model = controller.getModel();
    expect(model.projectId).toBe("prj_2");
    expect(model.snapshot?.project.id).toBe("prj_2");
    expect(model.snapshot?.revision).toBe(4);
    expect(model.notice).toBeNull();
    expect(model.busy).toBeNull();
    expect(model.dialog).toBeNull();
  });
});

describe("console membership commands", () => {
  it("sends grant, change-role and revoke with the authoritative revision and an idempotency key", async () => {
    const mock = createMock({
      memberships: [membership("mem_owner01", "prn_owner", "owner")],
    });
    await connectReady(mock);
    expect(controller?.getModel().manageAccess).toBe("unknown");

    await controller?.actions.grantMembership("  prn_newcomer  ", "maintainer");

    const grant = writeCall(mock, "grantMembership");
    expect(grant.args[0]).toBe(PROJECT_ID);
    const grantInput = grant.args[1] as {
      principalId: string;
      role: string;
      expectedRevision: number;
      idempotencyKey: string;
    };
    expect(grantInput).toMatchObject({
      principalId: "prn_newcomer",
      role: "maintainer",
      expectedRevision: 3,
    });
    expect(grantInput.idempotencyKey).toMatch(/^idem_/u);
    expect(controller?.getModel().notice?.message).toBe("成员已授予。");
    // An accepted membership command is server evidence that the caller manages.
    expect(controller?.getModel().manageAccess).toBe("granted");
    expect(controller?.getModel().snapshot?.revision).toBe(4);

    await controller?.actions.changeMembershipRole(" mem_maint01 ", "viewer");
    const change = writeCall(mock, "changeMembershipRole");
    expect(change.args[1]).toBe("mem_maint01");
    const changeInput = change.args[2] as {
      role: string;
      expectedRevision: number;
      idempotencyKey: string;
    };
    expect(changeInput).toMatchObject({ role: "viewer", expectedRevision: 4 });
    expect(changeInput.idempotencyKey).toMatch(/^idem_/u);
    expect(controller?.getModel().notice?.message).toBe("成员角色已变更。");

    await controller?.actions.revokeMembership("mem_owner01");
    const revoke = writeCall(mock, "revokeMembership");
    expect(revoke.args[1]).toBe("mem_owner01");
    const revokeInput = revoke.args[2] as {
      expectedRevision: number;
      idempotencyKey: string;
    };
    expect(revokeInput.expectedRevision).toBe(5);
    expect(revokeInput.idempotencyKey).toMatch(/^idem_/u);
    expect(controller?.getModel().notice?.message).toBe("成员已撤销。");
    expect(controller?.getModel().busy).toBeNull();
  });

  it("rejects an empty principal or membership ID before any request", async () => {
    const mock = createMock();
    await connectReady(mock);

    await controller?.actions.grantMembership("   ", "viewer");
    expect(controller?.getModel().issue?.code).toBe("INVALID_INPUT");
    expect(controller?.getModel().issue?.message).toBe("主体 ID 为必填项。");

    await controller?.actions.changeMembershipRole("  ", "viewer");
    expect(controller?.getModel().issue?.code).toBe("INVALID_INPUT");
    expect(controller?.getModel().issue?.message).toBe("成员 ID 为必填项。");

    await controller?.actions.revokeMembership("  ");
    expect(controller?.getModel().issue?.code).toBe("INVALID_INPUT");

    expect(writeCalls(mock, "grantMembership")).toHaveLength(0);
    expect(writeCalls(mock, "changeMembershipRole")).toHaveLength(0);
    expect(writeCalls(mock, "revokeMembership")).toHaveLength(0);
  });

  it("states a 403 in place, never retries it, and records the denial as evidence", async () => {
    const mock = createMock({
      onMembershipWrite: () =>
        Promise.reject(
          new PmApiError({
            status: 403,
            code: "AUTHORIZATION_DENIED",
            message: "Only a project owner or maintainer may manage members.",
          }),
        ),
    });
    await connectReady(mock);

    await controller?.actions.grantMembership("prn_newcomer", "viewer");

    const model = controller?.getModel();
    expect(model?.issue?.code).toBe("AUTHORIZATION_DENIED");
    expect(model?.issue?.status).toBe(403);
    expect(model?.retryAvailable).toBe(false);
    expect(model?.busy).toBeNull();
    expect(model?.manageAccess).toBe("denied");
    // One attempt only: a 403 is an answer, not a transient failure.
    expect(writeCalls(mock, "grantMembership")).toHaveLength(1);
  });

  it("surfaces a last-owner rejection without treating it as a permission verdict", async () => {
    const mock = createMock({
      memberships: [membership("mem_owner01", "prn_owner", "owner")],
      onMembershipWrite: () =>
        Promise.reject(
          new PmApiError({
            status: 409,
            code: "LAST_OWNER_REQUIRED",
            message: "The project must keep at least one owner.",
          }),
        ),
    });
    await connectReady(mock);

    await controller?.actions.revokeMembership("mem_owner01");

    const model = controller?.getModel();
    expect(model?.issue?.code).toBe("LAST_OWNER_REQUIRED");
    expect(model?.conflict).toBeNull();
    expect(model?.retryAvailable).toBe(false);
    // The caller is a manager; the server refused this one command only.
    expect(model?.manageAccess).toBe("unknown");
    expect(writeCalls(mock, "revokeMembership")).toHaveLength(1);
  });

  it("keeps a 409 conflict in place with the server revision and clears it on refresh", async () => {
    let reject = true;
    const mock = createMock({
      memberships: [membership("mem_maint01", "prn_lead", "maintainer")],
      onMembershipWrite: (_method, _args, state) => {
        if (reject) {
          return Promise.reject(
            new PmApiError({
              status: 409,
              code: "REVISION_CONFLICT",
              message: "The project changed since it was read.",
              expectedRevision: state.revision,
              actualRevision: state.revision + 4,
            }),
          );
        }
        return Promise.resolve(
          membershipResult(
            state.revision,
            state.revision + 1,
            membership("mem_maint01", "prn_lead", "viewer"),
          ),
        );
      },
    });
    await connectReady(mock);

    await controller?.actions.changeMembershipRole("mem_maint01", "viewer");

    let model = controller?.getModel();
    expect(model?.conflict?.code).toBe("REVISION_CONFLICT");
    expect(model?.conflict?.actualRevision).toBe(7);
    expect(model?.issue).toBeNull();
    expect(model?.retryAvailable).toBe(false);
    // A conflict is not a permission verdict.
    expect(model?.manageAccess).toBe("unknown");
    expect(writeCalls(mock, "changeMembershipRole")).toHaveLength(1);

    await controller?.actions.refreshKeepDraft();
    expect(controller?.getModel().conflict).toBeNull();

    reject = false;
    await controller?.actions.changeMembershipRole("mem_maint01", "viewer");
    model = controller?.getModel();
    expect(model?.notice?.message).toBe("成员角色已变更。");
    expect(model?.manageAccess).toBe("granted");
    expect(writeCalls(mock, "changeMembershipRole")).toHaveLength(2);
  });

  it("keeps the project readable when the membership list is forbidden", async () => {
    const base = createMock({ items: [item("item_1", null, "todo")] });
    const client = {
      ...(base.client as unknown as Record<string, unknown>),
      listMemberships: () =>
        Promise.reject(
          new PmApiError({
            status: 403,
            code: "AUTHORIZATION_DENIED",
            message: "Not allowed to read memberships.",
          }),
        ),
      getConsoleSession: () =>
        Promise.resolve({
          principal: { kind: "user", displayName: "Test User" },
          session: { kind: "token", expiresAt: null },
          projects: [],
        }),
    } as unknown as PmClient;
    controller = createConsoleController({
      clientFactory: () => client,
      idGenerator: () => "gen",
      now: () => new Date(T0),
    });
    await controller.actions.connect({
      apiBaseUrl: "https://pm.example.test",
      token: "test-token",
    });
    await controller.actions.openProject(PROJECT_ID);

    const model = controller.getModel();
    // The rest of the project still loads; only the roster is missing.
    expect(model.snapshot?.project.id).toBe(PROJECT_ID);
    expect(model.items.records).toHaveLength(1);
    expect(model.memberships.records).toHaveLength(0);
    expect(model.manageAccess).toBe("denied");
  });
});

describe("governance writes (I033)", () => {
  it("records an audit-details 403 as denial without retry or degraded data", async () => {
    const mock = createMock({ auditReadStatus: 403 });
    await connectReady(mock);

    await controller?.actions.loadAuditDetails({}, "replace");

    const model = controller?.getModel();
    expect(model?.auditDetails.status).toBe("denied");
    expect(model?.auditDetails.records).toHaveLength(0);
    expect(model?.manageAccess).toBe("denied");
    expect(model?.retryAvailable).toBe(false);
  });
});

describe("release publish and discard", () => {
  function releaseMock(): MockClient {
    return createMock({
      revision: 7,
      milestones: [milestone("milestone_p")],
      items: [item("item_p", "milestone_p", "done")],
      releases: [release("release_p", "milestone_p", "2.0.0")],
    });
  }

  it("requires the typed version before publishing and then sends only the revision", async () => {
    const mock = releaseMock();
    await connectReady(mock);
    expect(controller?.getModel().capabilities?.role).toBe("owner");

    controller?.actions.openDialog({
      type: "release-publish",
      releaseId: "release_p",
    });
    controller?.actions.updateDraft("releasePublish", { confirmation: "9.9.9" });
    await controller?.actions.submitPublish();
    expect(writeCalls(mock, "publishRelease")).toHaveLength(0);
    expect(controller?.getModel().issue?.code).toBe(
      "PUBLISH_CONFIRMATION_MISMATCH",
    );

    controller?.actions.updateDraft("releasePublish", { confirmation: "2.0.0" });
    await controller?.actions.submitPublish();

    const call = writeCall(mock, "publishRelease");
    expect(call.args[0]).toBe(PROJECT_ID);
    expect(call.args[1]).toBe("release_p");
    const input = call.args[2] as {
      expectedRevision: number;
      idempotencyKey: string;
    };
    expect(input.expectedRevision).toBe(7);
    expect(input.idempotencyKey).toMatch(/^idem_/u);
    expect(Object.keys(input).sort()).toEqual([
      "expectedRevision",
      "idempotencyKey",
    ]);

    const model = controller?.getModel();
    expect(model?.dialog).toBeNull();
    expect(model?.notice?.message).toContain("2.0.0");
    expect(model?.snapshot?.revision).toBe(8);
  });

  it("only publishes a prepared slice", async () => {
    const mock = createMock({
      revision: 4,
      milestones: [milestone("milestone_p")],
      releases: [release("release_p", "milestone_p", "2.0.0", "published")],
    });
    await connectReady(mock);
    controller?.actions.openDialog({
      type: "release-publish",
      releaseId: "release_p",
    });
    controller?.actions.updateDraft("releasePublish", { confirmation: "2.0.0" });
    await controller?.actions.submitPublish();
    expect(writeCalls(mock, "publishRelease")).toHaveLength(0);
    expect(controller?.getModel().issue?.code).toBe("RELEASE_NOT_PREPARED");
  });

  it("discards a prepared slice and closes the confirmation", async () => {
    const mock = releaseMock();
    await connectReady(mock);
    controller?.actions.openDialog({
      type: "release-discard",
      releaseId: "release_p",
    });
    await controller?.actions.discardRelease("release_p");

    const call = writeCall(mock, "discardRelease");
    expect(call.args[1]).toBe("release_p");
    const model = controller?.getModel();
    expect(model?.dialog).toBeNull();
    expect(model?.notice?.message).toContain("取消");
  });
});

describe("console agent self-service", () => {
  it("loads the caller's own agents without touching the project revision", async () => {
    const mock = createMock({ agents: [agent("agent_1")] });
    await connectReady(mock);
    await controller?.actions.loadAgents();

    const model = controller?.getModel();
    expect(model?.agents.status).toBe("ready");
    expect(model?.agents.records.map((entry) => entry.agentId)).toEqual([
      "agent_1",
    ]);
    expect(mock.state.writes).toHaveLength(0);
  });

  it("states a forbidden roster instead of faking an empty list", async () => {
    const mock = createMock({ listAgentsStatus: 403 });
    await connectReady(mock);
    await controller?.actions.loadAgents();

    const model = controller?.getModel();
    expect(model?.agents.status).toBe("forbidden");
    expect(model?.agents.records).toHaveLength(0);
    expect(model?.issue?.status).toBe(403);
  });

  it("creates an agent with a trimmed name and reloads the roster", async () => {
    const mock = createMock();
    await connectReady(mock);
    await controller?.actions.loadAgents();
    await controller?.actions.createAgent("  我的 Agent  ");

    expect(mock.state.agentCalls[0]).toEqual({
      method: "createAgent",
      args: [{ displayName: "我的 Agent" }],
    });
    const model = controller?.getModel();
    expect(model?.busy).toBeNull();
    expect(model?.notice?.message).toContain("我的 Agent");
    expect(model?.agents.records.map((entry) => entry.displayName)).toEqual([
      "我的 Agent",
    ]);
  });

  it("rejects an empty display name before any request", async () => {
    const mock = createMock();
    await connectReady(mock);
    await controller?.actions.createAgent("   ");

    expect(mock.state.agentCalls).toHaveLength(0);
    expect(controller?.getModel().issue?.code).toBe("INVALID_INPUT");
  });

  it("keeps the one-time token in memory until dismissed", async () => {
    const mock = createMock({ agents: [agent("agent_1")] });
    await connectReady(mock);
    await controller?.actions.loadAgents();
    await controller?.actions.issueAgentCredential("agent_1");

    const issued = controller?.getModel().issuedCredential;
    expect(issued?.agentId).toBe("agent_1");
    expect(issued?.agentName).toBe("Agent agent_1");
    expect(issued?.token).toContain("agt-issued-1_");
    expect(controller?.getModel().notice?.message).toBe("已签发凭据。");

    controller?.actions.dismissIssuedCredential();
    expect(controller?.getModel().issuedCredential).toBeNull();
  });

  it("revokes a credential and reloads the roster", async () => {
    const mock = createMock({ agents: [agent("agent_1")] });
    await connectReady(mock);
    await controller?.actions.loadAgents();
    await controller?.actions.revokeAgentCredential("agent_1", "agt-cred-1");

    expect(mock.state.agentCalls).toEqual([
      { method: "revokeAgentCredential", args: ["agent_1", "agt-cred-1"] },
    ]);
    expect(controller?.getModel().notice?.message).toBe("凭据已撤销。");
  });

  it("surfaces an issuance failure in place and keeps no token", async () => {
    const mock = createMock({
      agents: [agent("agent_1")],
      issueAgentStatus: 400,
    });
    await connectReady(mock);
    await controller?.actions.loadAgents();
    await controller?.actions.issueAgentCredential("agent_1");

    const model = controller?.getModel();
    expect(model?.busy).toBeNull();
    expect(model?.issue?.status).toBe(400);
    expect(model?.issuedCredential).toBeNull();
  });
});

describe("console user-level auth and agent governance (agent credentials)", () => {
  it("reports a review-mode agent creation as a pending application", async () => {
    const mock = createMock({ createAgentResult: "pending" });
    await connectReady(mock);
    await controller?.actions.loadAgents();
    await controller?.actions.createAgent("CI 代理");

    const model = controller?.getModel();
    expect(model?.busy).toBeNull();
    expect(model?.notice?.message).toContain("审核");
    expect(model?.agents.records).toHaveLength(0);
  });

  it("issues, rotates and revokes user credentials with one-time plaintext", async () => {
    const mock = createMock({
      userCredentials: [userCredential("ucr_1", "公司笔记本")],
    });
    await connectReady(mock);
    await controller?.actions.loadUserCredentials();
    expect(
      controller?.getModel().userCredentials.records.map(
        (record) => record.credentialId,
      ),
    ).toEqual(["ucr_1"]);

    await controller?.actions.issueUserCredential("  公司笔记本  ");
    expect(mock.state.agentCalls[0]).toEqual({
      method: "issueUserCredential",
      args: [{ label: "公司笔记本" }],
    });
    const issued = controller?.getModel().issuedUserCredential;
    expect(issued?.label).toBe("公司笔记本");
    expect(issued?.token).toContain("uat-ucr_issued_1_");
    expect(controller?.getModel().notice?.message).toBe("已签发用户凭据。");

    await controller?.actions.rotateUserCredential("ucr_1", " 新标签 ");
    expect(mock.state.agentCalls[1]).toEqual({
      method: "rotateUserCredential",
      args: ["ucr_1", { label: "新标签" }],
    });
    const rotated = controller?.getModel().issuedUserCredential;
    expect(rotated?.rotated).toBe(true);
    expect(rotated?.label).toBe("新标签");

    controller?.actions.dismissIssuedUserCredential();
    expect(controller?.getModel().issuedUserCredential).toBeNull();

    await controller?.actions.revokeUserCredential("ucr_1");
    expect(mock.state.agentCalls[2]).toEqual({
      method: "revokeUserCredential",
      args: ["ucr_1"],
    });
    expect(controller?.getModel().notice?.message).toBe("用户凭据已撤销。");
  });

  it("rejects an empty device label before any request", async () => {
    const mock = createMock();
    await connectReady(mock);
    await controller?.actions.issueUserCredential("   ");

    expect(mock.state.agentCalls).toHaveLength(0);
    expect(controller?.getModel().issue?.code).toBe("INVALID_INPUT");
  });

  it("marks a forbidden user credential list instead of faking empty", async () => {
    const mock = createMock({ listUserCredentialsStatus: 403 });
    await connectReady(mock);
    await controller?.actions.loadUserCredentials();

    const model = controller?.getModel();
    expect(model?.userCredentials.status).toBe("forbidden");
    expect(model?.userCredentials.records).toHaveLength(0);
    expect(model?.issue?.status).toBe(403);
  });

  it("freezes and unfreezes an agent through the governance endpoints", async () => {
    const mock = createMock({ agents: [agent("agent_1")] });
    await connectReady(mock);
    await controller?.actions.loadAgents();
    await controller?.actions.setAgentFrozen("agent_1", true);

    expect(mock.state.agentCalls[0]).toEqual({
      method: "freezeAgent",
      args: ["agent_1"],
    });
    expect(controller?.getModel().agents.records[0]?.frozenAt).toBe(T0);

    await controller?.actions.setAgentFrozen("agent_1", false);
    expect(mock.state.agentCalls[1]).toEqual({
      method: "unfreezeAgent",
      args: ["agent_1"],
    });
    expect(controller?.getModel().agents.records[0]?.frozenAt).toBeNull();
  });

  it("loads tenant governance and states 403 as forbidden", async () => {
    const ready = createMock({
      governancePolicy: "review",
      agentApplications: [agentApplication("app_1", "CI 审查代理")],
    });
    await connectReady(ready);
    await controller?.actions.loadAgentGovernance();

    const governance = controller?.getModel().agentGovernance;
    expect(governance?.status).toBe("ready");
    expect(governance?.policy).toBe("review");
    expect(governance?.applications.map((entry) => entry.applicationId)).toEqual([
      "app_1",
    ]);

    const denied = createMock({ governanceStatus: 403 });
    await connectReady(denied);
    await controller?.actions.loadAgentGovernance();
    const model = controller?.getModel();
    expect(model?.agentGovernance.status).toBe("forbidden");
    expect(model?.agentGovernance.policy).toBeNull();
    expect(model?.issue).toBeNull();
  });

  it("switches the registration policy and decides applications", async () => {
    const mock = createMock({
      governancePolicy: "auto",
      agentApplications: [agentApplication("app_1", "CI 审查代理")],
    });
    await connectReady(mock);
    await controller?.actions.loadAgentGovernance();

    await controller?.actions.updateAgentPolicy("review");
    expect(mock.state.policy).toBe("review");
    expect(mock.state.agentCalls).toContainEqual({
      method: "updateAgentRegistrationPolicy",
      args: ["review"],
    });
    expect(controller?.getModel().agentGovernance.policy).toBe("review");
    expect(controller?.getModel().notice?.message).toContain("审核制");

    await controller?.actions.decideAgentApplication("app_1", "approve");
    expect(mock.state.agentCalls).toContainEqual({
      method: "approveAgentApplication",
      args: ["app_1"],
    });
    expect(controller?.getModel().notice?.message).toBe("已批准申请。");
    expect(
      controller?.getModel().agentGovernance.applications,
    ).toHaveLength(0);

    await controller?.actions.decideAgentApplication("app_2", "reject");
    expect(mock.state.agentCalls).toContainEqual({
      method: "rejectAgentApplication",
      args: ["app_2"],
    });
    expect(controller?.getModel().notice?.message).toBe("已驳回申请。");
  });
});
