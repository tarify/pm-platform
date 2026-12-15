/**
 * Read-only mock `PmClient` for the I012 release-partition guard only.
 *
 * Real PGlite/HTTP/SDK is hard to drive past thousands of bounded pages, so
 * this component proves that an incomplete milestone-item snapshot disables or
 * blocks Release prepare before any `prepareRelease` call. The vertical flow
 * and revision-conflict scenarios never use it.
 */
import {
  captureBrief,
  createItem,
  createMilestone,
  createProject,
  linkBrief,
} from "@pm-platform/core";
import type { Brief, Item, Milestone, Project } from "@pm-platform/core";
import type {
  ApiAuditEventList,
  ApiBootstrapResult,
  ApiEntityList,
  ApiEntityRecord,
  ApiProjectSnapshot,
  ApiWriteResult,
  PmClient,
} from "@pm-platform/sdk";

const CREATED = "2026-12-02T00:00:00.000Z";
export const MOCK_PROJECT_ID = "prj_incomplete_release";
export const MOCK_MILESTONE_ID = "milestone_incomplete_release";
export const MOCK_BRIEF_ID = "brief_incomplete_release";
export const MOCK_ITEM_ID = "item_incomplete_release";
const PROJECT_ID = MOCK_PROJECT_ID;
const MILESTONE_ID = MOCK_MILESTONE_ID;
const BRIEF_ID = MOCK_BRIEF_ID;
const ITEM_ID = MOCK_ITEM_ID;

export interface IncompleteReleaseClient {
  readonly client: PmClient;
  prepareReleaseCalls(): number;
}

function unexpected(method: string): Promise<never> {
  return Promise.reject(
    new Error(`Mock Console client received an unexpected "${method}" call.`),
  );
}

function emptyList<T>(): ApiEntityList<T> {
  return { items: [], nextCursor: null };
}

const EMPTY_AUDIT: ApiAuditEventList = { items: [], nextCursor: null };

