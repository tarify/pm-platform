import { describe, expect, it } from "vitest";
import { DomainError } from "./common.js";
import * as identityModule from "./identity.js";
import {
  AUTHORIZATION_DENY_REASONS,
  MEMBERSHIP_ROLES,
  PRINCIPAL_KINDS,
  PROJECT_ACTIONS,
  assertProjectAction,
  authorizeProjectAction,
  changeMembershipRole,
  changePrincipalFrozenState,
  createAuditContext,
  createPrincipal,
  createProject,
  grantMembership,
  revokeMembership,
  updatePrincipalDisplayName,
  updateProject,
} from "./identity.js";
import type {
  AuditContext,
  AuthorizationInput,
  AuthorizationResult,
  CreateAuditContextInput,
  CreatePrincipalInput,
  CreateProjectInput,
  Membership,
  MembershipRole,
  Principal,
  PrincipalKind,
  PrincipalReference,
  Project,
  ProjectAction,
  UpdatePrincipalDisplayNameInput,
} from "./identity.js";

const TENANT = "tenant-alpha";
const OTHER_TENANT = "tenant-beta";
const PROJECT_ID = "project-alpha";
const OTHER_PROJECT_ID = "project-beta";
const T0 = "2026-12-02T00:00:00.000Z";
const T1 = "2026-12-02T01:00:00.000Z";
const T2 = "2026-12-02T02:00:00.000Z";

const BASE_PROJECT_INPUT: CreateProjectInput = {
  id: PROJECT_ID,
  tenantId: TENANT,
  name: "Project Alpha",
  createdAt: T0,
};

const BASE_PRINCIPAL_INPUT: CreatePrincipalInput = {
  id: "user-alpha",
  kind: "user",
  tenantId: TENANT,
  displayName: "Alpha User",
  authSubject: "subject:user-alpha",
  createdAt: T0,
};

const CREDENTIAL_FIELDS = [
  "password",
  "passwordHash",
  "token",
  "access_token",
  "secret",
  "client_secret",
  "clientSecret",
  "secretKey",
  "apiKey",
  "authorization",
] as const;

const READ_ACTIONS: readonly ProjectAction[] = [
  "project.read",
  "brief.read",
  "item.read",
  "milestone.read",
  "release.read",
  "decision.read",
];

const EXPECTED_MATRIX: Record<MembershipRole, readonly ProjectAction[]> = {
  viewer: READ_ACTIONS,
  contributor: [...READ_ACTIONS, "brief.write", "item.write"],
  maintainer: [
    ...READ_ACTIONS,
    "brief.write",
    "item.write",
    "decision.record",
    "project.update",
    "milestone.write",
    "release.prepare",
  ],
  owner: [
    ...READ_ACTIONS,
    "brief.write",
    "item.write",
    "decision.record",
    "project.update",
    "milestone.write",
    "release.prepare",
    "brief.expectation.confirm",
    "release.publish",
    "release.discard",
    "project.policy.update",
  ],
  agent: [
    ...READ_ACTIONS,
    "brief.write",
    "item.write",
    "decision.record",
    "project.update",
    "milestone.write",
    "release.prepare",
  ],
};

const ALL_EXPECTED_ACTIONS = Array.from(
  new Set(MEMBERSHIP_ROLES.flatMap((role) => EXPECTED_MATRIX[role])),
);

function captureDomainError(run: () => unknown): DomainError {
  try {
    run();
  } catch (error) {
    if (error instanceof DomainError) {
      return error;
    }
    throw error;
  }
  throw new Error("Expected a DomainError, but no error was thrown.");
}

function asUnknownAction(value: string): ProjectAction {
  return value as unknown as ProjectAction;
}

function asUnknownRole(value: string): MembershipRole {
  return value as unknown as MembershipRole;
}

function makeProject(
  options: {
    readonly id?: string;
    readonly tenantId?: string;
    readonly name?: string;
    readonly objective?: string | null;
  } = {},
): Project {
  return createProject({
    id: options.id ?? PROJECT_ID,
    tenantId: options.tenantId ?? TENANT,
    name: options.name ?? "Project Alpha",
    objective: options.objective ?? null,
    createdAt: T0,
  });
}

function makePrincipal(
  options: {
    readonly id?: string;
    readonly kind?: PrincipalKind;
    readonly tenantId?: string;
    readonly displayName?: string;
    readonly authSubject?: string;
    readonly ownerPrincipalId?: string | null;
    readonly frozenAt?: string | null;
  } = {},
): Principal {
  const id = options.id ?? "principal-alpha";
  const kind = options.kind ?? "user";
  return createPrincipal({
    id,
    kind,
    tenantId: options.tenantId ?? TENANT,
    displayName: options.displayName ?? "Alpha Principal",
    authSubject: options.authSubject ?? `subject:${id}`,
    ...(kind === "agent"
      ? {
          ownerPrincipalId: options.ownerPrincipalId ?? "user-alpha",
          ...(options.frozenAt === undefined
            ? {}
            : { frozenAt: options.frozenAt }),
        }
      : {}),
    createdAt: T0,
  });
}

function makeMembership(
  options: {
    readonly principal?: Principal;
    readonly role?: MembershipRole;
    readonly projectId?: string;
    readonly tenantId?: string;
    readonly id?: string;
  } = {},
): Membership {
  const principal = options.principal ?? user;
  const role = options.role ?? "viewer";
  return grantMembership({
    id: options.id ?? `membership-${principal.id}-${role}`,
    tenantId: options.tenantId ?? principal.tenantId,
    projectId: options.projectId ?? PROJECT_ID,
    principalId: principal.id,
    role,
    createdAt: T0,
  });
}

function makeAudit(
  actor: Principal,
  onBehalfOf: PrincipalReference | null = null,
): AuditContext {
  return createAuditContext({
    actor,
    clientId: "client-console",
    requestId: "request-1",
    correlationId: "correlation-1",
    onBehalfOf,
  });
}

const projectAlpha = makeProject();
const user = makePrincipal({ id: "user-alpha", displayName: "Alpha User" });
const agent = makePrincipal({
  id: "agent-alpha",
  kind: "agent",
  displayName: "Alpha Agent",
  ownerPrincipalId: "user-delegate",
});
const service = makePrincipal({
  id: "service-alpha",
  kind: "service",
  displayName: "Alpha Service",
});

