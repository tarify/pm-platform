import { describe, expect, it } from "vitest";
import { createPmClient } from "./index.js";
import type { PmClient, SdkFetch, SdkResponse } from "./index.js";

const BASE_URL = "https://pm.example.test";

const METHOD_NAMES = [
  "bootstrapProject",
  "getProject",
  "updateProject",
  "getCapabilities",
  "listMemberships",
  "grantMembership",
  "changeMembershipRole",
  "revokeMembership",
  "captureBrief",
  "getBrief",
  "listBriefs",
  "updateBrief",
  "linkBrief",
  "transitionBrief",
  "createItem",
  "getItem",
  "listItems",
  "updateItem",
  "transitionItem",
  "blockItem",
  "createMilestone",
  "getMilestone",
  "listMilestones",
  "updateMilestone",
  "cancelMilestone",
  "prepareRelease",
  "publishRelease",
  "discardRelease",
  "getRelease",
  "listReleases",
  "recordDecision",
  "getDecision",
  "listDecisions",
  "supersedeDecision",
  "listAuditEvents",
  "listAuditEventDetails",
  "listEntityHistory",
  "listBriefEntries",
  "appendBriefEntry",
  "createPairing",
  "exchangePairing",
  "createConsoleSession",
  "logoutConsoleSession",
  "getConsoleSession",
  "revokeConsoleSession",
  "login",
  "exchangeInvitation",
  "changePassword",
  "createPrincipal",
  "listPrincipals",
  "createInvitation",
  "disablePrincipal",
  "enablePrincipal",
  "listConsoleSessions",
  "listTenantAuditEvents",
  "createAgent",
  "listAgents",
  "listAgentCredentials",
  "issueAgentCredential",
  "revokeAgentCredential",
  "freezeAgent",
  "unfreezeAgent",
  "getAgentRegistrationPolicy",
  "updateAgentRegistrationPolicy",
  "listAgentApplications",
  "approveAgentApplication",
  "rejectAgentApplication",
  "listUserCredentials",
  "issueUserCredential",
  "rotateUserCredential",
  "revokeUserCredential",
] as const;

interface RecordedCall {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | undefined;
  readonly credentials: string | undefined;
  readonly redirect: string;
}

function jsonResponse(body: unknown, status = 200): SdkResponse {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => null },
    text: () => Promise.resolve(JSON.stringify(body)),
  };
}

function recordingFetch(
  respond: (call: RecordedCall) => SdkResponse,
): { readonly fetchImpl: SdkFetch; readonly calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  return {
    calls,
    fetchImpl: (request) => {
      const call: RecordedCall = {
        method: request.method,
        url: request.url,
        headers: request.headers,
        body: request.body,
        credentials: request.credentials,
        redirect: request.redirect,
      };
      calls.push(call);
      return Promise.resolve(respond(call));
    },
  };
}

function firstCall(calls: readonly RecordedCall[]): RecordedCall {
  const call = calls[0];
  if (call === undefined) {
    throw new Error("Expected the fetch implementation to be called.");
  }
  return call;
}

function clientWith(fetchImpl: SdkFetch): PmClient {
  return createPmClient({ baseUrl: BASE_URL, fetchImpl });
}

const PROJECT_SNAPSHOT = {
  project: {
    id: "P1",
    tenantId: "T1",
    name: "Platform",
    objective: null,
    createdAt: "2026-12-03T00:00:00.000Z",
    updatedAt: "2026-12-03T00:00:00.000Z",
  },
  revision: 1,
};

