import type { Principal } from "@pm-platform/core";
import { describe, expect, it } from "vitest";
import {
  MCP_LATEST_PROTOCOL_VERSION,
  MCP_RPC_ERROR_CODES,
  MCP_SERVER_INFO,
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
  createMcpRequestHandler,
  resolveMcpProtocolVersion,
} from "./protocol.js";
import type {
  McpErrorEnvelope,
  McpErrorMapper,
  McpJsonObject,
  McpRequestContext,
  McpToolDefinition,
  McpToolRegistry,
  McpToolResult,
} from "./types.js";

function actor(): Principal {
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

function context(): McpRequestContext {
  return {
    actor: actor(),
    clientId: "mcp-client",
    requestId: "request-1",
    correlationId: "correlation-1",
  };
}

function definition(name: string, readOnlyHint: boolean): McpToolDefinition {
  return {
    name,
    title: name,
    description: `${name} description`,
    inputSchema: { type: "object", additionalProperties: true },
    annotations: {
      readOnlyHint,
      destructiveHint: false,
      idempotentHint: !readOnlyHint,
      openWorldHint: false,
    },
  };
}

class FakeRegistry implements McpToolRegistry {
  readonly definitions: readonly McpToolDefinition[] = [
    definition("pm_get_project", true),
    definition("pm_create_item", false),
  ];
  readonly calls: {
    readonly name: string;
    readonly args: McpJsonObject;
    readonly context: McpRequestContext;
  }[] = [];
  result: McpToolResult = {
    content: [{ type: "text", text: '{"ok":true}' }],
    structuredContent: { ok: true },
  };
  callError: Error | null = null;

  call(
    name: string,
    args: McpJsonObject,
    requestContext: McpRequestContext,
  ): Promise<McpToolResult> {
    this.calls.push({ name, args, context: requestContext });
    if (this.callError !== null) {
      return Promise.reject(this.callError);
    }
    return Promise.resolve(this.result);
  }
}

const safeMapper: McpErrorMapper = (_error, requestId) => ({
  error: {
    code: "MAPPED_FAILURE",
    message: "The operation failed safely.",
    requestId,
    retryable: false,
  },
});

function handlerFor(
  registry: McpToolRegistry,
  errorMapper: McpErrorMapper = safeMapper,
) {
  return createMcpRequestHandler({ registry, errorMapper });
}

function parse(result: unknown): Record<string, unknown> {
  return result as Record<string, unknown>;
}

describe("MCP protocol constants", () => {
  it("advertises the latest 2025-06-18 protocol and all supported revisions", () => {
    expect(MCP_LATEST_PROTOCOL_VERSION).toBe("2025-06-18");
    expect(SUPPORTED_MCP_PROTOCOL_VERSIONS).toEqual([
      "2024-11-05",
      "2025-03-26",
      "2025-06-18",
    ]);
    expect(resolveMcpProtocolVersion("2024-11-05")).toBe("2024-11-05");
    expect(resolveMcpProtocolVersion("2099-01-01")).toBe(
      MCP_LATEST_PROTOCOL_VERSION,
    );
    expect(resolveMcpProtocolVersion(undefined)).toBe(
      MCP_LATEST_PROTOCOL_VERSION,
    );
  });
});

describe("initialize and ping", () => {
  it("does not expose workspace scope as initialize metadata", async () => {
    const registry = new FakeRegistry();
    const handler = handlerFor(registry);
    const response = await handler.handle(
      { jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      context(),
    );
    const result = parse(parse(response)["result"]);
    expect(result["_meta"]).toBeUndefined();
    expect(result["instructions"]).toContain("Agent credentials");
    expect(registry.calls).toEqual([]);
  });

  it("echoes a supported protocol version and advertises the server", async () => {
    const registry = new FakeRegistry();
    const handler = handlerFor(registry);
    const response = await handler.handle(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: { roots: { listChanged: true } },
          clientInfo: { name: "test-client", version: "1.0.0" },
        },
      },
      context(),
    );
    expect(response).not.toBeNull();
    const body = parse(response);
    expect(body["id"]).toBe(1);
    const result = parse(body["result"]);
    expect(result["protocolVersion"]).toBe("2025-03-26");
    expect(result["serverInfo"]).toEqual({
      name: MCP_SERVER_INFO.name,
      version: MCP_SERVER_INFO.version,
    });
    expect(MCP_SERVER_INFO).toEqual({ name: "pm-platform", version: "0.0.0" });
    expect(result["capabilities"]).toEqual({
      tools: { listChanged: false },
    });
    expect(typeof result["instructions"]).toBe("string");
    expect((result["instructions"] as string).length).toBeGreaterThan(0);
    expect(registry.calls).toHaveLength(0);
  });

  it("returns the latest version when the requested one is unsupported", async () => {
    const handler = handlerFor(new FakeRegistry());
    const response = await handler.handle(
      { jsonrpc: "2.0", id: "init-1", method: "initialize", params: {} },
      context(),
    );
    const result = parse(parse(response)["result"]);
    expect(result["protocolVersion"]).toBe(MCP_LATEST_PROTOCOL_VERSION);
    expect(parse(response)["id"]).toBe("init-1");
  });

  it("rejects a non-string protocolVersion and non-object capabilities", async () => {
    const handler = handlerFor(new FakeRegistry());
    const badVersion = await handler.handle(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: 2 },
      },
      context(),
    );
    expect(parse(badVersion)["error"]).toMatchObject({
      code: MCP_RPC_ERROR_CODES.invalidParams,
    });
    const badCapabilities = await handler.handle(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "initialize",
        params: { capabilities: [] },
      },
      context(),
    );
    expect(parse(badCapabilities)["error"]).toMatchObject({
      code: MCP_RPC_ERROR_CODES.invalidParams,
    });
  });

  it("answers ping with an empty result object", async () => {
    const handler = handlerFor(new FakeRegistry());
    const response = await handler.handle(
      { jsonrpc: "2.0", id: 7, method: "ping" },
      context(),
    );
    expect(response).toEqual({ jsonrpc: "2.0", id: 7, result: {} });
  });
});