function makeAuthorizationInput(
  options: {
    readonly actor?: Principal;
    readonly audit?: AuditContext;
    readonly project?: Project;
    readonly membership?: Membership | null;
    readonly action?: ProjectAction;
    readonly representedPrincipal?: Principal | null;
    readonly representedMembership?: Membership | null;
  } = {},
): AuthorizationInput {
  const actor = options.actor ?? user;
  const membership =
    options.membership === undefined
      ? makeMembership({
          principal: actor,
          role: actor.kind === "agent" ? "agent" : "viewer",
        })
      : options.membership;
  return {
    actor,
    audit: options.audit ?? makeAudit(actor),
    project: options.project ?? projectAlpha,
    actorMembership: membership,
    action: options.action ?? "project.read",
    representedPrincipal: options.representedPrincipal ?? null,
    representedMembership: options.representedMembership ?? null,
  };
}

function authorizeForRole(
  role: MembershipRole,
  action: ProjectAction,
): AuthorizationResult {
  const actor = role === "agent" ? agent : user;
  return authorizeProjectAction(
    makeAuthorizationInput({
      actor,
      membership: makeMembership({ principal: actor, role }),
      action,
    }),
  );
}

const representedUser = makePrincipal({
  id: "user-delegate",
  displayName: "Delegate User",
});

function makeDelegatedInput(
  options: {
    readonly representedRole?: MembershipRole;
    readonly representedPrincipal?: Principal;
    readonly representedMembership?: Membership | null;
    readonly audit?: AuditContext;
    readonly action?: ProjectAction;
    readonly agentMembership?: Membership;
  } = {},
): AuthorizationInput {
  const represented = options.representedPrincipal ?? representedUser;
  const representedRole = options.representedRole ?? "viewer";
  const representedMembership =
    options.representedMembership === undefined
      ? makeMembership({
          principal: represented,
          role: representedRole,
          id: `membership-delegate-${represented.id}-${representedRole}`,
        })
      : options.representedMembership;
  return makeAuthorizationInput({
    actor: agent,
    audit:
      options.audit ??
      makeAudit(agent, {
        id: represented.id,
        kind: "user",
        tenantId: represented.tenantId,
      }),
    membership:
      options.agentMembership ??
      makeMembership({
        principal: agent,
        role: "agent",
        id: "membership-agent",
      }),
    action: options.action ?? "project.read",
    representedPrincipal: represented,
    representedMembership,
  });
}

const matrixCases: ReadonlyArray<{
  readonly role: MembershipRole;
  readonly action: ProjectAction;
  readonly verdict: "allow" | "deny";
}> = MEMBERSHIP_ROLES.flatMap((role) =>
  PROJECT_ACTIONS.map((action) => ({
    role,
    action,
    verdict: EXPECTED_MATRIX[role].includes(action)
      ? ("allow" as const)
      : ("deny" as const),
  })),
);

describe("Project identity", () => {
  it("creates a stable project identity with matching timestamps", () => {
    const project = createProject({
      id: PROJECT_ID,
      tenantId: TENANT,
      name: "  Project Alpha  ",
      objective: "  Ship the platform  ",
      createdAt: T0,
    });
    expect(project).toEqual({
      id: PROJECT_ID,
      tenantId: TENANT,
      name: "Project Alpha",
      objective: "Ship the platform",
      createdAt: T0,
      updatedAt: T0,
    });
  });

  it("defaults a missing objective to null", () => {
    const project = createProject(BASE_PROJECT_INPUT);
    expect(project.objective).toBeNull();
    expect(project.updatedAt).toBe(project.createdAt);
  });

  it("does not treat or retain a repository path as project identity", () => {
    const input = {
      ...BASE_PROJECT_INPUT,
      repositoryPath: "D:\\some\\checkout",
    } as unknown as CreateProjectInput;
    const project = createProject(input);
    expect(project.id).toBe(PROJECT_ID);
    expect(project.tenantId).toBe(TENANT);
    expect(project).not.toHaveProperty("repositoryPath");
    expect(Object.keys(project).sort()).toEqual([
      "createdAt",
      "id",
      "name",
      "objective",
      "tenantId",
      "updatedAt",
    ]);
  });

  it("treats projects with the same name but different IDs as distinct", () => {
    const first = makeProject({ id: "project-one", name: "Same name" });
    const second = makeProject({ id: "project-two", name: "Same name" });
    expect(first.id).not.toBe(second.id);
    expect(first).not.toEqual(second);
  });

  it("rejects malformed project fields", () => {
    expect(
      captureDomainError(() =>
        createProject({ ...BASE_PROJECT_INPUT, id: " padded " }),
      ).code,
    ).toBe("INVALID_ID");
    expect(
      captureDomainError(() =>
        createProject({ ...BASE_PROJECT_INPUT, tenantId: "" }),
      ).code,
    ).toBe("INVALID_ID");
    expect(
      captureDomainError(() =>
        createProject({ ...BASE_PROJECT_INPUT, name: "   " }),
      ).code,
    ).toBe("INVALID_TEXT");
    expect(
      captureDomainError(() =>
        createProject({
          ...BASE_PROJECT_INPUT,
          createdAt: "2026-12-02T00:00:00+08:00",
        }),
      ).code,
    ).toBe("INVALID_UTC_TIMESTAMP");
  });

  it("updates mutable metadata without changing immutable identity", () => {
    const project = makeProject({
      name: "Original name",
      objective: "Original objective",
    });
    Object.freeze(project);
    const updated = updateProject({
      project,
      name: "  Updated name  ",
      objective: null,
      updatedAt: T1,
    });

    expect(updated).not.toBe(project);
    expect(updated).toEqual({
      id: PROJECT_ID,
      tenantId: TENANT,
      name: "Updated name",
      objective: null,
      createdAt: T0,
      updatedAt: T1,
    });
    expect(project.name).toBe("Original name");
    expect(project.objective).toBe("Original objective");
    expect(project.updatedAt).toBe(T0);
  });

  it("keeps fields that are omitted from an update", () => {
    const project = makeProject({
      name: "Original name",
      objective: "Original objective",
    });
    const updated = updateProject({ project, updatedAt: T1 });
    expect(updated.name).toBe("Original name");
    expect(updated.objective).toBe("Original objective");
    expect(updated.id).toBe(project.id);
    expect(updated.tenantId).toBe(project.tenantId);
    expect(updated.createdAt).toBe(project.createdAt);
  });

  it("rejects an invalid update timestamp", () => {
    const project = makeProject();
    expect(
      captureDomainError(() =>
        updateProject({ project, updatedAt: "not-a-timestamp" }),
      ).code,
    ).toBe("INVALID_UTC_TIMESTAMP");
  });

  it("rejects an incomplete project snapshot on update", () => {
    const incomplete = {
      ...makeProject(),
      createdAt: "not-a-timestamp",
    } as unknown as Project;
    expect(
      captureDomainError(() =>
        updateProject({ project: incomplete, name: "Renamed", updatedAt: T1 }),
      ).code,
    ).toBe("INVALID_PROJECT");
  });
});

