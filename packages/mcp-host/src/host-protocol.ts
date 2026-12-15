/**
 * Host-side MCP protocol surface.
 *
 * The host answers `initialize`, `ping`, `tools/list` and every notification
 * locally and forwards only `tools/call` to PM with the agent credential.
 */
import { MCP_SERVER_INFO, PM_MCP_TOOLS, resolveMcpProtocolVersion } from "@pm-platform/mcp";

export const HOST_ERROR_REASONS = [
  "AGENT_CONNECTION_INVALID",
  "AGENT_CREDENTIAL_REJECTED",
  "PM_SERVICE_UNAVAILABLE",
] as const;

export type HostErrorReason = (typeof HOST_ERROR_REASONS)[number];

export const PROJECT_BINDING_ERROR_REASONS = [
  "PROJECT_BINDING_REQUIRED",
  "PROJECT_NOT_RESOLVED",
  "PROJECT_NOT_BOUND",
  "PROJECT_POINTER_INVALID",
  "WORKSPACE_FILE_INVALID",
  "WORKSPACE_FILE_DEPRECATED",
] as const;

export type ProjectBindingErrorReason =
  (typeof PROJECT_BINDING_ERROR_REASONS)[number];

const PROJECT_BINDING_MESSAGES: Readonly<
  Record<ProjectBindingErrorReason, string>
> = {
  PROJECT_BINDING_REQUIRED:
    "This call needs a project context, but it has no explicit projectId and no working directory to resolve. Nothing was executed. Ask the user to choose a project and bind it for the current deployment mode with \"pm project init <projectId> --mode <solo|team>\"; another mode's binding and any profile project list are not fallbacks.",
  PROJECT_NOT_RESOLVED:
    "No .pm/project.json declares a PM project for the supplied working directory or any of its parents; run \"pm project init <projectId> --mode <solo|team>\" in the repository root and retry. The machine-wide workspaces.json map is no longer used.",
  PROJECT_NOT_BOUND:
    "The current deployment mode has no project binding for this repository. This is a normal empty state: choose a project in the Console and bind it for this mode, or run \"pm project init <projectId> --mode <solo|team>\". No tool call was executed; another mode's binding or a profile project was not used.",
  PROJECT_POINTER_INVALID:
    "A .pm/project.json for the supplied working directory or one of its parents exists but cannot be used (damaged JSON, missing or malformed projectId, or an unreadable file); fix or remove it and run \"pm project init <projectId> --mode <solo|team>\" again. The broken pointer is never skipped in favour of a parent project.",
  WORKSPACE_FILE_INVALID:
    "The local PM workspace mapping file is invalid; delete it and declare the project with \"pm project init <projectId> --mode <solo|team>\" instead.",
  WORKSPACE_FILE_DEPRECATED:
    "The machine-wide workspaces.json (or dsh-workspaces.json) map is deprecated and no longer resolves projects; run \"pm project init <projectId> --mode <solo|team>\" in each repository and delete the old file.",
};

/** Bound of a caller-supplied working directory, matching the local map. */
export const MAX_SOURCE_DIRECTORY_LENGTH = 1024;

export const HOST_RPC_ERROR_CODES = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  serviceUnavailable: -32000,
  connectionUnavailable: -32001,
} as const;

export const HOST_SAFE_MESSAGES = {
  parseError: "The message must be valid JSON.",
  invalidRequest: "The JSON-RPC request is invalid.",
  methodNotFound: "The requested method does not exist.",
  toolNotFound: "The requested tool does not exist.",
  invalidParams: "The method parameters are invalid.",
  internalError: "An internal error occurred.",
} as const;

const REASON_RPC_CODES: Readonly<Record<HostErrorReason, number>> = {
  AGENT_CONNECTION_INVALID: HOST_RPC_ERROR_CODES.connectionUnavailable,
  AGENT_CREDENTIAL_REJECTED: HOST_RPC_ERROR_CODES.connectionUnavailable,
  PM_SERVICE_UNAVAILABLE: HOST_RPC_ERROR_CODES.serviceUnavailable,
};

