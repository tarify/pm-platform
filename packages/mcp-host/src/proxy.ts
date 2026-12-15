/**
 * MCP host transport. Protocol methods are answered locally; only
 * `tools/call` reaches PM, authenticated by the host credential. User-level
 * credentials additionally declare a locally configured agent on every call.
 */
import {
  HOST_RPC_ERROR_CODES,
  HOST_SAFE_MESSAGES,
  McpHostError,
  McpHostProtocolError,
  classifyHostMessage,
  createInitializeResult,
  createRpcError,
  createRpcSuccess,
  hostErrorResponse,
  isRecord,
  projectBindingError,
  readNegotiatedProtocolVersion,
  readPingParams,
  readToolCallParams,
  readToolsListResult,
  type HostToolCall,
} from "./host-protocol.js";
import {
  readHostSession,
  type HostConnection,
  type HostSession,
  type ReadHostConnectionOptions,
} from "./agent-connection.js";
import { postMcp } from "./call.js";
import type { CredentialProject } from "./credential-file.js";
import {
  deprecatedWorkspaceFileError,
  deprecatedWorkspaceFileMessage,
  findDeprecatedWorkspaceFile,
  resolveProjectForMode,
  WorkspaceError,
  type DeprecatedWorkspaceFile,
} from "@pm-platform/local-workspaces";

const MAX_MCP_MESSAGE_BYTES = 256 * 1024;
const NEWLINE = 10;
const TOO_LARGE_MESSAGE = "The MCP message is too large.";

export interface CreateMcpHostProxyOptions {
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
  readonly fetchImplementation?: typeof fetch;
  readonly env?: NodeJS.ProcessEnv;
  readonly readFile?: ReadHostConnectionOptions["readFile"] | undefined;
  readonly homeDir?: ReadHostConnectionOptions["homeDir"] | undefined;
  /**
   * Resolves a caller-supplied working directory to a project id.
   *
   * The default walks the directory and its parents for `.pm/project.json`
   * (project resolution); tests inject their own resolver. The directory never leaves
   * the host.
   */
  readonly resolveProjectId?: ((directory: string) => Promise<string>) | undefined;
}

export interface McpHostProxy {
  start(): void;
  close(): Promise<void>;
}

export interface CheckAgentStatusOptions {
  readonly fetchImplementation?: typeof fetch;
  readonly env?: NodeJS.ProcessEnv;
  readonly readFile?: ReadHostConnectionOptions["readFile"] | undefined;
  readonly homeDir?: ReadHostConnectionOptions["homeDir"] | undefined;
}

/** Status of a `PM_SERVER_URL` + `PM_AGENT_TOKEN` connection. */
export interface AgentCredentialStatus {
  readonly status: "connected";
  readonly connectionMode: "agent-credential";
  readonly serverUrl: string;
  readonly tokenId: string;
  readonly deploymentMode: "solo" | "team";
  readonly project: CredentialProject | null;
  readonly workspace: Record<string, unknown>;
  /**
   * Set when the retired machine-wide `workspaces.json` still exists. It no
   * longer resolves projects; the notice names the file and its replacement.
   */
  readonly deprecatedWorkspaceFile: Record<string, unknown> | null;
}

/** Status of a `PM_SERVER_URL` + `PM_USER_TOKEN` + agent declaration. */
export interface UserCredentialStatus {
  readonly status: "connected";
  readonly connectionMode: "user-credential";
  readonly serverUrl: string;
  readonly credentialId: string;
  readonly agentId: string;
  readonly deploymentMode: "solo" | "team";
  readonly project: CredentialProject | null;
  readonly workspace: Record<string, unknown>;
  /** See {@link AgentCredentialStatus.deprecatedWorkspaceFile}. */
  readonly deprecatedWorkspaceFile: Record<string, unknown> | null;
}

export type HostConnectionStatus = AgentCredentialStatus | UserCredentialStatus;

async function forwardConnection(
  connection: HostConnection,
  raw: Buffer,
  fetchImplementation: typeof fetch,
  protocolVersion: string | null,
): Promise<Record<string, unknown>> {
  return postMcp(
    connection.serverUrl,
    connection.token,
    raw,
    fetchImplementation,
    protocolVersion,
    connection.mode === "user-credential" ? connection.agentId : null,
  );
}

