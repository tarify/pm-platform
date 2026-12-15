/**
 * `pm auth login` — browser authorization with an OAuth 2.0 code + PKCE
 * loopback callback.
 *
 * The CLI is the privileged local party: the browser only carries the human
 * confirmation and the `uat-` credential never enters the browser, argv, the
 * URL, a log line or an audit detail. This module owns exactly the client half
 * of the frozen contract:
 *
 * 1. generate a 32-byte `code_verifier` (base64url), its S256
 *    `code_challenge` and a 32-byte `state`;
 * 2. listen on `127.0.0.1:0` only, giving `redirect_uri =.../callback`;
 * 3. open `<serverUrl>/#/agent-authorize?...` in the default browser;
 * 4. accept one `GET /callback` whose `state` matches exactly;
 * 5. exchange the code with the anonymous `POST /v1/agent-authorizations/token`;
 * 6. store the credential through the shared settings facade under its lock.
 *
 * Server-origin policy, the store format and the write lock are not
 * duplicated here: origins come from @pm-platform/plugin-settings and the
 * write from its credential store.
 *
 * A target whose `/healthz` reports the Solo profile skips this browser flow:
 * the loopback owner identity can issue the host credential directly. Team
 * servers keep the PKCE confirmation below.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  ServerUrlRejectedError,
  allowedOriginsOf,
  approveOrigin,
  isLoopbackOrigin,
  isSoloHost,
  listConnections,
  upsertConnectionCredential,
  validateServerOrigin,
} from "@pm-platform/plugin-settings";
import { openInDefaultBrowser } from "./browser-open.js";
import { CLI_EXIT } from "./contract.js";
import type { CliExitCode } from "./contract.js";
import {
  SOLO_CREDENTIAL_LABEL,
  SoloCommandError,
  issueSoloLoginCredential,
} from "./solo.js";

/** The first-party public client this CLI registers as. */
export const AGENT_AUTHORIZATION_CLIENT_ID = "pm-cli";

/** Seconds the loopback listener waits for the human confirmation. */
export const LOGIN_TIMEOUT_SECONDS = 180;

/** The only redirect shape the server accepts for this client. */
export const LOGIN_REDIRECT_PATTERN = /^http:\/\/127\.0\.0\.1:[0-9]{1,5}\/callback$/u;

/** Prefix of an agent binding recorded in a profile roster. */
const AGENT_ROSTER_PREFIX = "agent-";

/**
 * Prefix of the one progress line a headless run always reports: it carries
 * the exact authorize URL the operator has to open by hand.
 */
export const HEADLESS_PROGRESS_PREFIX = "未检测到可用浏览器";

/** Random base64url material: 32 bytes become 43 characters. */
export function randomBase64Url(byteLength: number): string {
  return randomBytes(byteLength).toString("base64url");
}

/** `BASE64URL(SHA-256(verifier))` — the PKCE `S256` challenge. */
export function pkceChallenge(codeVerifier: string): string {
  return createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
}

/** The PKCE random material of one login attempt. */
export interface LoginPkce {
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly state: string;
}

export function createLoginPkce(): LoginPkce {
  const codeVerifier = randomBase64Url(32);
  return {
    codeVerifier,
    codeChallenge: pkceChallenge(codeVerifier),
    state: randomBase64Url(32),
  };
}

/** Thrown for a login step the user or the environment must fix. */
export class LoginError extends Error {
  readonly reason: string;
  readonly exitCode: CliExitCode;

  constructor(reason: string, message: string, exitCode: CliExitCode) {
    super(message);
    this.name = "LoginError";
    this.reason = reason;
    this.exitCode = exitCode;
  }
}

/** What the browser sends back on the loopback callback. */
export type LoginCallback =
  | { readonly kind: "code"; readonly code: string }
  | { readonly kind: "error"; readonly error: string; readonly description: string | null }
  | { readonly kind: "timeout" }
  | { readonly kind: "closed" };

export interface LoginListener {
  readonly redirectUri: string;
  /** Resolves once with the first callback whose state matched. */
  readonly callback: Promise<LoginCallback>;
  close(): Promise<void>;
}

export interface LoginListenerOptions {
  readonly state: string;
  readonly timeoutMs: number;
}

const CALLBACK_PATH = "/callback";
/** A code is 43 base64url characters; the bound is defensive. */
const MAX_CALLBACK_PARAM_LENGTH = 512;

