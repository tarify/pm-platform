/**
 * MCP NDJSON stdio transport.
 *
 * One JSON-RPC object per line, newline-delimited, processed strictly in
 * arrival order. The transport only decodes, dispatches and serializes; it
 * never calls `console.log`, never closes stdout and never derives identity
 * from a message. The composition root supplies trusted context, static or
 * re-evaluated for each message.
 */
import type {
  McpRpcResponse,
  McpStdioServer,
  McpStdioServerOptions,
} from "./types.js";
import {
  MAX_MCP_MESSAGE_BYTES,
  StrictJsonError,
  decodeStrictUtf8,
  parseStrictJsonText,
} from "./json.js";
import {
  MCP_RPC_ERROR_CODES,
  MCP_SAFE_MESSAGES,
  createMcpRequestHandler,
  createParseErrorResponse,
  createRpcError,
} from "./protocol.js";
import { createPmToolRegistry } from "./tools.js";

const NEWLINE = 0x0a;

function parseErrorMessage(error: unknown): string {
  if (error instanceof StrictJsonError && error.reason === "invalid_utf8") {
    return "The message must be valid UTF-8.";
  }
  return MCP_SAFE_MESSAGES.parseError;
}

export function createMcpStdioServer(
  options: McpStdioServerOptions,
): McpStdioServer {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const contextSource = options.context;
  const registry = createPmToolRegistry(options.application, options.errorMapper);
  const handler = createMcpRequestHandler({
    registry,
    errorMapper: options.errorMapper,
    ...(options.idGenerator === undefined
      ? {}
      : { idGenerator: options.idGenerator }),
  });

  let started = false;
  let closed = false;
  let queue: Promise<void> = Promise.resolve();

  let pending: Buffer[] = [];
  let pendingLength = 0;
  let discardingOversizedLine = false;

  function writeResponse(response: McpRpcResponse): void {
    try {
      // JSON.stringify never emits raw newlines for a response object, so a
      // response is exactly one NDJSON line.
      output.write(`${JSON.stringify(response)}\n`);
    } catch {
      // A broken stdout must not crash the process or be retried through
      // console.log; there is no safe place left to report the failure.
    }
  }

  function writeLineError(message: string): void {
    writeResponse(
      createRpcError(null, MCP_RPC_ERROR_CODES.parseError, message),
    );
  }

  async function processLine(line: Buffer): Promise<void> {
    let text: string;
    try {
      text = decodeStrictUtf8(line);
    } catch (error) {
      writeLineError(parseErrorMessage(error));
      return;
    }
    if (text.trim().length === 0) {
      return;
    }
    let message: unknown;
    try {
      message = parseStrictJsonText(text);
    } catch (error) {
      writeLineError(parseErrorMessage(error));
      return;
    }
    let response: McpRpcResponse | null;
    try {
      const context = typeof contextSource === "function"
        ? await contextSource()
        : contextSource;
      if (context === null || context === undefined) {
        writeResponse(createRpcError(
          null,
          -32001,
          "The MCP stdio context is no longer authenticated.",
        ));
        return;
      }
      response = await handler.handle(message, context);
    } catch {
      // Defense in depth: the handler is designed not to throw, but a protocol
      // failure must stay a safe error rather than an unhandled rejection.
      writeResponse(
        createRpcError(
          null,
          MCP_RPC_ERROR_CODES.internalError,
          MCP_SAFE_MESSAGES.internalError,
        ),
      );
      return;
    }
    if (response !== null) {
      writeResponse(response);
    }
  }

  function enqueue(line: Buffer): void {
    queue = queue.then(() => processLine(line)).catch(() => {
      // processLine already handles its own failures; this only protects the
      // queue chain so a later line is still processed in order.
    });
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
          // Emit one deterministic parse error for this line, then discard its
          // remaining bytes until the next newline. Nothing oversized reaches
          // the strict JSON parser.
          discardingOversizedLine = true;
          pending = [];
          pendingLength = 0;
          writeResponse(
            createParseErrorResponse(MCP_SAFE_MESSAGES.tooLarge),
          );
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
    // The input side is broken. Mark the transport closed; never write the raw
    // stream error and never touch stdout lifecycle.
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
      // Wait for every line accepted before close() to finish, preserving
      // arrival order. The output stream is intentionally left open.
      await queue;
    },
  };
}