describe("Principal identity", () => {
  it.each(PRINCIPAL_KINDS)("creates a %s principal", (kind) => {
    const principal = makePrincipal({ id: `principal-${kind}`, kind });
    expect(principal.kind).toBe(kind);
    expect(principal.id).toBe(`principal-${kind}`);
    expect(principal.tenantId).toBe(TENANT);
    expect(principal.createdAt).toBe(T0);
    expect(principal.updatedAt).toBe(T0);
    expect(principal.authSubject).toBe(`subject:principal-${kind}`);
  });

  it.each(PRINCIPAL_KINDS)(
    "updates only the displayName of a %s principal",
    (kind) => {
      const principal = makePrincipal({
        id: `principal-${kind}`,
        kind,
        displayName: "Old Name",
      });
      Object.freeze(principal);
      const updated = updatePrincipalDisplayName({
        principal,
        displayName: "  New Name  ",
        updatedAt: T1,
      });

      expect(updated).not.toBe(principal);
      expect(updated).toEqual({
        ...principal,
        displayName: "New Name",
        updatedAt: T1,
      });
      expect(updated.id).toBe(principal.id);
      expect(updated.kind).toBe(principal.kind);
      expect(updated.tenantId).toBe(principal.tenantId);
      expect(updated.authSubject).toBe(principal.authSubject);
      expect(updated.createdAt).toBe(principal.createdAt);
      expect(principal.displayName).toBe("Old Name");
      expect(principal.updatedAt).toBe(T0);
    },
  );

  it("ignores forged identity fields in a displayName update input", () => {
    const principal = makePrincipal({ id: "user-alpha" });
    const forged = {
      principal,
      displayName: "Renamed",
      updatedAt: T1,
      id: "attacker",
      kind: "agent",
      tenantId: OTHER_TENANT,
      authSubject: "attacker-subject",
    } as unknown as UpdatePrincipalDisplayNameInput;

    const updated = updatePrincipalDisplayName(forged);
    expect(updated.id).toBe(principal.id);
    expect(updated.kind).toBe(principal.kind);
    expect(updated.tenantId).toBe(principal.tenantId);
    expect(updated.authSubject).toBe(principal.authSubject);
    expect(updated.createdAt).toBe(principal.createdAt);
    expect(updated.displayName).toBe("Renamed");
  });

  it("rejects malformed principal fields", () => {
    expect(
      captureDomainError(() =>
        createPrincipal({
          ...BASE_PRINCIPAL_INPUT,
          kind: "admin" as unknown as PrincipalKind,
        }),
      ).code,
    ).toBe("INVALID_CHOICE");
    expect(
      captureDomainError(() =>
        createPrincipal({ ...BASE_PRINCIPAL_INPUT, authSubject: "   " }),
      ).code,
    ).toBe("INVALID_TEXT");
    expect(
      captureDomainError(() =>
        createPrincipal({ ...BASE_PRINCIPAL_INPUT, displayName: "" }),
      ).code,
    ).toBe("INVALID_TEXT");
    expect(
      captureDomainError(() =>
        createPrincipal({ ...BASE_PRINCIPAL_INPUT, id: "bad id " }),
      ).code,
    ).toBe("INVALID_ID");
    expect(
      captureDomainError(() =>
        createPrincipal({
          ...BASE_PRINCIPAL_INPUT,
          createdAt: "2026-12-02T00:00:00+08:00",
        }),
      ).code,
    ).toBe("INVALID_UTC_TIMESTAMP");
    expect(
      captureDomainError(() =>
        createPrincipal({
          ...BASE_PRINCIPAL_INPUT,
          authSubject: " subject:user-alpha ",
        }),
      ).code,
    ).toBe("INVALID_AUTH_SUBJECT");
  });

  it.each(CREDENTIAL_FIELDS)(
    "rejects the credential field %s at principal creation",
    (field) => {
      const input = {
        ...BASE_PRINCIPAL_INPUT,
        [field]: "must-not-be-accepted",
      };
      expect(captureDomainError(() => createPrincipal(input)).code).toBe(
        "CREDENTIALS_NOT_ACCEPTED",
      );
    },
  );

  it("rejects a principal snapshot whose authSubject has surrounding whitespace", () => {
    const tainted = {
      ...user,
      authSubject: " subject:user-alpha ",
    } as Principal;
    expect(
      captureDomainError(() =>
        updatePrincipalDisplayName({
          principal: tainted,
          displayName: "Renamed",
          updatedAt: T1,
        }),
      ).code,
    ).toBe("INVALID_AUTH_SUBJECT");
  });

  it("carries a freeze marker only for agent principals", () => {
    const frozen = makePrincipal({
      id: "agent-frozen",
      kind: "agent",
      ownerPrincipalId: "user-alpha",
      frozenAt: T1,
    });
    expect(frozen.frozenAt).toBe(T1);
    expect(
      captureDomainError(() =>
        createPrincipal({
          ...BASE_PRINCIPAL_INPUT,
          kind: "user",
          frozenAt: T1,
        }),
      ).code,
    ).toBe("INVALID_PRINCIPAL");
    expect(
      captureDomainError(() =>
        createPrincipal({
          ...BASE_PRINCIPAL_INPUT,
          kind: "agent",
          ownerPrincipalId: "user-alpha",
          frozenAt: " 2026-12-02T01:00:00.000Z ",
        }),
      ).code,
    ).toBe("INVALID_UTC_TIMESTAMP");
  });

  it("freezes and unfreezes an agent without touching other fields", () => {
    const thawed = makePrincipal({ id: "agent-freeze", kind: "agent" });
    Object.freeze(thawed);
    const frozen = changePrincipalFrozenState({
      principal: thawed,
      frozenAt: T1,
      updatedAt: T1,
    });
    expect(frozen).toEqual({ ...thawed, frozenAt: T1, updatedAt: T1 });
    const unfrozen = changePrincipalFrozenState({
      principal: frozen,
      frozenAt: null,
      updatedAt: T2,
    });
    expect(unfrozen.frozenAt).toBeNull();
    expect(unfrozen.updatedAt).toBe(T2);
    expect(
      captureDomainError(() =>
        changePrincipalFrozenState({
          principal: user,
          frozenAt: T1,
          updatedAt: T1,
        }),
      ).code,
    ).toBe("INVALID_PRINCIPAL");
    expect(thawed.frozenAt).toBeNull();
  });
});

