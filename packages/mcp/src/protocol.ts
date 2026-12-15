/**
 * MCP JSON-RPC 2.0 request handler.
 *
 * The handler owns protocol semantics only: envelope validation, the four
 * supported methods (`initialize`, `ping`, `tools/list`, `tools/call`),
 * notification handling and safe protocol errors. Tool business results are
 * returned verbatim as `McpToolResult`; tool lookup failures use -32601 without
 * executing anything. Identity always arrives through the injected
 * `McpRequestContext`; no message field can change it.
 */
import type {
  McpErrorEnvelope,
  McpErrorMapper,
  McpJsonObject,
  McpRequestContext,
  McpRequestHandler,
  McpRequestHandlerOptions,
  McpRpcResponse,
  McpToolRegistry,
  McpToolResult,
} from "./types.js";
import { isJsonObject } from "./json.js";

/** Latest protocol revision implemented by this adapter. */
export const MCP_LATEST_PROTOCOL_VERSION = "2025-06-18";

/** Protocol revisions accepted by `initialize`. */
export const SUPPORTED_MCP_PROTOCOL_VERSIONS = [
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
] as const;

export type McpProtocolVersion =
  (typeof SUPPORTED_MCP_PROTOCOL_VERSIONS)[number];

export const MCP_SERVER_INFO = {
  name: "pm-platform",
  version: "0.0.0",
} as const;

export const MCP_SERVER_INSTRUCTIONS =
  "PM Platform MCP server. Pass projectId explicitly in every pm_* call; the " +
  "server authorizes each call against the authenticated actor's membership. " +
  "Read pm_get_project or pm_list_entities before planning, then use the tool " +
  "schemas for commands. Writes require the latest expectedRevision and an " +
  "idempotencyKey. Agent credentials cannot bootstrap projects or access a " +
  "project without membership. Identity is supplied by the server-side " +
  "transport and cannot be set through tool arguments.";

/** JSON-RPC 2.0 error codes used by this adapter. */
export const MCP_RPC_ERROR_CODES = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
} as const;

export const MCP_SAFE_MESSAGES = {
  invalidRequest: "The JSON-RPC request is invalid.",
  methodNotFound: "The requested method does not exist.",
  toolNotFound: "The requested tool does not exist.",
  invalidParams: "The method parameters are invalid.",
  internalError: "An internal error occurred.",
  parseError: "The message must be valid JSON.",
  tooLarge: "The message exceeds the 256 KiB limit.",
} as const;

export function isSupportedMcpProtocolVersion(
  value: unknown,
): value is McpProtocolVersion {
  return (
    typeof value === "string" &&
    (SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(value)
  );
}

/**
 * Returns the requested supported version, otherwise the latest supported
 * version. The client decides whether to continue (MCP).
 */
export function resolveMcpProtocolVersion(
  requested: unknown,
): McpProtocolVersion {
  return isSupportedMcpProtocolVersion(requested)
    ? requested
    : MCP_LATEST_PROTOCOL_VERSION;
}

export function createRpcSuccess(
  id: string | number | null,
  result: unknown,
): McpRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

export function createRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): McpRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code,
      message,
      ...(data === undefined ? {} : { data }),
    },
  };
}

/** Parse failure response for a transport that could not decode JSON. */
export function createParseErrorResponse(
  message: string = MCP_SAFE_MESSAGES.parseError,
): McpRpcResponse {
  return createRpcError(null, MCP_RPC_ERROR_CODES.parseError, message);
}

class RpcFault extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = "RpcFault";
    this.code = code;
  }
}

interface ValidEnvelope {
  readonly kind: "request";
  readonly id: string | number;
  readonly method: string;
  readonly params: Record<string, unknown> | undefined;
}

interface NotificationEnvelope {
  readonly kind: "notification";
  readonly method: string;
}

type Envelope = ValidEnvelope | NotificationEnvelope;

interface InvalidEnvelope {
  readonly kind: "invalid";
  /** Echoed only when the id itself was a valid string/integer. */
  readonly id: string | number | null;
}

function readId(message: Record<string, unknown>): {
  readonly present: boolean;
  readonly valid: boolean;
  readonly value: string | number;
} {
  if (!Object.prototype.hasOwnProperty.call(message, "id")) {
    return { present: false, valid: false, value: 0 };
  }
  const raw = message["id"];
  if (typeof raw === "string") {
    return { present: true, valid: true, value: raw };
  }
  if (typeof raw === "number" && Number.isSafeInteger(raw)) {
    return { present: true, valid: true, value: raw };
  }
  return { present: true, valid: false, value: 0 };
}

