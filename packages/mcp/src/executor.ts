/**
 * MCP tool execution (MCP).
 *
 * The executor is deliberately transport-independent: both the stdio and HTTP
 * servers build one registry and call `registry.call(name, args, context)`.
 * It only talks to the injected `McpApplication` port. It never imports Core
 * commands, Storage or the SDK, and it never derives an actor from arguments.
 *
 * Every ordinary write receives `{...context, idempotencyKey}` as its trusted
 * write context. Path entity IDs are passed as separate application arguments;
 * commands only carry the business fields defined by `McpApplication` (a create
 * command also carries its caller-supplied body `id`).
 */
import { DomainError } from "@pm-platform/core";
import type {
  AcceptanceCriterion,
  BriefExpectation,
  ReleaseBriefExclusion,
} from "@pm-platform/core";
import type {
  McpApplication,
  McpAuditEventListQuery,
  McpAuthorizationDenialObserver,
  McpBlockItemCommand,
  McpBootstrapProjectCommand,
  McpCaptureBriefCommand,
  McpCreateItemCommand,
  McpCreateMilestoneCommand,
  McpEntityListQuery,
  McpAppendBriefEntryCommand,
  McpEntityType,
  McpEntityVersionConflict,
  McpEntityVersionRef,
  McpErrorEnvelope,
  McpErrorMapper,
  McpItemCompletionInput,
  McpJsonObject,
  McpLinkBriefCommand,
  McpListQuery,
  McpPrepareReleaseCommand,
  McpRecordDecisionCommand,
  McpRequestContext,
  McpRevisionCommand,
  McpToolDefinition,
  McpToolRegistry,
  McpToolResult,
  McpTransitionBriefCommand,
  McpTransitionItemCommand,
  McpUpdateBriefCommand,
  McpUpdateItemCommand,
  McpUpdateMilestoneCommand,
  McpUpdateProjectCommand,
  McpWriteContext,
} from "./types.js";
import { isJsonObject } from "./json.js";
import { PM_MCP_TOOLS } from "./tools.js";
import {
  assertEntityListFilterValue,
  invalidRequest,
  McpRequestValidationError,
  validateToolArguments,
} from "./validation.js";

const SAFE_INTERNAL_MESSAGE = "An internal error occurred.";
const MAX_ERROR_CODE_LENGTH = 64;
const MAX_ERROR_MESSAGE_LENGTH = 4096;
const MAX_ERROR_FIELD_LENGTH = 200;
const MAX_RESULT_DEPTH = 64;
const ERROR_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]*$/u;

const ENTITY_TYPE_VALUES: ReadonlySet<string> = new Set<string>([
  "brief",
  "item",
  "milestone",
  "release",
  "decision",
]);
const PRINCIPAL_KIND_VALUES: ReadonlySet<string> = new Set<string>([
  "user",
  "agent",
  "service",
]);

interface ToolHandler {
  readonly execute: (
    application: McpApplication,
    context: McpRequestContext,
    args: McpJsonObject,
  ) => Promise<unknown>;
}

class InvalidInternalResultError extends Error {
  constructor() {
    super("A tool returned a malformed internal result.");
    this.name = "InvalidInternalResultError";
  }
}

class InvalidMappedError extends Error {
  constructor() {
    super("The injected error mapper returned a malformed envelope.");
    this.name = "InvalidMappedError";
  }
}

function malformedResult(): never {
  throw new InvalidInternalResultError();
}

/**
 * Guards the success path: a business result must be composed only of JSON
 * values so `content[0].text` is the serialization of exactly the same object
 * exposed through `structuredContent`. Functions, `undefined`, BigInt, symbols,
 * class instances, non-finite numbers and cycles are internal failures, never
 * silently dropped or coerced by JSON.stringify.
 */
function assertJsonResult(
  value: unknown,
  depth: number,
  ancestors: Set<object>,
): void {
  if (depth > MAX_RESULT_DEPTH) {
    malformedResult();
  }
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      malformedResult();
    }
    return;
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) {
      malformedResult();
    }
    ancestors.add(value);
    for (const entry of value) {
      assertJsonResult(entry, depth + 1, ancestors);
    }
    ancestors.delete(value);
    return;
  }
  if (isJsonObject(value)) {
    if (ancestors.has(value)) {
      malformedResult();
    }
    ancestors.add(value);
    for (const key of Object.keys(value)) {
      assertJsonResult(value[key], depth + 1, ancestors);
    }
    ancestors.delete(value);
    return;
  }
  malformedResult();
}

