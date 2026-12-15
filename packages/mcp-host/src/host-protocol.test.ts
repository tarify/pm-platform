import { describe, expect, it } from "vitest";
import {
  HOST_ERROR_REASONS,
  HOST_RPC_ERROR_CODES,
  HOST_SAFE_MESSAGES,
  McpHostError,
  McpHostProtocolError,
  classifyHostMessage,
  createInitializeResult,
  hostErrorResponse,
  hostReasonMessage,
  hostRpcCode,
  readNegotiatedProtocolVersion,
  readPingParams,
  readToolCallParams,
  readToolsListResult,
} from "./host-protocol.js";
import { PM_MCP_TOOLS } from "@pm-platform/mcp";

describe("host envelope classification", () => {
  it("classifies requests, notifications and invalid envelopes", () => {
    expect(classifyHostMessage({ jsonrpc: "2.0", id: 1, method: "ping" })).toMatchObject({ kind: "request", id: 1 });
    expect(classifyHostMessage({ jsonrpc: "2.0", id: null, method: "ping" })).toMatchObject({ kind: "request", id: null });
    expect(classifyHostMessage({ jsonrpc: "2.0", method: "notifications/initialized" })).toMatchObject({
      kind: "notification",
    });
    expect(classifyHostMessage({ id: 1, method: "ping" })).toMatchObject({ kind: "invalid", id: null });
    expect(classifyHostMessage({ jsonrpc: "2.0", id: {}, method: "ping" })).toMatchObject({ kind: "invalid" });
    expect(classifyHostMessage({ jsonrpc: "2.0", id: "", method: "ping" })).toMatchObject({ kind: "invalid" });
    expect(classifyHostMessage({ jsonrpc: "2.0", id: 1.5, method: "ping" })).toMatchObject({ kind: "invalid" });
    expect(classifyHostMessage({ jsonrpc: "2.0", id: 1, method: "ping", params: [] })).toMatchObject({ kind: "invalid" });
    expect(classifyHostMessage([])).toMatchObject({ kind: "invalid" });
  });
});

