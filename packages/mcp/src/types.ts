import type {
  AcceptanceCriterion,
  BriefExpectation,
  Principal,
  PrincipalReference,
  ReleaseBriefExclusion,
} from "@pm-platform/core";
import type { IncomingMessage } from "node:http";

export type McpEntityType = "brief" | "item" | "milestone" | "release" | "decision";
export type McpJsonObject = Record<string, unknown>;

/** entity-version read-set entry: the entity version the caller observed. */
export interface McpEntityVersionRef {
  readonly entityType: McpEntityType;
  readonly entityId: string;
  readonly version: number;
}

export interface McpRequestContext {
  readonly actor: Principal;
  readonly clientId: string;
  readonly requestId: string;
  readonly correlationId: string;
  /**
   * Server-derived delegation for agent credentials; absent or null for
   * non-delegated callers. Never accepted from an MCP message.
   */
  readonly onBehalfOf?: PrincipalReference | null;
}

export interface McpWriteContext extends McpRequestContext {
  readonly idempotencyKey: string;
}

export interface McpBootstrapProjectCommand {
  readonly name: string;
  readonly objective?: string | null;
}
export interface McpUpdateProjectCommand {
  readonly expectedRevision: number;
  readonly name?: string;
  readonly objective?: string | null;
}
export interface McpCaptureBriefCommand {
  readonly expectedRevision: number;
  readonly expectedVersions?: readonly McpEntityVersionRef[] | undefined;
  readonly id: string;
  readonly title: string;
  readonly statement: string;
  readonly summary?: string | null;
  readonly expectations?: readonly BriefExpectation[];
}
export interface McpUpdateBriefCommand {
  readonly expectedRevision: number;
  readonly expectedVersions?: readonly McpEntityVersionRef[] | undefined;
  readonly title?: string;
  readonly summary?: string | null;
  readonly expectations?: readonly BriefExpectation[];
}
export interface McpLinkBriefCommand {
  readonly expectedRevision: number;
  readonly expectedVersions?: readonly McpEntityVersionRef[] | undefined;
  readonly decisionIds?: readonly string[];
  readonly removeDecisionIds?: readonly string[];
  readonly milestoneId?: string | null;
}

export interface McpAppendBriefEntryCommand {
  readonly expectedRevision: number;
  readonly expectedVersions?: readonly McpEntityVersionRef[] | undefined;
  readonly entryKind: string;
  readonly body: string;
}