describe("Membership lifecycle", () => {
  it.each(MEMBERSHIP_ROLES)("grants an active %s membership", (role) => {
    const membership = makeMembership({ principal: user, role });
    expect(membership).toEqual({
      id: `membership-${user.id}-${role}`,
      tenantId: TENANT,
      projectId: PROJECT_ID,
      principalId: user.id,
      role,
      status: "active",
      createdAt: T0,
      updatedAt: T0,
      revokedAt: null,
    });
  });

  it("rejects an invalid membership role at grant time", () => {
    expect(
      captureDomainError(() =>
        grantMembership({
          id: "membership-invalid",
          tenantId: TENANT,
          projectId: PROJECT_ID,
          principalId: user.id,
          role: asUnknownRole("superadmin"),
          createdAt: T0,
        }),
      ).code,
    ).toBe("INVALID_CHOICE");
  });

  it("changes role only on an active membership without touching identity", () => {
    const membership = Object.freeze(
      makeMembership({ principal: user, role: "viewer" }),
    );
    const changed = changeMembershipRole({
      membership,
      role: "maintainer",
      updatedAt: T1,
    });

    expect(changed).not.toBe(membership);
    expect(changed).toEqual({
      ...membership,
      role: "maintainer",
      updatedAt: T1,
    });
    expect(membership.role).toBe("viewer");
    expect(membership.updatedAt).toBe(T0);
  });

  it("revokes an active membership, records revokedAt and freezes it", () => {
    const membership = Object.freeze(
      makeMembership({ principal: user, role: "owner" }),
    );
    const revoked = revokeMembership({ membership, revokedAt: T1 });

    expect(revoked).not.toBe(membership);
    expect(revoked.status).toBe("revoked");
    expect(revoked.revokedAt).toBe(T1);
    expect(revoked.updatedAt).toBe(T1);
    expect(revoked.createdAt).toBe(membership.createdAt);
    expect(revoked.role).toBe("owner");
    expect(membership.status).toBe("active");
    expect(membership.revokedAt).toBeNull();
  });

  it("rejects a second revocation", () => {
    const revoked = revokeMembership({
      membership: makeMembership({ principal: user, role: "owner" }),
      revokedAt: T1,
    });
    expect(
      captureDomainError(() =>
        revokeMembership({ membership: revoked, revokedAt: T2 }),
      ).code,
    ).toBe("MEMBERSHIP_NOT_ACTIVE");
  });

  it("rejects a role change after revocation", () => {
    const revoked = revokeMembership({
      membership: makeMembership({ principal: user, role: "owner" }),
      revokedAt: T1,
    });
    expect(
      captureDomainError(() =>
        changeMembershipRole({
          membership: revoked,
          role: "viewer",
          updatedAt: T2,
        }),
      ).code,
    ).toBe("MEMBERSHIP_NOT_ACTIVE");
  });

  it("rejects malformed membership timestamps", () => {
    const membership = makeMembership({ principal: user, role: "owner" });
    expect(
      captureDomainError(() =>
        revokeMembership({ membership, revokedAt: "2026-12-02T01:00:00+08:00" }),
      ).code,
    ).toBe("INVALID_UTC_TIMESTAMP");
  });
});

describe("AuditContext", () => {
  it("derives every identity field from the authenticated actor", () => {
    const audit = makeAudit(user);
    expect(audit).toEqual({
      actorId: user.id,
      actorKind: user.kind,
      tenantId: user.tenantId,
      authSubject: user.authSubject,
      onBehalfOf: null,
      clientId: "client-console",
      requestId: "request-1",
      correlationId: "correlation-1",
    });
  });

  it("allows an agent to name a same-tenant user on whose behalf it acts", () => {
    const reference: PrincipalReference = {
      id: representedUser.id,
      kind: "user",
      tenantId: representedUser.tenantId,
    };
    const audit = makeAudit(agent, reference);
    expect(audit.onBehalfOf).toEqual(reference);
    expect(audit.actorKind).toBe("agent");
  });

  it.each(["user", "service"] as const)(
    "rejects onBehalfOf for a %s principal",
    (kind) => {
      const actor = makePrincipal({ id: `principal-${kind}`, kind });
      expect(
        captureDomainError(() =>
          makeAudit(actor, {
            id: representedUser.id,
            kind: "user",
            tenantId: representedUser.tenantId,
          }),
        ).code,
      ).toBe("ON_BEHALF_OF_NOT_ALLOWED");
    },
  );

  it("rejects an agent representing a user in another tenant", () => {
    expect(
      captureDomainError(() =>
        makeAudit(agent, {
          id: "user-other-tenant",
          kind: "user",
          tenantId: OTHER_TENANT,
        }),
      ).code,
    ).toBe("ON_BEHALF_OF_TENANT_MISMATCH");
  });

  it("rejects an onBehalfOf reference that is not a user principal", () => {
    const reference = {
      id: "service-other",
      kind: "service",
      tenantId: TENANT,
    } as unknown as PrincipalReference;
    expect(
      captureDomainError(() => makeAudit(agent, reference)).code,
    ).toBe("INVALID_ON_BEHALF_OF");
  });

  it("ignores extra identity claims and always derives them from the actor", () => {
    const forged = {
      actor: user,
      clientId: "client-console",
      requestId: "request-1",
      correlationId: "correlation-1",
      actorId: "forged-actor",
      actorKind: "agent",
      tenantId: OTHER_TENANT,
      authSubject: "forged-subject",
    } as unknown as CreateAuditContextInput;
    const audit = createAuditContext(forged);
    expect(audit.actorId).toBe(user.id);
    expect(audit.actorKind).toBe(user.kind);
    expect(audit.tenantId).toBe(user.tenantId);
    expect(audit.authSubject).toBe(user.authSubject);
  });

  it.each(CREDENTIAL_FIELDS)(
    "rejects the credential field %s in audit input",
    (field) => {
      const input = {
        actor: user,
        clientId: "client-console",
        requestId: "request-1",
        correlationId: "correlation-1",
        [field]: "must-not-be-accepted",
      } as unknown as CreateAuditContextInput;
      expect(captureDomainError(() => createAuditContext(input)).code).toBe(
        "CREDENTIALS_NOT_ACCEPTED",
      );
    },
  );

  it("rejects credentials attached to the actor principal", () => {
    const taintedActor = {
      ...user,
      token: "must-not-be-accepted",
    } as unknown as Principal;
    expect(
      captureDomainError(() =>
        createAuditContext({
          actor: taintedActor,
          clientId: "client-console",
          requestId: "request-1",
          correlationId: "correlation-1",
        }),
      ).code,
    ).toBe("CREDENTIALS_NOT_ACCEPTED");
  });

  it("contains exactly the frozen audit fields and no credentials", () => {
    const audit = makeAudit(user);
    expect(Object.keys(audit).sort()).toEqual([
      "actorId",
      "actorKind",
      "authSubject",
      "clientId",
      "correlationId",
      "onBehalfOf",
      "requestId",
      "tenantId",
    ]);
    expect(JSON.stringify(audit)).not.toMatch(/token|password|secret/iu);
  });
});

