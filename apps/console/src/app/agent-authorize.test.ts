import { describe, expect, it } from "vitest";
import {
  AGENT_AUTHORIZE_CLIENT_ID,
  agentAuthorizeErrorMessage,
  allowedRedirectUrl,
  authorizeBody,
  contextBody,
  decodeContext,
  decodeGrant,
  deniedRedirectUrl,
  parseAgentAuthorizeQuery,
} from "./agent-authorize.js";

const REDIRECT = "http://127.0.0.1:51742/callback";
const CHALLENGE = "a".repeat(43);
const STATE = "state-0123456789";

function query(overrides: Record<string, string | null> = {}): string {
  const base: [string, string][] = [
    ["client_id", AGENT_AUTHORIZE_CLIENT_ID],
    ["redirect_uri", REDIRECT],
    ["code_challenge", CHALLENGE],
    ["code_challenge_method", "S256"],
    ["state", STATE],
  ];
  const merged = new Map<string, string>(base);
  for (const [key, value] of Object.entries(overrides)) {
    if (value === null) {
      merged.delete(key);
    } else {
      merged.set(key, value);
    }
  }
  return new URLSearchParams([...merged.entries()]).toString();
}

function failure(result: ReturnType<typeof parseAgentAuthorizeQuery>): string {
  if (result.ok) {
    throw new Error("expected the request to be rejected");
  }
  return result.error;
}

describe("parseAgentAuthorizeQuery", () => {
  it("accepts the exact CLI link and normalizes every field", () => {
    const result = parseAgentAuthorizeQuery(
      query({ project_id: "prj_1", agent_id: "agent_1", label: "agent@workstation" }),
    );
    expect(result).toEqual({
      ok: true,
      request: {
        clientId: "pm-cli",
        redirectUri: REDIRECT,
        codeChallenge: CHALLENGE,
        codeChallengeMethod: "S256",
        state: STATE,
        projectId: "prj_1",
        agentId: "agent_1",
        label: "agent@workstation",
      },
    });
  });

  it("accepts a leading question mark and treats omitted options as null", () => {
    const result = parseAgentAuthorizeQuery(`?${query()}`);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.request.projectId).toBeNull();
      expect(result.request.agentId).toBeNull();
      expect(result.request.label).toBeNull();
    }
  });

  it("reports a missing query as a readable error", () => {
    expect(failure(parseAgentAuthorizeQuery(null))).toContain("缺少参数");
  });

  it.each([
    ["client_id", null, "client_id"],
    ["redirect_uri", null, "redirect_uri"],
    ["code_challenge", null, "code_challenge"],
    ["code_challenge_method", null, "code_challenge_method"],
    ["state", null, "state"],
  ])("rejects a missing %s", (name, _value, expected) => {
    const params = new URLSearchParams(query());
    params.delete(name);
    expect(failure(parseAgentAuthorizeQuery(params.toString()))).toContain(
      expected,
    );
  });

  it("rejects a client that is not the registered pm-cli", () => {
    expect(failure(parseAgentAuthorizeQuery(query({ client_id: "evil-app" })))).toContain(
      "未登记的客户端",
    );
  });

  it.each([
    "http://localhost:51742/callback",
    "http://127.0.0.1/callback",
    "https://127.0.0.1:51742/callback",
    "http://127.0.0.1:51742/other",
    "http://127.0.0.1:51742/callback?x=1",
    "http://evil.example:51742/callback",
    "http://127.0.0.1:51742/callback#frag",
  ])("rejects the redirect_uri %s", (redirect) => {
    expect(
      failure(parseAgentAuthorizeQuery(query({ redirect_uri: redirect }))),
    ).toContain("redirect_uri 非法");
  });

  it("rejects a challenge that is not a 43-char base64url digest", () => {
    for (const challenge of ["short", "a".repeat(42), "a".repeat(44), `${"a".repeat(42)}+`]) {
      expect(
        failure(parseAgentAuthorizeQuery(query({ code_challenge: challenge }))),
      ).toContain("code_challenge 非法");
    }
  });

  it("rejects any method other than S256", () => {
    expect(
      failure(parseAgentAuthorizeQuery(query({ code_challenge_method: "plain" }))),
    ).toContain("只支持 S256");
  });

  it("rejects a state that could smuggle another callback parameter", () => {
    for (const state of ["short", "with%20space", "a&b=cdefgh", "x".repeat(129)]) {
      const params = new URLSearchParams(query());
      params.set("state", state);
      expect(failure(parseAgentAuthorizeQuery(params.toString()))).toContain(
        "state 非法",
      );
    }
  });

  it("rejects malformed optional identifiers and an over-long label", () => {
    expect(
      failure(parseAgentAuthorizeQuery(query({ project_id: "../../etc" }))),
    ).toContain("project_id 非法");
    expect(
      failure(parseAgentAuthorizeQuery(query({ agent_id: " " }))),
    ).toContain("agent_id 非法");
    expect(
      failure(parseAgentAuthorizeQuery(query({ label: "x".repeat(121) }))),
    ).toContain("label 非法");
  });
});

