/**
 * Minimal MCP JSON-over-HTTP transport (`node:http`, POST /mcp only).
 *
 * The transport does HTTP only: path/method routing, per-request
 * authentication, server-generated request/correlation IDs, strict body
 * handling, JSON-RPC dispatch and safe headers. It does not implement SSE,
 * sessions, CORS or a production authentication provider, and it never lets
 * request fields influence the actor context.
 */
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type {
  McpErrorMapper,
  McpHttpAuthenticationResult,
  McpHttpAuthenticator,
  McpHttpServerOptions,
  McpRequestContext,
  McpRequestHandler,
  McpRpcResponse,
} from "./types.js";
import {
  MAX_MCP_MESSAGE_BYTES,
  StrictJsonError,
  decodeStrictUtf8,
  isJsonObject,
  parseStrictJsonText,
} from "./json.js";
import {
  MCP_LATEST_PROTOCOL_VERSION,
  MCP_RPC_ERROR_CODES,
  MCP_SAFE_MESSAGES,
  createParseErrorResponse,
  createMcpRequestHandler,
  isSupportedMcpProtocolVersion,
} from "./protocol.js";
import { createPmToolRegistry } from "./tools.js";

/** Only endpoint served by this transport. */
export const MCP_HTTP_PATH = "/mcp";

/** Version advertised in `x-pm-api-version`, matching the I010 HTTP API. */
export const MCP_HTTP_API_VERSION = "1";

const ALLOWED_METHODS: readonly string[] = ["POST"];

const SAFE_UNAUTHORIZED_MESSAGE = "Authentication is required.";
const SAFE_INTERNAL_MESSAGE = "An internal error occurred.";
const SAFE_NOT_FOUND_MESSAGE = "The requested resource does not exist.";
const SAFE_METHOD_MESSAGE = "The HTTP method is not allowed for this resource.";
const SAFE_PAYLOAD_MESSAGE = "The request payload is too large.";
const SAFE_MEDIA_TYPE_MESSAGE =
  "The request Content-Type must be application/json.";
const SAFE_NOT_ACCEPTABLE_MESSAGE =
  "The request must accept application/json.";
const SAFE_INVALID_REQUEST_MESSAGE = "The request is invalid.";
const SAFE_INVALID_UTF8_MESSAGE = "The request body must be valid UTF-8.";

interface SafeHttpErrorBody {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly requestId: string;
    readonly retryable: boolean;
  };
}

class HttpTransportError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "HttpTransportError";
    this.status = status;
    this.code = code;
  }
}

function unauthenticated(): HttpTransportError {
  return new HttpTransportError(401, "UNAUTHENTICATED", SAFE_UNAUTHORIZED_MESSAGE);
}

function internalError(): HttpTransportError {
  return new HttpTransportError(500, "INTERNAL_ERROR", SAFE_INTERNAL_MESSAGE);
}

function notFound(): HttpTransportError {
  return new HttpTransportError(404, "NOT_FOUND", SAFE_NOT_FOUND_MESSAGE);
}

function methodNotAllowed(): HttpTransportError {
  return new HttpTransportError(
    405,
    "METHOD_NOT_ALLOWED",
    SAFE_METHOD_MESSAGE,
  );
}

function payloadTooLarge(): HttpTransportError {
  return new HttpTransportError(413, "PAYLOAD_TOO_LARGE", SAFE_PAYLOAD_MESSAGE);
}

function unsupportedMediaType(): HttpTransportError {
  return new HttpTransportError(
    415,
    "UNSUPPORTED_MEDIA_TYPE",
    SAFE_MEDIA_TYPE_MESSAGE,
  );
}

function notAcceptable(): HttpTransportError {
  return new HttpTransportError(
    406,
    "NOT_ACCEPTABLE",
    SAFE_NOT_ACCEPTABLE_MESSAGE,
  );
}

function invalidRequest(): HttpTransportError {
  return new HttpTransportError(
    400,
    "INVALID_REQUEST",
    SAFE_INVALID_REQUEST_MESSAGE,
  );
}