describe("Role matrix", () => {
  it("exposes exactly the frozen action catalog without duplicates", () => {
    expect(PROJECT_ACTIONS.length).toBe(
      new Set<string>(PROJECT_ACTIONS).size,
    );
    expect([...PROJECT_ACTIONS].sort()).toEqual(
      [...ALL_EXPECTED_ACTIONS].sort(),
    );
    expect(ALL_EXPECTED_ACTIONS.length).toBe(16);
  });

  it("has a stable and unique deny-reason catalog", () => {
    expect(AUTHORIZATION_DENY_REASONS.length).toBe(
      new Set<string>(AUTHORIZATION_DENY_REASONS).size,
    );
    expect(AUTHORIZATION_DENY_REASONS).toContain("ACTION_NOT_PERMITTED");
    expect(AUTHORIZATION_DENY_REASONS).toContain("UNKNOWN_ACTION");
  });

  it.each(matrixCases)(
    "$role / $action must $verdict",
    ({ role, action, verdict }) => {
      const decision = authorizeForRole(role, action);
      if (verdict === "allow") {
        expect(decision).toEqual({
          allowed: true,
          action,
          actorRole: role,
          representedRole: null,
        });
      } else {
        expect(decision).toEqual({
          allowed: false,
          action,
          reason: "ACTION_NOT_PERMITTED",
        });
      }
    },
  );

  it.each([
    { role: "viewer", action: "project.read" },
    { role: "contributor", action: "brief.write" },
    { role: "maintainer", action: "project.update" },
  ] as const)(
    "allows a service principal with the $role role to perform $action",
    ({ role, action }) => {
      const membership = makeMembership({ principal: service, role });
      const decision = authorizeProjectAction(
        makeAuthorizationInput({
          actor: service,
          membership,
          action,
        }),
      );
      expect(decision).toEqual({
        allowed: true,
        action,
        actorRole: role,
        representedRole: null,
      });
    },
  );

  it("defaults unknown runtime actions to deny", () => {
    for (const unknownAction of [
      "project.archive",
      "admin.everything",
      "",
      "project.read ",
    ]) {
      const decision = authorizeForRole("owner", asUnknownAction(unknownAction));
      expect(decision).toEqual({
        allowed: false,
        action: unknownAction,
        reason: "UNKNOWN_ACTION",
      });
    }
  });

  it("defaults an unknown membership role to deny", () => {
    const malformed = {
      ...makeMembership({ principal: user, role: "owner" }),
      role: "superadmin",
    } as unknown as Membership;
    const decision = authorizeProjectAction(
      makeAuthorizationInput({
        actor: user,
        membership: malformed,
        action: "project.read",
      }),
    );
    expect(decision).toEqual({
      allowed: false,
      action: "project.read",
      reason: "ACTOR_MEMBERSHIP_UNAVAILABLE",
    });
  });

  it("defaults malformed authorization input to deny", () => {
    expect(
      authorizeProjectAction(null as unknown as AuthorizationInput),
    ).toEqual({
      allowed: false,
      action: "",
      reason: "INVALID_INPUT",
    });
    expect(
      authorizeProjectAction({
        action: "project.read",
      } as unknown as AuthorizationInput),
    ).toEqual({
      allowed: false,
      action: "project.read",
      reason: "INVALID_INPUT",
    });
  });

  it("ignores a caller-supplied allowed or isOwner claim", () => {
    const forged = {
      ...makeAuthorizationInput({
        actor: user,
        membership: makeMembership({ principal: user, role: "viewer" }),
        action: "release.publish",
      }),
      allowed: true,
      isOwner: true,
    } as unknown as AuthorizationInput;
    expect(authorizeProjectAction(forged)).toEqual({
      allowed: false,
      action: "release.publish",
      reason: "ACTION_NOT_PERMITTED",
    });
  });

  it("exposes no owner shortcut helper", () => {
    expect(identityModule).not.toHaveProperty("isOwner");
  });
});