describe("request bodies", () => {
  const request = {
    clientId: "pm-cli",
    redirectUri: REDIRECT,
    codeChallenge: CHALLENGE,
    codeChallengeMethod: "S256" as const,
    state: STATE,
    projectId: "prj_1",
    agentId: "agent_1",
    label: "agent@workstation",
  };

  it("omits the optional fields when the CLI did not send them", () => {
    expect(
      contextBody({ ...request, projectId: null, agentId: null, label: null }),
    ).toEqual({
      clientId: "pm-cli",
      redirectUri: REDIRECT,
      codeChallenge: CHALLENGE,
      codeChallengeMethod: "S256",
    });
  });

  it("requires the confirmed project and agent when authorizing", () => {
    expect(
      authorizeBody(request, { projectId: "prj_2", agentId: "agent_2" }),
    ).toMatchObject({
      projectId: "prj_2",
      agentId: "agent_2",
      clientId: "pm-cli",
      codeChallenge: CHALLENGE,
    });
  });
});

describe("response decoding", () => {
  it("decodes the frozen context shape", () => {
    const context = decodeContext({
      user: { id: "user_1", displayName: "lin" },
      serverUrl: "http://127.0.0.1:3000",
      projects: [{ id: "prj_1", name: "PM Platform", role: "owner" }],
      selectedProjectId: "prj_1",
      candidates: [
        {
          id: "agent_1",
          displayName: "lead",
          projectRole: "agent",
          effectiveRole: "agent",
        },
      ],
      selectedAgentId: "agent_1",
      canManageMemberships: true,
      label: "agent@workstation",
    });
    expect(context?.userDisplayName).toBe("lin");
    expect(context?.candidates).toEqual([
      {
        id: "agent_1",
        displayName: "lead",
        projectRole: "agent",
        effectiveRole: "agent",
      },
    ]);
    expect(context?.canManageMemberships).toBe(true);
    expect(context?.label).toBe("agent@workstation");
  });

  it("keeps an empty candidate list instead of inventing one", () => {
    const context = decodeContext({
      user: { id: "user_1", displayName: "lin" },
      serverUrl: "http://127.0.0.1:3000",
      projects: [{ id: "prj_1", name: "PM Platform", role: "owner" }],
      candidates: [],
      canManageMemberships: false,
    });
    expect(context?.candidates).toEqual([]);
    expect(context?.canManageMemberships).toBe(false);
  });

  it("refuses a response without a user or with a bad shape", () => {
    expect(decodeContext(null)).toBeNull();
    expect(decodeContext({})).toBeNull();
    expect(decodeContext("nope")).toBeNull();
  });

  it("requires code, redirectUri and expiresIn on the grant", () => {
    expect(
      decodeGrant({
        code: "c".repeat(43),
        redirectUri: REDIRECT,
        expiresIn: 90,
      }),
    ).toEqual({ code: "c".repeat(43), redirectUri: REDIRECT, expiresIn: 90 });
    expect(decodeGrant({ code: "x", redirectUri: REDIRECT })).toBeNull();
    expect(decodeGrant({ redirectUri: REDIRECT, expiresIn: 90 })).toBeNull();
  });
});

describe("callback URLs", () => {
  it("appends the code and state to the validated loopback callback", () => {
    expect(allowedRedirectUrl(REDIRECT, "code-1", STATE)).toBe(
      `${REDIRECT}?code=code-1&state=${STATE}`,
    );
  });

  it("encodes both values so neither can add a parameter", () => {
    expect(allowedRedirectUrl(REDIRECT, "a&b=c", "s t")).toBe(
      `${REDIRECT}?code=a%26b%3Dc&state=s%20t`,
    );
  });

  it("reports a denial without a code", () => {
    expect(deniedRedirectUrl(REDIRECT, STATE)).toBe(
      `${REDIRECT}?error=access_denied&state=${STATE}`,
    );
  });
});

describe("agentAuthorizeErrorMessage", () => {
  it("maps the Solo codes to readable sentences", () => {
    expect(agentAuthorizeErrorMessage(401, "UNAUTHENTICATED", null)).toContain(
      "登录状态",
    );
    expect(
      agentAuthorizeErrorMessage(400, "INVALID_AGENT_AUTHORIZATION_REQUEST", null),
    ).toContain("下属 Agent");
    expect(agentAuthorizeErrorMessage(400, "INVALID_REQUEST", null)).toContain(
      "参数非法",
    );
    expect(agentAuthorizeErrorMessage(403, "AUTHORIZATION_DENIED", null)).toContain(
      "无权",
    );
    expect(agentAuthorizeErrorMessage(429, "RATE_LIMITED", null)).toContain(
      "频繁",
    );
    expect(agentAuthorizeErrorMessage(500, "INTERNAL_ERROR", null)).toContain(
      "稍后重试",
    );
    expect(agentAuthorizeErrorMessage(null, null, null)).toContain("无法连接");
  });

  it("falls back to the sanitized server sentence for an unmapped code", () => {
    expect(agentAuthorizeErrorMessage(409, "OTHER", "服务端说明")).toBe(
      "服务端说明",
    );
  });
});