const REASON_MESSAGES: Readonly<Record<HostErrorReason, string>> = {
  AGENT_CONNECTION_INVALID:
    "The PM connection is invalid; set PM_SERVER_URL with PM_USER_BEARER plus a local agent id (PM_AGENT_CONFIG_FILE or PM_AGENT_ID), or with PM_AGENT_BEARER. The legacy PM_USER_TOKEN / PM_AGENT_TOKEN names are also accepted.",
  AGENT_CREDENTIAL_REJECTED:
    "The PM credential was rejected; revoke and issue a new credential.",
  PM_SERVICE_UNAVAILABLE:
    "The PM service is unavailable; start it or check PM_SERVER_URL.",
};

export function hostRpcCode(reason: HostErrorReason): number {
  return REASON_RPC_CODES[reason];
}

export function hostReasonMessage(reason: HostErrorReason): string {
  return REASON_MESSAGES[reason];
}

/** A connection failure that is safe to serialize back to the MCP client. */
export class McpHostError extends Error {
  readonly rpcCode: number;
  readonly reason: HostErrorReason;

  constructor(reason: HostErrorReason) {
    super(REASON_MESSAGES[reason]);
    this.name = "McpHostError";
    this.reason = reason;
    this.rpcCode = REASON_RPC_CODES[reason];
  }
}

/** A JSON-RPC protocol fault with an optional safe `error.data` payload. */
export class McpHostProtocolError extends Error {
  readonly rpcCode: number;
  readonly data: unknown;

  constructor(rpcCode: number, message: string, data?: unknown) {
    super(message);
    this.name = "McpHostProtocolError";
    this.rpcCode = rpcCode;
    this.data = data;
  }
}

export function projectBindingError(
  reason: ProjectBindingErrorReason,
  data: Record<string, unknown> = {},
): McpHostProtocolError {
  return new McpHostProtocolError(
    HOST_RPC_ERROR_CODES.invalidParams,
    PROJECT_BINDING_MESSAGES[reason],
    { reason, ...data },
  );
}

export { PROJECT_BINDING_MESSAGES };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const ID_PATTERN = /^[A-Za-z0-9_-]+$/u;

/** The identifier shape shared by project and tool argument ids. */
export function isIdValue(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && ID_PATTERN.test(value);
}

/**
 * A caller-supplied working directory.
 *
 * Bounded and printable: the host resolves it locally and never forwards it,
 * so a malformed value is rejected before any path is touched.
 */
export function isSourceDirectoryValue(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_SOURCE_DIRECTORY_LENGTH &&
    !/[\u0000-\u001f\u007f]/u.test(value)
  );
}

export type HostEnvelope =
  | { readonly kind: "request"; readonly id: string | number | null; readonly method: string; readonly params: Record<string, unknown> | undefined }
  | { readonly kind: "notification"; readonly method: string }
  | { readonly kind: "invalid"; readonly id: string | number | null };

function invalidRequest(id: string | number | null): HostEnvelope {
  return { kind: "invalid", id };
}

/**
 * Classifies one parsed JSON-RPC message. `id: null` is a valid request id in
 * JSON-RPC 2.0 and must not be mistaken for a notification.
 */
export function classifyHostMessage(value: unknown): HostEnvelope {
  if (!isRecord(value) || value["jsonrpc"] !== "2.0") {
    return invalidRequest(null);
  }
  const method = value["method"];
  if (typeof method !== "string" || method.length === 0) {
    return invalidRequest(null);
  }
  const rawParams = value["params"];
  if (rawParams !== undefined && !isRecord(rawParams)) {
    return invalidRequest(null);
  }
  const id = value["id"];
  if (id === undefined) {
    return { kind: "notification", method };
  }
  if (id !== null && typeof id !== "string" && typeof id !== "number") {
    return invalidRequest(null);
  }
  if (typeof id === "number" && !Number.isSafeInteger(id)) {
    return invalidRequest(null);
  }
  if (typeof id === "string" && id.length === 0) {
    return invalidRequest(null);
  }
  return { kind: "request", id, method, params: rawParams };
}