/**
 * Starts the one-shot loopback listener.
 *
 * It binds `127.0.0.1` only (never `0.0.0.0` or another interface), accepts
 * only `GET /callback`, answers every other request with 404, ignores a
 * callback whose `state` differs, and closes itself after the timeout.
 */
export async function startLoginListener(
  options: LoginListenerOptions,
): Promise<LoginListener> {
  let settle: (value: LoginCallback) => void = () => undefined;
  let settled = false;
  const callback = new Promise<LoginCallback>((resolvePromise) => {
    settle = (value) => {
      if (settled) {
        return;
      }
      settled = true;
      resolvePromise(value);
    };
  });

  const server: Server = createServer((request, response) => {
    handleCallbackRequest(request, response, options.state, settle);
  });
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectPromise);
      resolvePromise();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new LoginError(
      "LOGIN_LISTENER_FAILED",
      "无法在本机回环地址启动回调监听。",
      CLI_EXIT.internal,
    );
  }
  const redirectUri = `http://127.0.0.1:${String(address.port)}${CALLBACK_PATH}`;
  if (!LOGIN_REDIRECT_PATTERN.test(redirectUri)) {
    await closeServer(server);
    throw new LoginError(
      "LOGIN_LISTENER_FAILED",
      `回调地址不符合契约：${redirectUri}`,
      CLI_EXIT.internal,
    );
  }

  const timer = setTimeout(() => {
    settle({ kind: "timeout" });
  }, options.timeoutMs);
  timer.unref?.();

  // A closed listener (timeout, ctrl-c, an early failure) also settles the
  // promise so a waiting command never hangs; it reports its own reason first.
  server.once("close", () => {
    settle({ kind: "closed" });
  });

  return {
    redirectUri,
    callback,
    close: async () => {
      clearTimeout(timer);
      await closeServer(server);
    },
  };
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolvePromise) => {
    if (!server.listening) {
      resolvePromise();
      return;
    }
    server.close(() => {
      resolvePromise();
    });
    server.closeAllConnections?.();
  });
}

const HTML_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  // The page loads no external resource and runs no script: it is static text.
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
} as const;

/** The static completion page; it loads nothing and closes itself. */
function resultPage(title: string, detail: string, ok: boolean): string {
  const accent = ok ? "#1a7f37" : "#b42318";
  return [
    "<!doctype html>",
    '<html lang="zh-CN"><head><meta charset="utf-8">',
    "<title>PM 授权</title>",
    "<style>body{font-family:system-ui,sans-serif;margin:4rem auto;max-width:34rem;",
    `color:#1f2328}h1{font-size:1.25rem;color:${accent}}p{line-height:1.6;color:#57606a}`,
    "</style></head><body>",
    `<h1>${title}</h1><p>${detail}</p>`,
    "</body></html>",
  ].join("");
}

function handleCallbackRequest(
  request: IncomingMessage,
  response: ServerResponse,
  expectedState: string,
  settle: (value: LoginCallback) => void,
): void {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (url.pathname !== CALLBACK_PATH || request.method !== "GET") {
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("not found");
    return;
  }
  const state = url.searchParams.get("state") ?? "";
  const code = url.searchParams.get("code") ?? "";
  const error = url.searchParams.get("error") ?? "";
  const description = url.searchParams.get("error_description");
  const tooLong = [state, code, error, description ?? ""].some(
    (value) => value.length > MAX_CALLBACK_PARAM_LENGTH,
  );
  // A mismatched or malformed callback is ignored: only the browser tab the
  // CLI opened may complete the flow, and it is answered with a plain 400.
  if (tooLong || state.length === 0 || state !== expectedState) {
    response.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
    response.end("invalid callback");
    return;
  }
  if (error.length > 0) {
    response.writeHead(200, HTML_HEADERS);
    response.end(
      resultPage(
        "已取消授权",
        "授权未完成，本次登录已结束；未向本机写入任何凭据。可以关闭此页面。",
        false,
      ),
    );
    settle({ kind: "error", error, description });
    return;
  }
  if (code.length === 0) {
    response.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
    response.end("invalid callback");
    return;
  }
  response.writeHead(200, HTML_HEADERS);
  response.end(
    resultPage(
      "授权已完成",
      "凭据已交给本机 pm 命令行；此页面不加载任何外部资源，可以关闭。",
      true,
    ),
  );
  settle({ kind: "code", code });
}

