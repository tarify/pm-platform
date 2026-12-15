/**
 * local access storage unit tests: authorization-code issuance, atomic
 * consumption and the token exchange, exercised through a recording SQL fake.
 *
 * The fake keeps the real statement text so the tests can assert the two
 * properties that matter for security: the code is consumed by one
 * conditional `UPDATE … RETURNING` (no read-then-write race) and only its
 * SHA-256 digest is ever written.
 */
import { createHash } from "node:crypto";
import { createPrincipal } from "@pm-platform/core";
import type { Principal } from "@pm-platform/core";
import { describe, expect, it } from "vitest";
import {
  AGENT_AUTHORIZATION_CLIENT_ID,
  AGENT_AUTHORIZATION_CODE_TTL_SECONDS,
  AGENT_AUTHORIZATION_CREDENTIAL_TTL_SECONDS,
  AgentAuthorizationRejectedError,
  AgentAuthorizationStorage,
  assertRedirectUri,
  canManageProjectMemberships,
  constantTimeDigestEquals,
  credentialLabelFor,
  deriveCodeChallenge,
  digestAgentAuthorizationSecret,
  intersectMembershipRoles,
} from "./agent-authorization-storage.js";
import type { SqlQueryResult, SqlRunner, SqlTransaction } from "./sql.js";

const NOW = new Date("2026-12-13T10:00:00.000Z");
const TENANT = "tenant-a";

interface Recorded {
  readonly text: string;
  readonly values: readonly unknown[];
}

function userPrincipal(id = "user-1", tenantId = TENANT): Principal {
  return createPrincipal({
    id,
    kind: "user",
    tenantId,
    displayName: `User ${id}`,
    authSubject: `account|${id}`,
    createdAt: NOW.toISOString(),
  });
}

function agentPrincipal(
  input: {
    readonly id?: string;
    readonly owner?: string;
    readonly frozenAt?: string | null;
  } = {},
): Principal {
  return createPrincipal({
    id: input.id ?? "agent-1",
    kind: "agent",
    tenantId: TENANT,
    displayName: "Lead",
    authSubject: `agent|${input.id ?? "agent-1"}`,
    ownerPrincipalId: input.owner ?? "user-1",
    ...(input.frozenAt === undefined ? {} : { frozenAt: input.frozenAt }),
    createdAt: NOW.toISOString(),
  });
}

function membershipData(
  projectId: string,
  principalId: string,
  role: string,
): Record<string, unknown> {
  return {
    id: `mem-${principalId}-${projectId}`,
    tenantId: TENANT,
    projectId,
    principalId,
    role,
    status: "active",
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    revokedAt: null,
  };
}

interface FakeStoreOptions {
  readonly user?: Principal;
  readonly memberships?: readonly (MembershipSnapshotInput)[];
  readonly agents?: readonly principalRowInput[];
  readonly project?: { readonly id: string; readonly tenantId: string };
  readonly failOn?: RegExp;
}

interface MembershipSnapshotInput {
  readonly projectId: string;
  readonly principalId: string;
  readonly role: string;
  readonly status?: "active" | "revoked";
}

interface principalRowInput {
  readonly principal: Principal;
}

class FakeStore {
  readonly calls: Recorded[] = [];
  readonly options: FakeStoreOptions;
  readonly inserted: Record<string, unknown>[] = [];
  readonly tenantAudits: Record<string, unknown>[] = [];
  readonly userCredentialRows: Record<string, unknown>[] = [];
  authorizationRow: Record<string, unknown> | null = null;
  agentRows: Principal[];
  userRow: Principal | null;
  transactionCount = 0;

  constructor(options: FakeStoreOptions = {}) {
    this.options = options;
    this.userRow = options.user ?? userPrincipal();
    const agents = (options.agents ?? [{ principal: agentPrincipal() }]).map(
      (entry) => entry.principal,
    );
    this.agentRows = agents;
  }

  get runner(): SqlRunner {
    return {
      transaction: async <T>(work: (tx: SqlTransaction) => Promise<T>) => {
        this.transactionCount += 1;
        return work({ query: (text, values) => this.query(text, values) });
      },
    };
  }