function nextId(idGenerator: (() => string) | undefined): string {
  if (idGenerator !== undefined) {
    try {
      const value = idGenerator();
      if (typeof value === "string" && value.length > 0) {
        return value;
      }
    } catch {
      // Fall through to a random server-side id; the raw failure is never
      // disclosed to the client.
    }
  }
  return randomUUID();
}

function headerValue(
  headers: IncomingMessage["headers"],
  name: string,
): string | undefined {
  const value = headers[name];
  return typeof value === "string" ? value : undefined;
}

function mediaTypeOf(value: string): string {
  return (value.split(";")[0] ?? "").trim().toLowerCase();
}

function assertJsonContentType(request: IncomingMessage): void {
  const raw = request.headers["content-type"];
  if (typeof raw !== "string") {
    throw unsupportedMediaType();
  }
  const [mediaType = "", ...parameters] = raw.split(";");
  if (mediaType.trim().toLowerCase() !== "application/json") {
    throw unsupportedMediaType();
  }
  for (const parameter of parameters) {
    const normalized = parameter.trim();
    if (normalized.length === 0) {
      continue;
    }
    if (!/^charset\s*=\s*"?utf-?8"?$/iu.test(normalized)) {
      throw unsupportedMediaType();
    }
  }
}

function acceptsJson(request: IncomingMessage): boolean {
  const raw = request.headers["accept"];
  if (raw === undefined) {
    return true;
  }
  // Node may join repeated Accept headers with ", ".
  const value = Array.isArray(raw) ? raw.join(",") : raw;
  if (value.trim().length === 0) {
    return true;
  }
  for (const entry of value.split(",")) {
    const type = mediaTypeOf(entry);
    if (type === "*/*" || type === "application/*" || type === "application/json") {
      return true;
    }
  }
  return false;
}

function readRequestBody(request: IncomingMessage): Promise<Buffer> {
  const contentLength = request.headers["content-length"];
  if (Array.isArray(contentLength)) {
    throw invalidRequest();
  }
  if (contentLength !== undefined) {
    if (!/^\d+$/u.test(contentLength)) {
      throw invalidRequest();
    }
    const length = Number(contentLength);
    if (!Number.isSafeInteger(length)) {
      throw invalidRequest();
    }
    if (length > MAX_MCP_MESSAGE_BYTES) {
      throw payloadTooLarge();
    }
  }

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      reject(error);
    };
    request.on("data", (chunk: Buffer | string) => {
      if (settled) {
        return;
      }
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > MAX_MCP_MESSAGE_BYTES) {
        fail(payloadTooLarge());
        return;
      }
      chunks.push(buffer);
    });
    request.on("end", () => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    request.on("error", () => {
      fail(invalidRequest());
    });
    request.on("aborted", () => {
      fail(invalidRequest());
    });
  });
}

/**
 * Reads only the mapped `error.code` from a trusted error mapper. A mapper that
 * throws or returns a malformed envelope yields null, so the caller falls back
 * to a fixed sanitized status instead of trusting arbitrary mapper output.
 */
function mappedErrorCode(
  errorMapper: McpErrorMapper,
  error: unknown,
  requestId: string,
): string | null {
  let mapped: unknown;
  try {
    mapped = errorMapper(error, requestId);
  } catch {
    return null;
  }
  if (!isJsonObject(mapped)) {
    return null;
  }
  const envelope = mapped["error"];
  if (!isJsonObject(envelope)) {
    return null;
  }
  const code = envelope["code"];
  return typeof code === "string" ? code : null;
}

async function authenticate(
  authenticator: McpHttpAuthenticator,
  request: IncomingMessage,
  errorMapper: McpErrorMapper,
  requestId: string,
): Promise<McpHttpAuthenticationResult> {
  let result: McpHttpAuthenticationResult | null;
  try {
    result = await authenticator.authenticate(request);
  } catch (error) {
    // The Server authenticator may throw HttpApiError(401, UNAUTHENTICATED),
    // which mapPmMcpError maps to code UNAUTHENTICATED. Only that exact code is
    // a 401; every other authenticator failure stays a sanitized 500 and the
    // mapped message is never echoed.
    if (mappedErrorCode(errorMapper, error, requestId) === "UNAUTHENTICATED") {
      throw unauthenticated();
    }
    throw internalError();
  }
  if (result === null || result === undefined) {
    throw unauthenticated();
  }
  if (
    typeof result !== "object" ||
    result === null ||
    typeof result.clientId !== "string" ||
    result.clientId.length === 0 ||
    typeof result.actor !== "object" ||
    result.actor === null ||
    typeof result.actor.id !== "string" ||
    result.actor.id.length === 0 ||
    typeof result.actor.tenantId !== "string" ||
    result.actor.tenantId.length === 0
  ) {
    throw internalError();
  }
  return result;
}

