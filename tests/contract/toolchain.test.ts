import { describe, expect, it } from "vitest";
import * as ai from "@pm-platform/ai";
import * as core from "@pm-platform/core";
import * as storage from "@pm-platform/storage";

const emptyEntries = [["@pm-platform/ai", ai]] as const;

describe("I003 built package entry contracts", () => {
  for (const [name, module] of emptyEntries) {
    it(`resolves ${name} through its built public root without business exports`, () => {
      expect(Object.keys(module)).toEqual([]);
    });
  }
});

const STORAGE_RUNTIME_EXPORTS = [
  "STORAGE_ERROR_CODES",
  "StorageError",
  "PgRunner",
  "PostgresStorage",
  "GIT_MIGRATION",
  "MembershipStorage",
  "GITHUB_SYNC_MIGRATION",
  "RELEASE_BINDING_MIGRATION",
  "REMOVE_GIT_ASSOCIATION_MIGRATION",
  "HARDENING_MIGRATION",
  "LegacyImportExportStorage",
  "LEGACY_MIGRATION",
  "MIGRATIONS",
  "SCHEMA_VERSION",
  "runMigrations",
  "ENTITY_LIST_VIEWS",
  "ENTITY_SUMMARY_FIELDS",
  "ENTITY_TYPES",
  "BRIEF_ENTRY_KINDS",
  "HISTORY_CHANGE_KINDS",
  "OUTBOX_STATUSES",
  "WORKSPACE_MIGRATION",
  "CONSOLE_SESSION_MIGRATION",
  "ConsoleSessionStorage",
  "CONSOLE_PAIRING_TTL_DEFAULT_SECONDS",
  "CONSOLE_PAIRING_TTL_MAX_SECONDS",
  "CONSOLE_SESSION_TTL_SECONDS",
  "CONSOLE_SESSION_REMEMBER_TTL_SECONDS",
  "CONSOLE_SESSION_ABSOLUTE_MAX_SECONDS",
  "CONSOLE_SESSION_LIST_LIMIT_DEFAULT",
  "CONSOLE_SESSION_LIST_LIMIT_MAX",
  "IDENTITY_MIGRATION",
  "IdentityStorage",
  "IDENTITY_LIST_LIMIT_DEFAULT",
  "IDENTITY_LIST_LIMIT_MAX",
  "INVITATION_TTL_SECONDS",
  "INVITATION_TTL_MAX_SECONDS",
  "LOGIN_FAILURE_LIMIT",
  "LOGIN_LOCK_SECONDS",
  "PASSWORD_MIN_LENGTH",
  "PASSWORD_MAX_LENGTH",
  "TENANT_AUDIT_ACTIONS",
  "assertPasswordPolicy",
  "normalizeLoginName",
  "formatPairingCode",
  "normalizePairingCode",
  "AGENT_CREDENTIAL_DEFAULT_TTL_SECONDS",
  "AGENT_CREDENTIAL_MAX_TTL_SECONDS",
  "AGENT_CREDENTIAL_MIGRATION",
  "AGENT_CREDENTIAL_TOKEN_PATTERN",
  "AgentCredentialStorage",
  "USER_LEVEL_AUTH_MIGRATION",
  "USER_CREDENTIAL_DEFAULT_TTL_SECONDS",
  "USER_CREDENTIAL_LABEL_MAX_LENGTH",
  "USER_CREDENTIAL_MAX_ACTIVE",
  "USER_CREDENTIAL_MAX_TTL_SECONDS",
  "USER_CREDENTIAL_TOKEN_PATTERN",
  "UserCredentialStorage",
  "AGENT_APPLICATION_DISPLAY_NAME_MAX_LENGTH",
  "AGENT_APPLICATION_MAX_PENDING_PER_USER",
  "AGENT_MAX_PER_USER",
  "AgentGovernanceStorage",
  "AGENT_AUTHORIZATION_MIGRATION",
  "AGENT_AUTHORIZATION_CLIENT_ID",
  "AGENT_AUTHORIZATION_CODE_TTL_SECONDS",
  "AGENT_AUTHORIZATION_CODE_MAX_TTL_SECONDS",
  "AGENT_AUTHORIZATION_CREDENTIAL_TTL_SECONDS",
  "AGENT_AUTHORIZATION_DEFAULT_LABEL_HOST",
  "AGENT_AUTHORIZATION_LABEL_MAX_LENGTH",
  "AGENT_AUTHORIZATION_PROJECT_LIST_LIMIT",
  "AGENT_AUTHORIZATION_REDIRECT_URI_MAX_LENGTH",
  "AgentAuthorizationRejectedError",
  "AgentAuthorizationStorage",
  "assertAgentAuthorizationCode",
  "assertCodeChallenge",
  "assertCodeVerifier",
  "assertRedirectUri",
  "canManageProjectMemberships",
  "constantTimeDigestEquals",
  "credentialLabelFor",
  "deriveCodeChallenge",
  "digestAgentAuthorizationSecret",
  "intersectMembershipRoles",
] as const;

