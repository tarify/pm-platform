/**
 * The 23 PM MCP tool definitions (MCP).
 *
 * Each definition is a strict JSON Schema for transport validation only. It
 * never encodes Core state machines or authorization rules: roles, transitions
 * and entity existence are re-checked by the application/Storage pipeline on
 * every call. Caller-supplied identity or audit fields are not declared here,
 * and `additionalProperties: false` rejects every undeclared field.
 *
 * This module is intentionally free of executor and Core runtime imports so a
 * host adapter can expose the identical catalogue without loading PM.
 */
import type {
  McpJsonSchema,
  McpToolAnnotations,
  McpToolDefinition,
} from "./types.js";


const READ_ANNOTATIONS: McpToolAnnotations = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

const WRITE_ANNOTATIONS: McpToolAnnotations = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

const DESTRUCTIVE_WRITE_ANNOTATIONS: McpToolAnnotations = Object.freeze({
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
});

interface StringSchemaOptions {
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly enum?: readonly string[];
}

function stringSchema(
  description: string,
  options: StringSchemaOptions = {},
): McpJsonSchema {
  return {
    type: "string",
    description,
    ...(options.minLength === undefined
      ? {}
      : { minLength: options.minLength }),
    ...(options.maxLength === undefined
      ? {}
      : { maxLength: options.maxLength }),
    ...(options.enum === undefined ? {} : { enum: options.enum }),
  };
}

function nullableStringSchema(
  description: string,
  options: StringSchemaOptions = {},
): McpJsonSchema {
  return {
    type: ["string", "null"],
    description,
    ...(options.minLength === undefined
      ? {}
      : { minLength: options.minLength }),
    ...(options.maxLength === undefined
      ? {}
      : { maxLength: options.maxLength }),
    ...(options.enum === undefined ? {} : { enum: options.enum }),
  };
}

function integerSchema(
  description: string,
  minimum: number,
  maximum?: number,
): McpJsonSchema {
  return {
    type: "integer",
    description,
    minimum,
    ...(maximum === undefined ? {} : { maximum }),
  };
}

function booleanSchema(description: string): McpJsonSchema {
  return { type: "boolean", description };
}

interface ArraySchemaOptions {
  readonly minItems?: number;
  readonly maxItems?: number;
}

function arraySchema(
  description: string,
  items: McpJsonSchema,
  options: ArraySchemaOptions = {},
): McpJsonSchema {
  return {
    type: "array",
    description,
    items,
    ...(options.minItems === undefined ? {} : { minItems: options.minItems }),
    ...(options.maxItems === undefined ? {} : { maxItems: options.maxItems }),
  };
}

function objectSchema(
  description: string,
  properties: Readonly<Record<string, McpJsonSchema>>,
  required: readonly string[],
): McpJsonSchema {
  return {
    type: "object",
    description,
    properties,
    required,
    additionalProperties: false,
  };
}

function nullableObjectSchema(
  description: string,
  properties: Readonly<Record<string, McpJsonSchema>>,
  required: readonly string[],
): McpJsonSchema {
  return {
    ...objectSchema(description, properties, required),
    type: ["object", "null"],
  };
}

function inputSchema(
  properties: Readonly<Record<string, McpJsonSchema>>,
  required: readonly string[],
): McpJsonSchema {
  return {
    type: "object",
    properties,
    required,
    additionalProperties: false,
  };
}

function tool(
  name: string,
  title: string,
  description: string,
  schema: McpJsonSchema,
  annotations: McpToolAnnotations,
): McpToolDefinition {
  return { name, title, description, inputSchema: schema, annotations };
}

const ENTITY_TYPES = ["brief", "item", "milestone", "release", "decision"] as const;
const ITEM_KINDS = ["feature", "task", "bug", "chore", "epic"] as const;
const ITEM_PRIORITIES = ["low", "medium", "high", "urgent"] as const;
const ITEM_STATUSES = ["todo", "in_progress", "done", "cancelled"] as const;
const BRIEF_STATUSES = [
  "captured",
  "discussing",
  "shaped",
  "adopted",
  "parked",
  "rejected",
] as const;
const COMPLETION_RESOLUTIONS = [
  "completed",
  "not_required",
  "duplicate",
] as const;
const DECISION_STATUSES = ["proposed", "accepted", "superseded"] as const;
const EXPECTATION_KINDS = ["outcome", "constraint", "non_goal"] as const;