function responseHeaders(
  requestId: string,
  protocolVersion: string,
): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-pm-api-version": MCP_HTTP_API_VERSION,
    "x-request-id": requestId,
    "MCP-Protocol-Version": protocolVersion,
    "cache-control": "no-store",
  };
}

function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  requestId: string,
  protocolVersion: string,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  if (response.headersSent) {
    response.end();
    return;
  }
  const headers = {
    ...responseHeaders(requestId, protocolVersion),
    ...(extraHeaders ?? {}),
  };
  if (status === 413) {
    headers["connection"] = "close";
  }
  let payload: string;
  try {
    payload = JSON.stringify(body);
  } catch {
    payload = JSON.stringify(internalErrorBody(requestId));
  }
  try {
    response.writeHead(status, headers);
    response.end(payload);
  } catch {
    try {
      response.end();
    } catch {
      // The peer is already gone; nothing safe remains to send.
    }
  }
}

function sendEmpty(
  response: ServerResponse,
  status: number,
  requestId: string,
  protocolVersion: string,
): void {
  if (response.headersSent) {
    response.end();
    return;
  }
  const headers = responseHeaders(requestId, protocolVersion);
  delete headers["content-type"];
  try {
    response.writeHead(status, headers);
    response.end();
  } catch {
    // Ignore a disconnected client.
  }
}

function internalErrorBody(requestId: string): SafeHttpErrorBody {
  return {
    error: {
      code: "INTERNAL_ERROR",
      message: SAFE_INTERNAL_MESSAGE,
      requestId,
      retryable: false,
    },
  };
}

function transportErrorBody(
  error: HttpTransportError,
  requestId: string,
): SafeHttpErrorBody {
  return {
    error: {
      code: error.code,
      message: error.message,
      requestId,
      retryable: false,
    },
  };
}

function rpcStatusCode(response: McpRpcResponse): number {
  const code = response.error?.code;
  if (code === MCP_RPC_ERROR_CODES.parseError) {
    return 400;
  }
  if (code === MCP_RPC_ERROR_CODES.invalidRequest) {
    return 400;
  }
  if (code === MCP_RPC_ERROR_CODES.internalError) {
    return 500;
  }
  // method/params errors and tool results are valid JSON-RPC responses.
  return 200;
}

function parseRequestBody(buffer: Buffer): unknown {
  let text: string;
  try {
    text = decodeStrictUtf8(buffer);
  } catch {
    throw new HttpTransportError(
      400,
      "INVALID_UTF8",
      SAFE_INVALID_UTF8_MESSAGE,
    );
  }
  try {
    return parseStrictJsonText(text);
  } catch (error) {
    if (error instanceof StrictJsonError) {
      throw new HttpTransportError(
        400,
        "INVALID_JSON",
        "The request body must be valid JSON.",
      );
    }
    throw invalidRequest();
  }
}

/**
 * A present `MCP-Protocol-Version` request header must name a supported
 * revision; an absent header keeps the latest-version compatibility behavior.
 * The `initialize` body negotiation is independent and unchanged.
 */
function resolveRequestProtocolVersion(request: IncomingMessage): string {
  const requested = headerValue(request.headers, "mcp-protocol-version");
  if (requested === undefined) {
    return MCP_LATEST_PROTOCOL_VERSION;
  }
  if (!isSupportedMcpProtocolVersion(requested)) {
    throw invalidRequest();
  }
  return requested;
}

interface ServerDependencies {
  readonly handler: McpRequestHandler;
  readonly authenticator: McpHttpAuthenticator;
  readonly errorMapper: McpErrorMapper;
  readonly idGenerator: (() => string) | undefined;
}