/** The URL the browser opens: the Console route with the PKCE parameters. */
export function buildAuthorizeUrl(options: {
  readonly serverUrl: string;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly state: string;
  readonly projectId?: string | null;
  readonly agentId?: string | null;
  readonly label?: string | null;
}): string {
  const params = new URLSearchParams({
    client_id: AGENT_AUTHORIZATION_CLIENT_ID,
    redirect_uri: options.redirectUri,
    code_challenge: options.codeChallenge,
    code_challenge_method: "S256",
    state: options.state,
  });
  if (options.projectId !== null && options.projectId !== undefined) {
    params.set("project_id", options.projectId);
  }
  if (options.agentId !== null && options.agentId !== undefined) {
    params.set("agent_id", options.agentId);
  }
  if (options.label !== null && options.label !== undefined) {
    params.set("label", options.label);
  }
  return `${options.serverUrl}/#/agent-authorize?${params.toString()}`;
}

/** The token-endpoint response, reduced to the fields the CLI needs. */
export interface LoginTokenResponse {
  readonly credential: string;
  readonly expiresAt: string | null;
  readonly agentId: string;
  readonly projectId: string | null;
  readonly serverUrl: string | null;
  readonly label: string | null;
}

const UAT_PATTERN = /^uat-[A-Za-z0-9-]{1,64}_[A-Za-z0-9_-]{32,128}$/u;
const AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/u;
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Exchanges one authorization code for a device credential.
 *
 * Failures never echo the response body: the server reports `401
 * UNAUTHENTICATED` for every rejected code, and the CLI reports its own
 * message so a secret-bearing body can never reach a terminal.
 */
export async function exchangeAuthorizationCode(
  options: {
    readonly serverUrl: string;
    readonly code: string;
    readonly codeVerifier: string;
    readonly redirectUri: string;
    readonly fetchImpl?: typeof fetch;
  },
): Promise<LoginTokenResponse> {
  const fetchImpl = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(`${options.serverUrl}/v1/agent-authorizations/token`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        grantType: "authorization_code",
        code: options.code,
        codeVerifier: options.codeVerifier,
        redirectUri: options.redirectUri,
      }),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new LoginError(
      "LOGIN_EXCHANGE_UNAVAILABLE",
      "无法连接 PM 服务以换取凭据；请确认服务正在运行后重试。",
      CLI_EXIT.connection,
    );
  }
  if (response.status === 401) {
    throw new LoginError(
      "LOGIN_EXCHANGE_REJECTED",
      "授权码校验失败（可能已过期、已使用或 PKCE 不匹配）；请重新执行 pm auth login。",
      CLI_EXIT.connection,
    );
  }
  if (response.status === 429) {
    throw new LoginError(
      "LOGIN_EXCHANGE_RATE_LIMITED",
      "授权码交换过于频繁；请稍后重新执行 pm auth login。",
      CLI_EXIT.connection,
    );
  }
  if (!response.ok) {
    throw new LoginError(
      "LOGIN_EXCHANGE_FAILED",
      `授权码交换失败（HTTP ${String(response.status)}）；请重新执行 pm auth login。`,
      CLI_EXIT.connection,
    );
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new LoginError(
      "LOGIN_EXCHANGE_FAILED",
      "授权码交换返回了无法解析的响应。",
      CLI_EXIT.connection,
    );
  }
  if (!isRecord(body)) {
    throw new LoginError(
      "LOGIN_EXCHANGE_FAILED",
      "授权码交换返回了非对象响应。",
      CLI_EXIT.connection,
    );
  }
  if (body["tokenType"] !== "Bearer") {
    throw new LoginError(
      "LOGIN_EXCHANGE_FAILED",
      "授权码交换返回了不支持的令牌类型。",
      CLI_EXIT.connection,
    );
  }
  const credential = body["credential"];
  if (typeof credential !== "string" || !UAT_PATTERN.test(credential)) {
    throw new LoginError(
      "LOGIN_EXCHANGE_FAILED",
      "授权码交换未返回合法的 uat- 凭据。",
      CLI_EXIT.connection,
    );
  }
  const agentId = body["agentId"];
  if (typeof agentId !== "string" || !AGENT_ID_PATTERN.test(agentId)) {
    throw new LoginError(
      "LOGIN_EXCHANGE_FAILED",
      "授权码交换未返回合法的 agentId。",
      CLI_EXIT.connection,
    );
  }
  for (const field of ["expiresAt", "projectId", "serverUrl", "label"] as const) {
    const value = body[field];
    if (value !== undefined && value !== null && typeof value !== "string") {
      throw new LoginError(
        "LOGIN_EXCHANGE_FAILED",
        `授权码交换返回的 ${field} 形态非法。`,
        CLI_EXIT.connection,
      );
    }
  }
  const expiresAt =
    typeof body["expiresAt"] === "string" && ISO_TIMESTAMP_PATTERN.test(body["expiresAt"])
      ? body["expiresAt"]
      : null;
  return {
    credential,
    expiresAt,
    agentId,
    projectId: typeof body["projectId"] === "string" ? body["projectId"] : null,
    serverUrl: typeof body["serverUrl"] === "string" ? body["serverUrl"] : null,
    label: typeof body["label"] === "string" ? body["label"] : null,
  };
}

