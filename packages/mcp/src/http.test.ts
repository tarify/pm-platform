import type { Principal } from "@pm-platform/core";
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_MCP_MESSAGE_BYTES } from "./json.js";
import { MCP_LATEST_PROTOCOL_VERSION, MCP_RPC_ERROR_CODES } from "./protocol.js";
import { createMcpHttpServer } from "./http.js";
import type {
  McpApplication,
  McpErrorMapper,
  McpHttpAuthenticationResult,
  McpHttpAuthenticator,
  McpRequestContext,
} from "./types.js";

function owner(): Principal {
  return {
    id: "user-owner",
    kind: "user",
    tenantId: "tenant-a",
    displayName: "Owner",
    authSubject: "oidc|owner",
    createdAt: "2026-12-02T00:00:00.000Z",
    updatedAt: "2026-12-02T00:00:00.000Z",
  };
}

interface RecordedCall {
  readonly method: string;
  readonly args: readonly unknown[];
}

const safeMapper: McpErrorMapper = (_error, requestId) => ({
  error: {
    code: "INTERNAL_ERROR",
    message: "An internal error occurred.",
    requestId,
    retryable: false,
  },
});

function createApplication(options: {
  readonly failGetProject?: boolean;
} = {}): {
  readonly application: McpApplication;
  readonly calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const application = new Proxy(
    {},
    {
      get(_target, property) {
        if (typeof property !== "string") {
          return undefined;
        }
        return (...args: unknown[]): Promise<unknown> => {
          calls.push({ method: property, args });
          if (property === "getProject") {
            if (options.failGetProject === true) {
              return Promise.reject(
                new Error("postgres://user:secret@db SELECT token FROM sessions"),
              );
            }
            return Promise.resolve({
              project: {
                id: "project-1",
                tenantId: "tenant-a",
                name: "Project One",
                objective: null,
                createdAt: "2026-12-02T00:00:00.000Z",
                updatedAt: "2026-12-02T00:00:00.000Z",
              },
              revision: 1,
            });
          }
          return Promise.resolve({});
        };
      },
    },
  ) as unknown as McpApplication;
  return { application, calls };
}

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        }),
    ),
  );
});

interface ApiResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  readonly body: unknown;
}

interface HttpHarness {
  readonly baseUrl: string;
  readonly calls: RecordedCall[];
  readonly authCalls: () => number;
}

async function startHarness(options: {
  readonly failGetProject?: boolean;
  readonly idGenerator?: () => string;
  readonly errorMapper?: McpErrorMapper;
} = {}): Promise<HttpHarness> {
  let authCalls = 0;
  const authenticator: McpHttpAuthenticator = {
    authenticate(request) {
      authCalls += 1;
      const header = request.headers.authorization;
      if (header === "Bearer owner-token") {
        return { actor: owner(), clientId: "http-client" };
      }
      if (header === "Bearer boom-token") {
        throw new Error("authenticator exploded with a secret token");
      }
      if (header === "Bearer malformed-token") {
        // Fail-closed: a structurally invalid authenticator result is never
        // treated as an authenticated request.
        return {} as McpHttpAuthenticationResult;
      }
      return null;
    },
  };
  const { application, calls } = createApplication(options);
  const server = createMcpHttpServer({
    application,
    authenticator,
    errorMapper: options.errorMapper ?? safeMapper,
    ...(options.idGenerator === undefined
      ? {}
      : { idGenerator: options.idGenerator }),
  });
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("The test server did not bind a TCP port.");
  }
  return {
    baseUrl: `http://127.0.0.1:${String(address.port)}`,
    calls,
    authCalls: () => authCalls,
  };
}

async function request(
  baseUrl: string,
  path: string,
  options: {
    readonly method?: string;
    readonly token?: string | null;
    readonly body?: string | Uint8Array;
    readonly contentType?: string | null;
    readonly accept?: string | null;
    readonly headers?: Readonly<Record<string, string>>;
  } = {},
): Promise<ApiResponse> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token !== null) {
    headers["authorization"] = `Bearer ${options.token ?? "owner-token"}`;
  }
  if (options.accept !== null) {
    headers["accept"] = options.accept ?? "application/json";
  }
  if (options.body !== undefined) {
    const contentType =
      options.contentType === null
        ? undefined
        : (options.contentType ?? "application/json");
    if (contentType !== undefined) {
      headers["content-type"] = contentType;
    }
  }
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? (options.body === undefined ? "GET" : "POST"),
    headers,
    ...(options.body === undefined ? {} : { body: options.body }),
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: response.status, headers: response.headers, text, body };
}

