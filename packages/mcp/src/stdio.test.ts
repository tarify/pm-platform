import { PassThrough } from "node:stream";
import type { Principal } from "@pm-platform/core";
import { describe, expect, it } from "vitest";
import {
  MCP_LATEST_PROTOCOL_VERSION,
  MCP_RPC_ERROR_CODES,
} from "./protocol.js";
import type {
  McpApplication,
  McpErrorMapper,
  McpRequestContext,
  McpStdioServer,
} from "./types.js";
import { MAX_MCP_MESSAGE_BYTES } from "./json.js";
import { createMcpStdioServer } from "./stdio.js";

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

function context(): McpRequestContext {
  return {
    actor: owner(),
    clientId: "stdio-root",
    requestId: "stdio-request-1",
    correlationId: "stdio-correlation-1",
  };
}

interface RecordedCall {
  readonly method: string;
  readonly args: readonly unknown[];
}

function createApplication(): {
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

const safeMapper: McpErrorMapper = (_error, requestId) => ({
  error: {
    code: "INTERNAL_ERROR",
    message: "An internal error occurred.",
    requestId,
    retryable: false,
  },
});

class LineReader {
  readonly #lines: string[] = [];
  readonly #waiters: ((line: string | null) => void)[] = [];
  #buffer = "";

  constructor(stream: NodeJS.ReadableStream) {
    stream.on("data", (chunk: Buffer | string) => {
      this.#append(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    });
  }

  #append(text: string): void {
    this.#buffer += text;
    for (;;) {
      const index = this.#buffer.indexOf("\n");
      if (index < 0) {
        return;
      }
      const line = this.#buffer.slice(0, index);
      this.#buffer = this.#buffer.slice(index + 1);
      const waiter = this.#waiters.shift();
      if (waiter !== undefined) {
        waiter(line);
      } else {
        this.#lines.push(line);
      }
    }
  }

  read(timeoutMs = 2000): Promise<string | null> {
    const queued = this.#lines.shift();
    if (queued !== undefined) {
      return Promise.resolve(queued);
    }
    return new Promise<string | null>((resolve) => {
      const waiter = (line: string | null): void => {
        clearTimeout(timer);
        resolve(line);
      };
      const timer = setTimeout(() => {
        const index = this.#waiters.indexOf(waiter);
        if (index >= 0) {
          this.#waiters.splice(index, 1);
        }
        resolve(null);
      }, timeoutMs);
      this.#waiters.push(waiter);
    });
  }

  pending(): readonly string[] {
    return this.#lines;
  }
}

interface Harness {
  readonly server: McpStdioServer;
  readonly input: PassThrough;
  readonly output: PassThrough;
  readonly reader: LineReader;
  readonly calls: RecordedCall[];
  readonly context: McpRequestContext;
}

function harness(overrides: { readonly idGenerator?: () => string } = {}): Harness {
  const input = new PassThrough();
  const output = new PassThrough();
  const reader = new LineReader(output);
  const { application, calls } = createApplication();
  const stdioContext = context();
  const server = createMcpStdioServer({
    application,
    context: stdioContext,
    errorMapper: safeMapper,
    input,
    output,
    ...(overrides.idGenerator === undefined
      ? {}
      : { idGenerator: overrides.idGenerator }),
  });
  return {
    server,
    input,
    output,
    reader,
    calls,
    context: stdioContext,
  };
}

function send(input: PassThrough, value: unknown): void {
  input.write(`${JSON.stringify(value)}\n`);
}

async function readJson(reader: LineReader): Promise<Record<string, unknown>> {
  const line = await reader.read();
  expect(line).not.toBeNull();
  return JSON.parse(line ?? "{}") as Record<string, unknown>;
}

function errorCode(body: Record<string, unknown>): number {
  return (body["error"] as { code: number }).code;
}

function rpcErrorId(body: Record<string, unknown>): unknown {
  return body["id"];
}

describe("MCP stdio NDJSON transport", () => {
  it("starts once and answers initialize and ping in arrival order", async () => {
    const h = harness();
    h.server.start();
    h.server.start();
    send(h.input, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", clientInfo: { name: "t" } },
    });
    send(h.input, { jsonrpc: "2.0", id: 2, method: "ping" });
    const first = await readJson(h.reader);
    const second = await readJson(h.reader);
    expect(first["id"]).toBe(1);
    expect(second["id"]).toBe(2);
    const result = first["result"] as Record<string, unknown>;
    expect(result["protocolVersion"]).toBe("2025-03-26");
    expect((result["serverInfo"] as Record<string, unknown>)["name"]).toBe(
      "pm-platform",
    );
    expect(second["result"]).toEqual({});
    expect(await h.reader.read(100)).toBeNull();
    await h.server.close();
  });

  it("rechecks a workspace context for every message and stops after revocation", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const reader = new LineReader(output);
    const { application, calls } = createApplication();
    let remaining = 1;
    const server = createMcpStdioServer({
      application,
      context: () => remaining-- > 0 ? context() : null,
      errorMapper: safeMapper,
      input,
      output,
    });
    server.start();
    send(input, { jsonrpc: "2.0", id: 1, method: "ping" });
    send(input, { jsonrpc: "2.0", id: 2, method: "ping" });
    expect((await readJson(reader))["result"]).toEqual({});
    expect(errorCode(await readJson(reader))).toBe(-32001);
    expect(calls).toEqual([]);
    await server.close();
  });

  it("does not respond to notifications", async () => {
    const h = harness();
    h.server.start();
    send(h.input, { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(await h.reader.read(150)).toBeNull();
    expect(h.calls).toHaveLength(0);
    await h.server.close();
  });

  it("returns -32700 for malformed JSON and continues with the next line", async () => {
    const h = harness();
    h.server.start();
    h.input.write("this is not json\n");
    const failure = await readJson(h.reader);
    expect(failure["jsonrpc"]).toBe("2.0");
    expect(rpcErrorId(failure)).toBeNull();
    expect(errorCode(failure)).toBe(MCP_RPC_ERROR_CODES.parseError);
    send(h.input, { jsonrpc: "2.0", id: 9, method: "ping" });
    const recovered = await readJson(h.reader);
    expect(recovered["id"]).toBe(9);
    expect(recovered["result"]).toEqual({});
    await h.server.close();
  });

  it("rejects duplicate keys and unsafe prototype keys before dispatch", async () => {
    const h = harness();
    h.server.start();
    h.input.write(
      '{"jsonrpc":"2.0","id":3,"method":"ping","method":"initialize"}\n',
    );
    expect((await readJson(h.reader))["error"]).toMatchObject({
      code: MCP_RPC_ERROR_CODES.parseError,
    });
    h.input.write('{"jsonrpc":"2.0","id":4,"method":"ping","__proto__":{}}\n');
    expect((await readJson(h.reader))["error"]).toMatchObject({
      code: MCP_RPC_ERROR_CODES.parseError,
    });
    await h.server.close();
  });

  it("rejects invalid UTF-8, NUL and isolated surrogates", async () => {
    const h = harness();
    h.server.start();
    h.input.write(
      Buffer.concat([
        Buffer.from('{"jsonrpc":"2.0","id":5,"method":"ping","x":"'),
        Buffer.from([0xff]),
        Buffer.from('"}\n'),
      ]),
    );
    const invalidUtf8 = await readJson(h.reader);
    expect((invalidUtf8["error"] as { message: string }).message).toContain(
      "UTF-8",
    );
    h.input.write('{"jsonrpc":"2.0","id":6,"method":"ping","x":"a\\u0000b"}\n');
    expect((await readJson(h.reader))["error"]).toMatchObject({
      code: MCP_RPC_ERROR_CODES.parseError,
    });
    h.input.write('{"jsonrpc":"2.0","id":7,"method":"ping","x":"\\ud800"}\n');
    expect((await readJson(h.reader))["error"]).toMatchObject({
      code: MCP_RPC_ERROR_CODES.parseError,
    });
    await h.server.close();
  });

  it("enforces the 256 KiB per-line limit and recovers on the next line", async () => {
    const h = harness();
    h.server.start();
    h.input.write(Buffer.alloc(MAX_MCP_MESSAGE_BYTES + 8, 0x61));
    const tooLarge = await readJson(h.reader);
    expect((tooLarge["error"] as { message: string }).message).toContain(
      "256 KiB",
    );
    h.input.write("\n");
    send(h.input, { jsonrpc: "2.0", id: 8, method: "ping" });
    const recovered = await readJson(h.reader);
    expect(recovered["id"]).toBe(8);
    await h.server.close();
  });

  it("lists tools and never executes an id-less write tool", async () => {
    const h = harness();
    h.server.start();
    send(h.input, { jsonrpc: "2.0", id: 10, method: "tools/list", params: {} });
    const listResponse = await readJson(h.reader);
    const tools = (listResponse["result"] as { tools: unknown[] }).tools;
    expect(Array.isArray(tools)).toBe(true);
    expect(tools.length).toBeGreaterThan(0);
    const writeTool = (
      tools as {
        name: string;
        annotations?: { readOnlyHint?: boolean };
      }[]
    ).find((tool) => tool.annotations?.readOnlyHint === false);
    expect(writeTool).toBeDefined();
    send(h.input, {
      jsonrpc: "2.0",
      method: "tools/call",
      params: { name: writeTool?.name ?? "pm_create_item", arguments: {} },
    });
    expect(await h.reader.read(150)).toBeNull();
    expect(h.calls).toHaveLength(0);
    await h.server.close();
  });

  it("uses only the injected context and ignores forged identity fields", async () => {
    const h = harness();
    h.server.start();
    send(h.input, {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      actor: { id: "attacker", kind: "user", tenantId: "tenant-b" },
      actorId: "attacker",
      tenantId: "tenant-b",
      role: "owner",
      onBehalfOf: { id: "someone" },
      requestId: "forged-request",
      correlationId: "forged-correlation",
      params: { name: "pm_get_project", arguments: { projectId: "project-1" } },
    });
    const response = await readJson(h.reader);
    expect(response["id"]).toBe(11);
    const getProject = h.calls.find((call) => call.method === "getProject");
    expect(getProject).toBeDefined();
    const received = getProject?.args[0] as McpRequestContext;
    expect(received).toBe(h.context);
    expect(received.actor.id).toBe("user-owner");
    expect(received.actor.tenantId).toBe("tenant-a");
    expect(received.requestId).toBe("stdio-request-1");
    expect(received.correlationId).toBe("stdio-correlation-1");
    expect(getProject?.args[1]).toBe("project-1");
    await h.server.close();
  });

  it("returns -32600 for invalid request envelopes and keeps reading", async () => {
    const h = harness();
    h.server.start();
    h.input.write("{}\n");
    const invalid = await readJson(h.reader);
    expect(invalid["id"]).toBeNull();
    expect(errorCode(invalid)).toBe(MCP_RPC_ERROR_CODES.invalidRequest);
    h.input.write("[1]\n");
    expect(errorCode(await readJson(h.reader))).toBe(
      MCP_RPC_ERROR_CODES.invalidRequest,
    );
    send(h.input, { jsonrpc: "2.0", id: 17, method: "ping" });
    expect((await readJson(h.reader))["id"]).toBe(17);
    await h.server.close();
  });

  it("drains queued work on close, stops new lines and leaves stdout open", async () => {
    const h = harness();
    h.server.start();
    send(h.input, { jsonrpc: "2.0", id: 12, method: "ping" });
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    await h.server.close();
    const pending = await readJson(h.reader);
    expect(pending["id"]).toBe(12);
    expect(h.output.writableEnded).toBe(false);
    send(h.input, { jsonrpc: "2.0", id: 13, method: "ping" });
    expect(await h.reader.read(150)).toBeNull();
    expect(h.reader.pending()).toHaveLength(0);
  });

  it("resolves close before start and never ends the output stream", async () => {
    const h = harness();
    await h.server.close();
    expect(h.output.writableEnded).toBe(false);
    expect(h.output.destroyed).toBe(false);
  });

  it("emits only JSON objects, one per line", async () => {
    const h = harness();
    h.server.start();
    send(h.input, { jsonrpc: "2.0", id: 14, method: "initialize" });
    send(h.input, { jsonrpc: "2.0", id: 15, method: "tools/list" });
    send(h.input, { jsonrpc: "2.0", method: "notifications/initialized" });
    const first = await readJson(h.reader);
    const second = await readJson(h.reader);
    expect(first["jsonrpc"]).toBe("2.0");
    expect(second["jsonrpc"]).toBe("2.0");
    expect(await h.reader.read(150)).toBeNull();
    expect(MCP_LATEST_PROTOCOL_VERSION).toBe("2025-06-18");
    await h.server.close();
  });
});