/**
 * Opens a URL in the machine's default browser (headless: `PM_NO_BROWSER=1`).
 *
 * The platform command is built by `browser-open.ts`, which keeps the URL in a
 * single quoted argument on Windows; this function only owns the switch.
 */
export function openBrowserUrl(
  url: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (env["PM_NO_BROWSER"] === "1") {
    return;
  }
  openInDefaultBrowser(url);
}

export interface LoginDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  /** Test seam; the CLI passes the real list so `--server` may be omitted. */
  readonly knownServerUrls?: () => readonly string[];
  /** Test seam for the listener (port/timeout). */
  readonly listenerTimeoutMs?: number;
  readonly openBrowser?: (url: string) => void;
  /** Test seam for the browser URL (headless acceptance runs). */
  readonly redirectUriOverride?: (listener: LoginListener) => string;
  /**
   * Cancels the wait for the human confirmation.
   *
   * Aborting closes the one-shot loopback listener, which settles the callback
   * as `closed` and ends the command before the token exchange: a cancelled
   * login never writes a credential.
   */
  readonly signal?: AbortSignal;
}

export interface LoginOptions {
  readonly serverUrl: string | null;
  readonly projectId: string | null;
  readonly agentId: string | null;
  readonly label: string | null;
  /** Prints a progress line; never receives the credential. */
  readonly onProgress?: (line: string) => void;
}

/** The non-secret result of a successful login. */
export interface LoginResult {
  readonly profileId: string;
  readonly serverUrl: string;
  readonly agentId: string;
  readonly projectId: string | null;
  readonly expiresAt: string | null;
  readonly label: string;
  readonly activeProfileChanged: boolean;
  readonly approvedRemoteOrigin: boolean;
}

function defaultServerUrl(
  env: NodeJS.ProcessEnv,
  deps: LoginDeps,
): string | null {
  const fromEnv = env["PM_SERVER_URL"];
  if (typeof fromEnv === "string" && fromEnv.trim().length > 0) {
    return fromEnv.trim();
  }
  const known = deps.knownServerUrls?.() ?? [];
  if (known.length === 1) {
    return known[0] ?? null;
  }
  return null;
}

/**
 * The callback wait budget.
 *
 * `PM_AUTH_LOGIN_TIMEOUT_MS` exists for headless acceptance runs that cannot
 * wait the full three minutes; it can only shorten the documented 180 seconds
 * and is never raised by it. The environment is used for this value alone, so
 * it never reaches the credential-file lookup.
 */
function listenerTimeoutOf(deps: LoginDeps): number {
  if (deps.listenerTimeoutMs !== undefined) {
    return deps.listenerTimeoutMs;
  }
  const raw = (deps.env ?? process.env)["PM_AUTH_LOGIN_TIMEOUT_MS"];
  if (typeof raw === "string" && /^\d{1,6}$/u.test(raw)) {
    const configured = Number(raw);
    if (configured >= 0 && configured <= LOGIN_TIMEOUT_SECONDS * 1000) {
      return configured;
    }
  }
  return LOGIN_TIMEOUT_SECONDS * 1000;
}