function classifyEnvelope(message: unknown): Envelope | InvalidEnvelope {
  if (!isJsonObject(message)) {
    // Arrays are batches, which MCP explicitly rejects.
    return { kind: "invalid", id: null };
  }
  const id = readId(message);
  if (id.present && !id.valid) {
    return { kind: "invalid", id: null };
  }
  if (message["jsonrpc"] !== "2.0") {
    return { kind: "invalid", id: id.valid ? id.value : null };
  }
  const method = message["method"];
  if (typeof method !== "string" || method.length === 0) {
    return { kind: "invalid", id: id.valid ? id.value : null };
  }
  const rawParams = message["params"];
  if (rawParams !== undefined && !isJsonObject(rawParams)) {
    return { kind: "invalid", id: id.valid ? id.value : null };
  }
  if (!id.present) {
    return { kind: "notification", method };
  }
  return {
    kind: "request",
    id: id.value,
    method,
    params: rawParams,
  };
}

function assertAllowedParams(
  params: Record<string, unknown> | undefined,
  allowed: readonly string[],
): Record<string, unknown> {
  const object = params ?? {};
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) {
      throw new RpcFault(
        MCP_RPC_ERROR_CODES.invalidParams,
        MCP_SAFE_MESSAGES.invalidParams,
      );
    }
  }
  return object;
}

function readToolArguments(
  params: Record<string, unknown>,
): McpJsonObject {
  const raw = params["arguments"];
  if (raw === undefined) {
    return {};
  }
  if (!isJsonObject(raw)) {
    throw new RpcFault(
      MCP_RPC_ERROR_CODES.invalidParams,
      MCP_SAFE_MESSAGES.invalidParams,
    );
  }
  return raw;
}

const MAX_TOOLS_CURSOR_LENGTH = 1000;

/**
 * `tools/list` accepts an optional opaque cursor for MCP compatibility, but the
 * PM adapter always returns the single complete page. A cursor is validated as
 * a bounded string and otherwise ignored; it never reaches tool execution or
 * the application port.
 */
function readToolsCursor(params: Record<string, unknown>): void {
  const raw = params["cursor"];
  if (raw === undefined) {
    return;
  }
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.length > MAX_TOOLS_CURSOR_LENGTH
  ) {
    throw new RpcFault(
      MCP_RPC_ERROR_CODES.invalidParams,
      MCP_SAFE_MESSAGES.invalidParams,
    );
  }
}

function sanitizeMappedEnvelope(
  value: unknown,
  requestId: string,
): McpErrorEnvelope | null {
  if (!isJsonObject(value)) {
    return null;
  }
  const error = value["error"];
  if (!isJsonObject(error)) {
    return null;
  }
  const code = error["code"];
  const message = error["message"];
  const retryable = error["retryable"];
  if (
    typeof code !== "string" ||
    code.length === 0 ||
    typeof message !== "string" ||
    typeof retryable !== "boolean"
  ) {
    return null;
  }
  const field = error["field"];
  const expectedRevision = error["expectedRevision"];
  const actualRevision = error["actualRevision"];
  return {
    error: {
      code,
      message,
      // The request id is always the server-generated value, never a mapper
      // supplied or client supplied string.
      requestId,
      retryable,
      ...(typeof field === "string" ? { field } : {}),
      ...(typeof expectedRevision === "number" &&
      Number.isSafeInteger(expectedRevision)
        ? { expectedRevision }
        : {}),
      ...(typeof actualRevision === "number" &&
      Number.isSafeInteger(actualRevision)
        ? { actualRevision }
        : {}),
    },
  };
}

function fixedInternalEnvelope(requestId: string): McpErrorEnvelope {
  return {
    error: {
      code: "INTERNAL_ERROR",
      message: MCP_SAFE_MESSAGES.internalError,
      requestId,
      retryable: false,
    },
  };
}

/**
 * Maps an unexpected tool failure without ever echoing the raw error. A mapper
 * that throws or returns a malformed envelope collapses to a fixed
 * INTERNAL_ERROR, so tokens, SQL and stack traces cannot cross the boundary.
 */
function safeErrorEnvelope(
  errorMapper: McpErrorMapper,
  error: unknown,
  requestId: string,
): McpErrorEnvelope {
  let mapped: unknown;
  try {
    mapped = errorMapper(error, requestId);
  } catch {
    return fixedInternalEnvelope(requestId);
  }
  return sanitizeMappedEnvelope(mapped, requestId) ?? fixedInternalEnvelope(requestId);
}

function errorToolResult(envelope: McpErrorEnvelope): McpToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(envelope) }],
    structuredContent: envelope as unknown as McpJsonObject,
    isError: true,
  };
}