describe("Authorization attacks", () => {
  it("denies a project in another tenant even with matching project membership", () => {
    const otherTenantProject = makeProject({
      id: "project-other-tenant",
      tenantId: OTHER_TENANT,
    });
    const membership = makeMembership({
      principal: user,
      role: "owner",
      projectId: otherTenantProject.id,
      tenantId: OTHER_TENANT,
    });
    const decision = authorizeProjectAction(
      makeAuthorizationInput({
        actor: user,
        project: otherTenantProject,
        membership,
        action: "project.read",
      }),
    );
    expect(decision).toEqual({
      allowed: false,
      action: "project.read",
      reason: "TENANT_MISMATCH",
    });
  });

  it("denies a membership that belongs to another project", () => {
    const membership = makeMembership({
      principal: user,
      role: "owner",
      projectId: OTHER_PROJECT_ID,
    });
    const decision = authorizeProjectAction(
      makeAuthorizationInput({
        actor: user,
        membership,
        action: "project.read",
      }),
    );
    expect(decision).toEqual({
      allowed: false,
      action: "project.read",
      reason: "ACTOR_MEMBERSHIP_UNAVAILABLE",
    });
  });

  it("denies an incomplete project snapshot", () => {
    const incomplete = {
      id: PROJECT_ID,
      tenantId: TENANT,
    } as unknown as Project;
    const membership = makeMembership({ principal: user, role: "owner" });
    const decision = authorizeProjectAction(
      makeAuthorizationInput({
        actor: user,
        project: incomplete,
        membership,
        action: "project.read",
      }),
    );
    expect(decision).toEqual({
      allowed: false,
      action: "project.read",
      reason: "INVALID_INPUT",
    });
  });

  it("denies a missing actor membership", () => {
    const decision = authorizeProjectAction(
      makeAuthorizationInput({
        actor: user,
        membership: null,
        action: "project.read",
      }),
    );
    expect(decision).toEqual({
      allowed: false,
      action: "project.read",
      reason: "ACTOR_MEMBERSHIP_UNAVAILABLE",
    });
  });

  it("denies a revoked actor membership", () => {
    const membership = revokeMembership({
      membership: makeMembership({ principal: user, role: "owner" }),
      revokedAt: T1,
    });
    const decision = authorizeProjectAction(
      makeAuthorizationInput({
        actor: user,
        membership,
        action: "project.read",
      }),
    );
    expect(decision).toEqual({
      allowed: false,
      action: "project.read",
      reason: "ACTOR_MEMBERSHIP_UNAVAILABLE",
    });
  });

  it("denies a membership issued to a different principal", () => {
    const otherUser = makePrincipal({ id: "user-other" });
    const membership = makeMembership({
      principal: otherUser,
      role: "owner",
    });
    const decision = authorizeProjectAction(
      makeAuthorizationInput({
        actor: user,
        membership,
        action: "project.read",
      }),
    );
    expect(decision).toEqual({
      allowed: false,
      action: "project.read",
      reason: "ACTOR_MEMBERSHIP_UNAVAILABLE",
    });
  });

  it("denies a membership from another tenant", () => {
    const membership = makeMembership({
      principal: user,
      role: "owner",
      tenantId: OTHER_TENANT,
    });
    const decision = authorizeProjectAction(
      makeAuthorizationInput({
        actor: user,
        membership,
        action: "project.read",
      }),
    );
    expect(decision).toEqual({
      allowed: false,
      action: "project.read",
      reason: "ACTOR_MEMBERSHIP_UNAVAILABLE",
    });
  });

  it("denies an active membership that already has revokedAt", () => {
    const malformed = {
      ...makeMembership({ principal: user, role: "owner" }),
      revokedAt: T1,
    } as unknown as Membership;
    const decision = authorizeProjectAction(
      makeAuthorizationInput({
        actor: user,
        membership: malformed,
        action: "project.read",
      }),
    );
    expect(decision).toEqual({
      allowed: false,
      action: "project.read",
      reason: "ACTOR_MEMBERSHIP_UNAVAILABLE",
    });
  });

  it.each([
    { label: "a user with the agent role", actor: user, role: "agent" },
    { label: "an agent with the owner role", actor: agent, role: "owner" },
    { label: "an agent with the viewer role", actor: agent, role: "viewer" },
    { label: "a service with the agent role", actor: service, role: "agent" },
  ] as const)("denies $label", ({ actor, role }) => {
    const membership = makeMembership({ principal: actor, role });
    const decision = authorizeProjectAction(
      makeAuthorizationInput({
        actor,
        membership,
        action: "project.read",
      }),
    );
    expect(decision).toEqual({
      allowed: false,
      action: "project.read",
      reason: "ROLE_KIND_MISMATCH",
    });
  });

  it.each([
    "project.read",
    "brief.expectation.confirm",
    "release.publish",
    "release.discard",
    "project.policy.update",
  ] as const)(
    "denies a service principal with the owner role for %s",
    (action) => {
      const membership = makeMembership({
        principal: service,
        role: "owner",
      });
      const decision = authorizeProjectAction(
        makeAuthorizationInput({
          actor: service,
          membership,
          action,
        }),
      );
      expect(decision).toEqual({
        allowed: false,
        action,
        reason: "ROLE_KIND_MISMATCH",
      });
    },
  );

  const validAudit = makeAudit(user);
  it.each([
    {
      label: "actorId",
      audit: { ...validAudit, actorId: "forged-actor" },
    },
    {
      label: "actorKind",
      audit: { ...validAudit, actorKind: "agent" as const },
    },
    {
      label: "tenantId",
      audit: { ...validAudit, tenantId: OTHER_TENANT },
    },
    {
      label: "authSubject",
      audit: { ...validAudit, authSubject: "forged-subject" },
    },
  ])("denies a forged audit $label", ({ audit }) => {
    const membership = makeMembership({ principal: user, role: "owner" });
    const decision = authorizeProjectAction(
      makeAuthorizationInput({
        actor: user,
        audit,
        membership,
        action: "project.read",
      }),
    );
    expect(decision).toEqual({
      allowed: false,
      action: "project.read",
      reason: "AUDIT_CONTEXT_MISMATCH",
    });
  });

  it("denies an audit context issued for a different actor", () => {
    const otherUser = makePrincipal({ id: "user-other" });
    const audit = makeAudit(otherUser);
    const membership = makeMembership({ principal: user, role: "owner" });
    const decision = authorizeProjectAction(
      makeAuthorizationInput({
        actor: user,
        audit,
        membership,
        action: "project.read",
      }),
    );
    expect(decision).toEqual({
      allowed: false,
      action: "project.read",
      reason: "AUDIT_CONTEXT_MISMATCH",
    });
  });

  it.each(["user", "service"] as const)(
    "denies onBehalfOf for a %s actor",
    (kind) => {
      const actor = makePrincipal({ id: `principal-${kind}`, kind });
      const membership = makeMembership({ principal: actor, role: "viewer" });
      const audit: AuditContext = {
        ...makeAudit(actor),
        onBehalfOf: {
          id: representedUser.id,
          kind: "user",
          tenantId: representedUser.tenantId,
        },
      };
      const decision = authorizeProjectAction(
        makeAuthorizationInput({
          actor,
          audit,
          membership,
          action: "project.read",
        }),
      );
      expect(decision).toEqual({
        allowed: false,
        action: "project.read",
        reason: "DELEGATION_NOT_ALLOWED",
      });
    },
  );

  it("denies represented fields when the audit has no delegation", () => {
    const membership = makeMembership({ principal: user, role: "viewer" });
    const representedMembership = makeMembership({
      principal: representedUser,
      role: "viewer",
    });
    const decision = authorizeProjectAction({
      ...makeAuthorizationInput({
        actor: user,
        membership,
        action: "project.read",
      }),
      representedPrincipal: representedUser,
      representedMembership,
    });
    expect(decision).toEqual({
      allowed: false,
      action: "project.read",
      reason: "DELEGATION_NOT_ALLOWED",
    });
  });
});