describe("createPmClient", () => {
  it("is synchronous and exposes exactly the flat resource methods", () => {
    const client = createPmClient({
      baseUrl: BASE_URL,
      fetchImpl: () => Promise.reject(new Error("must not be called")),
    });
    expect(Object.keys(client).sort()).toEqual([...METHOD_NAMES].sort());
  });

  it("strips trailing slashes from baseUrl and appends /v1 paths", async () => {
    const { fetchImpl, calls } = recordingFetch(() =>
      jsonResponse(PROJECT_SNAPSHOT),
    );
    const client = createPmClient({
      baseUrl: "https://pm.example.test/api///",
      fetchImpl,
    });

    await expect(client.getProject("P1")).resolves.toEqual(PROJECT_SNAPSHOT);
    expect(firstCall(calls).url).toBe(
      "https://pm.example.test/api/v1/projects/P1",
    );
  });

  it("accepts absolute http and https base URLs with a base path", async () => {
    for (const baseUrl of [
      "http://pm.example.test",
      "https://pm.example.test/service",
    ]) {
      const { fetchImpl, calls } = recordingFetch(() =>
        jsonResponse(PROJECT_SNAPSHOT),
      );
      const client = createPmClient({ baseUrl, fetchImpl });

      await client.getProject("P1");

      expect(firstCall(calls).url).toBe(`${baseUrl}/v1/projects/P1`);
    }
  });

  it("rejects relative, non-http(s), userinfo, query and hash base URLs", () => {
    const invalidBaseUrls = [
      "javascript:alert(1)",
      "file:///tmp/pm-platform",
      "ftp://pm.example.test",
      "/v1",
      "pm.example.test",
      "https://bob:secret-password@pm.example.test/api",
      "https://bob@pm.example.test/api",
      "https://pm.example.test/api?tenant=1",
      "https://pm.example.test/api#fragment",
      "https://pm.example.test/api?",
      "https://pm.example.test/api#",
      "https://",
    ];
    for (const baseUrl of invalidBaseUrls) {
      expect(
        () =>
          createPmClient({
            baseUrl,
            fetchImpl: () => Promise.reject(new Error("must not be called")),
          }),
        baseUrl,
      ).toThrow(TypeError);
    }
  });

  it("does not echo userinfo in baseUrl errors", () => {
    const username = "bob-the-user";
    const password = "super-secret-password";
    let caught: unknown;
    try {
      createPmClient({
        baseUrl: `https://${username}:${password}@pm.example.test/api`,
        fetchImpl: () => Promise.reject(new Error("must not be called")),
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(TypeError);
    const message = caught instanceof Error ? caught.message : "";
    expect(message).not.toContain(username);
    expect(message).not.toContain(password);
    expect(message).not.toContain("pm.example.test");
  });

  it("sends Accept on GET, omits a body and uses the parsed JSON result", async () => {
    const { fetchImpl, calls } = recordingFetch(() =>
      jsonResponse(PROJECT_SNAPSHOT),
    );
    const client = clientWith(fetchImpl);

    const result = await client.getProject("P1");

    const call = firstCall(calls);
    expect(call.method).toBe("GET");
    expect(call.headers).toEqual({
      Accept: "application/json",
      "X-PM-Console": "1",
    });
    expect(call.body).toBeUndefined();
    expect(call.credentials).toBeUndefined();
    expect(call.redirect).toBe("error");
    expect(result).toEqual(PROJECT_SNAPSHOT);
  });

  it("requests a fresh bearer token for every call", async () => {
    let issued = 0;
    const { fetchImpl, calls } = recordingFetch(() =>
      jsonResponse(PROJECT_SNAPSHOT),
    );
    const client = createPmClient({
      baseUrl: BASE_URL,
      fetchImpl,
      tokenProvider: () => {
        issued += 1;
        return `token-${issued}`;
      },
    });

    await client.getProject("P1");
    await client.getProject("P1");

    expect(calls).toHaveLength(2);
    expect(firstCall(calls).headers["Authorization"]).toBe("Bearer token-1");
    const second = calls[1];
    if (second === undefined) {
      throw new Error("Expected a second call.");
    }
    expect(second.headers["Authorization"]).toBe("Bearer token-2");
  });

  it("supports an async token provider", async () => {
    const { fetchImpl, calls } = recordingFetch(() =>
      jsonResponse(PROJECT_SNAPSHOT),
    );
    const client = createPmClient({
      baseUrl: BASE_URL,
      fetchImpl,
      tokenProvider: () => Promise.resolve("async-token"),
    });

    await client.getProject("P1");

    expect(firstCall(calls).headers["Authorization"]).toBe(
      "Bearer async-token",
    );
  });

  it("omits Authorization for cookie sessions and forwards credentials", async () => {
    const { fetchImpl, calls } = recordingFetch(() =>
      jsonResponse(PROJECT_SNAPSHOT),
    );
    const client = createPmClient({
      baseUrl: BASE_URL,
      fetchImpl,
      tokenProvider: () => null,
      credentials: "include",
    });

    await client.getProject("P1");

    const call = firstCall(calls);
    expect(call.headers["Authorization"]).toBeUndefined();
    expect(call.credentials).toBe("include");
  });

  it("propagates token provider failures without calling fetch", async () => {
    const failure = new Error("token vault unavailable");
    const { fetchImpl, calls } = recordingFetch(() =>
      jsonResponse(PROJECT_SNAPSHOT),
    );
    const client = createPmClient({
      baseUrl: BASE_URL,
      fetchImpl,
      tokenProvider: () => {
        throw failure;
      },
    });

    await expect(client.getProject("P1")).rejects.toBe(failure);
    expect(calls).toHaveLength(0);
  });

  it("rejects a non-string token from the provider", async () => {
    const { fetchImpl, calls } = recordingFetch(() =>
      jsonResponse(PROJECT_SNAPSHOT),
    );
    const client = createPmClient({
      baseUrl: BASE_URL,
      fetchImpl,
      tokenProvider: () => 42 as unknown as string,
    });

    await expect(client.getProject("P1")).rejects.toThrow(/tokenProvider/u);
    expect(calls).toHaveLength(0);
  });

  it("throws a clear error when no fetch implementation is available", () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "fetch");
    Object.defineProperty(globalThis, "fetch", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      expect(() => createPmClient({ baseUrl: BASE_URL })).toThrow(
        /fetchImpl|globalThis\.fetch/u,
      );
    } finally {
      if (descriptor === undefined) {
        delete (globalThis as { fetch?: unknown }).fetch;
      } else {
        Object.defineProperty(globalThis, "fetch", descriptor);
      }
    }
  });

  it("adapts globalThis.fetch through runtime narrowing", async () => {
    interface FakeInit {
      readonly method?: string;
      readonly headers?: Readonly<Record<string, string>>;
      readonly body?: string;
      readonly credentials?: string;
      readonly redirect?: string;
    }
    const seen: Array<{ readonly url: string; readonly init: FakeInit }> = [];
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "fetch");
    Object.defineProperty(globalThis, "fetch", {
      value: (url: string, init: FakeInit) => {
        seen.push({ url, init });
        return Promise.resolve({
          status: 200,
          ok: true,
          headers: { get: () => null },
          text: () => Promise.resolve(JSON.stringify(PROJECT_SNAPSHOT)),
        });
      },
      configurable: true,
      writable: true,
    });
    try {
      const client = createPmClient({
        baseUrl: BASE_URL,
        tokenProvider: () => "global-token",
        credentials: "omit",
      });
      const result = await client.getProject("P1");

      expect(result).toEqual(PROJECT_SNAPSHOT);
      expect(seen).toHaveLength(1);
      const [entry] = seen;
      if (entry === undefined) {
        throw new Error("Expected globalThis.fetch to be called.");
      }
      expect(entry.url).toBe(`${BASE_URL}/v1/projects/P1`);
      expect(entry.init.method).toBe("GET");
      expect(entry.init.headers).toEqual({
        Accept: "application/json",
        "X-PM-Console": "1",
        Authorization: "Bearer global-token",
      });
      expect(entry.init.body).toBeUndefined();
      expect(entry.init.credentials).toBe("omit");
      expect(entry.init.redirect).toBe("error");
    } finally {
      if (descriptor === undefined) {
        delete (globalThis as { fetch?: unknown }).fetch;
      } else {
        Object.defineProperty(globalThis, "fetch", descriptor);
      }
    }
  });

  it("propagates network failures without wrapping or retrying", async () => {
    const failure = new Error("socket hang up");
    let calls = 0;
    const fetchImpl: SdkFetch = () => {
      calls += 1;
      return Promise.reject(failure);
    };
    const client = clientWith(fetchImpl);

    await expect(client.getProject("P1")).rejects.toBe(failure);
    expect(calls).toBe(1);
  });

  it("passes credentials only when configured", async () => {
    const { fetchImpl, calls } = recordingFetch(() =>
      jsonResponse(PROJECT_SNAPSHOT),
    );
    const client = createPmClient({
      baseUrl: BASE_URL,
      fetchImpl,
      credentials: "same-origin",
    });

    await client.getProject("P1");

    expect(firstCall(calls).credentials).toBe("same-origin");
  });

  it("forwards entity list filters and view without appending empty parameters", async () => {
    const { fetchImpl, calls } = recordingFetch(() =>
      jsonResponse({ items: [], nextCursor: null }),
    );
    const client = clientWith(fetchImpl);

    await client.listBriefs("P1");
    expect(firstCall(calls).url).toBe(
      `${BASE_URL}/v1/projects/P1/entities?type=brief`,
    );

    await client.listBriefs("P1", {
      limit: 2,
      cursor: "opaque-cursor",
      status: "adopted",
      milestoneId: "M030",
      originBriefId: "B057",
      view: "summary",
    });
    const filtered = calls[1];
    if (filtered === undefined) {
      throw new Error("Expected a second call.");
    }
    expect(filtered.url).toBe(
      `${BASE_URL}/v1/projects/P1/entities?type=brief&limit=2&cursor=opaque-cursor&status=adopted&milestoneId=M030&originBriefId=B057&view=summary`,
    );
  });
});