function invalidParams(): McpHostProtocolError {
  return new McpHostProtocolError(HOST_RPC_ERROR_CODES.invalidParams, HOST_SAFE_MESSAGES.invalidParams);
}

export function assertAllowedParams(
  params: Record<string, unknown> | undefined,
  allowed: readonly string[],
): Record<string, unknown> {
  const object = params ?? {};
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) {
      throw invalidParams();
    }
  }
  return object;
}

export function createRpcSuccess(id: string | number | null, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result };
}

export function createRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  };
}

export function hostErrorResponse(id: string | number | null, reason: HostErrorReason): Record<string, unknown> {
  return createRpcError(id, REASON_RPC_CODES[reason], REASON_MESSAGES[reason], { reason });
}

export const HOST_AGENT_INSTRUCTIONS =
  "PM Platform MCP host. This session authenticates with a user-owned agent " +
  "credential (PM_SERVER_URL + PM_AGENT_BEARER) or a user-level credential that " +
  "declares a local agent (PM_SERVER_URL + PM_USER_BEARER + agentId). Legacy " +
  "PM_AGENT_TOKEN / PM_USER_TOKEN names are accepted too. Project context: pass " +
  "the absolute working directory of this session as sourceDirectory in every " +
  "pm_* call that declares it. The host looks for .pm/project.json in that " +
  "directory and then in each parent, and injects the projectId it declares; " +
  "the directory never leaves this machine and is never forwarded to PM. When " +
  "the pointer has no binding for the current mode the call is rejected with " +
  "PROJECT_NOT_BOUND: this is a normal empty state, so stop and ask the user " +
  "to select a project and bind it with \"pm project init <projectId> --mode " +
  "<solo|team>\"; never guess from directory names, git remotes or other " +
  "paths. A pointer that exists but cannot be read is " +
  "rejected with PROJECT_POINTER_INVALID instead and is never skipped in " +
  "favour of a parent project. The host uses only the binding for its current " +
  "deployment mode, which is local routing state; never pass a mode argument. " +
  "An explicit projectId always wins over the directory. When neither is " +
  "available the call is rejected: there is no fallback to the first project, " +
  "another mode's binding, or the profile's activeProjectId. Never switch " +
  "modes, credentials or services yourself. The retired " +
  "machine-wide workspaces.json map is never consulted. " +
  "The server authorizes each call against the owning user's membership. " +
  "Project creation is not available to agent credentials. Read pm_get_project " +
  "or pm_list_entities before planning, then use the tool schemas for commands. " +
  "Writes require the latest expectedRevision and an idempotencyKey. Identity " +
  "is supplied by the credential and cannot be set through tool arguments.";

/**
 * Validates `initialize` params and returns the version the session will use.
 * The client decides whether to continue with an unsupported requested version.
 */
export function readNegotiatedProtocolVersion(params: Record<string, unknown> | undefined): string {
  const object = assertAllowedParams(params, ["protocolVersion", "capabilities", "clientInfo", "_meta"]);
  const requestedVersion = object["protocolVersion"];
  if (requestedVersion !== undefined && typeof requestedVersion !== "string") {
    throw invalidParams();
  }
  for (const key of ["capabilities", "clientInfo"]) {
    const value = object[key];
    if (value !== undefined && !isRecord(value)) {
      throw invalidParams();
    }
  }
  return resolveMcpProtocolVersion(requestedVersion);
}

export type HostConnectionMode = "agent-credential" | "user-credential";