describe("Agent delegation", () => {
  it.each([
    "brief.expectation.confirm",
    "release.publish",
    "release.discard",
    "project.policy.update",
  ] as const)(
    "denies owner-only action %s to an agent without delegation",
    (action) => {
      const decision = authorizeForRole("agent", action);
      expect(decision).toEqual({
        allowed: false,
        action,
        reason: "ACTION_NOT_PERMITTED",
      });
    },
  );

  it.each([
    { role: "viewer", action: "project.read" },
    { role: "contributor", action: "brief.write" },
    { role: "contributor", action: "item.write" },
    { role: "maintainer", action: "release.prepare" },
    { role: "owner", action: "project.update" },
    { role: "owner", action: "project.read" },
  ] as const)(
    "allows a delegated agent with represented $role to perform $action",
    ({ role, action }) => {
      const decision = authorizeProjectAction(
        makeDelegatedInput({ representedRole: role, action }),
      );
      expect(decision).toEqual({
        allowed: true,
        action,
        actorRole: "agent",
        representedRole: role,
      });
    },
  );

  it.each([
    { role: "viewer", action: "brief.write" },
    { role: "viewer", action: "item.write" },
    { role: "viewer", action: "project.update" },
    { role: "contributor", action: "decision.record" },
    { role: "contributor", action: "release.publish" },
    { role: "maintainer", action: "release.publish" },
    { role: "owner", action: "release.publish" },
    { role: "maintainer", action: "release.discard" },
    { role: "owner", action: "release.discard" },
    { role: "owner", action: "project.policy.update" },
    { role: "owner", action: "brief.expectation.confirm" },
  ] as const)(
    "denies a delegated agent with represented $role the action $action",
    ({ role, action }) => {
      const decision = authorizeProjectAction(
        makeDelegatedInput({ representedRole: role, action }),
      );
      expect(decision).toEqual({
        allowed: false,
        action,
        reason: "ACTION_NOT_PERMITTED",
      });
    },
  );

  it("denies a frozen agent before evaluating membership or delegation", () => {
    const frozenAgent = changePrincipalFrozenState({
      principal: agent,
      frozenAt: T1,
      updatedAt: T1,
    });
    const direct = authorizeProjectAction(
      makeAuthorizationInput({
        actor: frozenAgent,
        membership: makeMembership({ principal: frozenAgent, role: "agent" }),
      }),
    );
    expect(direct).toEqual({
      allowed: false,
      action: "project.read",
      reason: "ACTOR_FROZEN",
    });
    const delegated = authorizeProjectAction({
      ...makeDelegatedInput(),
      actor: frozenAgent,
      audit: makeAudit(frozenAgent, {
        id: representedUser.id,
        kind: "user",
        tenantId: representedUser.tenantId,
      }),
    });
    expect(delegated).toEqual({
      allowed: false,
      action: "project.read",
      reason: "ACTOR_FROZEN",
    });
  });

  it("denies a delegated agent when the represented membership is missing", () => {
    const decision = authorizeProjectAction(
      makeDelegatedInput({ representedMembership: null }),
    );
    expect(decision).toEqual({
      allowed: false,
      action: "project.read",
      reason: "DELEGATION_MISMATCH",
    });
  });

  it("denies a delegated agent when the represented principal is missing", () => {
    const base = makeDelegatedInput();
    const decision = authorizeProjectAction({
      ...base,
      representedPrincipal: null,
    });
    expect(decision).toEqual({
      allowed: false,
      action: "project.read",
      reason: "DELEGATION_MISMATCH",
    });
  });

  it("denies a represented principal that does not match audit.onBehalfOf", () => {
    const otherUser = makePrincipal({ id: "user-other" });
    const base = makeDelegatedInput();
    const audit: AuditContext = {
      ...base.audit,
      onBehalfOf: {
        id: otherUser.id,
        kind: "user",
        tenantId: otherUser.tenantId,
      },
    };
    const decision = authorizeProjectAction({ ...base, audit });
    expect(decision).toEqual({
      allowed: false,
      action: "project.read",
      reason: "DELEGATION_MISMATCH",
    });
  });

  it("denies a represented principal of kind service", () => {
    const serviceDelegate = makePrincipal({
      id: "service-delegate",
      kind: "service",
    });
    const decision = authorizeProjectAction(
      makeDelegatedInput({
        representedPrincipal: serviceDelegate,
        representedRole: "viewer",
        action: "project.read",
      }),
    );
    expect(decision).toEqual({
      allowed: false,
      action: "project.read",
      reason: "DELEGATION_MISMATCH",
    });
  });

  it("denies an agent delegation to a user in another tenant", () => {
    const otherTenantUser = makePrincipal({
      id: "user-other-tenant",
      tenantId: OTHER_TENANT,
    });
    const otherTenantMembership = makeMembership({
      principal: otherTenantUser,
      role: "owner",
      tenantId: OTHER_TENANT,
    });
    const audit: AuditContext = {
      ...makeAudit(agent),
      onBehalfOf: {
        id: otherTenantUser.id,
        kind: "user",
        tenantId: OTHER_TENANT,
      },
    };
    const decision = authorizeProjectAction({
      ...makeAuthorizationInput({
        actor: agent,
        audit,
        membership: makeMembership({ principal: agent, role: "agent" }),
        action: "project.read",
      }),
      representedPrincipal: otherTenantUser,
      representedMembership: otherTenantMembership,
    });
    expect(decision).toEqual({
      allowed: false,
      action: "project.read",
      reason: "DELEGATION_MISMATCH",
    });
  });

  it("denies a revoked represented membership", () => {
    const membership = revokeMembership({
      membership: makeMembership({ principal: representedUser, role: "owner" }),
      revokedAt: T1,
    });
    const decision = authorizeProjectAction(
      makeDelegatedInput({
        representedRole: "owner",
        representedMembership: membership,
        action: "project.read",
      }),
    );
    expect(decision).toEqual({
      allowed: false,
      action: "project.read",
      reason: "REPRESENTED_MEMBERSHIP_UNAVAILABLE",
    });
  });

  it("denies a represented membership that belongs to another project", () => {
    const membership = makeMembership({
      principal: representedUser,
      role: "owner",
      projectId: OTHER_PROJECT_ID,
    });
    const decision = authorizeProjectAction(
      makeDelegatedInput({
        representedRole: "owner",
        representedMembership: membership,
        action: "project.read",
      }),
    );
    expect(decision).toEqual({
      allowed: false,
      action: "project.read",
      reason: "REPRESENTED_MEMBERSHIP_UNAVAILABLE",
    });
  });

  it("denies a represented membership issued to another principal", () => {
    const otherUser = makePrincipal({ id: "user-other" });
    const membership = makeMembership({ principal: otherUser, role: "owner" });
    const decision = authorizeProjectAction(
      makeDelegatedInput({
        representedRole: "owner",
        representedMembership: membership,
        action: "project.read",
      }),
    );
    expect(decision).toEqual({
      allowed: false,
      action: "project.read",
      reason: "REPRESENTED_MEMBERSHIP_UNAVAILABLE",
    });
  });

  it("denies a represented membership from another tenant", () => {
    const membership = makeMembership({
      principal: representedUser,
      role: "owner",
      tenantId: OTHER_TENANT,
    });
    const decision = authorizeProjectAction(
      makeDelegatedInput({
        representedRole: "owner",
        representedMembership: membership,
        action: "project.read",
      }),
    );
    expect(decision).toEqual({
      allowed: false,
      action: "project.read",
      reason: "REPRESENTED_MEMBERSHIP_UNAVAILABLE",
    });
  });

  it("denies a represented user holding the agent role", () => {
    const membership = makeMembership({
      principal: representedUser,
      role: "agent",
    });
    const decision = authorizeProjectAction(
      makeDelegatedInput({
        representedRole: "agent",
        representedMembership: membership,
        action: "project.read",
      }),
    );
    expect(decision).toEqual({
      allowed: false,
      action: "project.read",
      reason: "REPRESENTED_MEMBERSHIP_UNAVAILABLE",
    });
  });
});