function hasOwn(object: McpJsonObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function requireArgument(condition: boolean): void {
  if (!condition) {
    // Only reachable if validation and the handler mapping diverge. Never
    // reported as a client validation error.
    throw new Error("A validated tool argument is missing.");
  }
}

function requiredString(args: McpJsonObject, key: string): string {
  const value = args[key];
  requireArgument(typeof value === "string");
  return value as string;
}

function nullableString(args: McpJsonObject, key: string): string | null {
  const value = args[key];
  if (value === null) {
    return null;
  }
  requireArgument(typeof value === "string");
  return value as string;
}

function optionalNullableString(
  args: McpJsonObject,
  key: string,
): string | null | undefined {
  return hasOwn(args, key) ? nullableString(args, key) : undefined;
}

function requiredInteger(args: McpJsonObject, key: string): number {
  const value = args[key];
  requireArgument(
    typeof value === "number" && Number.isSafeInteger(value),
  );
  return value as number;
}

function expectedVersionsArgument(
  args: McpJsonObject,
): readonly McpEntityVersionRef[] | undefined {
  if (!hasOwn(args, "expectedVersions")) {
    return undefined;
  }
  const value = args["expectedVersions"];
  requireArgument(Array.isArray(value));
  return (value as readonly unknown[]).map((entry) => {
    const ref = requiredObject(entry);
    return {
      entityType: requiredString(ref, "entityType") as McpEntityType,
      entityId: requiredString(ref, "entityId"),
      version: requiredInteger(ref, "version"),
    };
  });
}

function requiredBoolean(args: McpJsonObject, key: string): boolean {
  const value = args[key];
  requireArgument(typeof value === "boolean");
  return value as boolean;
}

function requiredObject(value: unknown): McpJsonObject {
  requireArgument(isJsonObject(value));
  return value as McpJsonObject;
}

function requiredStringArray(
  args: McpJsonObject,
  key: string,
): readonly string[] {
  const value = args[key];
  requireArgument(Array.isArray(value));
  const list = value as readonly unknown[];
  return list.map((entry) => {
    requireArgument(typeof entry === "string");
    return entry as string;
  });
}

function expectationsArgument(args: McpJsonObject): readonly BriefExpectation[] {
  const value = args["expectations"];
  requireArgument(Array.isArray(value));
  return (value as readonly unknown[]).map((entry) => {
    const expectation = requiredObject(entry);
    return {
      id: requiredString(expectation, "id"),
      description: requiredString(expectation, "description"),
      kind: requiredString(expectation, "kind") as BriefExpectation["kind"],
    };
  });
}

function acceptanceArgument(args: McpJsonObject): readonly AcceptanceCriterion[] {
  const value = args["acceptance"];
  requireArgument(Array.isArray(value));
  return (value as readonly unknown[]).map((entry) => {
    const criterion = requiredObject(entry);
    return {
      id: requiredString(criterion, "id"),
      description: requiredString(criterion, "description"),
    };
  });
}

function completionArgument(args: McpJsonObject): McpItemCompletionInput | null {
  const value = args["completion"];
  if (value === null) {
    return null;
  }
  const completion = requiredObject(value);
  return {
    resolution: requiredString(completion, "resolution"),
    evidenceRefs: requiredStringArray(completion, "evidenceRefs"),
    ...(hasOwn(completion, "duplicateOf")
      ? { duplicateOf: nullableString(completion, "duplicateOf") }
      : {}),
  };
}

function releaseExclusionsArgument(
  args: McpJsonObject,
): readonly ReleaseBriefExclusion[] {
  const value = args["excludedBriefs"];
  requireArgument(Array.isArray(value));
  return (value as readonly unknown[]).map((entry) => {
    const exclusion = requiredObject(entry);
    return {
      briefId: requiredString(exclusion, "briefId"),
      reason: requiredString(exclusion, "reason"),
    };
  });
}

function writeContext(
  context: McpRequestContext,
  args: McpJsonObject,
): McpWriteContext {
  return { ...context, idempotencyKey: requiredString(args, "idempotencyKey") };
}

/** Maps HTTP-identical audit records to the safe actor projection. */
function auditObject(value: unknown): McpJsonObject {
  if (!isJsonObject(value)) {
    malformedResult();
  }
  return value;
}

function readAuditString(record: McpJsonObject, key: string): string {
  const value = record[key];
  if (typeof value !== "string") {
    malformedResult();
  }
  return value;
}

function readAuditNullableString(
  record: McpJsonObject,
  key: string,
): string | null {
  const value = record[key];
  if (value === null) {
    return null;
  }
  if (typeof value !== "string") {
    malformedResult();
  }
  return value;
}

function readAuditInteger(record: McpJsonObject, key: string): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    malformedResult();
  }
  return value;
}