describe("host method parameters", () => {
  it("resolves the negotiated protocol version and rejects unknown initialize params", () => {
    expect(readNegotiatedProtocolVersion({ protocolVersion: "2024-11-05" })).toBe("2024-11-05");
    expect(readNegotiatedProtocolVersion({ protocolVersion: "1999-01-01" })).toBe("2025-06-18");
    expect(readNegotiatedProtocolVersion(undefined)).toBe("2025-06-18");
    expect(() => readNegotiatedProtocolVersion({ unknown: true })).toThrow(McpHostProtocolError);
    expect(() => readNegotiatedProtocolVersion({ protocolVersion: 3 })).toThrow(McpHostProtocolError);
    expect(() => readNegotiatedProtocolVersion({ capabilities: [] })).toThrow(McpHostProtocolError);
  });

  it("answers tools/list with the complete catalogue and no null cursor", () => {
    const result = readToolsListResult({ cursor: "opaque" });
    expect(Object.keys(result)).toEqual(["tools"]);
    expect(result["tools"]).toBe(PM_MCP_TOOLS);
    expect((result["tools"] as readonly unknown[]).length).toBe(PM_MCP_TOOLS.length);
    expect(() => readToolsListResult({ cursor: "" })).toThrow(McpHostProtocolError);
    expect(() => readToolsListResult({ cursor: "x".repeat(1001) })).toThrow(McpHostProtocolError);
    expect(() => readToolsListResult({ limit: 1 })).toThrow(McpHostProtocolError);
  });

  it("answers ping with an empty result", () => {
    expect(readPingParams(undefined)).toEqual({});
    expect(() => readPingParams({ id: 1 })).toThrow(McpHostProtocolError);
  });

  it("extracts the routing project from tools/call arguments", () => {
    expect(readToolCallParams({ name: "pm_get_project", arguments: { projectId: "project-one" } })).toEqual({
      name: "pm_get_project",
      projectId: "project-one",
      declaresProjectId: true,
      sourceDirectory: null,
      declaresSourceDirectory: true,
    });
    expect(readToolCallParams({ name: "pm_get_project" })).toEqual({
      name: "pm_get_project",
      projectId: null,
      declaresProjectId: true,
      sourceDirectory: null,
      declaresSourceDirectory: true,
    });
    expect(readToolCallParams({ name: "pm_get_project", arguments: { sourceDirectory: "D:\\work\\repo" } })).toEqual({
      name: "pm_get_project",
      projectId: null,
      declaresProjectId: true,
      sourceDirectory: "D:\\work\\repo",
      declaresSourceDirectory: true,
    });
    expect(readToolCallParams({ name: "pm_bootstrap_project" })).toEqual({
      name: "pm_bootstrap_project",
      projectId: null,
      declaresProjectId: false,
      sourceDirectory: null,
      declaresSourceDirectory: false,
    });
    let thrown: unknown;
    try {
      readToolCallParams({ name: "pm_unknown_tool" });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({
      rpcCode: HOST_RPC_ERROR_CODES.methodNotFound,
      message: HOST_SAFE_MESSAGES.toolNotFound,
    });
    expect(() => readToolCallParams({ name: "" })).toThrow(McpHostProtocolError);
    expect(() => readToolCallParams({ name: "pm_get_project", arguments: [] })).toThrow(McpHostProtocolError);
    expect(() => readToolCallParams({ name: "pm_get_project", arguments: { projectId: "project one" } })).toThrow(
      McpHostProtocolError,
    );
    expect(() => readToolCallParams({ name: "pm_get_project", arguments: { projectId: 7 } })).toThrow(
      McpHostProtocolError,
    );
    expect(() => readToolCallParams({ name: "pm_get_project", arguments: { sourceDirectory: "" } })).toThrow(
      McpHostProtocolError,
    );
    expect(() => readToolCallParams({ name: "pm_get_project", arguments: { sourceDirectory: 7 } })).toThrow(
      McpHostProtocolError,
    );
    expect(() =>
      readToolCallParams({ name: "pm_get_project", arguments: { sourceDirectory: "D:\\work\u0000repo" } }),
    ).toThrow(McpHostProtocolError);
    expect(() =>
      readToolCallParams({ name: "pm_get_project", arguments: { sourceDirectory: "x".repeat(1025) } }),
    ).toThrow(McpHostProtocolError);
  });
});

describe("host initialize result", () => {
  it("reports the agent-credential mode with tool-argument project ids", () => {
    const result = createInitializeResult("2025-06-18", "agent-credential");
    expect(result["protocolVersion"]).toBe("2025-06-18");
    expect(result["serverInfo"]).toEqual({ name: "pm-platform", version: "0.0.0" });
    expect(result["_meta"]).toEqual({
      "pm-platform": {
        connectionMode: "agent-credential",
        projectIdSource: "tool-arguments",
        directoryResolution: true,
      },
    });
    expect(String(result["instructions"])).toContain("PM_AGENT_BEARER");
    expect(String(result["instructions"])).toContain("PM_USER_BEARER");
    expect(String(result["instructions"])).toContain("PM_AGENT_TOKEN");
    expect(String(result["instructions"])).toContain("sourceDirectory");
    expect(String(result["instructions"])).toContain(".pm/project.json");
    expect(String(result["instructions"])).toContain("never forwarded to PM");
    expect(String(result["instructions"])).toContain("wins over the directory");
    expect(String(result["instructions"])).toContain("stop and ask the user");
  });

  it("reports the user-credential mode when the declared-agent track is used", () => {
    const result = createInitializeResult("2025-06-18", "user-credential");
    expect(result["_meta"]).toEqual({
      "pm-platform": {
        connectionMode: "user-credential",
        projectIdSource: "tool-arguments",
        directoryResolution: true,
      },
    });
  });
});

describe("safe host errors", () => {
  it("uses one fixed message and RPC code per reason", () => {
    const messages = new Set<string>();
    const codes = new Set<number>();
    for (const reason of HOST_ERROR_REASONS) {
      const error = new McpHostError(reason);
      expect(error.message).toBe(hostReasonMessage(reason));
      expect(error.rpcCode).toBe(hostRpcCode(reason));
      messages.add(error.message);
      codes.add(error.rpcCode);
    }
    expect(messages.size).toBe(HOST_ERROR_REASONS.length);
    expect([...codes].sort((left, right) => left - right)).toEqual([-32001, -32000]);
  });

  it("keeps agent connection failures distinct from credential rejection", () => {
    expect(hostRpcCode("AGENT_CONNECTION_INVALID")).toBe(HOST_RPC_ERROR_CODES.connectionUnavailable);
    expect(hostRpcCode("AGENT_CREDENTIAL_REJECTED")).toBe(HOST_RPC_ERROR_CODES.connectionUnavailable);
    expect(hostReasonMessage("AGENT_CONNECTION_INVALID")).toContain("PM_SERVER_URL");
  });

  it("serializes only the reason enum in error data", () => {
    for (const reason of HOST_ERROR_REASONS) {
      const response = hostErrorResponse(1, reason) as { error: { code: number; message: string; data: unknown } };
      expect(Object.keys(response.error)).toEqual(["code", "message", "data"]);
      expect(response.error.data).toEqual({ reason });
      expect(response.error.code).toBe(hostRpcCode(reason));
    }
  });
});