describe("assertProjectAction", () => {
  it("returns void for an allowed action", () => {
    const membership = makeMembership({ principal: user, role: "owner" });
    expect(
      assertProjectAction(
        makeAuthorizationInput({
          actor: user,
          membership,
          action: "release.publish",
        }),
      ),
    ).toBeUndefined();
  });

  it("throws AUTHORIZATION_DENIED for a denied action without leaking details", () => {
    const membership = makeMembership({ principal: user, role: "viewer" });
    const error = captureDomainError(() =>
      assertProjectAction(
        makeAuthorizationInput({
          actor: user,
          membership,
          action: "release.publish",
        }),
      ),
    );
    expect(error.code).toBe("AUTHORIZATION_DENIED");
    expect(error.message).not.toContain(PROJECT_ID);
    expect(error.message).not.toContain(membership.id);
    expect(error.message).not.toContain("release.publish");
  });

  it("throws AUTHORIZATION_DENIED for an unknown action", () => {
    const error = captureDomainError(() =>
      assertProjectAction(
        makeAuthorizationInput({
          actor: user,
          membership: makeMembership({ principal: user, role: "owner" }),
          action: asUnknownAction("project.archive"),
        }),
      ),
    );
    expect(error.code).toBe("AUTHORIZATION_DENIED");
  });

  it("throws AUTHORIZATION_DENIED for malformed input", () => {
    expect(
      captureDomainError(() =>
        assertProjectAction(null as unknown as AuthorizationInput),
      ).code,
    ).toBe("AUTHORIZATION_DENIED");
  });

  it("throws AUTHORIZATION_DENIED for a revoked represented user", () => {
    const membership = revokeMembership({
      membership: makeMembership({ principal: representedUser, role: "owner" }),
      revokedAt: T1,
    });
    const error = captureDomainError(() =>
      assertProjectAction(
        makeDelegatedInput({
          representedRole: "owner",
          representedMembership: membership,
        }),
      ),
    );
    expect(error.code).toBe("AUTHORIZATION_DENIED");
  });
});

describe("Authorization freshness and immutability", () => {
  it("recomputes from the latest snapshot instead of caching an allow decision", () => {
    const membership = makeMembership({ principal: user, role: "owner" });
    const first = authorizeProjectAction(
      makeAuthorizationInput({
        actor: user,
        membership,
        action: "project.read",
      }),
    );
    expect(first).toEqual({
      allowed: true,
      action: "project.read",
      actorRole: "owner",
      representedRole: null,
    });

    const revoked = revokeMembership({ membership, revokedAt: T1 });
    const second = authorizeProjectAction(
      makeAuthorizationInput({
        actor: user,
        membership: revoked,
        action: "project.read",
      }),
    );
    expect(second).toEqual({
      allowed: false,
      action: "project.read",
      reason: "ACTOR_MEMBERSHIP_UNAVAILABLE",
    });
  });

  it("does not mutate its authorization input or nested snapshots", () => {
    const membership = Object.freeze(
      makeMembership({ principal: user, role: "owner" }),
    );
    const project = Object.freeze(makeProject());
    const input = Object.freeze(
      makeAuthorizationInput({
        actor: user,
        membership,
        project,
        action: "project.read",
      }),
    );
    const before = JSON.stringify(input);
    const decision = authorizeProjectAction(input);
    expect(decision.allowed).toBe(true);
    expect(JSON.stringify(input)).toBe(before);
    expect(membership.status).toBe("active");
    expect(project.updatedAt).toBe(T0);
  });

  it("is deterministic for identical snapshots", () => {
    const membership = makeMembership({ principal: user, role: "maintainer" });
    const input = makeAuthorizationInput({
      actor: user,
      membership,
      action: "release.prepare",
    });
    expect(authorizeProjectAction(input)).toEqual(
      authorizeProjectAction(input),
    );
  });
});