function projectAuditEvent(value: unknown): McpJsonObject {
  const record = auditObject(value);
  const actor = auditObject(record["actor"]);
  const onBehalfOfValue = actor["onBehalfOf"];
  let onBehalfOf: McpJsonObject | null;
  if (onBehalfOfValue === null) {
    onBehalfOf = null;
  } else {
    const represented = auditObject(onBehalfOfValue);
    onBehalfOf = {
      id: readAuditString(represented, "id"),
      kind: readAuditString(represented, "kind"),
      tenantId: readAuditString(represented, "tenantId"),
    };
  }

  const actorKind = readAuditString(actor, "actorKind");
  if (!PRINCIPAL_KIND_VALUES.has(actorKind)) {
    malformedResult();
  }
  const entityType = readAuditNullableString(record, "entityType");
  if (entityType !== null && !ENTITY_TYPE_VALUES.has(entityType)) {
    malformedResult();
  }
  const entityId = readAuditNullableString(record, "entityId");
  const sequence = readAuditInteger(record, "sequence");
  if (sequence < 0) {
    malformedResult();
  }
  const revision = readAuditInteger(record, "revision");
  if (revision < 1) {
    malformedResult();
  }

  // Rebuild the HTTP projection explicitly: authSubject, clientId, requestId,
  // correlationId, details and any future AuditContext field are dropped.
  return {
    sequence,
    eventId: readAuditString(record, "eventId"),
    projectId: readAuditString(record, "projectId"),
    revision,
    action: readAuditString(record, "action"),
    actor: {
      actorId: readAuditString(actor, "actorId"),
      actorKind,
      onBehalfOf,
    },
    entityType,
    entityId,
    occurredAt: readAuditString(record, "occurredAt"),
  };
}

function projectAuditEventList(value: unknown): McpJsonObject {
  const record = auditObject(value);
  const items = record["items"];
  if (!Array.isArray(items)) {
    malformedResult();
  }
  const nextCursor = record["nextCursor"];
  if (nextCursor !== null && typeof nextCursor !== "string") {
    malformedResult();
  }
  return {
    items: (items as readonly unknown[]).map((entry) => projectAuditEvent(entry)),
    nextCursor,
  };
}

function internalEnvelope(requestId: string): McpErrorEnvelope {
  return {
    error: {
      code: "INTERNAL_ERROR",
      message: SAFE_INTERNAL_MESSAGE,
      requestId,
      retryable: false,
    },
  };
}

function validationEnvelope(
  error: McpRequestValidationError,
  requestId: string,
): McpErrorEnvelope {
  return {
    error: {
      code: "INVALID_REQUEST",
      message: error.message,
      requestId,
      retryable: false,
      ...(error.field === undefined ? {} : { field: error.field }),
    },
  };
}

function errorResult(envelope: McpErrorEnvelope): McpToolResult {
  // The text must be the serialization of exactly the same envelope that is
  // exposed through structuredContent.
  const structuredContent: McpJsonObject = { error: envelope.error };
  return {
    content: [{ type: "text", text: JSON.stringify(structuredContent) }],
    structuredContent,
    isError: true,
  };
}

function readOptionalRevision(value: unknown): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new InvalidMappedError();
  }
  return value;
}

function readConflicts(
  value: unknown,
): readonly McpEntityVersionConflict[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new InvalidMappedError();
  }
  return value.map((entry) => {
    if (!isJsonObject(entry)) {
      throw new InvalidMappedError();
    }
    const entityType = entry["entityType"];
    const entityId = entry["entityId"];
    if (
      typeof entityType !== "string" ||
      !ENTITY_TYPE_VALUES.has(entityType) ||
      typeof entityId !== "string" ||
      entityId.length === 0 ||
      entityId.length > MAX_ERROR_FIELD_LENGTH
    ) {
      throw new InvalidMappedError();
    }
    const expectedVersion = readOptionalRevision(entry["expectedVersion"]);
    if (expectedVersion === undefined) {
      throw new InvalidMappedError();
    }
    const rawActual = entry["actualVersion"];
    const actualVersion =
      rawActual === null ? null : readOptionalRevision(rawActual);
    if (actualVersion === undefined) {
      throw new InvalidMappedError();
    }
    return { entityType, entityId, expectedVersion, actualVersion };
  });
}