export interface McpListQuery {
  readonly limit?: number;
  readonly cursor?: string;
}
export interface McpTransitionBriefCommand {
  readonly expectedRevision: number;
  readonly expectedVersions?: readonly McpEntityVersionRef[] | undefined;
  readonly to: string;
}
export interface McpCreateItemCommand {
  readonly expectedRevision: number;
  readonly expectedVersions?: readonly McpEntityVersionRef[] | undefined;
  readonly id: string;
  readonly title: string;
  readonly originBriefId?: string | null;
  readonly kind?: string;
  readonly priority?: string;
  readonly objective?: string | null;
  readonly parentId?: string | null;
  readonly dependencies?: readonly string[];
  readonly branch?: string | null;
  readonly acceptance?: readonly AcceptanceCriterion[];
}
export interface McpUpdateItemCommand {
  readonly expectedRevision: number;
  readonly expectedVersions?: readonly McpEntityVersionRef[] | undefined;
  readonly title?: string;
  readonly objective?: string | null;
  readonly kind?: string;
  readonly priority?: string;
  readonly parentId?: string | null;
  readonly dependencies?: readonly string[];
  readonly originBriefId?: string | null;
  readonly branch?: string | null;
  readonly acceptance?: readonly AcceptanceCriterion[];
}
export interface McpItemCompletionInput {
  readonly resolution: string;
  readonly evidenceRefs: readonly string[];
  readonly duplicateOf?: string | null;
}
export interface McpTransitionItemCommand {
  readonly expectedRevision: number;
  readonly expectedVersions?: readonly McpEntityVersionRef[] | undefined;
  readonly to: string;
  readonly completion?: McpItemCompletionInput | null;
}
export interface McpBlockItemCommand {
  readonly expectedRevision: number;
  readonly expectedVersions?: readonly McpEntityVersionRef[] | undefined;
  readonly blocked: boolean;
  readonly reason?: string | null;
}
export interface McpCreateMilestoneCommand {
  readonly expectedRevision: number;
  readonly expectedVersions?: readonly McpEntityVersionRef[] | undefined;
  readonly id: string;
  readonly name: string;
  readonly objective?: string | null;
  readonly targetDate?: string | null;
}
export interface McpUpdateMilestoneCommand {
  readonly expectedRevision: number;
  readonly expectedVersions?: readonly McpEntityVersionRef[] | undefined;
  readonly name?: string;
  readonly objective?: string | null;
  readonly targetDate?: string | null;
}
export interface McpRevisionCommand {
  readonly expectedRevision: number;
  readonly expectedVersions?: readonly McpEntityVersionRef[] | undefined;
}
export interface McpPrepareReleaseCommand {
  readonly expectedRevision: number;
  readonly expectedVersions?: readonly McpEntityVersionRef[] | undefined;
  readonly id: string;
  readonly milestoneId: string;
  readonly version: string;
  readonly tag?: string;
  readonly notes?: string | null;
  readonly includedBriefIds: readonly string[];
  readonly excludedBriefs: readonly ReleaseBriefExclusion[];
}
export interface McpRecordDecisionCommand {
  readonly expectedRevision: number;
  readonly expectedVersions?: readonly McpEntityVersionRef[] | undefined;
  readonly id: string;
  readonly title: string;
  readonly rationale: string;
  readonly decidedAt: string;
  readonly status?: string;
}
export interface McpEntityListQuery {
  readonly entityType: McpEntityType;
  readonly limit?: number;
  readonly cursor?: string;
  readonly status?: string;
  readonly milestoneId?: string;
  readonly originBriefId?: string;
  readonly view?: "full" | "summary";
}
export interface McpAuditEventListQuery {
  readonly limit?: number;
  readonly cursor?: string;
}

/** Structural subset of the trusted in-process PmApplication. */
export interface McpApplication {
  bootstrapProject(context: McpWriteContext, command: McpBootstrapProjectCommand): Promise<unknown>;
  updateProject(context: McpWriteContext, projectId: string, command: McpUpdateProjectCommand): Promise<unknown>;
  getProject(context: McpRequestContext, projectId: string): Promise<unknown>;
  getEntity(context: McpRequestContext, projectId: string, entityType: McpEntityType, entityId: string): Promise<unknown>;
  listEntities(context: McpRequestContext, projectId: string, query: McpEntityListQuery): Promise<unknown>;
  listAuditEvents(context: McpRequestContext, projectId: string, query: McpAuditEventListQuery): Promise<unknown>;
  captureBrief(context: McpWriteContext, projectId: string, command: McpCaptureBriefCommand): Promise<unknown>;
  updateBrief(context: McpWriteContext, projectId: string, briefId: string, command: McpUpdateBriefCommand): Promise<unknown>;
  linkBrief(context: McpWriteContext, projectId: string, briefId: string, command: McpLinkBriefCommand): Promise<unknown>;
  transitionBrief(context: McpWriteContext, projectId: string, briefId: string, command: McpTransitionBriefCommand): Promise<unknown>;
  appendBriefEntry(context: McpWriteContext, projectId: string, briefId: string, command: McpAppendBriefEntryCommand): Promise<unknown>;
  listBriefEntries(context: McpRequestContext, projectId: string, briefId: string, query: McpListQuery): Promise<unknown>;
  listEntityHistory(context: McpRequestContext, projectId: string, entityType: McpEntityType, entityId: string, query: McpListQuery): Promise<unknown>;
  createItem(context: McpWriteContext, projectId: string, command: McpCreateItemCommand): Promise<unknown>;
  updateItem(context: McpWriteContext, projectId: string, itemId: string, command: McpUpdateItemCommand): Promise<unknown>;
  transitionItem(context: McpWriteContext, projectId: string, itemId: string, command: McpTransitionItemCommand): Promise<unknown>;
  blockItem(context: McpWriteContext, projectId: string, itemId: string, command: McpBlockItemCommand): Promise<unknown>;
  createMilestone(context: McpWriteContext, projectId: string, command: McpCreateMilestoneCommand): Promise<unknown>;
  updateMilestone(context: McpWriteContext, projectId: string, milestoneId: string, command: McpUpdateMilestoneCommand): Promise<unknown>;
  cancelMilestone(context: McpWriteContext, projectId: string, milestoneId: string, command: McpRevisionCommand): Promise<unknown>;
  prepareRelease(context: McpWriteContext, projectId: string, command: McpPrepareReleaseCommand): Promise<unknown>;
  recordDecision(context: McpWriteContext, projectId: string, command: McpRecordDecisionCommand): Promise<unknown>;
  supersedeDecision(context: McpWriteContext, projectId: string, decisionId: string, command: McpRevisionCommand): Promise<unknown>;
}