/** Runs a real handshake and returns the non-secret status report. */
export async function checkAgentStatus(
  options: CheckAgentStatusOptions = {},
): Promise<HostConnectionStatus> {
  const env = options.env ?? process.env;
  const session = readHostSession(env, { readFile: options.readFile, homeDir: options.homeDir });
  const connection = session.connection;
  const request = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      clientInfo: { name: "pm-platform-plugin", version: "0.1.0" },
    },
  };
  const body = await postMcp(
    connection.serverUrl,
    connection.token,
    Buffer.from(JSON.stringify(request), "utf8"),
    options.fetchImplementation ?? fetch,
    null,
    connection.mode === "user-credential" ? connection.agentId : null,
  );
  if (isRecord(body["error"])) {
    throw new McpHostError("PM_SERVICE_UNAVAILABLE");
  }
  const result = isRecord(body["result"]) ? body["result"] : null;
  const meta = result !== null && isRecord(result["_meta"]) ? result["_meta"] : null;
  const workspace =
    meta !== null && isRecord(meta["pm-platform"]) ? meta["pm-platform"] : {};
  if (connection.mode === "user-credential") {
    return {
      status: "connected",
      connectionMode: "user-credential",
      serverUrl: connection.serverUrl,
      credentialId: connection.credentialId,
      agentId: connection.agentId,
      deploymentMode: session.deploymentMode,
      project: session.project,
      workspace,
      deprecatedWorkspaceFile: await deprecatedWorkspaceNotice(
        env,
        options.homeDir,
      ),
    };
  }
  return {
    status: "connected",
    connectionMode: "agent-credential",
    serverUrl: connection.serverUrl,
    tokenId: connection.tokenId,
    deploymentMode: session.deploymentMode,
    project: session.project,
    workspace,
    deprecatedWorkspaceFile: await deprecatedWorkspaceNotice(
      env,
      options.homeDir,
    ),
  };
}

/**
 * Resolves a caller-supplied working directory to a project id.
 *
 * The directory and every parent are searched for `.pm/project.json`
 * (project resolution). The retired `workspaces.json` map is never consulted; when it
 * still exists on this machine and the directory does not resolve, the error
 * says so and names the file, so the user knows what to migrate and delete.
 * Only the resolved project id leaves this process; the directory itself is
 * never forwarded to PM.
 */
async function resolveProjectFromDirectory(
  directory: string,
  mode: HostSession["deploymentMode"],
  env: NodeJS.ProcessEnv,
  homeDir: string | undefined,
): Promise<string> {
  let resolved: { readonly projectId: string } | null = null;
  try {
    resolved = await resolveProjectForMode(directory, mode);
  } catch (error) {
    if (!(error instanceof WorkspaceError)) {
      throw error;
    }
    if (error.reason === "PROJECT_POINTER_INVALID") {
      // project resolution: a pointer that exists but cannot be used stops resolution.
      // It is reported as-is with its own code so the caller knows to fix the
      // file instead of looking for another project; the local profile's
      // active project must never absorb this call.
      throw projectBindingError("PROJECT_POINTER_INVALID", {
        ...(error.filePath === null ? {} : { pointerFile: error.filePath }),
      });
    }
    if (error.reason === "WORKSPACE_FILE_INVALID") {
      throw projectBindingError("WORKSPACE_FILE_INVALID");
    }
  }
  if (resolved !== null) {
    return resolved.projectId;
  }
  const deprecated = await findDeprecatedWorkspaceFile(env, homeDir);
  if (deprecated !== null) {
    // Keep the raw reason so the deprecation error survives the mapping.
    throw deprecatedWorkspaceFileError(deprecated, directory);
  }
  throw projectBindingError("PROJECT_NOT_BOUND");
}

/**
 * Non-secret notice about a retired mapping file, for status reports.
 *
 * Never throws: an unreadable file is reported as `bindings: null`.
 */
