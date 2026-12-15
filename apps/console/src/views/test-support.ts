/**
 * Deterministic fixtures and action recorders for Console component tests.
 * Not imported by the production UI; it only constructs DTO-shaped objects.
 */
import type {
  AgentAuthorizePort,
  ConsoleActions,
  ConsoleModel,
  DraftKind,
  ConsoleDrafts,
} from "../contracts.js";
import { emptyDrafts } from "../contracts.js";
import type {
  ApiAgent,
  ApiAgentApplication,
  ApiAuditEventDetailsRecord,
  ApiAuditEventRecord,
  ApiBrief,
  ApiDecision,
  ApiEntityRecord,
  ApiEntityType,
  ApiItem,
  ApiMembershipListItem,
  ApiMilestone,
  ApiRelease,
  ApiUserCredential,
} from "@pm-platform/sdk";

export const PROJECT_ID = "prj_fixture01";
export const CREATED_AT = "2026-11-01T09:00:00.000Z";
export const UPDATED_AT = "2026-11-28T16:20:00.000Z";

export interface ProjectFixture {
  readonly id: string;
  readonly tenantId: string;
  readonly name: string;
  readonly objective: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export const PROJECT_FIXTURE: ProjectFixture = {
  id: PROJECT_ID,
  tenantId: "tnt_fixture",
  name: "PM Platform",
  objective: "From first thought to a deliberate release.",
  createdAt: CREATED_AT,
  updatedAt: UPDATED_AT,
};

export function makeBrief(
  overrides: Partial<ApiBrief> & Pick<ApiBrief, "id" | "title">,
): ApiBrief {
  return {
    statement: "The original words, kept verbatim.",
    summary: null,
    status: "captured",
    expectations: [],
    itemIds: [],
    decisionIds: [],
    milestoneId: null,
    createdAt: CREATED_AT,
    updatedAt: UPDATED_AT,
    ...overrides,
  };
}

export function makeItem(
  overrides: Partial<ApiItem> & Pick<ApiItem, "id" | "title">,
): ApiItem {
  return {
    kind: "task",
    status: "todo",
    priority: "medium",
    objective: null,
    parentId: null,
    originBriefId: null,
    dependencies: [],
    milestoneId: null,
    branch: null,
    acceptance: [],
    blocked: false,
    blockReason: null,
    completion: null,
    createdAt: CREATED_AT,
    updatedAt: UPDATED_AT,
    ...overrides,
  };
}

export function makeMilestone(
  overrides: Partial<ApiMilestone> & Pick<ApiMilestone, "id" | "name">,
): ApiMilestone {
  return {
    objective: null,
    targetDate: null,
    status: "open",
    createdAt: CREATED_AT,
    updatedAt: UPDATED_AT,
    ...overrides,
  };
}

export function makeRelease(
  overrides: Partial<ApiRelease> & Pick<ApiRelease, "id" | "milestoneId" | "version">,
): ApiRelease {
  return {
    tag: `v${overrides.version}`,
    notes: null,
    status: "prepared",
    includedItemIds: [],
    excludedItems: [],
    createdAt: CREATED_AT,
    updatedAt: UPDATED_AT,
    ...overrides,
  };
}

export function makeDecision(
  overrides: Partial<ApiDecision> & Pick<ApiDecision, "id" | "title">,
): ApiDecision {
  return {
    rationale: "Because the constraints made the alternative worse.",
    status: "accepted",
    decidedAt: CREATED_AT,
    createdAt: CREATED_AT,
    updatedAt: UPDATED_AT,
    ...overrides,
  };
}

export function makeAuditEvent(  overrides: Partial<ApiAuditEventRecord> &
    Pick<ApiAuditEventRecord, "sequence" | "revision" | "action">,
): ApiAuditEventRecord {
  return {
    eventId: `evt_${String(overrides.sequence).padStart(3, "0")}`,
    projectId: PROJECT_ID,
    actor: {
      actorId: "prn_fixture",
      actorKind: "user",
      onBehalfOf: null,
    },
    entityType: null,
    entityId: null,
    occurredAt: CREATED_AT,
    ...overrides,
  };
}

export function entityRecords<T extends { readonly id: string }>(
  entityType: ApiEntityType,
  entries: readonly T[],
): ApiEntityRecord<T>[] {
  return entries.map((data) => ({
    projectId: PROJECT_ID,
    entityType,
    entityId: data.id,
    data,
    createdAt: CREATED_AT,
    updatedAt: UPDATED_AT,
    version: 1,
  }));
}

export function auditRecords(
  entries: readonly ApiAuditEventRecord[],
): ApiAuditEventRecord[] {
  return [...entries];
}

export function membershipRecords(
  entries: readonly ApiMembershipListItem[],
): ApiMembershipListItem[] {
  return [...entries];
}

export function makeMembership(
  overrides: Partial<ApiMembershipListItem> &
    Pick<ApiMembershipListItem, "id" | "principalId" | "role">,
): ApiMembershipListItem {
  return {
    tenantId: "tnt_fixture",
    projectId: PROJECT_ID,
    status: "active",
    createdAt: CREATED_AT,
    updatedAt: UPDATED_AT,
    revokedAt: null,
    ...overrides,
  };
}

export function emptyCollection(): {
  records: readonly never[];
  complete: true;
} {
  return { records: [], complete: true };
}

export const SAMPLE_BRIEFS: readonly ApiBrief[] = [
  makeBrief({
    id: "brief_brief01",
    title: "A reliable delivery stream",
    statement:
      "We need one quiet place where a raw idea can become a deliberate release without losing its original words.",
    summary: "One console, one thread, no duplicated project facts.",
    status: "shaped",
    expectations: [
      {
        id: "exp_01",
        description: "The original statement stays readable after adoption.",
        kind: "outcome",
      },
      {
        id: "exp_02",
        description: "No second source of project truth in the browser.",
        kind: "constraint",
      },
    ],
    itemIds: ["item_item01"],
    decisionIds: ["dec_01"],
    milestoneId: "milestone_m2",
  }),
  makeBrief({
    id: "brief_brief02",
    title: "Conflict without panic",
    statement:
      "When the project moves underneath a form, keep every character and explain the revision plainly.",
    summary: "Draft-first conflict recovery.",
    status: "discussing",
    expectations: [],
    milestoneId: "milestone_m2",
  }),
  makeBrief({
    id: "brief_brief03",
    title: "An editorial audit trail",
    statement: "Activity should read like a margin note, not a database dump.",
    status: "adopted",
    itemIds: ["item_item03"],
  }),
];

export const SAMPLE_ITEMS: readonly ApiItem[] = [
  makeItem({
    id: "item_item01",
    title: "Unified console core flow",
    kind: "feature",
    status: "in_progress",
    priority: "high",
    objective: "Connect Brief, Item and Milestone in one visible thread.",
    originBriefId: "brief_brief01",
    milestoneId: "milestone_m2",
    branch: "feature/console-core",
    dependencies: ["item_item03"],
    acceptance: [
      { id: "ac_01", description: "Overview renders the delivery thread." },
      { id: "ac_02", description: "Drawers preserve drafts on conflict." },
    ],
  }),
  makeItem({
    id: "item_item02",
    title: "Review release partition",
    kind: "task",
    status: "todo",
    priority: "medium",
    milestoneId: "milestone_m2",
    dependencies: ["item_item01"],
  }),
  makeItem({
    id: "item_item03",
    title: "HTTP API and shared SDK",
    kind: "feature",
    status: "done",
    priority: "high",
    milestoneId: "milestone_m2",
    completion: {
      resolution: "completed",
      evidenceRefs: ["tests/contract/sdk-api.test.ts", "tests/integration/http-api.test.ts"],
      duplicateOf: null,
      closedAt: UPDATED_AT,
    },
  }),
  makeItem({
    id: "item_item04",
    title: "Portable audit projection",
    kind: "task",
    status: "done",
    priority: "medium",
    milestoneId: "milestone_m2",
    completion: {
      resolution: "completed",
      evidenceRefs: ["tests/contract/server-api.test.ts"],
      duplicateOf: null,
      closedAt: UPDATED_AT,
    },
  }),
  makeItem({
    id: "item_item05",
    title: "Legacy importer follow-up",
    kind: "chore",
    status: "cancelled",
    priority: "low",
    milestoneId: "milestone_m3",
  }),
  makeItem({
    id: "item_item06",
    title: "Blocker: waiting on identity review",
    kind: "task",
    status: "todo",
    priority: "urgent",
    milestoneId: "milestone_m2",
    blocked: true,
    blockReason: "Waiting for the independent identity review to close.",
  }),
];

export const SAMPLE_MILESTONES: readonly ApiMilestone[] = [
  makeMilestone({
    id: "milestone_m2",
    name: "M2 · Console & connectivity",
    objective: "One shared workflow across every surface.",
    targetDate: "2026-12-18T00:00:00.000Z",
    status: "open",
  }),
  makeMilestone({
    id: "milestone_m3",
    name: "M3 · Host integrations",
    objective: "MCP and host adapters on the same spine.",
    status: "open",
  }),
  makeMilestone({
    id: "milestone_m1",
    name: "M1 · Delivery core",
    objective: "Storage, identity and the HTTP contract.",
    targetDate: "2026-11-14T00:00:00.000Z",
    status: "released",
  }),
];

export const SAMPLE_RELEASES: readonly ApiRelease[] = [
  makeRelease({
    id: "release_rel01",
    milestoneId: "milestone_m1",
    version: "1.0.0",
    tag: "v1.0.0",
    notes: "The first deliberate slice: storage, identity, HTTP and SDK.",
    status: "published",
    includedItemIds: ["item_item03", "item_item04"],
  }),
  makeRelease({
    id: "release_rel02",
    milestoneId: "milestone_m2",
    version: "1.1.0",
    notes: "Console candidate — still owned by the delivery lead.",
    includedItemIds: ["item_item03"],
    excludedItems: [
      {
        itemId: "item_item01",
        reason: "Console verification is still in progress.",
      },
    ],
  }),
];

export const SAMPLE_ACTIVITY: readonly ApiAuditEventRecord[] = [
  makeAuditEvent({
    sequence: 104,
    revision: 104,
    action: "release.prepare",
    entityType: "release",
    entityId: "release_rel02",
    actor: { actorId: "prn_lead", actorKind: "user", onBehalfOf: null },
  }),
  makeAuditEvent({
    sequence: 103,
    revision: 103,
    action: "item.write",
    entityType: "item",
    entityId: "item_item01",
    actor: { actorId: "prn_agent", actorKind: "agent", onBehalfOf: null },
  }),
  makeAuditEvent({
    sequence: 102,
    revision: 102,
    action: "milestone.write",
    entityType: "milestone",
    entityId: "milestone_m2",
    actor: { actorId: "prn_lead", actorKind: "user", onBehalfOf: null },
  }),
];

export const SAMPLE_DECISIONS: readonly ApiDecision[] = [
  makeDecision({
    id: "dec_01",
    title: "The console renders entities as React text only",
    rationale:
      "Entity content may contain angle brackets; rendering it as markup would turn stored text into an injection surface.",
    status: "accepted",
    decidedAt: "2026-11-20T00:00:00.000Z",
  }),
  makeDecision({
    id: "dec_02",
    title: "Open a candidate release before the console ships",
    rationale: "The release partition needs one visible owner before it is cut.",
    status: "proposed",
    decidedAt: "2026-11-28T00:00:00.000Z",
  }),
  makeDecision({
    id: "dec_03",
    title: "Keep a second project fact source in the browser",
    rationale: "It was believed to speed up first paint.",
    status: "superseded",
    decidedAt: "2026-11-05T00:00:00.000Z",
  }),
];

export const SAMPLE_MEMBERSHIPS: readonly ApiMembershipListItem[] = [
  makeMembership({
    id: "mem_owner01",
    principalId: "prn_owner",
    principalDisplayName: "Owner One",
    principalKind: "user",
    role: "owner",
  }),
  makeMembership({
    id: "mem_maint01",
    principalId: "prn_lead",
    role: "maintainer",
  }),
  makeMembership({
    id: "mem_contrib01",
    principalId: "prn_agent",
    role: "agent",
  }),
  makeMembership({
    id: "mem_revoked01",
    principalId: "prn_gone",
    role: "viewer",
    status: "revoked",
    revokedAt: UPDATED_AT,
  }),
];

export function sampleDrafts(): ConsoleDrafts {
  return emptyDrafts(() => "fixture");
}

export interface ActionCallLog {
  readonly connect: Array<Parameters<ConsoleActions["connect"]>>;
  readonly disconnect: number[];
  readonly openProject: Array<Parameters<ConsoleActions["openProject"]>>;
  readonly bootstrapProject: Array<Parameters<ConsoleActions["bootstrapProject"]>>;
  readonly navigate: Array<Parameters<ConsoleActions["navigate"]>>;
  readonly refresh: number[];
  readonly refreshKeepDraft: number[];
  readonly openDialog: Array<Parameters<ConsoleActions["openDialog"]>>;
  readonly closeDialog: number[];
  readonly updateDraft: Array<{ kind: DraftKind; patch: Record<string, unknown> }>;
  readonly submitBrief: number[];
  readonly submitItem: number[];
  readonly submitMilestone: number[];
  readonly cancelMilestone: Array<Parameters<ConsoleActions["cancelMilestone"]>>;
  readonly submitRelease: number[];
  readonly submitPublish: number[];
  readonly discardRelease: Array<Parameters<ConsoleActions["discardRelease"]>>;
  readonly submitCompletion: number[];
  readonly submitBlock: number[];
  readonly submitDecision: Array<Parameters<ConsoleActions["submitDecision"]>>;
  readonly supersedeDecision: Array<Parameters<ConsoleActions["supersedeDecision"]>>;
  readonly grantMembership: Array<Parameters<ConsoleActions["grantMembership"]>>;
  readonly changeMembershipRole: Array<Parameters<ConsoleActions["changeMembershipRole"]>>;
  readonly revokeMembership: Array<Parameters<ConsoleActions["revokeMembership"]>>;
  readonly loadAuditDetails: Array<Parameters<ConsoleActions["loadAuditDetails"]>>;
  readonly loadBriefEntries: Array<Parameters<ConsoleActions["loadBriefEntries"]>>;
  readonly appendBriefEntry: Array<Parameters<ConsoleActions["appendBriefEntry"]>>;
  readonly loadEntityHistory: Array<Parameters<ConsoleActions["loadEntityHistory"]>>;
  readonly loadAgents: number[];
  readonly createAgent: Array<Parameters<ConsoleActions["createAgent"]>>;
  readonly issueAgentCredential: Array<
    Parameters<ConsoleActions["issueAgentCredential"]>
  >;
  readonly revokeAgentCredential: Array<
    Parameters<ConsoleActions["revokeAgentCredential"]>
  >;
  readonly dismissIssuedCredential: number[];
  readonly loadUserCredentials: number[];
  readonly issueUserCredential: Array<
    Parameters<ConsoleActions["issueUserCredential"]>
  >;
  readonly rotateUserCredential: Array<
    Parameters<ConsoleActions["rotateUserCredential"]>
  >;
  readonly revokeUserCredential: Array<
    Parameters<ConsoleActions["revokeUserCredential"]>
  >;
  readonly dismissIssuedUserCredential: number[];
  readonly setAgentFrozen: Array<Parameters<ConsoleActions["setAgentFrozen"]>>;
  readonly loadAgentGovernance: number[];
  readonly updateAgentPolicy: Array<Parameters<ConsoleActions["updateAgentPolicy"]>>;
  readonly decideAgentApplication: Array<
    Parameters<ConsoleActions["decideAgentApplication"]>
  >;
  readonly transitionBrief: Array<Parameters<ConsoleActions["transitionBrief"]>>;
  readonly transitionItem: Array<Parameters<ConsoleActions["transitionItem"]>>;
  readonly loadAgentAuthorizeContext: Array<
    Parameters<ConsoleActions["loadAgentAuthorizeContext"]>
  >;
  readonly authorizeAgent: Array<Parameters<ConsoleActions["authorizeAgent"]>>;
  readonly joinProjectWithAgent: Array<
    Parameters<ConsoleActions["joinProjectWithAgent"]>
  >;
  readonly retryMutation: number[];
  readonly dismissFeedback: number[];
}

export interface ActionRecorder {
  readonly actions: ConsoleActions;
  readonly calls: ActionCallLog;
}

export function createActions(options: {
  /** Fake authorization transport; absent means every call answers an error. */
  readonly agentAuthorize?: AgentAuthorizePort;
} = {}): ActionRecorder {
  const agentAuthorize = options.agentAuthorize;
  const calls: ActionCallLog = {
    connect: [],
    disconnect: [],
    openProject: [],
    bootstrapProject: [],
    navigate: [],
    refresh: [],
    refreshKeepDraft: [],
    openDialog: [],
    closeDialog: [],
    updateDraft: [],
    submitBrief: [],
    submitItem: [],
    submitMilestone: [],
    cancelMilestone: [],
    submitRelease: [],
    submitPublish: [],
    discardRelease: [],
    submitCompletion: [],
    submitBlock: [],
    submitDecision: [],
    supersedeDecision: [],
    grantMembership: [],
    changeMembershipRole: [],
    revokeMembership: [],
    loadAuditDetails: [],
    loadAgents: [],
    createAgent: [],
    issueAgentCredential: [],
    revokeAgentCredential: [],
    dismissIssuedCredential: [],
    loadUserCredentials: [],
    issueUserCredential: [],
    rotateUserCredential: [],
    revokeUserCredential: [],
    dismissIssuedUserCredential: [],
    setAgentFrozen: [],
    loadAgentGovernance: [],
    updateAgentPolicy: [],
    decideAgentApplication: [],
    transitionBrief: [],
    loadBriefEntries: [],
    appendBriefEntry: [],
    loadEntityHistory: [],
    transitionItem: [],
    loadAgentAuthorizeContext: [],
    authorizeAgent: [],
    joinProjectWithAgent: [],
    retryMutation: [],
    dismissFeedback: [],
  };

  const settle = (): Promise<void> => Promise.resolve();
  const recordDraft: ConsoleActions["updateDraft"] = (kind, patch) => {
    calls.updateDraft.push({
      kind,
      patch: { ...patch },
    });
  };

  const actions: ConsoleActions = {
    connect: (input) => {
      calls.connect.push([input]);
      return settle();
    },
    restoreSession: () => settle(),
    loadBriefEntries: (briefId) => {
      calls.loadBriefEntries.push([briefId]);
      return Promise.resolve([]);
    },
    appendBriefEntry: (briefId, input) => {
      calls.appendBriefEntry.push([briefId, input]);
      return settle();
    },
    loadEntityHistory: (entityType, entityId) => {
      calls.loadEntityHistory.push([entityType, entityId]);
      return Promise.resolve([]);
    },
    probeTenantAdmin: () => settle(),
    probeDeploymentProfile: () => settle(),
    disconnect: () => {
      calls.disconnect.push(1);
    },
    openProject: (projectId) => {
      calls.openProject.push([projectId]);
      return settle();
    },
    bootstrapProject: (draft) => {
      calls.bootstrapProject.push([draft]);
      return settle();
    },
    navigate: (hash) => {
      calls.navigate.push([hash]);
    },
    refresh: () => {
      calls.refresh.push(1);
      return settle();
    },
    refreshKeepDraft: () => {
      calls.refreshKeepDraft.push(1);
      return settle();
    },
    openDialog: (dialog) => {
      calls.openDialog.push([dialog]);
    },
    closeDialog: () => {
      calls.closeDialog.push(1);
    },
    updateDraft: recordDraft,
    submitBrief: () => {
      calls.submitBrief.push(1);
      return settle();
    },
    submitItem: () => {
      calls.submitItem.push(1);
      return settle();
    },
    submitMilestone: () => {
      calls.submitMilestone.push(1);
      return settle();
    },
    cancelMilestone: (milestoneId) => {
      calls.cancelMilestone.push([milestoneId]);
      return settle();
    },
    submitRelease: () => {
      calls.submitRelease.push(1);
      return settle();
    },
    submitPublish: () => {
      calls.submitPublish.push(1);
      return settle();
    },
    discardRelease: (releaseId) => {
      calls.discardRelease.push([releaseId]);
      return settle();
    },
    submitCompletion: () => {
      calls.submitCompletion.push(1);
      return settle();
    },
    submitBlock: () => {
      calls.submitBlock.push(1);
      return settle();
    },
    submitDecision: (draft) => {
      calls.submitDecision.push([draft]);
      return settle();
    },
    supersedeDecision: (decisionId) => {
      calls.supersedeDecision.push([decisionId]);
      return settle();
    },
    grantMembership: (principalId, role) => {
      calls.grantMembership.push([principalId, role]);
      return settle();
    },
    changeMembershipRole: (membershipId, role) => {
      calls.changeMembershipRole.push([membershipId, role]);
      return settle();
    },
    revokeMembership: (membershipId) => {
      calls.revokeMembership.push([membershipId]);
      return settle();
    },
    loadAuditDetails: (query, mode) => {
      calls.loadAuditDetails.push([query, mode]);
      return settle();
    },
    loadAgents: () => {
      calls.loadAgents.push(1);
      return settle();
    },
    createAgent: (displayName) => {
      calls.createAgent.push([displayName]);
      return settle();
    },
    issueAgentCredential: (agentId) => {
      calls.issueAgentCredential.push([agentId]);
      return settle();
    },
    revokeAgentCredential: (agentId, credentialId) => {
      calls.revokeAgentCredential.push([agentId, credentialId]);
      return settle();
    },
    dismissIssuedCredential: () => {
      calls.dismissIssuedCredential.push(1);
    },
    loadUserCredentials: () => {
      calls.loadUserCredentials.push(1);
      return settle();
    },
    issueUserCredential: (label) => {
      calls.issueUserCredential.push([label]);
      return settle();
    },
    rotateUserCredential: (credentialId, label) => {
      calls.rotateUserCredential.push([credentialId, label]);
      return settle();
    },
    revokeUserCredential: (credentialId) => {
      calls.revokeUserCredential.push([credentialId]);
      return settle();
    },
    dismissIssuedUserCredential: () => {
      calls.dismissIssuedUserCredential.push(1);
    },
    setAgentFrozen: (agentId, frozen) => {
      calls.setAgentFrozen.push([agentId, frozen]);
      return settle();
    },
    loadAgentGovernance: () => {
      calls.loadAgentGovernance.push(1);
      return settle();
    },
    updateAgentPolicy: (policy) => {
      calls.updateAgentPolicy.push([policy]);
      return settle();
    },
    decideAgentApplication: (applicationId, decision) => {
      calls.decideAgentApplication.push([applicationId, decision]);
      return settle();
    },
    transitionBrief: (briefId, to) => {
      calls.transitionBrief.push([briefId, to]);
      return settle();
    },
    transitionItem: (itemId, to) => {
      calls.transitionItem.push([itemId, to]);
      return settle();
    },
    loadAgentAuthorizeContext: (request) => {
      calls.loadAgentAuthorizeContext.push([request]);
      return (
        agentAuthorize?.loadContext(request) ??
        Promise.resolve({
          kind: "error" as const,
          message: "测试未提供授权上下文。",
        })
      );
    },
    authorizeAgent: (input) => {
      calls.authorizeAgent.push([input]);
      return (
        agentAuthorize?.authorize(input) ??
        Promise.resolve({
          kind: "error" as const,
          message: "测试未提供授权签发。",
        })
      );
    },
    joinProjectWithAgent: (input) => {
      calls.joinProjectWithAgent.push([input]);
      return (
        agentAuthorize?.joinProject(input) ??
        Promise.resolve({ ok: false as const, message: "测试未提供授权端口。" })
      );
    },
    retryMutation: () => {
      calls.retryMutation.push(1);
      return settle();
    },
    dismissFeedback: () => {
      calls.dismissFeedback.push(1);
    },
  };

  return { actions, calls };
}

export interface ReadyModelOptions {
  readonly phase?: ConsoleModel["phase"];
  readonly projectId?: string;
  readonly routeSection?: ConsoleModel["route"]["section"];
  readonly itemId?: string | null;
  readonly dialog?: ConsoleModel["dialog"];
  readonly drafts?: ConsoleDrafts;
  readonly busy?: string | null;
  readonly issue?: ConsoleModel["issue"];
  readonly conflict?: ConsoleModel["conflict"];
  readonly notice?: ConsoleModel["notice"];
  readonly retryAvailable?: boolean;
  readonly snapshot?: ConsoleModel["snapshot"];
  readonly briefs?: ConsoleModel["briefs"];
  readonly items?: ConsoleModel["items"];
  readonly milestones?: ConsoleModel["milestones"];
  readonly releases?: ConsoleModel["releases"];
  readonly decisions?: ConsoleModel["decisions"];
  readonly activity?: ConsoleModel["activity"];
  readonly memberships?: ConsoleModel["memberships"];
  readonly manageAccess?: ConsoleModel["manageAccess"];
  readonly capabilities?: ConsoleModel["capabilities"];
  readonly auditDetails?: ConsoleModel["auditDetails"];
  readonly agents?: ConsoleModel["agents"];
  readonly issuedCredential?: ConsoleModel["issuedCredential"];
  readonly userCredentials?: ConsoleModel["userCredentials"];
  readonly issuedUserCredential?: ConsoleModel["issuedUserCredential"];
  readonly agentGovernance?: ConsoleModel["agentGovernance"];
  readonly tenantAdmin?: ConsoleModel["tenantAdmin"];
  readonly principalOptions?: ConsoleModel["principalOptions"];
  readonly connection?: ConsoleModel["connection"];
}

export function createReadyModel(options: ReadyModelOptions = {}): ConsoleModel {
  const projectId = options.projectId ?? PROJECT_ID;
  return {
    phase: options.phase ?? "ready",
    apiBaseUrl: "http://127.0.0.1:3000",
    connected: true,
    connection: options.connection ?? null,
    route: {
      section: options.routeSection ?? "overview",
      projectId,
      itemId: options.itemId ?? null,
    },
    projectId,
    snapshot:
      options.snapshot === undefined
        ? { project: PROJECT_FIXTURE, revision: 104 }
        : options.snapshot,
    briefs: options.briefs ?? {
      records: entityRecords("brief", SAMPLE_BRIEFS),
      complete: true,
    },
    items: options.items ?? {
      records: entityRecords("item", SAMPLE_ITEMS),
      complete: true,
    },
    milestones: options.milestones ?? {
      records: entityRecords("milestone", SAMPLE_MILESTONES),
      complete: true,
    },
    releases: options.releases ?? {
      records: entityRecords("release", SAMPLE_RELEASES),
      complete: true,
    },
    decisions: options.decisions ?? {
      records: entityRecords("decision", SAMPLE_DECISIONS),
      complete: true,
    },
    activity: options.activity ?? {
      records: auditRecords(SAMPLE_ACTIVITY),
      complete: true,
    },
    memberships: options.memberships ?? {
      records: membershipRecords(SAMPLE_MEMBERSHIPS),
      complete: true,
    },
    manageAccess: options.manageAccess ?? "unknown",
    tenantAdmin: options.tenantAdmin ?? "unknown",
    principalOptions: options.principalOptions ?? [],
    capabilities: options.capabilities ?? null,
    auditDetails: options.auditDetails ?? {
      records: [],
      complete: true,
      nextCursor: null,
      status: "idle",
    },
    agents: options.agents ?? { records: [], status: "idle" },
    issuedCredential: options.issuedCredential ?? null,
    userCredentials: options.userCredentials ?? { records: [], status: "idle" },
    issuedUserCredential: options.issuedUserCredential ?? null,
    agentGovernance: options.agentGovernance ?? {
      policy: null,
      applications: [],
      status: "idle",
    },
    recentProjectIds: [PROJECT_ID],
    dialog: options.dialog ?? null,
    drafts: options.drafts ?? sampleDrafts(),
    busy: options.busy ?? null,
    issue: options.issue ?? null,
    conflict: options.conflict ?? null,
    notice: options.notice ?? null,
    retryAvailable: options.retryAvailable ?? false,
  };
}

export function createDisconnectedModel(
  overrides: Partial<ConsoleModel> = {},
): ConsoleModel {
  return {
    phase: "disconnected",
    apiBaseUrl: "http://127.0.0.1:3000",
    connected: false,
    connection: null,
    route: { section: "welcome", projectId: null, itemId: null },
    projectId: null,
    snapshot: null,
    briefs: emptyCollection(),
    items: emptyCollection(),
    milestones: emptyCollection(),
    releases: emptyCollection(),
    decisions: emptyCollection(),
    activity: emptyCollection(),
    memberships: emptyCollection(),
    manageAccess: "unknown",
    tenantAdmin: "unknown",
    principalOptions: [],
    capabilities: null,
    auditDetails: { records: [], complete: true, nextCursor: null, status: "idle" },
    agents: { records: [], status: "idle" },
    issuedCredential: null,
    userCredentials: { records: [], status: "idle" },
    issuedUserCredential: null,
    agentGovernance: { policy: null, applications: [], status: "idle" },
    recentProjectIds: [],
    dialog: null,
    drafts: sampleDrafts(),
    busy: null,
    issue: null,
    conflict: null,
    notice: null,
    retryAvailable: false,
    ...overrides,
  };
}

export async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

export function mountInBody(root: HTMLElement): HTMLElement {
  const host = document.createElement("div");
  document.body.append(host);
  host.append(root);
  return host;
}

export const SAMPLE_AUDIT_DETAILS: readonly ApiAuditEventDetailsRecord[] = [
  {
    sequence: 64,
    eventId: "evt_detail_64",
    projectId: PROJECT_ID,
    revision: 30,
    action: "item.write",
    actor: {
      actorId: "prn_lead",
      actorKind: "user",
      onBehalfOf: null,
      tenantId: "tnt_fixture",
      authSubject: "local-owner",
      actorDisplayName: "Lead",
      clientId: "console",
      requestId: "req_64",
      correlationId: "cor_64",
    },
    entityType: "item",
    entityId: "item_i031",
    occurredAt: UPDATED_AT,
  },
  {
    sequence: 63,
    eventId: "evt_detail_63",
    projectId: PROJECT_ID,
    revision: 29,
    action: "workspace.credential.issue",
    actor: {
      actorId: "prn_lead",
      actorKind: "user",
      onBehalfOf: null,
      tenantId: "tnt_fixture",
      authSubject: "local-owner",
      clientId: "console",
      requestId: "req_63",
      correlationId: "cor_63",
    },
    entityType: null,
    entityId: null,
    occurredAt: CREATED_AT,
  },
];

export const SAMPLE_AGENTS: readonly ApiAgent[] = [
  {
    agentId: "agent_sample01",
    displayName: "我的 Agent",
    ownerPrincipalId: "user_fixture",
    ownerDisplayName: "测试用户",
    createdAt: CREATED_AT,
    frozenAt: null,
    credentials: [
      {
        credentialId: "agt-cred-2",
        state: "unused",
        createdAt: UPDATED_AT,
        expiresAt: "2027-02-26T16:20:00.000Z",
        revokedAt: null,
        lastUsedAt: null,
      },
      {
        credentialId: "agt-cred-1",
        state: "revoked",
        createdAt: CREATED_AT,
        expiresAt: "2027-01-30T09:00:00.000Z",
        revokedAt: UPDATED_AT,
        lastUsedAt: "2026-11-20T08:00:00.000Z",
      },
    ],
  },
  {
    agentId: "agent_dsh02",
    displayName: "Agent 接入",
    ownerPrincipalId: "user_fixture",
    ownerDisplayName: "测试用户",
    createdAt: UPDATED_AT,
    frozenAt: null,
    credentials: [],
  },
];

export const SAMPLE_USER_CREDENTIALS: readonly ApiUserCredential[] = [
  {
    credentialId: "ucr_laptop01",
    label: "公司笔记本",
    state: "active",
    createdAt: CREATED_AT,
    expiresAt: "2027-02-26T16:20:00.000Z",
    revokedAt: null,
    lastUsedAt: UPDATED_AT,
  },
  {
    credentialId: "ucr_old02",
    label: "旧台式机",
    state: "revoked",
    createdAt: CREATED_AT,
    expiresAt: "2027-01-30T09:00:00.000Z",
    revokedAt: UPDATED_AT,
    lastUsedAt: null,
  },
];

export const SAMPLE_AGENT_APPLICATIONS: readonly ApiAgentApplication[] = [
  {
    applicationId: "app_fixture01",
    tenantId: "tenant_fixture",
    applicantPrincipalId: "user_fixture",
    applicantDisplayName: "测试用户",
    displayName: "CI 审查代理",
    status: "pending",
    agentId: null,
    createdAt: UPDATED_AT,
    decidedAt: null,
    decidedBy: null,
  },
];