describe("notifications", () => {
  it("does not respond to notifications/initialized", async () => {
    const registry = new FakeRegistry();
    const handler = handlerFor(registry);
    const response = await handler.handle(
      { jsonrpc: "2.0", method: "notifications/initialized" },
      context(),
    );
    expect(response).toBeNull();
    expect(registry.calls).toHaveLength(0);
  });

  it("never executes a tools/call sent without an id", async () => {
    const registry = new FakeRegistry();
    const handler = handlerFor(registry);
    const response = await handler.handle(
      {
        jsonrpc: "2.0",
        method: "tools/call",
        params: {
          name: "pm_create_item",
          arguments: { title: "should not run" },
        },
      },
      context(),
    );
    expect(response).toBeNull();
    expect(registry.calls).toHaveLength(0);
  });

  it("does not respond to unknown notifications", async () => {
    const handler = handlerFor(new FakeRegistry());
    const response = await handler.handle(
      { jsonrpc: "2.0", method: "notifications/cancelled" },
      context(),
    );
    expect(response).toBeNull();
  });
});

describe("tools/list", () => {
  it("returns all registry definitions in one page without nextCursor", async () => {
    const registry = new FakeRegistry();
    const handler = handlerFor(registry);
    const response = await handler.handle(
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      context(),
    );
    const result = parse(parse(response)["result"]);
    expect(result["tools"]).toBe(registry.definitions);
    expect(result).not.toHaveProperty("nextCursor");
    expect(registry.calls).toHaveLength(0);
  });

  it("accepts an opaque cursor without paging or executing business work", async () => {
    const registry = new FakeRegistry();
    const handler = handlerFor(registry);
    const response = await handler.handle(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/list",
        params: { cursor: "opaque-unknown-cursor" },
      },
      context(),
    );
    const result = parse(parse(response)["result"]);
    expect(result["tools"]).toBe(registry.definitions);
    expect(result).not.toHaveProperty("nextCursor");
    expect(registry.calls).toHaveLength(0);
  });

  it("rejects non-string, empty and oversized cursors with -32602", async () => {
    const handler = handlerFor(new FakeRegistry());
    for (const cursor of [5, "", "x".repeat(1001), {}, null]) {
      const response = await handler.handle(
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/list",
          params: { cursor },
        },
        context(),
      );
      expect(parse(response)["error"]).toMatchObject({
        code: MCP_RPC_ERROR_CODES.invalidParams,
      });
    }
  });

  it("rejects unknown params other than cursor and _meta", async () => {
    const handler = handlerFor(new FakeRegistry());
    const response = await handler.handle(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/list",
        params: { limit: 1 },
      },
      context(),
    );
    expect(parse(response)["error"]).toMatchObject({
      code: MCP_RPC_ERROR_CODES.invalidParams,
    });
  });
});

