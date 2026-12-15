/**
 * `#/agent-authorize` request parsing and response decoding (local access).
 *
 * Everything in this module is pure so the whole contract can be unit tested
 * without a DOM, a server or a browser: the CLI's query string is validated
 * before any request is made, a response is decoded only when it matches the
 * frozen shape, and both the allow and the deny navigation URLs are built here
 * from the already-validated `redirect_uri` and `state`.
 *
 * The authorization *code* is the only secret-shaped value that passes through
 * this module, and it only ever leaves as a query parameter of the loopback
 * callback the CLI is waiting on. It is never stored, logged or shown.
 */

/** The only registered public client binding authorization codes (D2). */
export const AGENT_AUTHORIZE_CLIENT_ID = "pm-cli";

/**
 * The loopback callback the CLI listens on. The server enforces the same
 * pattern; validating it here means a malformed link never reaches the API.
 */
export const LOOPBACK_REDIRECT_PATTERN =
  /^http:\/\/127\.0\.0\.1:[0-9]{1,5}\/callback$/u;

/** PKCE S256 challenge: 32 random bytes, base64url encoded (43 chars). */
export const CODE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

/**
 * `state` is echoed verbatim. It is restricted to the base64url alphabet so it
 * can never smuggle a second query parameter or a fragment into the callback.
 */
export const STATE_PATTERN = /^[A-Za-z0-9_-]{8,128}$/u;

const OPAQUE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/u;
const LABEL_MAX_LENGTH = 120;

/** One validated authorization request, ready for the `context` call. */
export interface AgentAuthorizeRequest {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly codeChallengeMethod: "S256";
  readonly state: string;
  readonly projectId: string | null;
  readonly agentId: string | null;
  readonly label: string | null;
}

export type AgentAuthorizeRequestResult =
  | { readonly ok: true; readonly request: AgentAuthorizeRequest }
  | { readonly ok: false; readonly error: string };

function decodeParams(query: string): URLSearchParams {
  return new URLSearchParams(query.startsWith("?") ? query.slice(1) : query);
}

function single(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name);
  if (values.length === 0) {
    return null;
  }
  const first = values[0] ?? "";
  return first.length === 0 ? null : first;
}

function readable(value: string): string {
  // The value is only ever echoed inside a human sentence; strip control
  // characters so a hostile link cannot rewrite the page with a terminal code.
  return value.replace(/[\u0000-\u001f\u007f]+/gu, "").slice(0, 80);
}

/**
 * Parses and validates the CLI's query string.
 *
 * A missing or malformed parameter yields a readable Chinese error and makes
 * the caller render an error page *without* contacting the server, so a stale
 * or hostile link cannot trigger a context read at all.
 */