  #record(text: string, values: readonly unknown[]): void {
    this.calls.push({ text, values });
  }

  #membershipsFor(principalId: string): readonly Record<string, unknown>[] {
    return (this.options.memberships ?? [])
      .filter(
        (entry) =>
          entry.principalId === principalId && entry.status !== "revoked",
      )
      .map((entry) => ({
        id: `mem-${entry.principalId}-${entry.projectId}`,
        tenant_id: TENANT,
        project_id: entry.projectId,
        principal_id: entry.principalId,
        role: entry.role,
        status: "active",
        data: membershipData(entry.projectId, entry.principalId, entry.role),
        created_at: NOW.toISOString(),
        updated_at: NOW.toISOString(),
        revoked_at: null,
      }));
  }

  query(
    text: string,
    values: readonly unknown[] = [],
  ): Promise<SqlQueryResult> {
    return Promise.resolve(this.#handle(text, values));
  }

  #handle(text: string, values: readonly unknown[]): SqlQueryResult {
    this.#record(text, values);
    if (this.options.failOn?.test(text) === true) {
      throw new Error("forced failure");
    }
    if (text.includes("INSERT INTO agent_authorization_codes")) {
      const row = {
        id: values[0],
        tenant_id: values[1],
        user_principal_id: values[2],
        agent_principal_id: values[3],
        project_id: values[4],
        code_hash: values[5],
        code_challenge: values[6],
        redirect_uri: values[7],
        client_id: values[8],
        label: values[9],
        created_at: values[10],
        expires_at: values[11],
        consumed_at: null,
      };
      this.inserted.push(row);
      return { rows: [], rowCount: 1 };
    }
    if (text.includes("UPDATE agent_authorization_codes")) {
      const row = this.authorizationRow;
      const nowIso = String(values[1]);
      const tenantFilter = typeof values[2] === "string" ? values[2] : null;
      if (
        row === null ||
        row["code_hash"] !== values[0] ||
        row["consumed_at"] !== null ||
        String(row["expires_at"]) <= nowIso ||
        (tenantFilter !== null && row["tenant_id"] !== tenantFilter)
      ) {
        return { rows: [], rowCount: 0 };
      }
      row["consumed_at"] = nowIso;
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (text.includes("INSERT INTO tenant_audit_events")) {
      this.tenantAudits.push({ values: [...values] });
      return { rows: [], rowCount: 1 };
    }
    if (text.includes("INSERT INTO user_credentials")) {
      this.userCredentialRows.push({ values: [...values] });
      return { rows: [], rowCount: 1 };
    }
    if (text.includes("COUNT(*) AS count")) {
      return { rows: [{ count: 0 }], rowCount: 1 };
    }
    if (text.includes("FROM projects")) {
      const projectId = this.options.project?.id ?? "prj-1";
      const project = {
        id: projectId,
        tenantId: this.options.project?.tenantId ?? TENANT,
        name: "Project One",
        objective: null,
        createdAt: NOW.toISOString(),
        updatedAt: NOW.toISOString(),
      };
      return {
        rows: [
          {
            id: project.id,
            tenant_id: project.tenantId,
            data: project,
            revision: 1,
            created_at: project.createdAt,
            updated_at: project.updatedAt,
          },
        ],
        rowCount: 1,
      };
    }
    if (text.includes("FROM memberships")) {
      // `findActiveMembership`: ($1 = principal_id, $2 = project_id).
      const principalId = String(values[0]);
      const projectId = String(values[1]);
      const rows = this.#membershipsFor(principalId).filter(
        (row) => row["project_id"] === projectId,
      );
      return { rows, rowCount: rows.length };
    }
    if (text.includes("FROM principals")) {
      const principalId = String(values[0]);
      for (const principal of this.agentRows) {
        if (principal.id === principalId) {
          return {
            rows: [
              {
                id: principal.id,
                tenant_id: principal.tenantId,
                data: principal,
                created_at: principal.createdAt,
                updated_at: principal.updatedAt,
              },
            ],
            rowCount: 1,
          };
        }
      }
      if (this.userRow !== null && this.userRow.id === principalId) {
        return {
          rows: [
            {
              id: this.userRow.id,
              tenant_id: this.userRow.tenantId,
              data: this.userRow,
              created_at: this.userRow.createdAt,
              updated_at: this.userRow.updatedAt,
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    }
    throw new Error(`unexpected statement: ${text.slice(0, 60)}`);
  }
}

const VERIFIER = "v".repeat(43);
const CHALLENGE = deriveCodeChallenge(VERIFIER);
const REDIRECT = "http://127.0.0.1:51742/callback";

function issueInput(overrides: Record<string, unknown> = {}): {
  readonly tenantId: string;
  readonly user: Principal;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly projectId: string;
  readonly agentId: string;
  readonly now: Date;
  readonly label?: string | null;
} {
  return {
    tenantId: TENANT,
    user: userPrincipal(),
    redirectUri: REDIRECT,
    codeChallenge: CHALLENGE,
    projectId: "prj-1",
    agentId: "agent-1",
    now: NOW,
    ...overrides,
  };
}

function withMemberships(
  input: FakeStoreOptions & {
    readonly agent?: Principal;
  } = {},
): FakeStore {
  const agent = input.agent ?? agentPrincipal();
  return new FakeStore({
    ...input,
    agents: [{ principal: agent }],
    memberships: [
      { projectId: "prj-1", principalId: "user-1", role: "owner" },
      { projectId: "prj-1", principalId: agent.id, role: "agent" },
    ],
  });
}

describe("local access agent authorization primitives", () => {
  it("derives the S256 challenge and compares digests in constant time", () => {
    expect(CHALLENGE).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(CHALLENGE).toBe(
      createHash("sha256").update(VERIFIER, "ascii").digest("base64url"),
    );
    expect(constantTimeDigestEquals(CHALLENGE, CHALLENGE)).toBe(true);
    expect(constantTimeDigestEquals(CHALLENGE, deriveCodeChallenge("w".repeat(43)))).toBe(
      false,
    );
    // Different lengths must not throw (timingSafeEqual requires equal sizes).
    expect(constantTimeDigestEquals("short", CHALLENGE)).toBe(false);
  });

  it("only accepts a loopback callback URI on a valid port", () => {
    expect(assertRedirectUri(REDIRECT)).toBe(REDIRECT);
    for (const candidate of [
      "http://localhost:51742/callback",
      "https://127.0.0.1:51742/callback",
      "http://127.0.0.1:0/callback",
      "http://127.0.0.1:70000/callback",
      "http://127.0.0.1:51742/callback?x=1",
      "http://10.0.0.5:51742/callback",
      "http://127.0.0.1:51742/",
    ]) {
      expect(() => assertRedirectUri(candidate)).toThrow();
    }
  });

  it("labels a new device as pm-cli@<host> and keeps a safe explicit label", () => {
    expect(credentialLabelFor(null, "ws-01")).toBe("pm-cli@ws-01");
    expect(credentialLabelFor("  ", "ws-01")).toBe("pm-cli@ws-01");
    expect(credentialLabelFor("agent@workstation", "ws-01")).toBe("agent@workstation");
    expect(credentialLabelFor("bad label with spaces", "ws-01")).toBe("pm-cli@ws-01");
    expect(credentialLabelFor(null, "bad host!")).toBe("pm-cli@unknown-host");
    expect(credentialLabelFor("x".repeat(65), "h")).toBe("pm-cli@h");
  });

  it("narrows an agent role by the confirmed user role", () => {
    expect(intersectMembershipRoles("agent", "owner")).toBe("agent");
    expect(intersectMembershipRoles("agent", "viewer")).toBe("agent");
    expect(intersectMembershipRoles("agent", "agent")).toBe("agent");
    expect(canManageProjectMemberships("owner")).toBe(true);
    expect(canManageProjectMemberships("maintainer")).toBe(true);
    expect(canManageProjectMemberships("contributor")).toBe(false);
    expect(canManageProjectMemberships(null)).toBe(false);
  });
});

describe("AgentAuthorizationStorage.issueCode", () => {
  it("stores only the digest and binds user, agent, project and challenge", async () => {
    const store = withMemberships();
    const storage = new AgentAuthorizationStorage(store.runner);

    const issued = await storage.issueCode(issueInput({ label: "agent@workstation" }));

    expect(issued.code).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(issued.expiresIn).toBe(AGENT_AUTHORIZATION_CODE_TTL_SECONDS);
    expect(issued.redirectUri).toBe(REDIRECT);
    expect(issued.expiresAt).toBe(
      new Date(NOW.getTime() + 90_000).toISOString(),
    );
    expect(store.inserted).toHaveLength(1);
    const row = store.inserted[0]!;
    expect(row["code_hash"]).toBe(digestAgentAuthorizationSecret(issued.code));
    expect(row["code_hash"]).not.toBe(issued.code);
    expect(row["code_challenge"]).toBe(CHALLENGE);
    expect(row["user_principal_id"]).toBe("user-1");
    expect(row["agent_principal_id"]).toBe("agent-1");
    expect(row["project_id"]).toBe("prj-1");
    expect(row["client_id"]).toBe(AGENT_AUTHORIZATION_CLIENT_ID);
    expect(row["label"]).toBe("agent@workstation");
    // The plaintext code, the verifier and its challenge never share a column
    // with the stored row.
    expect(JSON.stringify(row)).not.toContain(issued.code);
    expect(JSON.stringify(row)).not.toContain(VERIFIER);
    // Tenant audit is written in the same transaction without any secret.
    expect(store.tenantAudits).toHaveLength(1);
    const audit = store.tenantAudits[0]!;
    expect(audit["values"]).toContain("agent.authorization.code.issued");
    expect(JSON.stringify(audit)).not.toContain(issued.code);
    expect(JSON.stringify(audit)).not.toContain(digestAgentAuthorizationSecret(issued.code));
  });

  it("rejects an agent owned by someone else, frozen, or without project membership", async () => {
    const cases: readonly {
      readonly name: string;
      readonly store: FakeStore;
      readonly reason: string;
    }[] = [
      {
        name: "other user's agent",
        store: withMemberships({ agent: agentPrincipal({ owner: "user-2" }) }),
        reason: "agent-unavailable",
      },
      {
        name: "frozen agent",
        store: withMemberships({
          agent: agentPrincipal({ frozenAt: NOW.toISOString() }),
        }),
        reason: "agent-unavailable",
      },
      {
        name: "agent without a project membership",
        store: new FakeStore({
          agents: [{ principal: agentPrincipal() }],
          memberships: [{ projectId: "prj-1", principalId: "user-1", role: "owner" }],
        }),
        reason: "agent-unavailable",
      },
      {
        name: "user without a project membership",
        store: new FakeStore({
          agents: [{ principal: agentPrincipal() }],
          memberships: [],
        }),
        reason: "project-membership-inactive",
      },
    ];
    for (const entry of cases) {
      const storage = new AgentAuthorizationStorage(entry.store.runner);
      const error = await storage.issueCode(issueInput()).catch((reason: unknown) => reason);
      expect(error, entry.name).toBeInstanceOf(AgentAuthorizationRejectedError);
      expect((error as AgentAuthorizationRejectedError).reason, entry.name).toBe(
        entry.reason,
      );
      expect(entry.store.inserted, entry.name).toHaveLength(0);
      expect(entry.store.tenantAudits, entry.name).toHaveLength(0);
    }
  });

  it("computes the candidate list from ownership, freeze state and membership", async () => {
    const store = new FakeStore({
      agents: [
        { principal: agentPrincipal({ id: "agent-mine" }) },
        { principal: agentPrincipal({ id: "agent-frozen", frozenAt: NOW.toISOString() }) },
        { principal: agentPrincipal({ id: "agent-other", owner: "user-2" }) },
      ],
      memberships: [
        { projectId: "prj-1", principalId: "user-1", role: "maintainer" },
        { projectId: "prj-1", principalId: "agent-mine", role: "agent" },
        { projectId: "prj-1", principalId: "agent-frozen", role: "agent" },
        { projectId: "prj-1", principalId: "agent-other", role: "agent" },
      ],
    });
    const storage = new AgentAuthorizationStorage(store.runner);
    const candidates = await storage.listCandidates({
      tenantId: TENANT,
      user: userPrincipal(),
      projectId: "prj-1",
    });
    // The fake does not evaluate the candidate JOIN; assert on the SQL and on
    // the effective-role projection that the row set feeds.
    const candidateQuery = store.calls.find((call) =>
      call.text.includes("owner_principal_id"),
    );
    expect(candidateQuery?.text).toContain("p.frozen_at IS NULL");
    expect(candidateQuery?.text).toContain("m.status = 'active'");
    expect(candidateQuery?.text).toContain("m.role = 'agent'");
    expect(candidateQuery?.values).toEqual([TENANT, "user-1", "prj-1"]);
    expect(candidates).toEqual([]);
  });
});

describe("AgentAuthorizationStorage.exchange", () => {
  async function issueAndStore(store: FakeStore): Promise<{
    readonly storage: AgentAuthorizationStorage;
    readonly code: string;
  }> {
    const storage = new AgentAuthorizationStorage(
      store.runner,
    );
    const issued = await storage.issueCode(issueInput());
    // Mirror what the SQL fake persisted so the consume statement can find it.
    store.authorizationRow = { ...store.inserted[0]! };
    return { storage, code: issued.code };
  }

  it("consumes the code once and issues a device credential in the same transaction", async () => {
    const store = withMemberships();
    const { storage, code } = await issueAndStore(store);

    const exchanged = await storage.exchange({
      tenantId: TENANT,
      code,
      codeVerifier: VERIFIER,
      redirectUri: REDIRECT,
      label: "pm-cli@ws-01",
      now: NOW,
    });

    expect(exchanged).not.toBeNull();
    expect(exchanged?.agentId).toBe("agent-1");
    expect(exchanged?.projectId).toBe("prj-1");
    expect(exchanged?.credential).toMatch(/^uat-[A-Za-z0-9-]{1,64}_[A-Za-z0-9_-]{32,128}$/u);
    expect(exchanged?.expiresAt).toBe(
      new Date(NOW.getTime() + AGENT_AUTHORIZATION_CREDENTIAL_TTL_SECONDS * 1000)
        .toISOString(),
    );
    // The consume statement is a single conditional UPDATE … RETURNING.
    const consume = store.calls.find((call) =>
      call.text.includes("UPDATE agent_authorization_codes"),
    );
    expect(consume?.text).toContain("consumed_at IS NULL");
    expect(consume?.text).toContain("expires_at >");
    expect(consume?.text).toContain("RETURNING");
    // The credential is stored as a digest; the audit carries no secret.
    expect(JSON.stringify(store.userCredentialRows)).not.toContain(
      exchanged?.credential,
    );
    const redeemed = store.tenantAudits.find(
      (entry) =>
        Array.isArray(entry["values"]) &&
        (entry["values"] as readonly unknown[]).includes(
          "agent.authorization.code.redeemed",
        ),
    );
    expect(redeemed).toBeDefined();
    expect(JSON.stringify(redeemed)).not.toContain(exchanged?.credential);
    expect(JSON.stringify(redeemed)).not.toContain(code);
  });

  it("rejects a replay, a wrong verifier, a mismatched redirect URI and an expired code", async () => {
    const store = withMemberships();
    const { storage, code } = await issueAndStore(store);

    await expect(
      storage.exchange({
        tenantId: TENANT,
        code,
        codeVerifier: "w".repeat(43),
        redirectUri: REDIRECT,
        now: NOW,
      }),
    ).resolves.toBeNull();

    // The failed PKCE attempt burnt the code: a later correct attempt fails.
    await expect(
      storage.exchange({
        tenantId: TENANT,
        code,
        codeVerifier: VERIFIER,
        redirectUri: REDIRECT,
        now: NOW,
      }),
    ).resolves.toBeNull();

    const other = await issueAndStore(store);
    await expect(
      other.storage.exchange({
        tenantId: TENANT,
        code: other.code,
        codeVerifier: VERIFIER,
        redirectUri: "http://127.0.0.1:9999/callback",
        now: NOW,
      }),
    ).resolves.toBeNull();

    const expired = await issueAndStore(store);
    await expect(
      expired.storage.exchange({
        tenantId: TENANT,
        code: expired.code,
        codeVerifier: VERIFIER,
        redirectUri: REDIRECT,
        now: new Date(NOW.getTime() + 90_000),
      }),
    ).resolves.toBeNull();

    await expect(
      storage.exchange({
        tenantId: TENANT,
        code: "z".repeat(43),
        codeVerifier: VERIFIER,
        redirectUri: REDIRECT,
        now: NOW,
      }),
    ).resolves.toBeNull();
  });

  it("refuses a second concurrent exchange of the same code (single UPDATE wins)", async () => {
    const store = withMemberships();
    const { storage, code } = await issueAndStore(store);
    const results = await Promise.all([
      storage.exchange({
        tenantId: TENANT,
        code,
        codeVerifier: VERIFIER,
        redirectUri: REDIRECT,
        now: NOW,
      }),
      storage.exchange({
        tenantId: TENANT,
        code,
        codeVerifier: VERIFIER,
        redirectUri: REDIRECT,
        now: NOW,
      }),
    ]);
    expect(results.filter((entry) => entry !== null)).toHaveLength(1);
  });

  it("does not issue a credential when the user is not in the recorded tenant", async () => {
    const store = withMemberships();
    const { storage, code } = await issueAndStore(store);
    await expect(
      storage.exchange({
        tenantId: "tenant-b",
        code,
        codeVerifier: VERIFIER,
        redirectUri: REDIRECT,
        now: NOW,
      }),
    ).resolves.toBeNull();
    expect(store.userCredentialRows).toHaveLength(0);
  });

  it("turns a storage failure after consumption into a uniform failure", async () => {
    const store = withMemberships({ failOn: /INSERT INTO user_credentials/u });
    const { storage, code } = await issueAndStore(store);
    await expect(
      storage.exchange({
        tenantId: TENANT,
        code,
        codeVerifier: VERIFIER,
        redirectUri: REDIRECT,
        now: NOW,
      }),
    ).resolves.toBeNull();
  });
});