function normalizeMappedEnvelope(
  value: unknown,
  requestId: string,
): McpErrorEnvelope {
  if (!isJsonObject(value)) {
    throw new InvalidMappedError();
  }
  const mapped = value["error"];
  if (!isJsonObject(mapped)) {
    throw new InvalidMappedError();
  }

  const code = mapped["code"];
  if (
    typeof code !== "string" ||
    code.length === 0 ||
    code.length > MAX_ERROR_CODE_LENGTH ||
    !ERROR_CODE_PATTERN.test(code)
  ) {
    throw new InvalidMappedError();
  }
  const message = mapped["message"];
  if (
    typeof message !== "string" ||
    message.length === 0 ||
    message.length > MAX_ERROR_MESSAGE_LENGTH ||
    message.includes("\u0000")
  ) {
    throw new InvalidMappedError();
  }
  const retryable = mapped["retryable"];
  if (typeof retryable !== "boolean") {
    throw new InvalidMappedError();
  }

  const fieldValue = mapped["field"];
  let field: string | undefined;
  if (fieldValue !== undefined) {
    if (
      typeof fieldValue !== "string" ||
      fieldValue.length === 0 ||
      fieldValue.length > MAX_ERROR_FIELD_LENGTH ||
      fieldValue.includes("\u0000")
    ) {
      throw new InvalidMappedError();
    }
    field = fieldValue;
  }
  const expectedRevision = readOptionalRevision(mapped["expectedRevision"]);
  const actualRevision = readOptionalRevision(mapped["actualRevision"]);
  const conflicts = readConflicts(mapped["conflicts"]);

  return {
    error: {
      code,
      // The request id is always the server-generated context value; a mapper
      // can neither replace it nor echo a client supplied string.
      requestId,
      message,
      retryable,
      ...(field === undefined ? {} : { field }),
      ...(expectedRevision === undefined ? {} : { expectedRevision }),
      ...(actualRevision === undefined ? {} : { actualRevision }),
      ...(conflicts === undefined ? {} : { conflicts }),
    },
  };
}

function applicationErrorEnvelope(
  error: unknown,
  requestId: string,
  errorMapper: McpErrorMapper,
): McpErrorEnvelope {
  let mapped: unknown;
  try {
    mapped = errorMapper(error, requestId);
  } catch {
    return internalEnvelope(requestId);
  }
  try {
    return normalizeMappedEnvelope(mapped, requestId);
  } catch {
    return internalEnvelope(requestId);
  }
}