function initializeResult(
  params: Record<string, unknown> | undefined,
): unknown {
  const object = assertAllowedParams(params, [
    "protocolVersion",
    "capabilities",
    "clientInfo",
    "_meta",
  ]);
  const requestedVersion = object["protocolVersion"];
  if (requestedVersion !== undefined && typeof requestedVersion !== "string") {
    throw new RpcFault(
      MCP_RPC_ERROR_CODES.invalidParams,
      MCP_SAFE_MESSAGES.invalidParams,
    );
  }
  for (const key of ["capabilities", "clientInfo"]) {
    const value = object[key];
    if (value !== undefined && !isJsonObject(value)) {
      throw new RpcFault(
        MCP_RPC_ERROR_CODES.invalidParams,
        MCP_SAFE_MESSAGES.invalidParams,
      );
    }
  }
  return {
    protocolVersion: resolveMcpProtocolVersion(requestedVersion),
    capabilities: {
      tools: { listChanged: false },
    },
    serverInfo: {
      name: MCP_SERVER_INFO.name,
      version: MCP_SERVER_INFO.version,
    },
    instructions: MCP_SERVER_INSTRUCTIONS,
  };
}

function isKnownTool(registry: McpToolRegistry, name: string): boolean {
  return registry.definitions.some((definition) => definition.name === name);
}

export function createMcpRequestHandler(
  options: McpRequestHandlerOptions,
): McpRequestHandler {
  const registry = options.registry;
  const errorMapper = options.errorMapper;

  async function dispatch(
    envelope: ValidEnvelope,
    context: McpRequestContext,
  ): Promise<McpRpcResponse> {
    switch (envelope.method) {
      case "initialize":
        return createRpcSuccess(
          envelope.id,
          initializeResult(envelope.params),
        );
      case "ping": {
        assertAllowedParams(envelope.params, ["_meta"]);
        return createRpcSuccess(envelope.id, {});
      }
      case "tools/list": {
        const params = assertAllowedParams(envelope.params, [
          "cursor",
          "_meta",
        ]);
        readToolsCursor(params);
        // PM always exposes the complete set of 20 tools in one page.
        // `nextCursor` is optional in the MCP schema and must be omitted when
        // there is no next page; a literal `null` is rejected by strict clients.
        return createRpcSuccess(envelope.id, {
          tools: registry.definitions,
        });
      }
      case "tools/call": {
        const params = assertAllowedParams(envelope.params, [
          "name",
          "arguments",
          "_meta",
        ]);
        const name = params["name"];
        if (typeof name !== "string" || name.length === 0) {
          throw new RpcFault(
            MCP_RPC_ERROR_CODES.invalidParams,
            MCP_SAFE_MESSAGES.invalidParams,
          );
        }
        // Unknown tool names are a method-level error and must not reach the
        // registry, so no write side effect can occur for a nonexistent tool.
        if (!isKnownTool(registry, name)) {
          throw new RpcFault(
            MCP_RPC_ERROR_CODES.methodNotFound,
            MCP_SAFE_MESSAGES.toolNotFound,
          );
        }
        const args = readToolArguments(params);
        try {
          const result = await registry.call(name, args, context);
          return createRpcSuccess(envelope.id, result);
        } catch (error) {
          // Tool business errors are expected to be encoded by the registry as
          // isError results. An unexpected throw is still contained as a safe,
          // sanitized tool result instead of a raw JSON-RPC data payload.
          return createRpcSuccess(
            envelope.id,
            errorToolResult(safeErrorEnvelope(errorMapper, error, context.requestId)),
          );
        }
      }
      default:
        throw new RpcFault(
          MCP_RPC_ERROR_CODES.methodNotFound,
          MCP_SAFE_MESSAGES.methodNotFound,
        );
    }
  }

  return {
    async handle(
      message: unknown,
      context: McpRequestContext,
    ): Promise<McpRpcResponse | null> {
      const envelope = classifyEnvelope(message);
      if (envelope.kind === "invalid") {
        return createRpcError(
          envelope.id,
          MCP_RPC_ERROR_CODES.invalidRequest,
          MCP_SAFE_MESSAGES.invalidRequest,
        );
      }
      if (envelope.kind === "notification") {
        // Notifications never produce a response. Request-shaped methods sent
        // as notifications (including tools/call) are never executed, so an
        // id-less write cannot run.
        return null;
      }
      try {
        return await dispatch(envelope, context);
      } catch (error) {
        if (error instanceof RpcFault) {
          return createRpcError(envelope.id, error.code, error.message);
        }
        // Any driver/registry/definition failure is sanitized. The raw error is
        // never serialized into the response.
        return createRpcError(
          envelope.id,
          MCP_RPC_ERROR_CODES.internalError,
          MCP_SAFE_MESSAGES.internalError,
        );
      }
    },
  };
}