export function parseAgentAuthorizeQuery(
  query: string | null,
): AgentAuthorizeRequestResult {
  const fail = (error: string): AgentAuthorizeRequestResult => ({
    ok: false,
    error,
  });
  if (query === null) {
    return fail("授权链接缺少参数。请回到终端重新运行 pm auth login。");
  }
  const params = decodeParams(query);

  const clientId = single(params, "client_id");
  if (clientId === null) {
    return fail("授权链接缺少 client_id 参数。请回到终端重新运行 pm auth login。");
  }
  if (clientId !== AGENT_AUTHORIZE_CLIENT_ID) {
    return fail(
      `未登记的客户端 ${readable(clientId)}；本控制台只接受 ${AGENT_AUTHORIZE_CLIENT_ID} 的授权请求。`,
    );
  }

  const redirectUri = single(params, "redirect_uri");
  if (redirectUri === null) {
    return fail("授权链接缺少 redirect_uri 参数。请回到终端重新运行 pm auth login。");
  }
  if (!LOOPBACK_REDIRECT_PATTERN.test(redirectUri)) {
    return fail(
      "redirect_uri 非法：只接受 http://127.0.0.1:<端口>/callback 形式的回环回调地址。",
    );
  }

  const codeChallenge = single(params, "code_challenge");
  if (codeChallenge === null) {
    return fail("授权链接缺少 code_challenge 参数。请回到终端重新运行 pm auth login。");
  }
  if (!CODE_CHALLENGE_PATTERN.test(codeChallenge)) {
    return fail("code_challenge 非法：必须是 43 位 base64url 的 PKCE S256 摘要。");
  }

  const method = single(params, "code_challenge_method");
  if (method === null) {
    return fail(
      "授权链接缺少 code_challenge_method 参数；本控制台只支持 S256。",
    );
  }
  if (method !== "S256") {
    return fail(
      `code_challenge_method 非法：只支持 S256（收到 ${readable(method)}）。`,
    );
  }

  const state = single(params, "state");
  if (state === null) {
    return fail("授权链接缺少 state 参数。请回到终端重新运行 pm auth login。");
  }
  if (!STATE_PATTERN.test(state)) {
    return fail("state 非法：必须是 8–128 位 base64url 字符。");
  }

  const projectId = single(params, "project_id");
  if (projectId !== null && !OPAQUE_ID_PATTERN.test(projectId)) {
    return fail("project_id 非法：不是可识别的项目标识。");
  }
  const agentId = single(params, "agent_id");
  if (agentId !== null && !OPAQUE_ID_PATTERN.test(agentId)) {
    return fail("agent_id 非法：不是可识别的 Agent 标识。");
  }
  const rawLabel = single(params, "label");
  if (rawLabel !== null && rawLabel.length > LABEL_MAX_LENGTH) {
    return fail(`label 非法：最多 ${String(LABEL_MAX_LENGTH)} 个字符。`);
  }

  return {
    ok: true,
    request: {
      clientId,
      redirectUri,
      codeChallenge,
      codeChallengeMethod: "S256",
      state,
      projectId,
      agentId,
      label: rawLabel,
    },
  };
}

/** The body of `POST /v1/agent-authorizations/context`. */
export function contextBody(
  request: AgentAuthorizeRequest,
): Record<string, string> {
  const body: Record<string, string> = {
    clientId: request.clientId,
    redirectUri: request.redirectUri,
    codeChallenge: request.codeChallenge,
    codeChallengeMethod: request.codeChallengeMethod,
  };
  if (request.projectId !== null) {
    body["projectId"] = request.projectId;
  }
  if (request.agentId !== null) {
    body["agentId"] = request.agentId;
  }
  if (request.label !== null) {
    body["label"] = request.label;
  }
  return body;
}

/**
 * The body of `POST /v1/agent-authorizations`: the context request plus the
 * confirmed project and agent.
 */
export function authorizeBody(
  request: AgentAuthorizeRequest,
  selection: { readonly projectId: string; readonly agentId: string },
): Record<string, string> {
  return {
    ...contextBody(request),
    projectId: selection.projectId,
    agentId: selection.agentId,
  };
}

/* Context ------------------------------------------------------------------- */

export interface AgentAuthorizeProject {
  readonly id: string;
  readonly name: string;
  readonly role: string;
}

export interface AgentAuthorizeCandidate {
  readonly id: string;
  readonly displayName: string;
  readonly projectRole: string;
  readonly effectiveRole: string;
}

export interface AgentAuthorizeContext {
  readonly userDisplayName: string;
  readonly serverUrl: string;
  readonly projects: readonly AgentAuthorizeProject[];
  readonly selectedProjectId: string | null;
  readonly candidates: readonly AgentAuthorizeCandidate[];
  readonly selectedAgentId: string | null;
  readonly canManageMemberships: boolean;
  readonly label: string | null;
}