const projectIdSchema = stringSchema("Stable project identifier.", {
  minLength: 1,
});
const sourceDirectorySchema = stringSchema(
  "Absolute path of the caller's working directory. The MCP host resolves it locally against the workspace pointer (.pm/project.json) and the local binding map, then injects the resulting projectId; the directory never leaves the host.",
  { minLength: 1, maxLength: 1024 },
);

/**
 * Project context accepted by every project-scoped tool (project resolution).
 *
 * `projectId` is the authorization object; it stays optional in the schema so
 * the host can inject it. `sourceDirectory` is the caller's working directory:
 * the host resolves it locally and never forwards it to PM.
 */
const projectContextSchema = {
  projectId: projectIdSchema,
  sourceDirectory: sourceDirectorySchema,
} as const;
const entityIdSchema = stringSchema("Stable entity identifier.", {
  minLength: 1,
});
const expectedRevisionSchema = integerSchema(
  "Project revision the command must match; must be at least 1.",
  1,
  Number.MAX_SAFE_INTEGER,
);
const idempotencyKeySchema = stringSchema(
  "Client-generated idempotency key: 1-200 characters with no leading or trailing whitespace. Reuse it only for the same logical command.",
  { minLength: 1, maxLength: 200 },
);
const entityTypeSchema = stringSchema(
  "Entity type; one of brief, item, milestone, release or decision.",
  { enum: ENTITY_TYPES },
);
const limitSchema = integerSchema(
  "Maximum number of records in this page (1-100). Omit to use the server default.",
  1,
  100,
);
const cursorSchema = stringSchema(
  "Opaque cursor returned as nextCursor by a previous page. Do not parse or re-encode it.",
  { minLength: 1, maxLength: 1000 },
);
const entityListFilterSchema = (description: string): McpJsonSchema =>
  stringSchema(description, { minLength: 1, maxLength: 200 });
const entityListViewSchema = stringSchema(
  'Entity data projection: "full" (default) returns the complete stored data; "summary" returns only id, status, title, milestoneId and originBriefId.',
  { enum: ["full", "summary"] },
);
const nameSchema = stringSchema("Display name.", { minLength: 1 });
const titleSchema = stringSchema("Title.", { minLength: 1 });
const statementSchema = stringSchema("Verbatim problem or idea statement.", {
  minLength: 1,
});
const summarySchema = nullableStringSchema("Optional summary, or null.", {
  minLength: 1,
});
const objectiveSchema = nullableStringSchema("Optional objective, or null.", {
  minLength: 1,
});
const branchSchema = nullableStringSchema("Optional branch reference, or null.", {
  minLength: 1,
});
const expectedVersionsSchema = arraySchema(
  "Entity read set. When present the server validates these entity versions inside the commit instead of the project revision, so unrelated concurrent writes no longer conflict. Omit to keep the legacy project-revision condition.",
  objectSchema(
    "One entity version observed by the caller.",
    {
      entityType: entityTypeSchema,
      entityId: entityIdSchema,
      version: integerSchema(
        "Observed entity version; must be at least 1.",
        1,
        Number.MAX_SAFE_INTEGER,
      ),
    },
    ["entityType", "entityId", "version"],
  ),
  { maxItems: 10000 },
);
const originBriefIdSchema = nullableStringSchema(
  "Owning Brief. Items follow the Brief's milestone and cannot carry a milestone themselves; the brief must be shaped or adopted before creation in read-set mode.",
  { minLength: 1 },
);
const targetDateSchema = nullableStringSchema(
  "Optional ISO-8601 UTC target timestamp, or null.",
  { minLength: 1 },
);
const decidedAtSchema = stringSchema(
  "Business time of the decision as an ISO-8601 UTC timestamp.",
  { minLength: 1 },
);
const reasonSchema = nullableStringSchema("Optional reason, or null.", {
  minLength: 1,
});
const notesSchema = nullableStringSchema("Optional release notes, or null.", {
  minLength: 1,
});
const tagSchema = stringSchema("Optional release tag.", { minLength: 1 });
const versionSchema = stringSchema(
  "Release SemVer version; Core validates the SemVer shape.",
  { minLength: 1 },
);
const statusSchema = stringSchema("Optional decision status.", {
  enum: DECISION_STATUSES,
});
const kindSchema = stringSchema("Optional item kind.", { enum: ITEM_KINDS });
const prioritySchema = stringSchema("Optional item priority.", {
  enum: ITEM_PRIORITIES,
});
const briefStatusSchema = stringSchema("Target brief status.", {
  enum: BRIEF_STATUSES,
});
const itemStatusSchema = stringSchema("Target item status.", {
  enum: ITEM_STATUSES,
});
const resolutionSchema = stringSchema("Completion resolution.", {
  enum: COMPLETION_RESOLUTIONS,
});
const dependenciesSchema = arraySchema(
  "Item IDs this item depends on (at most 100).",
  entityIdSchema,
  { maxItems: 100 },
);
const acceptanceSchema = arraySchema(
  "Acceptance criteria in the shared SDK shape.",
  objectSchema(
    "One acceptance criterion.",
    {
      id: stringSchema("Acceptance criterion identifier.", { minLength: 1 }),
      description: stringSchema("Acceptance criterion description.", {
        minLength: 1,
      }),
    },
    ["id", "description"],
  ),
);
const expectationsSchema = arraySchema(
  "Brief expectations in the shared SDK shape.",
  objectSchema(
    "One brief expectation.",
    {
      id: stringSchema("Expectation identifier.", { minLength: 1 }),
      description: stringSchema("Expectation description.", { minLength: 1 }),
      kind: stringSchema("Expectation kind.", { enum: EXPECTATION_KINDS }),
    },
    ["id", "description", "kind"],
  ),
);
const completionSchema = nullableObjectSchema(
  "Optional completion payload. closedAt is server-generated and is not accepted.",
  {
    resolution: resolutionSchema,
    evidenceRefs: arraySchema(
      "Evidence references for a completed item.",
      stringSchema("One evidence reference.", { minLength: 1 }),
    ),
    duplicateOf: nullableStringSchema(
      "ID of the item this one duplicates, or null.",
      { minLength: 1 },
    ),
  },
  ["resolution", "evidenceRefs"],
);
const entityIdListSchema = (description: string): McpJsonSchema =>
  arraySchema(description, entityIdSchema);