/** Reads the anonymous health document, or null when it is unavailable. */
async function readHealth(
  serverUrl: string,
  deps: LoginDeps,
): Promise<Record<string, unknown> | null> {
  try {
    const response = await (deps.fetchImpl ?? fetch)(`${serverUrl}/healthz`, {
      method: "GET",
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) {
      return null;
    }
    const body: unknown = await response.json();
    return typeof body === "object" && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Reads the deployment mode of the server this login is talking to.
 *
 * The anonymous health endpoint is the authoritative signal: Solo reports
 * `profile: "solo"` and the team server reports its product metadata without
 * that field. A server that does not expose it (older build, test stand-in)
 * falls back to local clues: the target credential file is the Solo file, or
 * the store already has the reserved `solo` profile active on a loopback
 * origin. Every other login is a team login, which is also the historical
 * default for a fresh store.
 */
async function detectDeploymentMode(
  env: NodeJS.ProcessEnv,
  serverUrl: string,
  connections: readonly { readonly profileId: string; readonly active: boolean }[],
  deps: LoginDeps,
): Promise<"solo" | "team"> {
  const health = await readHealth(serverUrl, deps);
  if (health !== null) {
    const profile = health["profile"];
    if (profile === "solo") {
      return "solo";
    }
    if (profile === "team" || profile === undefined) {
      return "team";
    }
  }
  const soloFile = env["PM_SOLO_CREDENTIAL_FILE"];
  const connectionFile = env["PM_CONNECTION_FILE"];
  if (
    typeof soloFile === "string" &&
    soloFile.trim().length > 0 &&
    typeof connectionFile === "string" &&
    resolve(soloFile.trim()) === resolve(connectionFile)
  ) {
    return "solo";
  }
  if (
    isSoloHost(serverUrl) &&
    connections.some(
      (connection) => connection.profileId === "solo" && connection.active,
    )
  ) {
    return "solo";
  }
  return "team";
}

/**
 * `pm auth login` against a Solo server: issue the host credential directly.
 *
 * The Solo Console already treats a credential-less loopback caller as its
 * single owner, so asking that same owner to approve a browser page adds no
 * consent. This path uses the loopback owner identity only (the request still
 * goes through the server's ordinary authorization) and writes the credential
 * through the same settings facade as the team login.
 */
async function runSoloAuthLogin(
  origin: { readonly serverUrl: string; readonly loopback: boolean },
  options: LoginOptions,
  deps: LoginDeps,
): Promise<LoginResult> {
  if (!origin.loopback) {
    throw new LoginError(
      "LOGIN_SOLO_LOOPBACK_REQUIRED",
      "单人模式只接受本机回环地址；请使用 http://127.0.0.1:<端口>。",
      CLI_EXIT.config,
    );
  }
  const env = deps.env ?? process.env;
  const label = options.label ?? SOLO_CREDENTIAL_LABEL;
  options.onProgress?.(
    "检测到单人模式：使用本机回环身份直接签发凭据，无需浏览器授权。",
  );
  let issued: Awaited<ReturnType<typeof issueSoloLoginCredential>>;
  try {
    issued = await issueSoloLoginCredential({
      url: origin.serverUrl,
      label,
      agentId: options.agentId,
      ...(deps.fetchImpl === undefined
        ? {}
        : { deps: { fetchImpl: deps.fetchImpl } }),
    });
  } catch (error) {
    if (error instanceof SoloCommandError) {
      throw new LoginError(
        "LOGIN_SOLO_FAILED",
        error.message,
        CLI_EXIT.connection,
      );
    }
    throw new LoginError(
      "LOGIN_SOLO_FAILED",
      `单人模式本机授权失败：${
        error instanceof Error ? error.message : "未知错误"
      }`,
      CLI_EXIT.connection,
    );
  }
  const activeBefore =
    listConnections(env).find((connection) => connection.active)?.profileId ??
    null;
  const stored = await upsertConnectionCredential(env, {
    serverUrl: origin.serverUrl,
    credential: issued.credential,
    agentId: issued.agentId,
    agentLabel: `${AGENT_ROSTER_PREFIX}${issued.agentId}`,
    label,
    projectId: options.projectId,
    projectName: null,
    // A Solo login must never move a team store's active route. An empty
    // store still becomes active inside upsertConnectionCredential itself.
    makeActive: false,
    deploymentMode: "solo",
  });
  const activeAfter =
    listConnections(env).find((connection) => connection.active)?.profileId ??
    null;
  return {
    profileId: stored.profileId,
    serverUrl: origin.serverUrl,
    agentId: issued.agentId,
    projectId: options.projectId,
    expiresAt: issued.expiresAt,
    label: stored.label,
    activeProfileChanged: activeBefore !== activeAfter,
    approvedRemoteOrigin: false,
  };
}

/** True when the credential store has no profile to keep active. */
function storeIsEmpty(env: NodeJS.ProcessEnv): boolean {
  try {
    return listConnections(env).length === 0;
  } catch {
    throw new LoginError(
      "LOGIN_STORE_UNAVAILABLE",
      "凭据文件当前不可用；请修复后重试。",
      CLI_EXIT.config,
    );
  }
}

/**
 * Runs one `pm auth login`.
 *
 * Order matters: the origin is validated before anything is created, the
 * listener starts before the browser opens, and the credential is stored only
 * after the token endpoint answered and the origin was approved.
 */
export async function runAuthLogin(
  options: LoginOptions,
  deps: LoginDeps = {},
): Promise<LoginResult> {
  const env = deps.env ?? process.env;
  const requested = options.serverUrl ?? defaultServerUrl(env, deps);
  if (requested === null) {
    throw new LoginError(
      "LOGIN_SERVER_REQUIRED",
      "请用 --server 指定 PM 服务地址，例如 --server http://127.0.0.1:3000。",
      CLI_EXIT.usage,
    );
  }
  const allowed = allowedOriginsOf(env);
  let origin;
  try {
    origin = validateServerOrigin(requested, { allowedOrigins: allowed });
  } catch (error) {
    if (error instanceof ServerUrlRejectedError) {
      throw new LoginError(error.reason, error.message, CLI_EXIT.usage);
    }
    throw error;
  }

  // A Solo server has no browser confirmation to ask for: the loopback owner
  // identity issues the same host credential directly.
  if ((await readHealth(origin.serverUrl, deps))?.["profile"] === "solo") {
    return await runSoloAuthLogin(origin, options, deps);
  }

  const pkce = createLoginPkce();
  const timeoutMs = listenerTimeoutOf(deps);
  const listener = await startLoginListener({
    state: pkce.state,
    timeoutMs,
  });
  const progress = options.onProgress ?? (() => undefined);
  const authorizeUrl = buildAuthorizeUrl({
    serverUrl: origin.serverUrl,
    redirectUri: deps.redirectUriOverride?.(listener) ?? listener.redirectUri,
    codeChallenge: pkce.codeChallenge,
    state: pkce.state,
    projectId: options.projectId,
    agentId: options.agentId,
    label: options.label,
  });

  let callback: LoginCallback;
  const signal = deps.signal;
  const abortListener = (): void => {
    void listener.close();
  };
  try {
    signal?.addEventListener("abort", abortListener, { once: true });
    if (signal?.aborted === true) {
      await listener.close();
    }
    progress(`正在浏览器中打开授权页：${origin.serverUrl}/#/agent-authorize`);
    if (env["PM_NO_BROWSER"] === "1") {
      // A headless run has no browser to open; the URL still names the exact
      // route so an operator can open it elsewhere on the same machine.
      progress(`未检测到可用浏览器（PM_NO_BROWSER=1），请手动打开：${authorizeUrl}`);
    }
    (deps.openBrowser ?? ((url: string) => openBrowserUrl(url, env)))(authorizeUrl);
    callback = await listener.callback;
  } finally {
    signal?.removeEventListener("abort", abortListener);
    await listener.close();
  }

  if (callback.kind === "timeout") {
    throw new LoginError(
      "LOGIN_TIMEOUT",
      `等待浏览器授权超时（${String(Math.round(timeoutMs / 1000))} 秒）；请重新执行 pm auth login。`,
      CLI_EXIT.connection,
    );
  }
  if (callback.kind === "closed") {
    throw new LoginError(
      "LOGIN_CANCELLED",
      "授权流程已中断；请重新执行 pm auth login。",
      CLI_EXIT.connection,
    );
  }
  if (callback.kind === "error") {
    throw new LoginError(
      "LOGIN_ACCESS_DENIED",
      callback.error === "access_denied"
        ? "已取消授权；未向本机写入任何凭据。"
        : `浏览器返回授权错误（${callback.error.slice(0, 64)}）；未向本机写入任何凭据。`,
      CLI_EXIT.connection,
    );
  }

  const token = await exchangeAuthorizationCode({
    serverUrl: origin.serverUrl,
    code: callback.code,
    codeVerifier: pkce.codeVerifier,
    redirectUri: listener.redirectUri,
    ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
  });

  // The server echoes the origin it issued the credential for; a mismatch
  // means the code was redeemed against a different deployment.
  if (token.serverUrl !== null) {
    const echoed = validateServerOrigin(token.serverUrl, { allowedOrigins: [token.serverUrl] });
    if (echoed.serverUrl !== origin.serverUrl) {
      throw new LoginError(
        "LOGIN_SERVER_MISMATCH",
        "授权响应中的服务地址与请求的服务不一致；凭据未写入本机。",
        CLI_EXIT.config,
      );
    }
  }
  const projectId = token.projectId ?? options.projectId;
  if (projectId !== null && !/^[A-Za-z0-9_-]{1,200}$/u.test(projectId)) {
    throw new LoginError(
      "LOGIN_PROJECT_INVALID",
      "授权响应中的 projectId 形态非法；凭据未写入本机。",
      CLI_EXIT.config,
    );
  }

  const connections = listConnections(env);
  const target = connections.find(
    (connection) =>
      connection.serverUrl.toLowerCase() === origin.serverUrl.toLowerCase() &&
      connection.agentId === token.agentId,
  );
  // The stored deploymentMode is the local route used by every host after
  // this login. The active profile moves only for a team login, and only when
  // nothing was chosen yet or this connection already was the active one:
  // logging in to a Solo server must not hijack the team store's active route.
  const deploymentMode = await detectDeploymentMode(
    env,
    origin.serverUrl,
    connections,
    deps,
  );
  const makeActive =
    deploymentMode === "team" &&
    (target?.active ?? storeIsEmpty(env));
  const label = options.label ?? token.label ?? `pm-cli@${hostnameOf(env)}`;

  if (!origin.loopback) {
    // Recorded only after the token endpoint proved the server issued a
    // credential; every later login re-reads it as the origin allow-list.
    await approveOrigin(env, origin.serverUrl);
  }

  const stored = await upsertConnectionCredential(env, {
    serverUrl: origin.serverUrl,
    credential: token.credential,
    agentId: token.agentId,
    agentLabel: `${AGENT_ROSTER_PREFIX}${token.agentId}`,
    label,
    projectId,
    projectName: null,
    makeActive,
    deploymentMode,
  });

  return {
    profileId: stored.profileId,
    serverUrl: origin.serverUrl,
    agentId: token.agentId,
    projectId,
    expiresAt: token.expiresAt,
    label: stored.label,
    activeProfileChanged: makeActive,
    approvedRemoteOrigin: !origin.loopback,
  };
}

function hostnameOf(env: NodeJS.ProcessEnv): string {
  const host = env["COMPUTERNAME"] ?? env["HOSTNAME"];
  if (typeof host === "string" && host.trim().length > 0) {
    return host.trim().replace(/[^A-Za-z0-9.-]/gu, "-").slice(0, 60);
  }
  return homedir().split(/[\\/]/u).pop() ?? "local";
}

/** The single document `pm auth login --json` prints; never a secret. */
export function loginDto(result: LoginResult): Record<string, unknown> {
  return {
    profileId: result.profileId,
    serverUrl: result.serverUrl,
    agentId: result.agentId,
    projectId: result.projectId,
    expiresAt: result.expiresAt,
    label: result.label,
    activeProfileChanged: result.activeProfileChanged,
  };
}

/** The human document of a successful login. */
export function formatLoginResult(result: LoginResult): string {
  const lines = [
    "PM 授权完成",
    `连接 profile：${result.profileId}（${result.label}）`,
    `服务地址：${result.serverUrl}`,
    `Agent：${result.agentId}`,
    `项目：${result.projectId ?? "未选择"}`,
    `凭据到期：${result.expiresAt ?? "由服务端决定"}`,
    result.activeProfileChanged
      ? "已设为当前生效的凭据 profile。"
      : "未改动当前生效的凭据 profile。",
    "凭据已写入本机凭据文件，未在终端回显。",
  ];
  return `${lines.join("\n")}\n`;
}

/** True when the origin may hold a credential (no store read). */
export function isLoginOriginSupported(serverUrl: string): boolean {
  return isLoopbackOrigin(serverUrl);
}