const TOOL_HANDLERS: Readonly<Record<string, ToolHandler>> = {
  pm_bootstrap_project: {
    async execute(application, context, args) {
      const command: McpBootstrapProjectCommand = {
        name: requiredString(args, "name"),
        ...(hasOwn(args, "objective")
          ? { objective: nullableString(args, "objective") }
          : {}),
      };
      return application.bootstrapProject(writeContext(context, args), command);
    },
  },
  pm_update_project: {
    async execute(application, context, args) {
      const name = hasOwn(args, "name")
        ? requiredString(args, "name")
        : undefined;
      const objective = optionalNullableString(args, "objective");
      if (name === undefined && objective === undefined) {
        throw invalidRequest(
          "At least one of name or objective is required.",
          "name",
        );
      }
      const command: McpUpdateProjectCommand = {
        expectedRevision: requiredInteger(args, "expectedRevision"),
        ...(name === undefined ? {} : { name }),
        ...(objective === undefined ? {} : { objective }),
      };
      return application.updateProject(
        writeContext(context, args),
        requiredString(args, "projectId"),
        command,
      );
    },
  },
  pm_get_project: {
    async execute(application, context, args) {
      return application.getProject(context, requiredString(args, "projectId"));
    },
  },
  pm_get_entity: {
    async execute(application, context, args) {
      const entityType = requiredString(args, "entityType") as McpEntityType;
      return application.getEntity(
        context,
        requiredString(args, "projectId"),
        entityType,
        requiredString(args, "entityId"),
      );
    },
  },
  pm_list_entities: {
    async execute(application, context, args) {
      const query: McpEntityListQuery = {
        entityType: requiredString(args, "entityType") as McpEntityType,
        ...(hasOwn(args, "limit")
          ? { limit: requiredInteger(args, "limit") }
          : {}),
        ...(hasOwn(args, "cursor")
          ? { cursor: requiredString(args, "cursor") }
          : {}),
        ...(hasOwn(args, "status")
          ? {
              status: assertEntityListFilterValue(
                requiredString(args, "status"),
                "status",
              ),
            }
          : {}),
        ...(hasOwn(args, "milestoneId")
          ? {
              milestoneId: assertEntityListFilterValue(
                requiredString(args, "milestoneId"),
                "milestoneId",
              ),
            }
          : {}),
        ...(hasOwn(args, "originBriefId")
          ? {
              originBriefId: assertEntityListFilterValue(
                requiredString(args, "originBriefId"),
                "originBriefId",
              ),
            }
          : {}),
        ...(hasOwn(args, "view")
          ? {
              view: requiredString(
                args,
                "view",
              ) as NonNullable<McpEntityListQuery["view"]>,
            }
          : {}),
      };
      return application.listEntities(
        context,
        requiredString(args, "projectId"),
        query,
      );
    },
  },
  pm_list_audit_events: {
    async execute(application, context, args) {
      const query: McpAuditEventListQuery = {
        ...(hasOwn(args, "limit")
          ? { limit: requiredInteger(args, "limit") }
          : {}),
        ...(hasOwn(args, "cursor")
          ? { cursor: requiredString(args, "cursor") }
          : {}),
      };
      const result = await application.listAuditEvents(
        context,
        requiredString(args, "projectId"),
        query,
      );
      try {
        return projectAuditEventList(result);
      } catch {
        // Any malformed internal audit record — including a throwing getter on
        // an unexpected object — is a fixed internal error, never a partial
        // projection and never a mapper-supplied code.
        throw new InvalidInternalResultError();
      }
    },
  },
  pm_capture_brief: {
    async execute(application, context, args) {
      const command: McpCaptureBriefCommand = {
        expectedRevision: requiredInteger(args, "expectedRevision"),
        expectedVersions: expectedVersionsArgument(args),
        id: requiredString(args, "id"),
        title: requiredString(args, "title"),
        statement: requiredString(args, "statement"),
        ...(hasOwn(args, "summary")
          ? { summary: nullableString(args, "summary") }
          : {}),
        ...(hasOwn(args, "expectations")
          ? { expectations: expectationsArgument(args) }
          : {}),
      };
      return application.captureBrief(
        writeContext(context, args),
        requiredString(args, "projectId"),
        command,
      );
    },
  },
  pm_update_brief: {
    async execute(application, context, args) {
      const command: McpUpdateBriefCommand = {
        expectedRevision: requiredInteger(args, "expectedRevision"),
        expectedVersions: expectedVersionsArgument(args),
        ...(hasOwn(args, "title")
          ? { title: requiredString(args, "title") }
          : {}),
        ...(hasOwn(args, "summary")
          ? { summary: nullableString(args, "summary") }
          : {}),
        ...(hasOwn(args, "expectations")
          ? { expectations: expectationsArgument(args) }
          : {}),
      };
      return application.updateBrief(
        writeContext(context, args),
        requiredString(args, "projectId"),
        requiredString(args, "briefId"),
        command,
      );
    },
  },
  pm_link_brief: {
    async execute(application, context, args) {
      const command: McpLinkBriefCommand = {
        expectedRevision: requiredInteger(args, "expectedRevision"),
        expectedVersions: expectedVersionsArgument(args),
        ...(hasOwn(args, "decisionIds")
          ? { decisionIds: requiredStringArray(args, "decisionIds") }
          : {}),
        ...(hasOwn(args, "removeDecisionIds")
          ? {
              removeDecisionIds: requiredStringArray(
                args,
                "removeDecisionIds",
              ),
            }
          : {}),
        ...(hasOwn(args, "milestoneId")
          ? { milestoneId: nullableString(args, "milestoneId") }
          : {}),
      };
      return application.linkBrief(
        writeContext(context, args),
        requiredString(args, "projectId"),
        requiredString(args, "briefId"),
        command,
      );
    },
  },
  pm_transition_brief: {
    async execute(application, context, args) {
      const command: McpTransitionBriefCommand = {
        expectedRevision: requiredInteger(args, "expectedRevision"),
        expectedVersions: expectedVersionsArgument(args),
        to: requiredString(args, "to"),
      };
      return application.transitionBrief(
        writeContext(context, args),
        requiredString(args, "projectId"),
        requiredString(args, "briefId"),
        command,
      );
    },
  },
  pm_append_brief_entry: {
    async execute(application, context, args) {
      const command: McpAppendBriefEntryCommand = {
        expectedRevision: requiredInteger(args, "expectedRevision"),
        expectedVersions: expectedVersionsArgument(args),
        entryKind: requiredString(args, "entryKind"),
        body: requiredString(args, "body"),
      };
      return application.appendBriefEntry(
        writeContext(context, args),
        requiredString(args, "projectId"),
        requiredString(args, "briefId"),
        command,
      );
    },
  },
  pm_list_brief_entries: {
    async execute(application, context, args) {
      const query: McpListQuery = {
        ...(hasOwn(args, "limit")
          ? { limit: requiredInteger(args, "limit") }
          : {}),
        ...(hasOwn(args, "cursor")
          ? { cursor: requiredString(args, "cursor") }
          : {}),
      };
      return application.listBriefEntries(
        context,
        requiredString(args, "projectId"),
        requiredString(args, "briefId"),
        query,
      );
    },
  },
  pm_list_entity_history: {
    async execute(application, context, args) {
      const query: McpListQuery = {
        ...(hasOwn(args, "limit")
          ? { limit: requiredInteger(args, "limit") }
          : {}),
        ...(hasOwn(args, "cursor")
          ? { cursor: requiredString(args, "cursor") }
          : {}),
      };
      return application.listEntityHistory(
        context,
        requiredString(args, "projectId"),
        requiredString(args, "entityType") as McpEntityType,
        requiredString(args, "entityId"),
        query,
      );
    },
  },
  pm_create_item: {
    async execute(application, context, args) {
      const command: McpCreateItemCommand = {
        expectedRevision: requiredInteger(args, "expectedRevision"),
        expectedVersions: expectedVersionsArgument(args),
        id: requiredString(args, "id"),
        title: requiredString(args, "title"),
        ...(hasOwn(args, "originBriefId")
          ? { originBriefId: nullableString(args, "originBriefId") }
          : {}),
        ...(hasOwn(args, "kind")
          ? { kind: requiredString(args, "kind") }
          : {}),
        ...(hasOwn(args, "priority")
          ? { priority: requiredString(args, "priority") }
          : {}),
        ...(hasOwn(args, "objective")
          ? { objective: nullableString(args, "objective") }
          : {}),
        ...(hasOwn(args, "parentId")
          ? { parentId: nullableString(args, "parentId") }
          : {}),
        ...(hasOwn(args, "dependencies")
          ? { dependencies: requiredStringArray(args, "dependencies") }
          : {}),
        ...(hasOwn(args, "branch")
          ? { branch: nullableString(args, "branch") }
          : {}),
        ...(hasOwn(args, "acceptance")
          ? { acceptance: acceptanceArgument(args) }
          : {}),
      };
      return application.createItem(
        writeContext(context, args),
        requiredString(args, "projectId"),
        command,
      );
    },
  },
  pm_update_item: {
    async execute(application, context, args) {
      const command: McpUpdateItemCommand = {
        expectedRevision: requiredInteger(args, "expectedRevision"),
        expectedVersions: expectedVersionsArgument(args),
        ...(hasOwn(args, "title")
          ? { title: requiredString(args, "title") }
          : {}),
        ...(hasOwn(args, "objective")
          ? { objective: nullableString(args, "objective") }
          : {}),
        ...(hasOwn(args, "kind")
          ? { kind: requiredString(args, "kind") }
          : {}),
        ...(hasOwn(args, "priority")
          ? { priority: requiredString(args, "priority") }
          : {}),
        ...(hasOwn(args, "parentId")
          ? { parentId: nullableString(args, "parentId") }
          : {}),
        ...(hasOwn(args, "dependencies")
          ? { dependencies: requiredStringArray(args, "dependencies") }
          : {}),
        ...(hasOwn(args, "originBriefId")
          ? { originBriefId: nullableString(args, "originBriefId") }
          : {}),
        ...(hasOwn(args, "branch")
          ? { branch: nullableString(args, "branch") }
          : {}),
        ...(hasOwn(args, "acceptance")
          ? { acceptance: acceptanceArgument(args) }
          : {}),
      };
      return application.updateItem(
        writeContext(context, args),
        requiredString(args, "projectId"),
        requiredString(args, "itemId"),
        command,
      );
    },
  },
  pm_transition_item: {
    async execute(application, context, args) {
      const command: McpTransitionItemCommand = {
        expectedRevision: requiredInteger(args, "expectedRevision"),
        expectedVersions: expectedVersionsArgument(args),
        to: requiredString(args, "to"),
        ...(hasOwn(args, "completion")
          ? { completion: completionArgument(args) }
          : {}),
      };
      return application.transitionItem(
        writeContext(context, args),
        requiredString(args, "projectId"),
        requiredString(args, "itemId"),
        command,
      );
    },
  },
  pm_block_item: {
    async execute(application, context, args) {
      const command: McpBlockItemCommand = {
        expectedRevision: requiredInteger(args, "expectedRevision"),
        expectedVersions: expectedVersionsArgument(args),
        blocked: requiredBoolean(args, "blocked"),
        ...(hasOwn(args, "reason")
          ? { reason: nullableString(args, "reason") }
          : {}),
      };
      return application.blockItem(
        writeContext(context, args),
        requiredString(args, "projectId"),
        requiredString(args, "itemId"),
        command,
      );
    },
  },
  pm_create_milestone: {
    async execute(application, context, args) {
      const command: McpCreateMilestoneCommand = {
        expectedRevision: requiredInteger(args, "expectedRevision"),
        expectedVersions: expectedVersionsArgument(args),
        id: requiredString(args, "id"),
        name: requiredString(args, "name"),
        ...(hasOwn(args, "objective")
          ? { objective: nullableString(args, "objective") }
          : {}),
        ...(hasOwn(args, "targetDate")
          ? { targetDate: nullableString(args, "targetDate") }
          : {}),
      };
      return application.createMilestone(
        writeContext(context, args),
        requiredString(args, "projectId"),
        command,
      );
    },
  },
  pm_update_milestone: {
    async execute(application, context, args) {
      const command: McpUpdateMilestoneCommand = {
        expectedRevision: requiredInteger(args, "expectedRevision"),
        expectedVersions: expectedVersionsArgument(args),
        ...(hasOwn(args, "name")
          ? { name: requiredString(args, "name") }
          : {}),
        ...(hasOwn(args, "objective")
          ? { objective: nullableString(args, "objective") }
          : {}),
        ...(hasOwn(args, "targetDate")
          ? { targetDate: nullableString(args, "targetDate") }
          : {}),
      };
      return application.updateMilestone(
        writeContext(context, args),
        requiredString(args, "projectId"),
        requiredString(args, "milestoneId"),
        command,
      );
    },
  },
  pm_cancel_milestone: {
    async execute(application, context, args) {
      const command: McpRevisionCommand = {
        expectedRevision: requiredInteger(args, "expectedRevision"),
        expectedVersions: expectedVersionsArgument(args),
      };
      return application.cancelMilestone(
        writeContext(context, args),
        requiredString(args, "projectId"),
        requiredString(args, "milestoneId"),
        command,
      );
    },
  },
  pm_prepare_release: {
    async execute(application, context, args) {
      const command: McpPrepareReleaseCommand = {
        expectedRevision: requiredInteger(args, "expectedRevision"),
        expectedVersions: expectedVersionsArgument(args),
        id: requiredString(args, "id"),
        milestoneId: requiredString(args, "milestoneId"),
        version: requiredString(args, "version"),
        ...(hasOwn(args, "tag")
          ? { tag: requiredString(args, "tag") }
          : {}),
        ...(hasOwn(args, "notes")
          ? { notes: nullableString(args, "notes") }
          : {}),
        includedBriefIds: requiredStringArray(args, "includedBriefIds"),
        excludedBriefs: releaseExclusionsArgument(args),
      };
      return application.prepareRelease(
        writeContext(context, args),
        requiredString(args, "projectId"),
        command,
      );
    },
  },
  pm_record_decision: {
    async execute(application, context, args) {
      const command: McpRecordDecisionCommand = {
        expectedRevision: requiredInteger(args, "expectedRevision"),
        expectedVersions: expectedVersionsArgument(args),
        id: requiredString(args, "id"),
        title: requiredString(args, "title"),
        rationale: requiredString(args, "rationale"),
        decidedAt: requiredString(args, "decidedAt"),
        ...(hasOwn(args, "status")
          ? { status: requiredString(args, "status") }
          : {}),
      };
      return application.recordDecision(
        writeContext(context, args),
        requiredString(args, "projectId"),
        command,
      );
    },
  },
  pm_supersede_decision: {
    async execute(application, context, args) {
      const command: McpRevisionCommand = {
        expectedRevision: requiredInteger(args, "expectedRevision"),
        expectedVersions: expectedVersionsArgument(args),
      };
      return application.supersedeDecision(
        writeContext(context, args),
        requiredString(args, "projectId"),
        requiredString(args, "decisionId"),
        command,
      );
    },
  },
};