function objectBody(response: ApiResponse): Record<string, unknown> {
  return response.body as Record<string, unknown>;
}

function rpcError(response: ApiResponse): Record<string, unknown> {
  return objectBody(response)["error"] as Record<string, unknown>;
}

function jsonRpcResult(response: ApiResponse): Record<string, unknown> {
  return objectBody(response)["result"] as Record<string, unknown>;
}

describe("MCP HTTP transport", () => {
  it("serves initialize with required headers and no CORS wildcard", async () => {
    const h = await startHarness();
    const response = await request(h.baseUrl, "/mcp", {
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", clientInfo: { name: "t" } },
      }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-pm-api-version")).toBe("1");
    expect(response.headers.get("x-request-id")).toBeTruthy();
    expect(response.headers.get("mcp-protocol-version")).toBe(
      MCP_LATEST_PROTOCOL_VERSION,
    );
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    const result = jsonRpcResult(response);
    expect(result["protocolVersion"]).toBe("2025-06-18");
    expect(result["serverInfo"]).toEqual({
      name: "pm-platform",
      version: "0.0.0",
    });
    expect(result["capabilities"]).toEqual({ tools: { listChanged: false } });
    expect(h.calls).toHaveLength(0);
  });

  it("serves tools/list without pagination", async () => {
    const h = await startHarness();
    const response = await request(h.baseUrl, "/mcp", {
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    expect(response.status).toBe(200);
    const result = jsonRpcResult(response);
    const tools = result["tools"] as unknown[];
    expect(Array.isArray(tools)).toBe(true);
    expect(tools.length).toBeGreaterThan(0);
    expect(result).not.toHaveProperty("nextCursor");
    expect(h.calls).toHaveLength(0);
  });

  it("accepts an optional tools/list cursor without paging or business work", async () => {
    const h = await startHarness();
    const response = await request(h.baseUrl, "/mcp", {
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 21,
        method: "tools/list",
        params: { cursor: "opaque-unknown-cursor" },
      }),
    });
    expect(response.status).toBe(200);
    const result = jsonRpcResult(response);
    expect((result["tools"] as unknown[]).length).toBeGreaterThan(0);
    expect(result).not.toHaveProperty("nextCursor");
    expect(h.calls).toHaveLength(0);
  });

  it("authenticates each request and passes only the authenticator identity", async () => {
    const h = await startHarness();
    const response = await request(h.baseUrl, "/mcp", {
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        actor: { id: "attacker", kind: "user", tenantId: "tenant-b" },
        actorId: "attacker",
        tenantId: "tenant-b",
        role: "owner",
        onBehalfOf: { id: "someone" },
        requestId: "forged-request",
        correlationId: "forged-correlation",
        params: {
          name: "pm_get_project",
          arguments: { projectId: "project-1" },
        },
      }),
    });
    expect(response.status).toBe(200);
    const getProject = h.calls.find((call) => call.method === "getProject");
    expect(getProject).toBeDefined();
    const context = getProject?.args[0] as McpRequestContext;
    expect(context.actor.id).toBe("user-owner");
    expect(context.actor.tenantId).toBe("tenant-a");
    expect(context.actor.authSubject).toBe("oidc|owner");
    expect(context.requestId).toBe(response.headers.get("x-request-id"));
    expect(context.requestId).not.toBe("forged-request");
    expect(context.correlationId).not.toBe("forged-correlation");
    expect(getProject?.args[1]).toBe("project-1");
    expect(h.authCalls()).toBe(1);

    const second = await request(h.baseUrl, "/mcp", {
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping" }),
    });
    expect(second.status).toBe(200);
    expect(h.authCalls()).toBe(2);
  });

  it("answers notifications with 202 and no JSON-RPC body", async () => {
    const h = await startHarness();
    const response = await request(h.baseUrl, "/mcp", {
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    });
    expect(response.status).toBe(202);
    expect(response.text).toBe("");
    expect(h.calls).toHaveLength(0);
  });

  it("never executes an id-less write tool call over HTTP", async () => {
    const h = await startHarness();
    const response = await request(h.baseUrl, "/mcp", {
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "tools/call",
        params: {
          name: "pm_bootstrap_project",
          arguments: { name: "Should not exist", idempotencyKey: "key-1" },
        },
      }),
    });
    expect(response.status).toBe(202);
    expect(response.text).toBe("");
    expect(h.calls).toHaveLength(0);
  });

  it("returns 401 UNAUTHENTICATED for a null authenticator result", async () => {
    const h = await startHarness();
    const response = await request(h.baseUrl, "/mcp", {
      token: null,
      body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "ping" }),
    });
    expect(response.status).toBe(401);
    expect(rpcError(response)["code"]).toBe("UNAUTHENTICATED");
    expect(response.headers.get("x-request-id")).toBeTruthy();
    expect(response.headers.get("x-pm-api-version")).toBe("1");
    expect(h.calls).toHaveLength(0);
  });

  it("sanitizes authenticator failures as 500 INTERNAL_ERROR", async () => {
    const h = await startHarness();
    const response = await request(h.baseUrl, "/mcp", {
      token: "boom-token",
      body: JSON.stringify({ jsonrpc: "2.0", id: 6, method: "ping" }),
    });
    expect(response.status).toBe(500);
    expect(rpcError(response)["code"]).toBe("INTERNAL_ERROR");
    expect(rpcError(response)["message"]).toBe("An internal error occurred.");
    expect(response.text).not.toContain("secret");
    expect(response.text).not.toContain("exploded");
    expect(h.calls).toHaveLength(0);
  });

  it("maps an authenticator HttpApiError(401) envelope to 401 without leaking", async () => {
    const unauthenticatedMapper: McpErrorMapper = (error, requestId) => {
      void error;
      return {
        error: {
          code: "UNAUTHENTICATED",
          message: "secret SQL / raw token",
          requestId,
          retryable: false,
        },
      };
    };
    const h = await startHarness({ errorMapper: unauthenticatedMapper });
    const response = await request(h.baseUrl, "/mcp", {
      token: "boom-token",
      body: JSON.stringify({ jsonrpc: "2.0", id: 18, method: "ping" }),
    });
    expect(response.status).toBe(401);
    expect(rpcError(response)["code"]).toBe("UNAUTHENTICATED");
    expect(rpcError(response)["message"]).toBe("Authentication is required.");
    expect(response.headers.get("x-request-id")).toBeTruthy();
    expect(response.headers.get("x-pm-api-version")).toBe("1");
    expect(response.text).not.toContain("secret");
    expect(response.text).not.toContain("raw token");
    expect(response.text).not.toContain("exploded");
    expect(h.calls).toHaveLength(0);
  });

  it("keeps non-UNAUTHENTICATED authenticator failures as a fixed 500", async () => {
    const storageMapper: McpErrorMapper = (error, requestId) => {
      void error;
      return {
        error: {
          code: "STORAGE_FAILURE",
          message: "The storage operation failed.",
          requestId,
          retryable: true,
        },
      };
    };
    const h = await startHarness({ errorMapper: storageMapper });
    const response = await request(h.baseUrl, "/mcp", {
      token: "boom-token",
      body: JSON.stringify({ jsonrpc: "2.0", id: 19, method: "ping" }),
    });
    expect(response.status).toBe(500);
    expect(rpcError(response)["code"]).toBe("INTERNAL_ERROR");
    expect(rpcError(response)["message"]).toBe("An internal error occurred.");
    expect(rpcError(response)["retryable"]).toBe(false);
    expect(response.text).not.toContain("STORAGE_FAILURE");
    expect(h.calls).toHaveLength(0);
  });

  it("stays fail-closed at 500 when the error mapper itself throws", async () => {
    const throwingMapper: McpErrorMapper = () => {
      throw new Error("mapper exploded with another secret token");
    };
    const h = await startHarness({ errorMapper: throwingMapper });
    const response = await request(h.baseUrl, "/mcp", {
      token: "boom-token",
      body: JSON.stringify({ jsonrpc: "2.0", id: 20, method: "ping" }),
    });
    expect(response.status).toBe(500);
    expect(rpcError(response)["code"]).toBe("INTERNAL_ERROR");
    expect(response.text).not.toContain("mapper exploded");
    expect(response.text).not.toContain("secret");
    expect(h.calls).toHaveLength(0);
  });

  it("fails closed at 500 for a malformed authenticator result", async () => {
    const h = await startHarness();
    const response = await request(h.baseUrl, "/mcp", {
      token: "malformed-token",
      body: JSON.stringify({ jsonrpc: "2.0", id: 21, method: "ping" }),
    });
    expect(response.status).toBe(500);
    expect(rpcError(response)["code"]).toBe("INTERNAL_ERROR");
    expect(rpcError(response)["message"]).toBe("An internal error occurred.");
    expect(h.calls).toHaveLength(0);
  });

  it("returns 404 for other paths and 405 with Allow for other methods", async () => {
    const h = await startHarness();
    const notFound = await request(h.baseUrl, "/v1/mcp", {
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" }),
    });
    expect(notFound.status).toBe(404);
    expect(rpcError(notFound)["code"]).toBe("NOT_FOUND");
    expect(h.calls).toHaveLength(0);

    const methodNotAllowed = await request(h.baseUrl, "/mcp", { method: "GET" });
    expect(methodNotAllowed.status).toBe(405);
    expect(methodNotAllowed.headers.get("allow")).toBe("POST");
    expect(rpcError(methodNotAllowed)["code"]).toBe("METHOD_NOT_ALLOWED");
    expect(h.calls).toHaveLength(0);
  });

  it("requires application/json Content-Type and a JSON Accept", async () => {
    const h = await startHarness();
    const unsupported = await request(h.baseUrl, "/mcp", {
      body: JSON.stringify({ jsonrpc: "2.0", id: 8, method: "ping" }),
      contentType: "text/plain",
    });
    expect(unsupported.status).toBe(415);
    expect(rpcError(unsupported)["code"]).toBe("UNSUPPORTED_MEDIA_TYPE");

    const notAcceptable = await request(h.baseUrl, "/mcp", {
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }),
      accept: "text/event-stream",
    });
    expect(notAcceptable.status).toBe(406);
    expect(rpcError(notAcceptable)["code"]).toBe("NOT_ACCEPTABLE");

    const wildcard = await request(h.baseUrl, "/mcp", {
      body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "ping" }),
      accept: "*/*",
    });
    expect(wildcard.status).toBe(200);
    expect(h.calls).toHaveLength(0);
  });

  it("rejects bodies above 256 KiB with 413", async () => {
    const h = await startHarness();
    const oversized = " ".repeat(MAX_MCP_MESSAGE_BYTES + 1);
    const response = await request(h.baseUrl, "/mcp", {
      body: oversized,
    });
    expect(response.status).toBe(413);
    expect(rpcError(response)["code"]).toBe("PAYLOAD_TOO_LARGE");
    expect(h.calls).toHaveLength(0);
  });

  it("rejects invalid JSON, duplicate keys and batch requests", async () => {
    const h = await startHarness();
    const invalidJson = await request(h.baseUrl, "/mcp", { body: "{" });
    expect(invalidJson.status).toBe(400);
    expect(rpcError(invalidJson)["code"]).toBe(MCP_RPC_ERROR_CODES.parseError);
    expect(objectBody(invalidJson)["id"]).toBeNull();

    const duplicateKey = await request(h.baseUrl, "/mcp", {
      body: '{"jsonrpc":"2.0","id":11,"method":"ping","method":"initialize"}',
    });
    expect(duplicateKey.status).toBe(400);
    expect(rpcError(duplicateKey)["code"]).toBe(
      MCP_RPC_ERROR_CODES.parseError,
    );

    const batch = await request(h.baseUrl, "/mcp", {
      body: JSON.stringify([{ jsonrpc: "2.0", id: 12, method: "ping" }]),
    });
    expect(batch.status).toBe(400);
    expect(rpcError(batch)["code"]).toBe(
      MCP_RPC_ERROR_CODES.invalidRequest,
    );
    expect(objectBody(batch)["id"]).toBeNull();
    expect(h.calls).toHaveLength(0);
  });

  it("rejects invalid UTF-8 bodies without echoing replacement content", async () => {
    const h = await startHarness();
    const response = await request(h.baseUrl, "/mcp", {
      body: Uint8Array.from([0x7b, 0xff, 0x7d]),
    });
    expect(response.status).toBe(400);
    expect((rpcError(response)["message"] as string)).toContain("UTF-8");
    expect(rpcError(response)["code"]).toBe(MCP_RPC_ERROR_CODES.parseError);
    expect(h.calls).toHaveLength(0);
  });

  it("sanitizes application failures and strips SQL and credentials", async () => {
    const h = await startHarness({ failGetProject: true });
    const response = await request(h.baseUrl, "/mcp", {
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: {
          name: "pm_get_project",
          arguments: { projectId: "project-1" },
        },
      }),
    });
    expect([200, 500]).toContain(response.status);
    expect(response.text).not.toContain("postgres://");
    expect(response.text).not.toContain("secret");
    expect(response.text).not.toContain("SELECT");
    expect(response.text).not.toContain("stack");
  });

  it("returns -32601 for unknown methods and tools as HTTP 200", async () => {
    const h = await startHarness();
    const unknownMethod = await request(h.baseUrl, "/mcp", {
      body: JSON.stringify({ jsonrpc: "2.0", id: 14, method: "resources/list" }),
    });
    expect(unknownMethod.status).toBe(200);
    expect(rpcError(unknownMethod)["code"]).toBe(
      MCP_RPC_ERROR_CODES.methodNotFound,
    );

    const unknownTool = await request(h.baseUrl, "/mcp", {
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 15,
        method: "tools/call",
        params: { name: "pm_delete_everything", arguments: {} },
      }),
    });
    expect(unknownTool.status).toBe(200);
    expect(rpcError(unknownTool)["code"]).toBe(
      MCP_RPC_ERROR_CODES.methodNotFound,
    );
    expect(h.calls).toHaveLength(0);
  });

  it("uses the injected id generator for request ids and echoes the protocol header", async () => {
    let counter = 0;
    const h = await startHarness({
      idGenerator: () => {
        counter += 1;
        return `req-${String(counter)}`;
      },
    });
    const response = await request(h.baseUrl, "/mcp", {
      headers: { "mcp-protocol-version": "2025-03-26" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 16,
        method: "initialize",
        params: { protocolVersion: "2099-01-01" },
      }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")).toBe("req-1");
    expect(response.headers.get("mcp-protocol-version")).toBe("2025-03-26");
    expect(jsonRpcResult(response)["protocolVersion"]).toBe(
      MCP_LATEST_PROTOCOL_VERSION,
    );
  });

  it("rejects a present but unsupported MCP-Protocol-Version header with 400", async () => {
    const h = await startHarness();
    const response = await request(h.baseUrl, "/mcp", {
      headers: { "mcp-protocol-version": "2099-01-01" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 17,
        method: "initialize",
        params: { protocolVersion: "2025-06-18" },
      }),
    });
    expect(response.status).toBe(400);
    expect(rpcError(response)["code"]).toBe("INVALID_REQUEST");
    expect(rpcError(response)["message"]).toBe("The request is invalid.");
    expect(response.headers.get("x-request-id")).toBeTruthy();
    expect(response.headers.get("x-pm-api-version")).toBe("1");
    expect(response.headers.get("mcp-protocol-version")).toBe(
      MCP_LATEST_PROTOCOL_VERSION,
    );
    expect(h.authCalls()).toBe(0);
    expect(h.calls).toHaveLength(0);
  });

  it("keeps missing MCP-Protocol-Version compatible with the latest version", async () => {
    const h = await startHarness();
    const response = await request(h.baseUrl, "/mcp", {
      body: JSON.stringify({ jsonrpc: "2.0", id: 22, method: "ping" }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("mcp-protocol-version")).toBe(
      MCP_LATEST_PROTOCOL_VERSION,
    );
  });
});