async function deprecatedWorkspaceNotice(
  env: NodeJS.ProcessEnv,
  homeDir: string | undefined,
): Promise<Record<string, unknown> | null> {
  let found: DeprecatedWorkspaceFile | null;
  try {
    found = await findDeprecatedWorkspaceFile(env, homeDir);
  } catch {
    return null;
  }
  if (found === null) {
    return null;
  }
  return {
    reason: "WORKSPACE_FILE_DEPRECATED",
    path: found.path,
    bindings: found.bindings,
    message: deprecatedWorkspaceFileMessage(found.path),
    replacement:
      ".pm/project.json via \"pm project init <projectId> --mode <solo|team>\"",
  };
}

/**
 * Determines the project of one call.
 *
 * Order: an explicit projectId, then the caller's working directory resolved
 * locally for the current deployment mode. There is no fallback to the first
 * accessible project or to the profile's activeProjectId: an unbound mode
 * raises an explicit empty-state error before any call is forwarded.
 */
async function resolveCallProjectId(
  call: HostToolCall,
  session: HostSession,
  env: NodeJS.ProcessEnv,
  options: CreateMcpHostProxyOptions,
): Promise<string | null> {
  if (!call.declaresProjectId || call.projectId !== null) {
    return null;
  }
  if (call.sourceDirectory !== null) {
    const resolve =
      options.resolveProjectId ??
      ((directory: string) =>
        resolveProjectFromDirectory(
          directory,
          session.deploymentMode,
          env,
          options.homeDir,
        ));
    return await resolve(call.sourceDirectory);
  }
  throw projectBindingError("PROJECT_BINDING_REQUIRED");
}

/**
 * Builds the forwarded tools/call body.
 *
 * The source directory is consumed here and never forwarded: PM only ever
 * receives the resolved projectId. A body that needs neither a strip nor an
 * injection is forwarded unchanged.
 */
function buildForwardBody(
  request: Record<string, unknown>,
  raw: Buffer,
  injectedProjectId: string | null,
): Buffer {
  const params = isRecord(request["params"]) ? request["params"] : {};
  const argumentObject = isRecord(params["arguments"])
    ? params["arguments"]
    : {};
  const hasSourceDirectory = Object.prototype.hasOwnProperty.call(
    argumentObject,
    "sourceDirectory",
  );
  if (!hasSourceDirectory && injectedProjectId === null) {
    return raw;
  }
  const rest = { ...argumentObject };
  delete rest["sourceDirectory"];
  const nextArguments =
    injectedProjectId === null
      ? rest
      : { ...rest, projectId: injectedProjectId };
  return Buffer.from(
    JSON.stringify({
      ...request,
      params: {
        ...params,
        arguments: nextArguments,
      },
    }),
    "utf8",
  );
}