describe("tools/call", () => {
  it("passes arguments and the injected context to the registry", async () => {
    const registry = new FakeRegistry();
    const handler = handlerFor(registry);
    const injected = context();
    const args = { projectId: "project-1" };
    const response = await handler.handle(
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "pm_get_project", arguments: args },
      },
      injected,
    );
    const result = parse(response)["result"];
    expect(result).toEqual(registry.result);
    expect(registry.calls).toHaveLength(1);
    expect(registry.calls[0]?.name).toBe("pm_get_project");
    expect(registry.calls[0]?.args).toEqual(args);
    expect(registry.calls[0]?.context).toBe(injected);
  });

  it("defaults missing arguments to an empty object", async () => {
    const registry = new FakeRegistry();
    const handler = handlerFor(registry);
    await handler.handle(
      {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "pm_get_project" },
      },
      context(),
    );
    expect(registry.calls[0]?.args).toEqual({});
  });

  it("returns tool results verbatim, including isError results", async () => {
    const registry = new FakeRegistry();
    registry.result = {
      content: [
        { type: "text", text: '{"error":{"code":"REVISION_CONFLICT"}}' },
      ],
      structuredContent: { error: { code: "REVISION_CONFLICT" } },
      isError: true,
    };
    const handler = handlerFor(registry);
    const response = await handler.handle(
      {
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: { name: "pm_create_item", arguments: {} },
      },
      context(),
    );
    expect(parse(response)["result"]).toEqual(registry.result);
    expect(parse(response)["error"]).toBeUndefined();
  });

  it("rejects missing, empty or non-string names with -32602", async () => {
    const handler = handlerFor(new FakeRegistry());
    for (const params of [{}, { name: "" }, { name: 5 }]) {
      const response = await handler.handle(
        { jsonrpc: "2.0", id: 14, method: "tools/call", params },
        context(),
      );
      expect(parse(response)["error"]).toMatchObject({
        code: MCP_RPC_ERROR_CODES.invalidParams,
      });
    }
  });

  it("rejects non-object arguments with -32602", async () => {
    const handler = handlerFor(new FakeRegistry());
    const response = await handler.handle(
      {
        jsonrpc: "2.0",
        id: 15,
        method: "tools/call",
        params: { name: "pm_get_project", arguments: [] },
      },
      context(),
    );
    expect(parse(response)["error"]).toMatchObject({
      code: MCP_RPC_ERROR_CODES.invalidParams,
    });
  });

  it("returns -32601 for an unknown tool without executing anything", async () => {
    const registry = new FakeRegistry();
    const handler = handlerFor(registry);
    const response = await handler.handle(
      {
        jsonrpc: "2.0",
        id: 16,
        method: "tools/call",
        params: { name: "pm_delete_everything", arguments: {} },
      },
      context(),
    );
    expect(parse(response)["error"]).toMatchObject({
      code: MCP_RPC_ERROR_CODES.methodNotFound,
    });
    expect(registry.calls).toHaveLength(0);
  });
});