export function createInitializeResult(
  protocolVersion: string,
  connectionMode: HostConnectionMode,
  project: { readonly id: string; readonly name: string } | null = null,
  deploymentMode: "solo" | "team" | null = null,
): Record<string, unknown> {
  return {
    protocolVersion,
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: MCP_SERVER_INFO.name, version: MCP_SERVER_INFO.version },
    instructions: HOST_AGENT_INSTRUCTIONS,
    _meta: {
      "pm-platform": {
        connectionMode,
        ...(deploymentMode === null ? {} : { deploymentMode }),
        projectIdSource:
          project === null ? "tool-arguments" : "local-binding",
        // The host resolves a caller-supplied working directory locally and
        // injects the matching projectId (project resolution).
        directoryResolution: true,
        ...(project === null
          ? {}
          : { project: { id: project.id, name: project.name } }),
      },
    },
  };
}

const MAX_TOOLS_CURSOR_LENGTH = 1000;

/** `tools/list` always answers with the complete catalogue in one page. */
export function readToolsListResult(params: Record<string, unknown> | undefined): Record<string, unknown> {
  const object = assertAllowedParams(params, ["cursor", "_meta"]);
  const cursor = object["cursor"];
  if (cursor !== undefined && (typeof cursor !== "string" || cursor.length === 0 || cursor.length > MAX_TOOLS_CURSOR_LENGTH)) {
    throw invalidParams();
  }
  return { tools: PM_MCP_TOOLS };
}

export function readPingParams(params: Record<string, unknown> | undefined): Record<string, unknown> {
  assertAllowedParams(params, ["_meta"]);
  return {};
}

export interface HostToolCall {
  readonly name: string;
  readonly projectId: string | null;
  readonly declaresProjectId: boolean;
  readonly sourceDirectory: string | null;
  readonly declaresSourceDirectory: boolean;
}

/**
 * Validates `tools/call` params and extracts the explicit project. An unknown
 * tool name fails before any downstream call.
 */
export function readToolCallParams(params: Record<string, unknown> | undefined): HostToolCall {
  const object = assertAllowedParams(params, ["name", "arguments", "_meta"]);
  const name = object["name"];
  if (typeof name !== "string" || name.length === 0) {
    throw invalidParams();
  }
  const tool = PM_MCP_TOOLS.find((candidate) => candidate.name === name);
  if (tool === undefined) {
    throw new McpHostProtocolError(HOST_RPC_ERROR_CODES.methodNotFound, HOST_SAFE_MESSAGES.toolNotFound);
  }
  const rawArguments = object["arguments"];
  if (rawArguments !== undefined && !isRecord(rawArguments)) {
    throw invalidParams();
  }
  const schema = isRecord(tool.inputSchema) ? tool.inputSchema : null;
  const properties =
    schema !== null && isRecord(schema["properties"])
      ? schema["properties"]
      : null;
  const declaresProjectId =
    properties !== null &&
    Object.prototype.hasOwnProperty.call(properties, "projectId");
  const declaresSourceDirectory =
    properties !== null &&
    Object.prototype.hasOwnProperty.call(properties, "sourceDirectory");
  const rawSourceDirectory =
    rawArguments === undefined ? undefined : rawArguments["sourceDirectory"];
  const sourceDirectory =
    rawSourceDirectory === undefined ? null : rawSourceDirectory;
  if (sourceDirectory !== null && !isSourceDirectoryValue(sourceDirectory)) {
    throw invalidParams();
  }
  const rawProjectId =
    rawArguments === undefined ? undefined : rawArguments["projectId"];
  if (rawProjectId === undefined) {
    return {
      name,
      projectId: null,
      declaresProjectId,
      sourceDirectory,
      declaresSourceDirectory,
    };
  }
  if (!isIdValue(rawProjectId)) {
    throw invalidParams();
  }
  return {
    name,
    projectId: rawProjectId,
    declaresProjectId,
    sourceDirectory,
    declaresSourceDirectory,
  };
}