describe("console session transport", () => {
  it("exchanges a Bearer for a cookie session with the console header", async () => {
    const { fetchImpl, calls } = recordingFetch(() =>
      jsonResponse({
        sessionId: "cses_1",
        sessionToken: `cs_${"a".repeat(43)}`,
        expiresAt: "2026-12-05T20:00:00.000Z",
        principal: { kind: "user", displayName: "Owner" },
        projects: [],
      }),
    );
    const client = createPmClient({
      baseUrl: BASE_URL,
      fetchImpl,
      tokenProvider: () => "owner-token",
    });

    const result = await client.createConsoleSession({ rememberDevice: true });

    const call = firstCall(calls);
    expect(call.method).toBe("POST");
    expect(call.url).toBe(`${BASE_URL}/v1/console-sessions`);
    expect(call.headers["Authorization"]).toBe("Bearer owner-token");
    expect(call.headers["X-PM-Console"]).toBe("1");
    expect(call.body).toBe(JSON.stringify({ rememberDevice: true }));
    expect(result.sessionId).toBe("cses_1");
  });

  it("exchanges pairing codes anonymously and posts logout like a console", async () => {
    const { fetchImpl, calls } = recordingFetch(() =>
      jsonResponse({
        sessionId: "cses_1",
        sessionToken: `cs_${"a".repeat(43)}`,
        expiresAt: "2026-12-05T20:00:00.000Z",
        principal: { kind: "user", displayName: "Owner" },
        projects: [],
      }),
    );
    const client = createPmClient({
      baseUrl: BASE_URL,
      fetchImpl,
      tokenProvider: () => "owner-token",
    });

    await client.exchangePairing({ code: "ABCD-EFGH", rememberDevice: false });
    const exchange = calls[0];
    expect(exchange?.headers["Authorization"]).toBeUndefined();
    expect(exchange?.headers["X-PM-Console"]).toBeUndefined();
    expect(exchange?.body).toBe(
      JSON.stringify({ code: "ABCD-EFGH", rememberDevice: false }),
    );

    await client.logoutConsoleSession();
    const logout = calls[1];
    expect(logout?.method).toBe("POST");
    expect(logout?.url).toBe(`${BASE_URL}/v1/console-session/logout`);
    expect(logout?.headers["X-PM-Console"]).toBe("1");
  });
});