function createProxyState(
  options: CreateMcpHostProxyOptions,
): McpHostProxy {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const fetchImplementation = options.fetchImplementation ?? fetch;
  const env = options.env ?? process.env;
  let negotiatedProtocolVersion: string | null = null;
  let started = false;
  let closed = false;
  let queue: Promise<void> = Promise.resolve();
  let pending: Buffer[] = [];
  let pendingLength = 0;
  let discardingOversizedLine = false;

  function writeResponse(response: Record<string, unknown>): void {
    try {
      output.write(`${JSON.stringify(response)}\n`);
    } catch {
      return;
    }
  }

  async function handleRequest(
    id: string | number | null,
    method: string,
    params: Record<string, unknown> | undefined,
    line: Buffer,
    request: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    switch (method) {
      case "initialize": {
        const session = readHostSession(env, {
          readFile: options.readFile,
          homeDir: options.homeDir,
        });
        const protocolVersion = readNegotiatedProtocolVersion(params);
        negotiatedProtocolVersion = protocolVersion;
        return createRpcSuccess(
          id,
          createInitializeResult(
            protocolVersion,
            session.connection.mode,
            session.project,
            session.deploymentMode,
          ),
        );
      }
      case "ping":
        return createRpcSuccess(id, readPingParams(params));
      case "tools/list":
        return createRpcSuccess(id, readToolsListResult(params));
      case "tools/call": {
        const session = readHostSession(env, {
          readFile: options.readFile,
          homeDir: options.homeDir,
        });
        const call = readToolCallParams(params);
        const injectedProjectId = await resolveCallProjectId(
          call,
          session,
          env,
          options,
        );
        const body = buildForwardBody(request, line, injectedProjectId);
        return forwardConnection(
          session.connection,
          body,
          fetchImplementation,
          negotiatedProtocolVersion,
        );
      }
      default:
        throw new McpHostProtocolError(
          HOST_RPC_ERROR_CODES.methodNotFound,
          HOST_SAFE_MESSAGES.methodNotFound,
        );
    }
  }

  async function processLine(line: Buffer): Promise<void> {
    if (line.toString("utf8").trim().length === 0) {
      return;
    }
    let value: unknown;
    try {
      value = JSON.parse(line.toString("utf8")) as unknown;
    } catch {
      writeResponse(createRpcError(null, HOST_RPC_ERROR_CODES.parseError, HOST_SAFE_MESSAGES.parseError));
      return;
    }
    const envelope = classifyHostMessage(value);
    if (envelope.kind === "notification") {
      return;
    }
    if (envelope.kind === "invalid") {
      writeResponse(createRpcError(envelope.id, HOST_RPC_ERROR_CODES.invalidRequest, HOST_SAFE_MESSAGES.invalidRequest));
      return;
    }
    try {
      writeResponse(
        await handleRequest(
          envelope.id,
          envelope.method,
          envelope.params,
          line,
          value as Record<string, unknown>,
        ),
      );
    } catch (error) {
      if (error instanceof McpHostError) {
        writeResponse(hostErrorResponse(envelope.id, error.reason));
        return;
      }
      if (error instanceof WorkspaceError) {
        // A directory-resolution failure raised by the default resolver maps
        // onto the same safe project-binding contract as an injected one, so
        // WORKSPACE_FILE_DEPRECATED is never reported as an internal error.
        writeResponse(
          createRpcError(
            envelope.id,
            HOST_RPC_ERROR_CODES.invalidParams,
            error.message,
            { reason: error.reason },
          ),
        );
        return;
      }
      if (error instanceof McpHostProtocolError) {
        writeResponse(
          createRpcError(
            envelope.id,
            error.rpcCode,
            error.message,
            error.data,
          ),
        );
        return;
      }
      writeResponse(createRpcError(envelope.id, HOST_RPC_ERROR_CODES.internalError, HOST_SAFE_MESSAGES.internalError));
    }
  }

  function enqueue(line: Buffer): void {
    queue = queue.then(() => processLine(line)).catch(() => undefined);
  }

  function onData(chunk: Buffer | string): void {
    if (closed) {
      return;
    }
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    let offset = 0;
    while (offset < buffer.length) {
      const newline = buffer.indexOf(NEWLINE, offset);
      const end = newline === -1 ? buffer.length : newline;
      const slice = buffer.subarray(offset, end);
      if (!discardingOversizedLine) {
        pending.push(slice);
        pendingLength += slice.length;
        if (pendingLength > MAX_MCP_MESSAGE_BYTES) {
          discardingOversizedLine = true;
          pending = [];
          pendingLength = 0;
          writeResponse(createRpcError(null, HOST_RPC_ERROR_CODES.parseError, TOO_LARGE_MESSAGE));
        }
      }
      if (newline === -1) {
        return;
      }
      if (!discardingOversizedLine) {
        const line = Buffer.concat(pending, pendingLength);
        pending = [];
        pendingLength = 0;
        enqueue(line);
      } else {
        discardingOversizedLine = false;
      }
      offset = newline + 1;
    }
  }

  function onInputError(): void {
    closed = true;
    input.removeListener("data", onData);
    input.removeListener("error", onInputError);
  }

  return {
    start(): void {
      if (started || closed) {
        return;
      }
      started = true;
      input.on("data", onData);
      input.on("error", onInputError);
    },
    async close(): Promise<void> {
      closed = true;
      if (started) {
        started = false;
        input.removeListener("data", onData);
        input.removeListener("error", onInputError);
      }
      await queue;
    },
  };
}

export function createMcpHostProxy(
  options: CreateMcpHostProxyOptions = {},
): McpHostProxy {
  return createProxyState(options);
}