function text(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function optionalId(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Decodes the context response. An unknown or malformed shape is a failure
 * rather than an empty page: the console must never invent candidates, and an
 * empty candidate list is a real answer (the user's agents are not yet members).
 */
export function decodeContext(value: unknown): AgentAuthorizeContext | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const user = record["user"];
  if (typeof user !== "object" || user === null) {
    return null;
  }
  const projects = Array.isArray(record["projects"]) ? record["projects"] : [];
  const candidates = Array.isArray(record["candidates"])
    ? record["candidates"]
    : [];
  return {
    userDisplayName: text((user as Record<string, unknown>)["displayName"]),
    serverUrl: text(record["serverUrl"]),
    projects: projects.flatMap((entry) => {
      if (typeof entry !== "object" || entry === null) {
        return [];
      }
      const project = entry as Record<string, unknown>;
      const id = optionalId(project["id"]);
      if (id === null) {
        return [];
      }
      return [
        {
          id,
          name: text(project["name"], id),
          role: text(project["role"]),
        },
      ];
    }),
    selectedProjectId: optionalId(record["selectedProjectId"]),
    candidates: candidates.flatMap((entry) => {
      if (typeof entry !== "object" || entry === null) {
        return [];
      }
      const candidate = entry as Record<string, unknown>;
      const id = optionalId(candidate["id"]);
      if (id === null) {
        return [];
      }
      return [
        {
          id,
          displayName: text(candidate["displayName"], id),
          projectRole: text(candidate["projectRole"]),
          effectiveRole: text(candidate["effectiveRole"]),
        },
      ];
    }),
    selectedAgentId: optionalId(record["selectedAgentId"]),
    canManageMemberships: record["canManageMemberships"] === true,
    label: optionalId(record["label"]),
  };
}

/** One-time authorization code response. */
export interface AgentAuthorizeGrant {
  readonly code: string;
  readonly redirectUri: string;
  readonly expiresIn: number;
}

export function decodeGrant(value: unknown): AgentAuthorizeGrant | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const code = optionalId(record["code"]);
  const redirectUri = optionalId(record["redirectUri"]);
  const expiresIn = record["expiresIn"];
  if (code === null || redirectUri === null) {
    return null;
  }
  if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn)) {
    return null;
  }
  return { code, redirectUri, expiresIn };
}

/* Navigation ---------------------------------------------------------------- */

/** `${redirectUri}?code=…&state=…` — the top-level navigation after 允许. */
export function allowedRedirectUrl(
  redirectUri: string,
  code: string,
  state: string,
): string {
  return `${redirectUri}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`;
}

/** `${redirectUri}?error=access_denied&state=…` — the navigation after 拒绝. */
export function deniedRedirectUrl(redirectUri: string, state: string): string {
  return `${redirectUri}?error=access_denied&state=${encodeURIComponent(state)}`;
}

/* Errors -------------------------------------------------------------------- */

/**
 * Readable text for a failed context/authorize call. The Solo table is
 * the source of truth; anything unknown keeps the server's own message only
 * after the controller already sanitized it.
 */
export function agentAuthorizeErrorMessage(
  status: number | null,
  code: string | null,
  serverMessage: string | null,
): string {
  if (status === 401) {
    return "登录状态已失效，请重新登录后再确认授权。";
  }
  if (code === "INVALID_AGENT_AUTHORIZATION_REQUEST") {
    return "当前账号在这样的项目里没有可用的下属 Agent，或该 Agent 已被冻结或移出项目。请联系项目管理员。";
  }
  if (code === "INVALID_REQUEST") {
    return "授权请求参数非法，服务端拒绝了本次请求。请回到终端重新运行 pm auth login。";
  }
  if (status === 403) {
    return "当前账号无权完成这次授权。";
  }
  if (status === 404) {
    return "目标项目不存在，或当前账号看不到它。";
  }
  if (status === 429) {
    return "尝试过于频繁，请稍等一分钟后再试。";
  }
  if (status !== null && status >= 500) {
    return "服务端暂时无法完成授权，请稍后重试。";
  }
  if (status === null) {
    return "无法连接 PM 服务，请确认服务已启动后重试。";
  }
  return serverMessage ?? "授权请求未能完成。";
}