export function createIncompleteReleaseClient(): IncompleteReleaseClient {
  const project: Project = createProject({
    id: PROJECT_ID,
    tenantId: "tenant-incomplete-release",
    name: "Incomplete snapshot project",
    createdAt: CREATED,
  });
  const milestone: Milestone = createMilestone({
    id: MILESTONE_ID,
    name: "Milestone with incomplete item scan",
    createdAt: CREATED,
  });
  const brief: Brief = linkBrief(
    captureBrief({
      id: BRIEF_ID,
      title: "Brief whose item pagination never completes",
      statement: "Keep the release snapshot incomplete.",
      createdAt: CREATED,
    }),
    { milestoneId: MILESTONE_ID, updatedAt: CREATED },
  );
  const item: Item = createItem({
    id: ITEM_ID,
    title: "Item whose pagination never completes",
    createdAt: CREATED,
    originBriefId: BRIEF_ID,
    acceptance: [{ id: "acceptance-1", description: "Snapshot completes" }],
  });

  const briefRecord: ApiEntityRecord<Brief> = {
    projectId: PROJECT_ID,
    entityType: "brief",
    entityId: BRIEF_ID,
    data: brief,
    createdAt: CREATED,
    updatedAt: CREATED,
    version: 1,
  };
  const milestoneRecord: ApiEntityRecord<Milestone> = {
    projectId: PROJECT_ID,
    entityType: "milestone",
    entityId: MILESTONE_ID,
    data: milestone,
    createdAt: CREATED,
    updatedAt: CREATED,
    version: 1,
  };
  const itemRecord: ApiEntityRecord<Item> = {
    projectId: PROJECT_ID,
    entityType: "item",
    entityId: ITEM_ID,
    data: item,
    createdAt: CREATED,
    updatedAt: CREATED,
    version: 1,
  };

  let prepareReleaseCalls = 0;
  let itemPage = 0;

  const client: PmClient = {
    bootstrapProject(): Promise<ApiBootstrapResult> {
      return Promise.resolve({
        kind: "bootstrap",
        projectId: PROJECT_ID,
        principalId: "principal-incomplete-release",
        membershipId: "membership-incomplete-release",
        revision: 1,
        auditEventId: "audit-incomplete-release",
        auditSequence: 1,
        outboxIds: [],
        idempotentReplay: false,
      });
    },
    getProject(): Promise<ApiProjectSnapshot> {
      return Promise.resolve({ project, revision: 1 });
    },
    updateProject: () => unexpected("updateProject"),
    getCapabilities() {
      return Promise.resolve({
        principalId: "principal-incomplete-release",
        role: "maintainer" as const,
        actions: ["project.read", "release.prepare"] as const,
      });
    },
    listMemberships: () => unexpected("listMemberships"),
    grantMembership: () => unexpected("grantMembership"),
    changeMembershipRole: () => unexpected("changeMembershipRole"),
    revokeMembership: () => unexpected("revokeMembership"),

    captureBrief: () => unexpected("captureBrief"),
    getBrief: () => unexpected("getBrief"),
    listBriefs() {
      return Promise.resolve({ items: [briefRecord], nextCursor: null });
    },
    updateBrief: () => unexpected("updateBrief"),
    linkBrief: () => unexpected("linkBrief"),
    transitionBrief: () => unexpected("transitionBrief"),

    createItem: () => unexpected("createItem"),
    getItem: () => unexpected("getItem"),
    listItems() {
      itemPage += 1;
      if (itemPage > 200) {
        return Promise.reject(
          new Error(
            "Simulated bounded page guard: incomplete item collection.",
          ),
        );
      }
      return Promise.resolve({
        items: itemPage === 1 ? [itemRecord] : [],
        nextCursor: `incomplete-cursor-${String(itemPage)}`,
      });
    },
    updateItem: () => unexpected("updateItem"),
    transitionItem: () => unexpected("transitionItem"),
    blockItem: () => unexpected("blockItem"),

    createMilestone: () => unexpected("createMilestone"),
    getMilestone() {
      return Promise.resolve(milestoneRecord);
    },
    listMilestones() {
      return Promise.resolve({ items: [milestoneRecord], nextCursor: null });
    },
    updateMilestone: () => unexpected("updateMilestone"),
    cancelMilestone: () => unexpected("cancelMilestone"),

    prepareRelease(): Promise<ApiWriteResult> {
      prepareReleaseCalls += 1;
      return Promise.reject(
        new Error("prepareRelease must not be called for an incomplete snapshot."),
      );
    },
    publishRelease: () => unexpected("publishRelease"),
    discardRelease: () => unexpected("discardRelease"),
    getRelease: () => unexpected("getRelease"),
    listReleases() {
      return Promise.resolve(emptyList());
    },

    recordDecision: () => unexpected("recordDecision"),
    getDecision: () => unexpected("getDecision"),
    listDecisions() {
      return Promise.resolve(emptyList());
    },
    supersedeDecision: () => unexpected("supersedeDecision"),

    listAuditEvents() {
      return Promise.resolve(EMPTY_AUDIT);
    },
    listAuditEventDetails: () => unexpected("listAuditEventDetails"),
    listEntityHistory: () => unexpected("listEntityHistory"),
    listBriefEntries: () => unexpected("listBriefEntries"),
    appendBriefEntry: () => unexpected("appendBriefEntry"),


    createAgent: () => unexpected("createAgent"),
    listAgents: () => unexpected("listAgents"),
    listAgentCredentials: () => unexpected("listAgentCredentials"),
    issueAgentCredential: () => unexpected("issueAgentCredential"),
    revokeAgentCredential: () => unexpected("revokeAgentCredential"),
    freezeAgent: () => unexpected("freezeAgent"),
    unfreezeAgent: () => unexpected("unfreezeAgent"),
    getAgentRegistrationPolicy: () => unexpected("getAgentRegistrationPolicy"),
    updateAgentRegistrationPolicy: () =>
      unexpected("updateAgentRegistrationPolicy"),
    listAgentApplications: () => unexpected("listAgentApplications"),
    approveAgentApplication: () => unexpected("approveAgentApplication"),
    rejectAgentApplication: () => unexpected("rejectAgentApplication"),
    listUserCredentials: () => unexpected("listUserCredentials"),
    issueUserCredential: () => unexpected("issueUserCredential"),
    rotateUserCredential: () => unexpected("rotateUserCredential"),
    revokeUserCredential: () => unexpected("revokeUserCredential"),

    createPairing: () => unexpected("createPairing"),
    exchangePairing: () => unexpected("exchangePairing"),
    createConsoleSession: () => unexpected("createConsoleSession"),
    logoutConsoleSession: () =>
      Promise.resolve({ sessionId: null, revokedAt: null }),
    login: () => unexpected("login"),
    exchangeInvitation: () => unexpected("exchangeInvitation"),
    changePassword: () => unexpected("changePassword"),
    createPrincipal: () => unexpected("createPrincipal"),
    listPrincipals: () => unexpected("listPrincipals"),
    createInvitation: () => unexpected("createInvitation"),
    disablePrincipal: () => unexpected("disablePrincipal"),
    enablePrincipal: () => unexpected("enablePrincipal"),
    listConsoleSessions: () => unexpected("listConsoleSessions"),
    listTenantAuditEvents: () => unexpected("listTenantAuditEvents"),
    getConsoleSession() {
      return Promise.resolve({
        principal: { kind: "user" as const, displayName: "Mock Owner" },
        session: { kind: "token" as const, expiresAt: null },
        projects: [
          {
            id: PROJECT_ID,
            name: project.name,
            role: "owner" as const,
            revision: 1,
            updatedAt: CREATED,
          },
        ],
      });
    },
    revokeConsoleSession: () => unexpected("revokeConsoleSession"),
  };

  return {
    client,
    prepareReleaseCalls: () => prepareReleaseCalls,
  };
}