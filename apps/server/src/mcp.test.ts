/**
 * I011 Server composition unit tests.
 *
 * These tests do not exercise the protocol loop (integration covers that).
 * They pin the two responsibilities of `apps/server/src/mcp.ts`:
 * 1. `mapPmMcpError` is the existing HTTP error mapping, not a second mapper;
 * 2. the composition ports forward the trusted `PmApplication`, authenticator,
 *    context and shared mapper by reference, without adding Storage, Principal
 *    or business logic.
 */
import { createPrincipal, DomainError } from "@pm-platform/core";
import type { Principal } from "@pm-platform/core";
import { StorageError } from "@pm-platform/storage";
import type { IncomingMessage, Server } from "node:http";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HttpApiError, mapHttpError } from "./errors.js";
import type { PmApplication, PmRequestContext } from "./application.js";
import type { HttpAuthenticator } from "./http.js";
import {
  createPmMcpHttpServer,
  createPmMcpStdioServer,
  mapPmMcpError,
} from "./mcp.js";

const mcpMocks = vi.hoisted(() => {
  const httpServer = {
    listening: false,
    close: (): Promise<void> => Promise.resolve(),
  };
  const stdioServer = {
    start: (): void => undefined,
    close: (): Promise<void> => Promise.resolve(),
  };
  return {
    httpServer,
    stdioServer,
    createMcpHttpServer: vi.fn<(options: Record<string, unknown>) => unknown>(
      () => httpServer,
    ),
    createMcpStdioServer: vi.fn<(options: Record<string, unknown>) => unknown>(
      () => stdioServer,
    ),
  };
});

vi.mock("@pm-platform/mcp", () => ({
  createMcpHttpServer: mcpMocks.createMcpHttpServer,
  createMcpStdioServer: mcpMocks.createMcpStdioServer,
}));

const CREATED = "2026-12-02T00:00:00.000Z";

function owner(): Principal {
  return createPrincipal({
    id: "user-owner",
    kind: "user",
    tenantId: "tenant-a",
    displayName: "Owner",
    authSubject: "oidc|owner",
    createdAt: CREATED,
  });
}

function passedHttpOptions(): Record<string, unknown> {
  const call = mcpMocks.createMcpHttpServer.mock.calls[0];
  if (call === undefined) {
    throw new Error("createMcpHttpServer was not called.");
  }
  return call[0];
}

function passedStdioOptions(): Record<string, unknown> {
  const call = mcpMocks.createMcpStdioServer.mock.calls[0];
  if (call === undefined) {
    throw new Error("createMcpStdioServer was not called.");
  }
  return call[0];
}

beforeEach(() => {
  mcpMocks.createMcpHttpServer.mockClear();
  mcpMocks.createMcpStdioServer.mockClear();
});

describe("mapPmMcpError reuses the existing HTTP error semantics", () => {
  const errors: readonly unknown[] = [
    new HttpApiError(400, "INVALID_REQUEST", "The request is invalid.", {
      field: "expectedRevision",
    }),
    new HttpApiError(401, "UNAUTHENTICATED", "Authentication is required."),
    new HttpApiError(413, "PAYLOAD_TOO_LARGE", "The request payload is too large."),
    new HttpApiError(415, "UNSUPPORTED_MEDIA_TYPE", "The media type is invalid."),
    new StorageError(
      "REVISION_CONFLICT",
      "Expected revision 1 but the project is at revision 2.",
      { field: "expectedRevision", expectedRevision: 1, actualRevision: 2 },
    ),
    new StorageError("IDEMPOTENCY_CONFLICT", "The idempotency key was reused.", {
      field: "Idempotency-Key",
    }),
    new StorageError("ENTITY_NOT_FOUND", "The requested resource does not exist."),
    new StorageError(
      "STORAGE_FAILURE",
      "password=hunter2 postgres://user:pass@db/pm SELECT * FROM projects",
    ),
    new DomainError("AUTHORIZATION_DENIED", "raw internal detail", "actor"),
    new DomainError(
      "INVALID_ITEM_TRANSITION",
      "The item transition is invalid.",
      "to",
    ),
    new Error(
      "SELECT * FROM principals; password=hunter2 Authorization: Bearer secret-token",
    ),
    "not an Error instance",
  ];

  it("returns exactly mapHttpError(error, requestId).body", () => {
    for (const error of errors) {
      const requestId = "server-request-id";
      const envelope = mapPmMcpError(error, requestId);
      expect(envelope).toEqual(mapHttpError(error, requestId).body);
      expect(envelope.error.requestId).toBe(requestId);
    }
  });

  it("preserves revision metadata and field for conflicts", () => {
    const envelope = mapPmMcpError(
      new StorageError("REVISION_CONFLICT", "conflict", {
        field: "expectedRevision",
        expectedRevision: 3,
        actualRevision: 7,
      }),
      "request-1",
    );
    expect(envelope.error).toEqual({
      code: "REVISION_CONFLICT",
      message: "conflict",
      requestId: "request-1",
      retryable: false,
      field: "expectedRevision",
      expectedRevision: 3,
      actualRevision: 7,
    });
  });

  it("sanitizes unknown and storage failures without leaking internals", () => {
    for (const error of [
      new Error("SELECT * FROM audit_events; token=secret"),
      new StorageError("STORAGE_FAILURE", "postgres://db SELECT pg_sleep(1)"),
    ]) {
      const envelope = mapPmMcpError(error, "request-2");
      expect(envelope.error.code).toBe(
        error instanceof StorageError ? "STORAGE_FAILURE" : "INTERNAL_ERROR",
      );
      const text = JSON.stringify(envelope);
      expect(text).not.toContain("SELECT");
      expect(text).not.toContain("postgres://");
      expect(text).not.toContain("secret");
      expect(text).not.toContain("stack");
    }
  });

  it("does not copy authorization or validation messages", () => {
    const forbidden = mapPmMcpError(
      new DomainError(
        "AUTHORIZATION_DENIED",
        "membership row detail",
        "actor",
      ),
      "request-3",
    );
    expect(forbidden.error.message).not.toContain("membership row detail");
    expect(forbidden.error.field).toBeUndefined();

    const invalid = mapPmMcpError(
      new HttpApiError(400, "INVALID_REQUEST", "The request is invalid.", {
        field: "actor",
      }),
      "request-4",
    );
    expect(invalid.error.code).toBe("INVALID_REQUEST");
    expect(invalid.error.field).toBe("actor");
  });
});

