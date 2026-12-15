/**
 * One authenticated PM `/mcp` exchange.
 *
 * Both transports share this module: the stdio proxy forwards raw MCP
 * messages, while in-process hosts build one
 * `tools/call` request per tool invocation. Keeping the HTTP exchange here
 * makes the credential, header and error mapping single-sourced.
 */
import { McpHostError, isRecord } from "./host-protocol.js";
import { isValidAgentId } from "./credential-file.js";
import {
  readHostSession,
  type ReadHostConnectionOptions,
} from "./agent-connection.js";

const REQUEST_TIMEOUT_MS = 10_000;

/** The MCP protocol version an in-process caller negotiates by default. */
export const DEFAULT_MCP_PROTOCOL_VERSION = "2025-06-18";

/**
 * POST one MCP message to the PM service with the host credential.
 *
 * The user-credential track additionally declares its agent in
 * `X-PM-Agent-Id`; the agent-credential track is already fixed by the token.
 * Every failure maps onto the three safe host reasons, so no response body,
 * token or upstream detail can escape to a caller.
 */
export async function postMcp(
  serverUrl: string,
  token: string,
  raw: Buffer,
  fetchImplementation: typeof fetch,
  protocolVersion: string | null,
  agentId: string | null,
): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = {
    accept: "application/json",
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };
  if (protocolVersion !== null) {
    headers["MCP-Protocol-Version"] = protocolVersion;
  }
  if (agentId !== null) {
    headers["X-PM-Agent-Id"] = agentId;
  }
  let response: Response;
  try {
    response = await fetchImplementation(`${serverUrl}/mcp`, {
      method: "POST",
      headers,
      body: new Uint8Array(raw),
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new McpHostError("PM_SERVICE_UNAVAILABLE");
  }
  if (response.status === 401 || response.status === 403) {
    throw new McpHostError("AGENT_CREDENTIAL_REJECTED");
  }
  let body: unknown;
  try {
    body = JSON.parse(await response.text()) as unknown;
  } catch {
    throw new McpHostError("PM_SERVICE_UNAVAILABLE");
  }
  if (!isRecord(body) || body["jsonrpc"] !== "2.0") {
    throw new McpHostError("PM_SERVICE_UNAVAILABLE");
  }
  return body;
}

/** A business failure returned by PM, preserved for the calling tool. */
export class PmToolCallError extends Error {
  /** JSON-RPC error code chosen by the PM executor. */
  readonly code: number;
  /** Structured, already-safe payload from the service. */
  readonly data: unknown;

  constructor(code: number, message: string, data: unknown) {
    super(message);
    this.name = "PmToolCallError";
    this.code = code;
    this.data = data;
  }
}

/** Successful `tools/call` result as the PM service returns it. */
export interface PmToolCallResult {
  /** Content blocks the MCP service produced. */
  readonly content: readonly unknown[];
  /** Payload carrying exactly the same value as `content[0].text`. */
  readonly structuredContent?: Record<string, unknown>;
  /** True when the service reported a tool-level business error. */
  readonly isError?: boolean;
}

export interface CallPmToolOptions {
  readonly fetchImplementation?: typeof fetch;
  readonly env?: NodeJS.ProcessEnv;
  readonly readFile?: ReadHostConnectionOptions["readFile"] | undefined;
  readonly homeDir?: ReadHostConnectionOptions["homeDir"] | undefined;
  /** Protocol version sent to the service; defaults to the negotiated value. */
  readonly protocolVersion?: string | null;
  /** Deterministic request id, so a replayed call is recognizable in logs. */
  readonly requestId?: string | number;
  /**
   * Agent this call acts as, when the host resolved one for the call's project.
   *
   * Only consulted on the user-credential track; an agent credential already
   * fixes its agent and the value is ignored. The caller must have resolved it
   * from machine-local state (agent declaration): a per-project declaration is what
   * lets one `PM_AGENT_CONFIG_FILE` serve several projects. It can only narrow
   * permission — the service re-checks ownership, freeze state and project
   * role — and it is only sent after the same syntactic validation as the
   * declared agent.
   */
  readonly agentId?: string | null;
}

/**
 * Call one PM MCP tool by name with already-validated arguments.
 *
 * Credentials are re-read from the local credential file (or environment) for
 * every call, so rotation and revocation take effect without a restart. The
 * caller owns `projectId`: this function never invents or defaults one.
 */
export async function callPmTool(
  toolName: string,
  args: Record<string, unknown>,
  options: CallPmToolOptions = {},
): Promise<PmToolCallResult> {
  const env = options.env ?? process.env;
  const session = readHostSession(env, {
    readFile: options.readFile,
    homeDir: options.homeDir,
  });
  const override =
    options.agentId === undefined || options.agentId === null
      ? null
      : options.agentId;
  if (override !== null && !isValidAgentId(override)) {
    throw new McpHostError("AGENT_CONNECTION_INVALID");
  }
  const request = {
    jsonrpc: "2.0",
    id: options.requestId ?? 1,
    method: "tools/call",
    params: { name: toolName, arguments: args },
  };
  const body = await postMcp(
    session.connection.serverUrl,
    session.connection.token,
    Buffer.from(JSON.stringify(request), "utf8"),
    options.fetchImplementation ?? fetch,
    options.protocolVersion ?? DEFAULT_MCP_PROTOCOL_VERSION,
    session.connection.mode === "user-credential"
      ? (override ?? session.connection.agentId)
      : null,
  );
  const error = body["error"];
  if (isRecord(error)) {
    const code = typeof error["code"] === "number" ? error["code"] : -32603;
    const message =
      typeof error["message"] === "string"
        ? error["message"]
        : "The PM service rejected the tool call.";
    throw new PmToolCallError(code, message, error["data"] ?? null);
  }
  const result = isRecord(body["result"]) ? body["result"] : null;
  if (result === null) {
    throw new McpHostError("PM_SERVICE_UNAVAILABLE");
  }
  const content = Array.isArray(result["content"]) ? result["content"] : [];
  const structured = isRecord(result["structuredContent"])
    ? result["structuredContent"]
    : undefined;
  return {
    content,
    ...(structured === undefined ? {} : { structuredContent: structured }),
    ...(result["isError"] === true ? { isError: true } : {}),
  };
}