export interface McpJsonSchema {
  readonly type?: "object" | "array" | "string" | "number" | "integer" | "boolean" | "null" | readonly ("object" | "array" | "string" | "number" | "integer" | "boolean" | "null")[];
  readonly description?: string;
  readonly properties?: Readonly<Record<string, McpJsonSchema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
  readonly items?: McpJsonSchema;
  readonly enum?: readonly unknown[];
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minItems?: number;
  readonly maxItems?: number;
}

export interface McpToolAnnotations {
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
  readonly openWorldHint: boolean;
}

export interface McpToolDefinition {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: McpJsonSchema;
  readonly annotations: McpToolAnnotations;
}

export interface McpErrorEnvelope {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly requestId: string;
    readonly retryable: boolean;
    readonly field?: string;
    readonly expectedRevision?: number;
    readonly actualRevision?: number;
    readonly conflicts?: readonly McpEntityVersionConflict[];
  };
}

/** entity-version entity-level conflict returned inside a REVISION_CONFLICT envelope. */
export interface McpEntityVersionConflict {
  readonly entityType: string;
  readonly entityId: string;
  readonly expectedVersion: number;
  readonly actualVersion: number | null;
}

export type McpErrorMapper = (error: unknown, requestId: string) => McpErrorEnvelope;

export interface McpToolResult {
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
  readonly structuredContent: McpJsonObject;
  readonly isError?: boolean;
}

export interface McpToolRegistry {
  readonly definitions: readonly McpToolDefinition[];
  call(name: string, args: McpJsonObject, context: McpRequestContext): Promise<McpToolResult>;
}

export interface McpRpcError {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}
export interface McpRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: McpRpcError;
}
export interface McpRequestHandler {
  handle(message: unknown, context: McpRequestContext): Promise<McpRpcResponse | null>;
}
export interface McpRequestHandlerOptions {
  readonly registry: McpToolRegistry;
  readonly errorMapper: McpErrorMapper;
  readonly idGenerator?: () => string;
}

export interface McpHttpAuthenticationResult {
  readonly actor: Principal;
  readonly clientId: string;
  readonly onBehalfOf?: PrincipalReference | null;
}
export interface McpHttpAuthenticator {
  authenticate(request: IncomingMessage): McpHttpAuthenticationResult | null | Promise<McpHttpAuthenticationResult | null>;
}
/**
 * Observes tool-level authorization denials before they are mapped to a
 * response. Adapters use it to record tenant-level audit for agent credentials;
 * the observer must never change the denial itself.
 */
export type McpAuthorizationDenialObserver = (
  context: McpRequestContext,
  toolName: string,
  projectId: string | null,
) => void | Promise<void>;
export interface McpHttpServerOptions {
  readonly application: McpApplication;
  readonly authenticator: McpHttpAuthenticator;
  readonly errorMapper: McpErrorMapper;
  readonly idGenerator?: () => string;
  readonly onAuthorizationDenied?: McpAuthorizationDenialObserver;
}
export interface McpStdioServerOptions {
  readonly application: McpApplication;
  readonly context?: McpRequestContext | (() => McpRequestContext | null | Promise<McpRequestContext | null>);
  readonly errorMapper: McpErrorMapper;
  readonly idGenerator?: () => string;
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
}
export interface McpStdioServer {
  start(): void;
  close(): Promise<void>;
}