const excludedBriefsSchema = arraySchema(
  "Release exclusions. Each brief in the milestone snapshot must be included or excluded.",
  objectSchema(
    "One release exclusion.",
    {
      briefId: stringSchema("Excluded brief identifier."),
      reason: stringSchema("Exclusion reason."),
    },
    ["briefId", "reason"],
  ),
);

/** The complete, ordered set of PM MCP tools (MCP). */
export const PM_MCP_TOOLS: readonly McpToolDefinition[] = Object.freeze([
  tool(
    "pm_bootstrap_project",
    "Bootstrap project",
    "Create a project owned by the authenticated principal. The server derives the project ID; projectId and expectedRevision are not accepted.",
    inputSchema(
      {
        name: nameSchema,
        objective: objectiveSchema,
        idempotencyKey: idempotencyKeySchema,
      },
      ["name", "idempotencyKey"],
    ),
    WRITE_ANNOTATIONS,
  ),
  tool(
    "pm_update_project",
    "Update project",
    "Update the project name and/or objective. At least one of name or objective is required.",
    inputSchema(
      {
        ...projectContextSchema,
        expectedRevision: expectedRevisionSchema,
        idempotencyKey: idempotencyKeySchema,
        name: nameSchema,
        objective: objectiveSchema,
      },
      ["expectedRevision", "idempotencyKey"],
    ),
    WRITE_ANNOTATIONS,
  ),
  tool(
    "pm_get_project",
    "Get project",
    "Read the project snapshot and its authoritative revision.",
    inputSchema({ ...projectContextSchema }, []),
    READ_ANNOTATIONS,
  ),
  tool(
    "pm_get_entity",
    "Get entity",
    "Read one brief, item, milestone, release or decision by stable ID.",
    inputSchema(
      {
        ...projectContextSchema,
        entityType: entityTypeSchema,
        entityId: entityIdSchema,
      },
      ["entityType", "entityId"],
    ),
    READ_ANNOTATIONS,
  ),
  tool(
    "pm_list_entities",
    "List entities",
    'Read one bounded page of entities of a single type. Optional status/milestoneId/originBriefId filters match top-level entity data fields exactly; view="summary" returns only id/status/title/milestoneId/originBriefId to keep context small. The cursor is opaque and paging is never automatic.',
    inputSchema(
      {
        ...projectContextSchema,
        entityType: entityTypeSchema,
        limit: limitSchema,
        cursor: cursorSchema,
        status: entityListFilterSchema(
          "Exact match on the entity data status field; omit to keep every status.",
        ),
        milestoneId: entityListFilterSchema(
          "Exact match on the entity data milestoneId field; entities without a milestoneId are not returned.",
        ),
        originBriefId: entityListFilterSchema(
          "Exact match on the entity data originBriefId field; entities without an originBriefId are not returned.",
        ),
        view: entityListViewSchema,
      },
      ["entityType"],
    ),
    READ_ANNOTATIONS,
  ),
  tool(
    "pm_list_audit_events",
    "List audit events",
    "Read one bounded page of audit events with the same safe actor projection as the HTTP API. Raw audit contexts and details are never returned.",
    inputSchema(
      {
        ...projectContextSchema,
        limit: limitSchema,
        cursor: cursorSchema,
      },
      [],
    ),
    READ_ANNOTATIONS,
  ),
  tool(
    "pm_capture_brief",
    "Capture brief",
    "Capture a new brief with a caller-supplied stable ID.",
    inputSchema(
      {
        ...projectContextSchema,
        expectedRevision: expectedRevisionSchema,
        expectedVersions: expectedVersionsSchema,
        idempotencyKey: idempotencyKeySchema,
        id: entityIdSchema,
        title: titleSchema,
        statement: statementSchema,
        summary: summarySchema,
        expectations: expectationsSchema,
      },
      [
        "expectedRevision",
        "idempotencyKey",
        "id",
        "title",
        "statement",
      ],
    ),
    WRITE_ANNOTATIONS,
  ),
  tool(
    "pm_update_brief",
    "Update brief",
    "Update brief title, summary and/or expectations. Frozen-state and expectation rules remain in Core.",
    inputSchema(
      {
        ...projectContextSchema,
        briefId: entityIdSchema,
        expectedRevision: expectedRevisionSchema,
        expectedVersions: expectedVersionsSchema,
        idempotencyKey: idempotencyKeySchema,
        title: titleSchema,
        summary: summarySchema,
        expectations: expectationsSchema,
      },
      ["briefId", "expectedRevision", "idempotencyKey"],
    ),
    WRITE_ANNOTATIONS,
  ),
  tool(
    "pm_link_brief",
    "Link brief",
    "Link decisions additively and set or clear the brief's single milestone. Items follow this milestone through originBriefId; a released milestone rejects further links.",
    inputSchema(
      {
        ...projectContextSchema,
        briefId: entityIdSchema,
        expectedRevision: expectedRevisionSchema,
        expectedVersions: expectedVersionsSchema,
        idempotencyKey: idempotencyKeySchema,
        decisionIds: entityIdListSchema("Decision IDs to link to the brief."),
        removeDecisionIds: entityIdListSchema(
          "Decision IDs to unlink from the brief. Removal wins over an addition in the same call.",
        ),
        milestoneId: nullableStringSchema(
          "Milestone ID to set, or null to clear the link. A released milestone rejects changes.",
          { minLength: 1 },
        ),
      },
      ["briefId", "expectedRevision", "idempotencyKey"],
    ),
    WRITE_ANNOTATIONS,
  ),
  tool(
    "pm_transition_brief",
    "Transition brief",
    "Transition a brief to another status. Core owns the allowed transition graph.",
    inputSchema(
      {
        ...projectContextSchema,
        briefId: entityIdSchema,
        expectedRevision: expectedRevisionSchema,
        expectedVersions: expectedVersionsSchema,
        idempotencyKey: idempotencyKeySchema,
        to: briefStatusSchema,
      },
      ["briefId", "expectedRevision", "idempotencyKey", "to"],
    ),
    // adopted/rejected are terminal brief states with no outgoing transitions.
    // The host confirmation guard is transport metadata only; Core still owns
    // the transition graph and all authorization decisions.
    DESTRUCTIVE_WRITE_ANNOTATIONS,
  ),
  tool(
    "pm_append_brief_entry",
    "Append brief entry",
    "Append one immutable timeline entry to a brief: the original statement or a discussion note. Entries can never be edited or deleted.",
    inputSchema(
      {
        ...projectContextSchema,
        briefId: entityIdSchema,
        expectedRevision: expectedRevisionSchema,
        expectedVersions: expectedVersionsSchema,
        idempotencyKey: idempotencyKeySchema,
        entryKind: stringSchema("Entry kind.", {
          enum: ["statement", "discussion"],
        }),
        body: stringSchema("Entry wording, preserved verbatim.", {
          minLength: 1,
          maxLength: 8192,
        }),
      },
      ["briefId", "expectedRevision", "idempotencyKey", "entryKind", "body"],
    ),
    WRITE_ANNOTATIONS,
  ),
  tool(
    "pm_list_brief_entries",
    "List brief entries",
    "Read one bounded page of a brief's timeline. The immutable statement is the first entry; entries are ordered oldest first.",
    inputSchema(
      {
        ...projectContextSchema,
        briefId: entityIdSchema,
        limit: limitSchema,
        cursor: cursorSchema,
      },
      ["briefId"],
    ),
    READ_ANNOTATIONS,
  ),
  tool(
    "pm_list_entity_history",
    "List entity history",
    "Read one bounded page of a brief, item or decision status/field history with the two-dimensional actor (user and their agent).",
    inputSchema(
      {
        ...projectContextSchema,
        entityType: entityTypeSchema,
        entityId: entityIdSchema,
        limit: limitSchema,
        cursor: cursorSchema,
      },
      ["entityType", "entityId"],
    ),
    READ_ANNOTATIONS,
  ),
  tool(
    "pm_create_item",
    "Create item",
    "Create a new item with a caller-supplied stable ID. Status, blocked state and completion are not accepted on create. Items have no milestone; they follow the owning Brief's milestone.",
    inputSchema(
      {
        ...projectContextSchema,
        expectedRevision: expectedRevisionSchema,
        expectedVersions: expectedVersionsSchema,
        idempotencyKey: idempotencyKeySchema,
        id: entityIdSchema,
        title: titleSchema,
        originBriefId: originBriefIdSchema,
        kind: kindSchema,
        priority: prioritySchema,
        objective: objectiveSchema,
        parentId: nullableStringSchema("Parent item ID, or null.", {
          minLength: 1,
        }),
        dependencies: dependenciesSchema,
        branch: branchSchema,
        acceptance: acceptanceSchema,
      },
      ["expectedRevision", "idempotencyKey", "id", "title"],
    ),
    WRITE_ANNOTATIONS,
  ),
  tool(
    "pm_update_item",
    "Update item",
    "Update mutable item fields, including moving the item to another reviewed brief with originBriefId. Status, blocked state and completion are not accepted here.",
    inputSchema(
      {
        ...projectContextSchema,
        itemId: entityIdSchema,
        expectedRevision: expectedRevisionSchema,
        expectedVersions: expectedVersionsSchema,
        idempotencyKey: idempotencyKeySchema,
        title: titleSchema,
        objective: objectiveSchema,
        kind: kindSchema,
        priority: prioritySchema,
        parentId: nullableStringSchema("Parent item ID, or null.", {
          minLength: 1,
        }),
        dependencies: dependenciesSchema,
        originBriefId: nullableStringSchema(
          "Destination brief ID, or null to detach the item. Both brief projections are rebuilt by the server.",
          { minLength: 1 },
        ),
        branch: branchSchema,
        acceptance: acceptanceSchema,
      },
      ["itemId", "expectedRevision", "idempotencyKey"],
    ),
    WRITE_ANNOTATIONS,
  ),
  tool(
    "pm_transition_item",
    "Transition item",
    "Transition an item to another status, optionally recording completion. Dependency state is loaded by the server.",
    inputSchema(
      {
        ...projectContextSchema,
        itemId: entityIdSchema,
        expectedRevision: expectedRevisionSchema,
        expectedVersions: expectedVersionsSchema,
        idempotencyKey: idempotencyKeySchema,
        to: itemStatusSchema,
        completion: completionSchema,
      },
      ["itemId", "expectedRevision", "idempotencyKey", "to"],
    ),
    WRITE_ANNOTATIONS,
  ),
  tool(
    "pm_block_item",
    "Block item",
    "Set or clear an item's manual blocked marker. Core checks whether blocking is allowed.",
    inputSchema(
      {
        ...projectContextSchema,
        itemId: entityIdSchema,
        expectedRevision: expectedRevisionSchema,
        expectedVersions: expectedVersionsSchema,
        idempotencyKey: idempotencyKeySchema,
        blocked: booleanSchema("True to block the item; false to clear the marker."),
        reason: reasonSchema,
      },
      [
        "itemId",
        "expectedRevision",
        "idempotencyKey",
        "blocked",
      ],
    ),
    WRITE_ANNOTATIONS,
  ),
  tool(
    "pm_create_milestone",
    "Create milestone",
    "Create an open milestone with a caller-supplied stable ID.",
    inputSchema(
      {
        ...projectContextSchema,
        expectedRevision: expectedRevisionSchema,
        expectedVersions: expectedVersionsSchema,
        idempotencyKey: idempotencyKeySchema,
        id: entityIdSchema,
        name: nameSchema,
        objective: objectiveSchema,
        targetDate: targetDateSchema,
      },
      ["expectedRevision", "idempotencyKey", "id", "name"],
    ),
    WRITE_ANNOTATIONS,
  ),
  tool(
    "pm_update_milestone",
    "Update milestone",
    "Update milestone name, objective and/or target date. Frozen-state rules remain in Core.",
    inputSchema(
      {
        ...projectContextSchema,
        milestoneId: entityIdSchema,
        expectedRevision: expectedRevisionSchema,
        expectedVersions: expectedVersionsSchema,
        idempotencyKey: idempotencyKeySchema,
        name: nameSchema,
        objective: objectiveSchema,
        targetDate: targetDateSchema,
      },
      ["milestoneId", "expectedRevision", "idempotencyKey"],
    ),
    WRITE_ANNOTATIONS,
  ),
  tool(
    "pm_cancel_milestone",
    "Cancel milestone",
    "Cancel an open milestone. This is a destructive state change; Core enforces the transition.",
    inputSchema(
      {
        ...projectContextSchema,
        milestoneId: entityIdSchema,
        expectedRevision: expectedRevisionSchema,
        expectedVersions: expectedVersionsSchema,
        idempotencyKey: idempotencyKeySchema,
      },
      ["milestoneId", "expectedRevision", "idempotencyKey"],
    ),
    DESTRUCTIVE_WRITE_ANNOTATIONS,
  ),
  tool(
    "pm_prepare_release",
    "Prepare release",
    "Prepare a release for an open milestone. The server collects the complete brief snapshot and Core requires every brief to be included or excluded, each included brief to have at least one item, and all of its items to be done.",
    inputSchema(
      {
        ...projectContextSchema,
        expectedRevision: expectedRevisionSchema,
        expectedVersions: expectedVersionsSchema,
        idempotencyKey: idempotencyKeySchema,
        id: entityIdSchema,
        milestoneId: entityIdSchema,
        version: versionSchema,
        tag: tagSchema,
        notes: notesSchema,
        includedBriefIds: arraySchema(
          "Brief IDs included in the release.",
          stringSchema("Included brief identifier."),
        ),
        excludedBriefs: excludedBriefsSchema,
      },
      [
        "expectedRevision",
        "idempotencyKey",
        "id",
        "milestoneId",
        "version",
        "includedBriefIds",
        "excludedBriefs",
      ],
    ),
    WRITE_ANNOTATIONS,
  ),
  tool(
    "pm_record_decision",
    "Record decision",
    "Record a project decision at its business time.",
    inputSchema(
      {
        ...projectContextSchema,
        expectedRevision: expectedRevisionSchema,
        expectedVersions: expectedVersionsSchema,
        idempotencyKey: idempotencyKeySchema,
        id: entityIdSchema,
        title: titleSchema,
        rationale: stringSchema("Decision rationale.", { minLength: 1 }),
        decidedAt: decidedAtSchema,
        status: statusSchema,
      },
      [
        "expectedRevision",
        "idempotencyKey",
        "id",
        "title",
        "rationale",
        "decidedAt",
      ],
    ),
    WRITE_ANNOTATIONS,
  ),
  tool(
    "pm_supersede_decision",
    "Supersede decision",
    "Mark a decision as superseded. This is a destructive state change; Core enforces the transition.",
    inputSchema(
      {
        ...projectContextSchema,
        decisionId: entityIdSchema,
        expectedRevision: expectedRevisionSchema,
        expectedVersions: expectedVersionsSchema,
        idempotencyKey: idempotencyKeySchema,
      },
      ["decisionId", "expectedRevision", "idempotencyKey"],
    ),
    DESTRUCTIVE_WRITE_ANNOTATIONS,
  ),
]);