describe("JSON-RPC envelope validation", () => {
  it("rejects batches and non-object messages with -32600 and a null id", async () => {
    const handler = handlerFor(new FakeRegistry());
    for (const message of [
      [{ jsonrpc: "2.0", id: 1, method: "ping" }],
      "not-an-object",
      null,
      42,
    ]) {
      const response = await handler.handle(message, context());
      expect(parse(response)).toMatchObject({
        jsonrpc: "2.0",
        id: null,
        error: { code: MCP_RPC_ERROR_CODES.invalidRequest },
      });
    }
  });

  it("rejects a wrong jsonrpc version and an invalid method", async () => {
    const handler = handlerFor(new FakeRegistry());
    for (const message of [
      { jsonrpc: "1.0", id: 1, method: "ping" },
      { jsonrpc: "2.0", id: 1 },
      { jsonrpc: "2.0", id: 1, method: "" },
      { jsonrpc: "2.0", id: 1, method: 2 },
    ]) {
      const response = await handler.handle(message, context());
      expect(parse(response)).toMatchObject({
        id: 1,
        error: { code: MCP_RPC_ERROR_CODES.invalidRequest },
      });
    }
  });

  it("accepts only string, integer and absent ids", async () => {
    const handler = handlerFor(new FakeRegistry());
    const okString = await handler.handle(
      { jsonrpc: "2.0", id: "abc", method: "ping" },
      context(),
    );
    expect(parse(okString)["id"]).toBe("abc");
    const okInteger = await handler.handle(
      { jsonrpc: "2.0", id: -3, method: "ping" },
      context(),
    );
    expect(parse(okInteger)["id"]).toBe(-3);
    for (const id of [1.5, true, null, {}, []]) {
      const response = await handler.handle(
        { jsonrpc: "2.0", id, method: "ping" },
        context(),
      );
      expect(parse(response)).toMatchObject({
        id: null,
        error: { code: MCP_RPC_ERROR_CODES.invalidRequest },
      });
    }
  });

  it("rejects array params with -32600", async () => {
    const handler = handlerFor(new FakeRegistry());
    const response = await handler.handle(
      { jsonrpc: "2.0", id: 4, method: "ping", params: [] },
      context(),
    );
    expect(parse(response)["error"]).toMatchObject({
      code: MCP_RPC_ERROR_CODES.invalidRequest,
    });
  });

  it("returns -32601 for unknown methods but keeps a valid id", async () => {
    const handler = handlerFor(new FakeRegistry());
    const response = await handler.handle(
      { jsonrpc: "2.0", id: "m-1", method: "resources/list" },
      context(),
    );
    expect(parse(response)).toMatchObject({
      id: "m-1",
      error: { code: MCP_RPC_ERROR_CODES.methodNotFound },
    });
  });
});