describe("Server MCP composition ports", () => {
  it("forwards the trusted application, authenticator and shared mapper to MCP HTTP", () => {
    const application = {} as unknown as PmApplication;
    const authenticator = { authenticate: () => null };
    let generated = 0;
    const idGenerator = (): string => {
      generated += 1;
      return `generated-${String(generated)}`;
    };

    const server = createPmMcpHttpServer({
      application,
      authenticator,
      idGenerator,
    });

    expect(server).toBe(mcpMocks.httpServer as unknown as Server);
    expect(mcpMocks.createMcpHttpServer).toHaveBeenCalledTimes(1);
    const options = passedHttpOptions();
    expect(options["application"]).toBe(application);
    expect(options["authenticator"]).toBe(authenticator);
    expect(options["errorMapper"]).toBe(mapPmMcpError);
    expect(options["idGenerator"]).toBe(idGenerator);
    // No Storage, Principal, clock or business fields cross this port.
    expect(Object.keys(options).sort()).toEqual([
      "application",
      "authenticator",
      "errorMapper",
      "idGenerator",
    ]);
  });

  it("omits the optional idGenerator instead of injecting one", () => {
    createPmMcpHttpServer({
      application: {} as unknown as PmApplication,
      authenticator: { authenticate: () => null },
    });
    expect(Object.keys(passedHttpOptions()).sort()).toEqual([
      "application",
      "authenticator",
      "errorMapper",
    ]);
  });

  it("forwards the shared authenticator's HttpApiError(401) without wrapping it", async () => {
    const rejection = new HttpApiError(
      401,
      "UNAUTHENTICATED",
      "Credential rejected.",
    );
    const authenticator: HttpAuthenticator = {
      authenticate: () => Promise.reject(rejection),
    };
    createPmMcpHttpServer({
      application: {} as unknown as PmApplication,
      authenticator,
    });
    const options = passedHttpOptions();
    expect(options["authenticator"]).toBe(authenticator);
    const forwarded = options["authenticator"] as HttpAuthenticator;
    // The Server port must not translate or catch an explicit credential
    // rejection; the MCP transport owns the 401/UNAUTHENTICATED mapping.
    await expect(
      forwarded.authenticate({} as IncomingMessage),
    ).rejects.toBe(rejection);
  });

  it("forwards the trusted stdio context, streams and shared mapper", () => {
    const application = {} as unknown as PmApplication;
    const context: PmRequestContext = {
      actor: owner(),
      clientId: "stdio-client",
      requestId: "stdio-request",
      correlationId: "stdio-correlation",
    };
    const input = new PassThrough();
    const output = new PassThrough();

    const server = createPmMcpStdioServer({
      application,
      context,
      input,
      output,
    });

    expect(server).toBe(mcpMocks.stdioServer);
    expect(mcpMocks.createMcpStdioServer).toHaveBeenCalledTimes(1);
    const options = passedStdioOptions();
    expect(options["application"]).toBe(application);
    expect(options["context"]).toBe(context);
    expect(options["context"]).toEqual(context);
    expect(options["errorMapper"]).toBe(mapPmMcpError);
    expect(options["input"]).toBe(input);
    expect(options["output"]).toBe(output);
    expect(Object.keys(options).sort()).toEqual([
      "application",
      "context",
      "errorMapper",
      "input",
      "output",
    ]);
  });

  it("does not accept or synthesize a Principal from message data", () => {
    const context: PmRequestContext = {
      actor: owner(),
      clientId: "stdio-client",
      requestId: "stdio-request",
      correlationId: "stdio-correlation",
    };
    createPmMcpStdioServer({
      application: {} as unknown as PmApplication,
      context,
    });
    const options = passedStdioOptions();
    expect(Object.keys(options)).not.toContain("actor");
    expect(Object.keys(options)).not.toContain("principal");
    expect(options["context"]).toBe(context);
  });
});