describe("I007 built Storage public contracts", () => {
  it("exposes the explicit transaction storage root without a raw SQL escape hatch", () => {
    expect(Object.keys(storage).sort()).toEqual(
      [...STORAGE_RUNTIME_EXPORTS].sort(),
    );
    expect(storage.SCHEMA_VERSION).toBe(15);
    expect(storage.MIGRATIONS.map((migration) => migration.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    expect(Object.isFrozen(storage.MIGRATIONS)).toBe(true);
    for (const migration of storage.MIGRATIONS) {
      expect(Object.isFrozen(migration)).toBe(true);
      expect(Object.isFrozen(migration.statements)).toBe(true);
    }
    expect(storage.PostgresStorage).toBeTypeOf("function");
    expect(storage.PgRunner).toBeTypeOf("function");
    expect("rawQuery" in storage).toBe(false);
    expect("query" in storage.PostgresStorage.prototype).toBe(false);

    const runner = new storage.PgRunner({
      connect: () => Promise.reject(new Error("contract test must not connect")),
    });
    const instance = new storage.PostgresStorage(runner);
    const legacyInstance = new storage.LegacyImportExportStorage(runner);
    expect(Reflect.ownKeys(runner)).toEqual([]);
    expect(Reflect.ownKeys(instance)).toEqual([]);
    expect(Reflect.ownKeys(legacyInstance)).toEqual([]);
    const runnerProbe = runner as unknown as Record<string, unknown>;
    const storageProbe = instance as unknown as Record<string, unknown>;
    expect(runnerProbe["pool"]).toBeUndefined();
    expect(storageProbe["runner"]).toBeUndefined();
    expect(storageProbe["runAtomic"]).toBeUndefined();
  });
});



const CORE_RUNTIME_EXPORTS = [
  "DomainError",
  "captureBrief",
  "updateBrief",
  "linkBrief",
  "transitionBrief",
  "appendBriefItem",
  "assertMilestoneAllowsWork",
  "assertMilestoneAcceptsAssignment",
  "createItem",
  "updateItem",
  "transitionItem",
  "blockItem",
  "createMilestone",
  "updateMilestone",
  "cancelMilestone",
  "releaseMilestone",
  "prepareRelease",
  "publishRelease",
  "discardRelease",
  "recordDecision",
  "supersedeDecision",
  "PRINCIPAL_KINDS",
  "MEMBERSHIP_ROLES",
  "MEMBERSHIP_STATUSES",
  "PROJECT_ACTIONS",
  "AUTHORIZATION_DENY_REASONS",
  "createProject",
  "updateProject",
  "createPrincipal",
  "updatePrincipalDisplayName",
  "changePrincipalFrozenState",
  "grantMembership",
  "changeMembershipRole",
  "revokeMembership",
  "createAuditContext",
  "authorizeProjectAction",
  "assertProjectAction",
  "BRIEF_ENTRY_KINDS",
  "BRIEF_ENTRY_MAX_LENGTH",
  "normalizeBriefEntry",
  "briefStatementEntry",
  "briefContentChanges",
  "briefLinkChanges",
  "itemUpdateChanges",
  "itemTransitionChanges",
  "itemBlockChanges",
  "fieldText",
  "diffFields",
] as const;

describe("I005/I006 built Core public contracts", () => {
  it("exposes exactly the frozen runtime root without internal validators", () => {
    expect(Object.keys(core).sort()).toEqual(
      [...CORE_RUNTIME_EXPORTS].sort(),
    );
    for (const name of CORE_RUNTIME_EXPORTS) {
      expect(core[name]).toBeDefined();
    }
    expect("requireId" in core).toBe(false);
    expect("requireUtcTimestamp" in core).toBe(false);
  });

  it("runs the Item state machine through the built root without PR coupling", () => {
    const item = core.createItem({
      id: "I-contract",
      title: "Built root contract",
      createdAt: "2026-12-02T12:00:00.000Z",
    });
    const started = core.transitionItem(item, "in_progress", {
      updatedAt: "2026-12-02T12:01:00.000Z",
      dependencies: [],
    });
    const done = core.transitionItem(started, "done", {
      updatedAt: "2026-12-02T12:02:00.000Z",
      dependencies: [],
      completion: {
        resolution: "completed",
        evidenceRefs: ["contract:built-root"],
        duplicateOf: null,
        closedAt: "2026-12-02T12:02:00.000Z",
      },
    });

    expect(done.status).toBe("done");
    expect(done.completion?.resolution).toBe("completed");
    expect("prMerged" in done).toBe(false);
    expect("releaseStatus" in done).toBe(false);
  });

  it("recomputes default-deny authorization through the built root", () => {
    const project = core.createProject({
      id: "P-contract",
      tenantId: "T-contract",
      name: "Contract project",
      createdAt: "2026-12-02T12:00:00.000Z",
    });
    const actor = core.createPrincipal({
      id: "U-contract",
      kind: "user",
      tenantId: "T-contract",
      displayName: "Contract user",
      authSubject: "contract-subject",
      createdAt: "2026-12-02T12:00:00.000Z",
    });
    const membership = core.grantMembership({
      id: "M-contract",
      tenantId: "T-contract",
      projectId: "P-contract",
      principalId: "U-contract",
      role: "viewer",
      createdAt: "2026-12-02T12:00:00.000Z",
    });
    const audit = core.createAuditContext({
      actor,
      clientId: "contract-test",
      requestId: "request-contract",
      correlationId: "correlation-contract",
    });

    expect(
      core.authorizeProjectAction({
        actor,
        audit,
        project,
        actorMembership: membership,
        action: "project.read",
      }).allowed,
    ).toBe(true);
    expect(
      core.authorizeProjectAction({
        actor,
        audit,
        project,
        actorMembership: membership,
        action: "item.write",
      }),
    ).toEqual({
      allowed: false,
      action: "item.write",
      reason: "ACTION_NOT_PERMITTED",
    });
    expect(
      core.authorizeProjectAction({
        actor,
        audit,
        project: { ...project, tenantId: "T-other" },
        actorMembership: membership,
        action: "project.read",
      }).allowed,
    ).toBe(false);

    const service = core.createPrincipal({
      id: "S-contract",
      kind: "service",
      tenantId: "T-contract",
      displayName: "Contract service",
      authSubject: "contract-service-subject",
      createdAt: "2026-12-02T12:00:00.000Z",
    });
    const serviceOwner = core.grantMembership({
      id: "M-service-owner",
      tenantId: "T-contract",
      projectId: "P-contract",
      principalId: "S-contract",
      role: "owner",
      createdAt: "2026-12-02T12:00:00.000Z",
    });
    const serviceAudit = core.createAuditContext({
      actor: service,
      clientId: "contract-test",
      requestId: "request-service",
      correlationId: "correlation-service",
    });
    expect(
      core.authorizeProjectAction({
        actor: service,
        audit: serviceAudit,
        project,
        actorMembership: serviceOwner,
        action: "project.read",
      }),
    ).toEqual({
      allowed: false,
      action: "project.read",
      reason: "ROLE_KIND_MISMATCH",
    });
  });
});