async function handleMcpRequest(
  request: IncomingMessage,
  response: ServerResponse,
  dependencies: ServerDependencies,
): Promise<void> {
  const requestId = nextId(dependencies.idGenerator);
  const correlationId = nextId(dependencies.idGenerator);
  let responseProtocolVersion = MCP_LATEST_PROTOCOL_VERSION;

  try {
    const url = new URL(request.url ?? "/", "http://mcp-platform.invalid");
    if (url.pathname !== MCP_HTTP_PATH) {
      throw notFound();
    }
    if ((request.method ?? "GET") !== "POST") {
      throw methodNotAllowed();
    }

    responseProtocolVersion = resolveRequestProtocolVersion(request);

    // Authentication runs once per request, before the body is read. Identity
    // comes only from the authenticator result.
    const authentication = await authenticate(
      dependencies.authenticator,
      request,
      dependencies.errorMapper,
      requestId,
    );
    if (!acceptsJson(request)) {
      throw notAcceptable();
    }
    assertJsonContentType(request);

    const bodyBuffer = await readRequestBody(request);
    let message: unknown;
    try {
      message = parseRequestBody(bodyBuffer);
    } catch (error) {
      if (error instanceof HttpTransportError) {
        if (error.code === "INVALID_UTF8" || error.code === "INVALID_JSON") {
          // Parse failures are JSON-RPC -32700 errors over JSON transport.
          sendJson(
            response,
            400,
            createParseErrorResponse(
              error.code === "INVALID_UTF8"
                ? SAFE_INVALID_UTF8_MESSAGE
                : MCP_SAFE_MESSAGES.parseError,
            ),
            requestId,
            responseProtocolVersion,
          );
          return;
        }
      }
      throw error;
    }

    const context: McpRequestContext = {
      actor: authentication.actor,
      clientId: authentication.clientId,
      requestId,
      correlationId,
      ...(authentication.onBehalfOf === undefined
        ? {}
        : { onBehalfOf: authentication.onBehalfOf }),
    };
    const rpcResponse = await dependencies.handler.handle(message, context);
    if (rpcResponse === null) {
      // A notification has no JSON-RPC response body.
      sendEmpty(response, 202, requestId, responseProtocolVersion);
      return;
    }
    sendJson(
      response,
      rpcStatusCode(rpcResponse),
      rpcResponse,
      requestId,
      responseProtocolVersion,
    );
  } catch (error) {
    if (response.headersSent) {
      response.end();
      return;
    }
    if (error instanceof HttpTransportError) {
      // Drain any unread request body so a 4xx/413 can be delivered instead of
      // resetting the connection mid-upload.
      try {
        request.resume();
      } catch {
        // The request is already gone.
      }
      sendJson(
        response,
        error.status,
        transportErrorBody(error, requestId),
        requestId,
        responseProtocolVersion,
        error.status === 405 ? { allow: ALLOWED_METHODS.join(", ") } : undefined,
      );
      return;
    }
    sendJson(
      response,
      500,
      internalErrorBody(requestId),
      requestId,
      responseProtocolVersion,
    );
  }
}

/**
 * Creates (but does not `listen` on) the MCP HTTP server. Hosts and tests own
 * the bind address; MCP expects loopback binding by the caller.
 */
export function createMcpHttpServer(options: McpHttpServerOptions): Server {
  const registry =
    options.onAuthorizationDenied === undefined
      ? createPmToolRegistry(options.application, options.errorMapper)
      : createPmToolRegistry(
          options.application,
          options.errorMapper,
          options.onAuthorizationDenied,
        );
  const handler = createMcpRequestHandler({
    registry,
    errorMapper: options.errorMapper,
    ...(options.idGenerator === undefined
      ? {}
      : { idGenerator: options.idGenerator }),
  });
  const dependencies: ServerDependencies = {
    handler,
    authenticator: options.authenticator,
    errorMapper: options.errorMapper,
    idGenerator: options.idGenerator,
  };
  return createServer((request, response) => {
    void handleMcpRequest(request, response, dependencies).catch(() => {
      const requestId = nextId(dependencies.idGenerator);
      if (!response.headersSent) {
        sendJson(
          response,
          500,
          internalErrorBody(requestId),
          requestId,
          MCP_LATEST_PROTOCOL_VERSION,
        );
      } else {
        response.end();
      }
    });
  });
}