describe("safe error mapping", () => {
  it("contains unexpected registry throws as sanitized tool results", async () => {
    const registry = new FakeRegistry();
    registry.callError = new Error(
      "postgres://user:secret@db SQL SELECT token FROM sessions",
    );
    const handler = handlerFor(registry);
    const response = await handler.handle(
      {
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: { name: "pm_get_project", arguments: {} },
      },
      context(),
    );
    const body = parse(response);
    expect(body["error"]).toBeUndefined();
    const result = parse(body["result"]);
    expect(result["isError"]).toBe(true);
    const structured = parse(result["structuredContent"]);
    expect(structured["error"]).toMatchObject({
      code: "MAPPED_FAILURE",
      requestId: "request-1",
    });
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("postgres://");
    expect(serialized).not.toContain("secret");
    expect(serialized).not.toContain("SELECT");
  });

  it("falls back to a fixed INTERNAL_ERROR when the error mapper throws", async () => {
    const registry = new FakeRegistry();
    registry.callError = new Error("raw stack trace and token");
    const throwingMapper: McpErrorMapper = () => {
      throw new Error("mapper exploded");
    };
    const handler = handlerFor(registry, throwingMapper);
    const response = await handler.handle(
      {
        jsonrpc: "2.0",
        id: 22,
        method: "tools/call",
        params: { name: "pm_get_project", arguments: {} },
      },
      context(),
    );
    const body = parse(response);
    const result = parse(body["result"]);
    const structured = parse(
      result["structuredContent"],
    ) as unknown as McpErrorEnvelope;
    expect(structured.error).toEqual({
      code: "INTERNAL_ERROR",
      message: "An internal error occurred.",
      requestId: "request-1",
      retryable: false,
    });
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("raw stack trace");
    expect(serialized).not.toContain("mapper exploded");
  });

  it("rejects a malformed mapper envelope and forces the server request id", async () => {
    const registry = new FakeRegistry();
    registry.callError = new Error("failure");
    const malformed = (() =>
      ({ nope: true })) as unknown as McpErrorMapper;
    const malformedHandler = handlerFor(registry, malformed);
    const malformedResponse = await malformedHandler.handle(
      {
        jsonrpc: "2.0",
        id: 23,
        method: "tools/call",
        params: { name: "pm_get_project", arguments: {} },
      },
      context(),
    );
    const malformedStructured = parse(
      parse(parse(malformedResponse)["result"])["structuredContent"],
    ) as unknown as McpErrorEnvelope;
    expect(malformedStructured.error.code).toBe("INTERNAL_ERROR");

    const mismatched: McpErrorMapper = (error, requestId) => {
      void error;
      return {
        error: {
          code: "SOME_FAILURE",
          message: `safe (${requestId})`,
          requestId: "attacker-supplied",
          retryable: true,
        },
      };
    };
    const handler = handlerFor(registry, mismatched);
    const response = await handler.handle(
      {
        jsonrpc: "2.0",
        id: 24,
        method: "tools/call",
        params: { name: "pm_get_project", arguments: {} },
      },
      context(),
    );
    const structured = parse(
      parse(parse(response)["result"])["structuredContent"],
    ) as unknown as McpErrorEnvelope;
    expect(structured.error.requestId).toBe("request-1");
  });

  it("keeps the injected context despite forged identity fields in the message", async () => {
    const registry = new FakeRegistry();
    const handler = handlerFor(registry);
    const injected = context();
    await handler.handle(
      {
        jsonrpc: "2.0",
        id: 25,
        method: "tools/call",
        actor: { id: "attacker", kind: "user", tenantId: "tenant-b" },
        actorId: "attacker",
        tenantId: "tenant-b",
        role: "owner",
        onBehalfOf: { id: "someone" },
        params: {
          name: "pm_get_project",
          arguments: { projectId: "project-1" },
        },
      },
      injected,
    );
    expect(registry.calls[0]?.context).toBe(injected);
    expect(registry.calls[0]?.context.actor.id).toBe("user-owner");
    expect(registry.calls[0]?.context.actor.tenantId).toBe("tenant-a");
  });

  it("returns -32603 when tools/list definitions cannot be read", async () => {
    const broken: McpToolRegistry = {
      get definitions(): readonly McpToolDefinition[] {
        throw new Error("raw definitions failure");
      },
      call: () => Promise.reject(new Error("unused")),
    };
    const handler = handlerFor(broken);
    const response = await handler.handle(
      { jsonrpc: "2.0", id: 26, method: "tools/list" },
      context(),
    );
    const body = parse(response);
    expect(body["error"]).toMatchObject({
      code: MCP_RPC_ERROR_CODES.internalError,
      message: "An internal error occurred.",
    });
    expect(JSON.stringify(body)).not.toContain("raw definitions failure");
  });
});