/**
 * Builds a registry around an explicit definition list. Exported separately so
 * the definitions and the executor can be tested independently.
 */
export function createToolRegistry(
  definitions: readonly McpToolDefinition[],
  application: McpApplication,
  errorMapper: McpErrorMapper,
  onAuthorizationDenied?: McpAuthorizationDenialObserver,
): McpToolRegistry {
  const definitionsByName = new Map<string, McpToolDefinition>(
    definitions.map((definition) => [definition.name, definition]),
  );

  return {
    definitions,
    async call(
      name: string,
      args: McpJsonObject,
      context: McpRequestContext,
    ): Promise<McpToolResult> {
      const definition = definitionsByName.get(name);
      const handler = TOOL_HANDLERS[name];
      if (definition === undefined || handler === undefined) {
        return errorResult(
          validationEnvelope(
            invalidRequest("The requested tool does not exist.", "name"),
            context.requestId,
          ),
        );
      }

      let validated: McpJsonObject;
      try {
        validated = validateToolArguments(definition.inputSchema, args);
      } catch (error) {
        if (error instanceof McpRequestValidationError) {
          return errorResult(validationEnvelope(error, context.requestId));
        }
        // A schema/programmer failure is not a client validation error.
        return errorResult(internalEnvelope(context.requestId));
      }

      let result: unknown;
      try {
        if (
          name === "pm_bootstrap_project" &&
          context.actor.kind === "agent"
        ) {
          // Project creation is a human action; agent credentials are forbidden.
          throw new DomainError(
            "AUTHORIZATION_DENIED",
            "Agent credentials cannot bootstrap projects.",
            "name",
          );
        }
        result = await handler.execute(application, context, validated);
      } catch (error) {
        if (
          onAuthorizationDenied !== undefined &&
          error instanceof DomainError &&
          error.code === "AUTHORIZATION_DENIED"
        ) {
          // Audit observers are trusted adapters; a failing observer must not
          // replace the denial the caller is about to receive.
          try {
            await onAuthorizationDenied(
              context,
              name,
              typeof validated["projectId"] === "string"
                ? validated["projectId"]
                : null,
            );
          } catch {
            // The denial still maps below.
          }
        }
        if (error instanceof McpRequestValidationError) {
          return errorResult(validationEnvelope(error, context.requestId));
        }
        if (error instanceof InvalidInternalResultError) {
          return errorResult(internalEnvelope(context.requestId));
        }
        return errorResult(
          applicationErrorEnvelope(error, context.requestId, errorMapper),
        );
      }

      // Result inspection/serialization is a separate boundary: an abnormal
      // business result is always a fixed INTERNAL_ERROR, never a raw mapper
      // decision.
      try {
        if (!isJsonObject(result)) {
          return errorResult(internalEnvelope(context.requestId));
        }
        assertJsonResult(result, 0, new Set<object>());
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
        };
      } catch {
        return errorResult(internalEnvelope(context.requestId));
      }
    },
  };
}

/**
 * The transport-facing registry factory used by both stdio and HTTP. It is the
 * single place where the published definitions are bound to the executor.
 */
export function createPmToolRegistry(
  application: McpApplication,
  errorMapper: McpErrorMapper,
  onAuthorizationDenied?: McpAuthorizationDenialObserver,
): McpToolRegistry {
  return createToolRegistry(
    PM_MCP_TOOLS,
    application,
    errorMapper,
    onAuthorizationDenied,
  );
}
