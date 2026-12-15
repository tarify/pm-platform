/**
 * I011 MCP composition root for the PM Server.
 *
 * This module is deliberately thin. `packages/mcp` owns the JSON-RPC protocol,
 * the 20 tool definitions and the transport loops; this file only injects the
 * trusted in-process `PmApplication`, the Server-side authenticator and the
 * shared error mapper. It never copies domain rules, never creates a
 * production authenticator, and never accepts Storage or a Principal from an
 * MCP tool message.
 *
 * HTTP identity comes from the injected `HttpAuthenticator` exactly as in
 * `http.ts`; stdio identity is the trusted context supplied by the process
 * composition root at start-up. Both transports therefore reach the same
 * `PmApplication` command pipeline and the same `mapHttpError` semantics.
 */
import type { Server } from "node:http";
import {
  createMcpHttpServer,
  createMcpStdioServer,
} from "@pm-platform/mcp";
import type {
  McpApplication,
  McpErrorEnvelope,
  McpRequestContext,
  McpStdioServer,
} from "@pm-platform/mcp";
import type { PmApplication } from "./application.js";
import { mapHttpError } from "./errors.js";
import type { HttpAuthenticator } from "./http.js";
import type { AgentCredentialStorage } from "@pm-platform/storage";

/**
 * Maps any thrown value to the MCP error envelope by delegating to the existing
 * HTTP error mapper (MCP). DomainError, StorageError, REVISION_CONFLICT,
 * IDEMPOTENCY_CONFLICT and unknown internal failures must keep identical code,
 * field, revision metadata and sanitized messages across HTTP, MCP HTTP and
 * stdio.
 */
export function mapPmMcpError(
  error: unknown,
  requestId: string,
): McpErrorEnvelope {
  return mapHttpError(error, requestId).body;
}

export interface PmMcpHttpServerOptions {
  /** Trusted in-process application port; never derived from a request body. */
  readonly application: PmApplication;
  /** Same authenticator port used by the I010 HTTP API. */
  readonly authenticator: HttpAuthenticator;
  /** Optional server-generated ID source, primarily for deterministic tests. */
  readonly idGenerator?: () => string;
  /** Records agent-credential denials at the tenant audit level. */
  readonly agentCredentials?: AgentCredentialStorage;
}

export interface PmMcpStdioServerOptions {
  /** Trusted in-process application port; never derived from a stdio message. */
  readonly application: PmApplication;
  /**
   * Trusted Principal context. A provider is re-evaluated for every stdio
   * message; no MCP message may create or replace identity.
   */
  readonly context: McpRequestContext | (() => McpRequestContext | null | Promise<McpRequestContext | null>);
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
  /** Optional server-generated ID source, primarily for deterministic tests. */
  readonly idGenerator?: () => string;
}

/**
 * Creates (but never listens on) the MCP HTTP transport. The caller decides the
 * bind address and lifecycle; the MCP adapter performs per-request
 * authentication and server-generated request/correlation IDs.
 */
export function createPmMcpHttpServer(
  options: PmMcpHttpServerOptions,
): Server {
  const application: McpApplication = options.application;
  const agentCredentials = options.agentCredentials;
  return createMcpHttpServer({
    application,
    authenticator: options.authenticator,
    errorMapper: mapPmMcpError,
    ...(options.idGenerator === undefined
      ? {}
      : { idGenerator: options.idGenerator }),
    ...(agentCredentials === undefined
      ? {}
      : {
          onAuthorizationDenied: (
            context: McpRequestContext,
            toolName: string,
            projectId: string | null,
          ): Promise<void> | undefined => {
            if (context.actor.kind !== "agent") {
              return undefined;
            }
            return agentCredentials
              .recordAuthorizationDenied({
                tenantId: context.actor.tenantId,
                actor: context.actor,
                onBehalfOf: context.onBehalfOf ?? null,
                projectId,
                requestedAction: toolName,
                now: new Date(),
              })
              .catch(() => undefined);
          },
        }),
  });
}

/**
 * Creates the NDJSON stdio transport bound to one trusted local context. This
 * is a process entry point, not a remote authentication scheme (MCP).
 */
export function createPmMcpStdioServer(
  options: PmMcpStdioServerOptions,
): McpStdioServer {
  const application: McpApplication = options.application;
  return createMcpStdioServer({
    application,
    context: options.context,
    errorMapper: mapPmMcpError,
    ...(options.idGenerator === undefined
      ? {}
      : { idGenerator: options.idGenerator }),
    ...(options.input === undefined ? {} : { input: options.input }),
    ...(options.output === undefined ? {} : { output: options.output }),
  });
}