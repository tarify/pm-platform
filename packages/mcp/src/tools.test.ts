/**
 * Tool catalogue contract tests (MCP).
 *
 * These tests pin the exact 23 tool names, strict JSON Schema shape, nullable
 * and enum usage, required write context, and the read/write annotation matrix.
 * They do not execute tools; executor semantics live in executor.test.ts.
 */
import { describe, expect, it } from "vitest";
import { PM_MCP_TOOLS, createPmToolRegistry } from "./tools.js";
import type {
  McpApplication,
  McpErrorMapper,
  McpJsonSchema,
  McpToolDefinition,
} from "./types.js";

const EXPECTED_TOOL_NAMES = [
  "pm_bootstrap_project",
  "pm_update_project",
  "pm_get_project",
  "pm_get_entity",
  "pm_list_entities",
  "pm_list_audit_events",
  "pm_capture_brief",
  "pm_update_brief",
  "pm_link_brief",
  "pm_transition_brief",
  "pm_append_brief_entry",
  "pm_list_brief_entries",
  "pm_list_entity_history",
  "pm_create_item",
  "pm_update_item",
  "pm_transition_item",
  "pm_block_item",
  "pm_create_milestone",
  "pm_update_milestone",
  "pm_cancel_milestone",
  "pm_prepare_release",
  "pm_record_decision",
  "pm_supersede_decision",
] as const;

const READ_TOOL_NAMES: ReadonlySet<string> = new Set([
  "pm_get_project",
  "pm_get_entity",
  "pm_list_entities",
  "pm_list_audit_events",
  "pm_list_brief_entries",
  "pm_list_entity_history",
]);

const DESTRUCTIVE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "pm_transition_brief",
  "pm_cancel_milestone",
  "pm_supersede_decision",
]);

const ORDINARY_WRITE_TOOL_NAMES = EXPECTED_TOOL_NAMES.filter(
  (name) => name !== "pm_bootstrap_project" && !READ_TOOL_NAMES.has(name),
);

const IDENTITY_FIELDS = [
  "actor",
  "actorId",
  "actorKind",
  "tenantId",
  "authSubject",
  "role",
  "allowed",
  "onBehalfOf",
  "auditContext",
  "AuditContext",
  "requestId",
  "correlationId",
  "requestHash",
  "clientId",
];

function getTool(name: string): McpToolDefinition {
  const found = PM_MCP_TOOLS.find((tool) => tool.name === name);
  if (found === undefined) {
    throw new Error(`Missing tool definition: ${name}`);
  }
  return found;
}

function propertiesOf(tool: McpToolDefinition): Record<string, McpJsonSchema> {
  return { ...(tool.inputSchema.properties ?? {}) };
}

function collectObjectSchemas(schema: McpJsonSchema): McpJsonSchema[] {
  const result: McpJsonSchema[] = [];
  const visit = (current: McpJsonSchema): void => {
    const type = current.type;
    const isObject =
      type === "object" ||
      (Array.isArray(type) && type.includes("object"));
    if (isObject) {
      result.push(current);
    }
    for (const child of Object.values(current.properties ?? {})) {
      visit(child);
    }
    if (current.items !== undefined) {
      visit(current.items);
    }
  };
  visit(schema);
  return result;
}

function collectArraySchemas(schema: McpJsonSchema): McpJsonSchema[] {
  const result: McpJsonSchema[] = [];
  const visit = (current: McpJsonSchema): void => {
    const type = current.type;
    const isArray =
      type === "array" || (Array.isArray(type) && type.includes("array"));
    if (isArray) {
      result.push(current);
    }
    for (const child of Object.values(current.properties ?? {})) {
      visit(child);
    }
    if (current.items !== undefined) {
      visit(current.items);
    }
  };
  visit(schema);
  return result;
}

function collectPropertyNames(schema: McpJsonSchema): string[] {
  const names: string[] = [];
  const visit = (current: McpJsonSchema): void => {
    for (const [name, child] of Object.entries(current.properties ?? {})) {
      names.push(name);
      visit(child);
    }
    if (current.items !== undefined) {
      visit(current.items);
    }
  };
  visit(schema);
  return names;
}

function hasNullableType(schema: McpJsonSchema): boolean {
  const type = schema.type;
  return (
    Array.isArray(type) &&
    type.includes("null")
  );
}

describe("PM_MCP_TOOLS catalogue", () => {
  it("exports exactly the 23 MCP tools in order", () => {
    expect(PM_MCP_TOOLS).toHaveLength(23);
    expect(PM_MCP_TOOLS.map((tool) => tool.name)).toEqual([
      ...EXPECTED_TOOL_NAMES,
    ]);
    expect(new Set(PM_MCP_TOOLS.map((tool) => tool.name)).size).toBe(23);
    expect(Object.isFrozen(PM_MCP_TOOLS)).toBe(true);
  });

  it("does not expose publish, discard, policy, expectation-confirmation or SQL tools", () => {
    const names = new Set(PM_MCP_TOOLS.map((tool) => tool.name));
    for (const forbidden of [
      "pm_publish_release",
      "pm_discard_release",
      "pm_update_project_policy",
      "pm_confirm_brief_expectation",
      "pm_delete_entity",
      "pm_execute_sql",
    ]) {
      expect(names.has(forbidden)).toBe(false);
    }
  });

  it("gives every tool non-empty metadata and a strict top-level object schema", () => {
    for (const tool of PM_MCP_TOOLS) {
      expect(tool.title.trim().length).toBeGreaterThan(0);
      expect(tool.description.trim().length).toBeGreaterThan(0);
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(tool.inputSchema.required).toBeDefined();
      const properties = propertiesOf(tool);
      for (const required of tool.inputSchema.required ?? []) {
        expect(Object.prototype.hasOwnProperty.call(properties, required)).toBe(
          true,
        );
      }
    }
  });

  it("sets additionalProperties=false on every nested object schema", () => {
    for (const tool of PM_MCP_TOOLS) {
      for (const schema of collectObjectSchemas(tool.inputSchema)) {
        expect(schema.additionalProperties).toBe(false);
        const properties = schema.properties ?? {};
        for (const required of schema.required ?? []) {
          expect(Object.prototype.hasOwnProperty.call(properties, required)).toBe(
            true,
          );
        }
      }
    }
  });

  it("declares items for every array schema", () => {
    for (const tool of PM_MCP_TOOLS) {
      for (const schema of collectArraySchemas(tool.inputSchema)) {
        expect(schema.items).toBeDefined();
      }
    }
  });

  it("never declares caller-supplied identity or audit fields", () => {
    for (const tool of PM_MCP_TOOLS) {
      const names = collectPropertyNames(tool.inputSchema);
      for (const field of IDENTITY_FIELDS) {
        expect(names).not.toContain(field);
      }
    }
  });

  it("uses the read annotation matrix for read tools", () => {
    for (const name of READ_TOOL_NAMES) {
      expect(getTool(name).annotations).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }
  });

  it("uses the ordinary write annotation matrix and flags terminal transitions as destructive", () => {
    for (const name of EXPECTED_TOOL_NAMES) {
      if (READ_TOOL_NAMES.has(name)) {
        continue;
      }
      expect(getTool(name).annotations).toEqual({
        readOnlyHint: false,
        destructiveHint: DESTRUCTIVE_TOOL_NAMES.has(name),
        idempotentHint: true,
        openWorldHint: false,
      });
    }
    expect(DESTRUCTIVE_TOOL_NAMES.size).toBe(3);
  });

  it("marks pm_transition_brief destructive as the host confirmation guard for terminal states", () => {
    // adopted/rejected are terminal brief states. destructiveHint=true asks the
    // MCP host to confirm; Core remains the owner of transitions and permissions.
    expect(getTool("pm_transition_brief").annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
    for (const name of ["pm_update_brief", "pm_link_brief", "pm_create_item"]) {
      expect(getTool(name).annotations.destructiveHint).toBe(false);
    }
  });

  it("keeps projectId optional but requires write context on every ordinary write", () => {
    expect(ORDINARY_WRITE_TOOL_NAMES).toHaveLength(16);
    for (const name of ORDINARY_WRITE_TOOL_NAMES) {
      const schema = getTool(name).inputSchema;
      expect(schema.required).not.toContain("projectId");
      expect(propertiesOf(getTool(name))).toHaveProperty("projectId");
      expect(schema.required).toContain("expectedRevision");
      expect(schema.required).toContain("idempotencyKey");
      expect(propertiesOf(getTool(name))).toHaveProperty("expectedRevision");
      expect(propertiesOf(getTool(name))).toHaveProperty("idempotencyKey");
    }
  });

  it("keeps bootstrap free of projectId and expectedRevision", () => {
    const bootstrap = getTool("pm_bootstrap_project");
    expect(bootstrap.inputSchema.required).toEqual([
      "name",
      "idempotencyKey",
    ]);
    expect(Object.keys(propertiesOf(bootstrap)).sort()).toEqual([
      "idempotencyKey",
      "name",
      "objective",
    ]);
    expect(propertiesOf(bootstrap)).not.toHaveProperty("projectId");
    expect(propertiesOf(bootstrap)).not.toHaveProperty("expectedRevision");
  });

  it("keeps read tools free of write-only context", () => {
    for (const name of READ_TOOL_NAMES) {
      const properties = propertiesOf(getTool(name));
      expect(properties).toHaveProperty("projectId");
      expect(properties).not.toHaveProperty("expectedRevision");
      expect(properties).not.toHaveProperty("idempotencyKey");
    }
  });

  it("publishes bounded integer and string lengths", () => {
    const expectedRevision = propertiesOf(
      getTool("pm_update_project"),
    )["expectedRevision"];
    expect(expectedRevision).toMatchObject({
      type: "integer",
      minimum: 1,
    });

    const idempotencyKey = propertiesOf(
      getTool("pm_update_project"),
    )["idempotencyKey"];
    expect(idempotencyKey).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: 200,
    });

    const listEntities = propertiesOf(getTool("pm_list_entities"));
    expect(listEntities["limit"]).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 100,
    });
    expect(listEntities["cursor"]).toMatchObject({
      type: "string",
      minLength: 1,
    });
    for (const filter of ["status", "milestoneId", "originBriefId"]) {
      expect(listEntities[filter]).toMatchObject({
        type: "string",
        minLength: 1,
        maxLength: 200,
      });
    }
    expect(listEntities["view"]).toMatchObject({
      type: "string",
      enum: ["full", "summary"],
    });
    expect(propertiesOf(getTool("pm_list_audit_events"))["limit"]).toEqual(
      listEntities["limit"],
    );
  });

  it("restricts entityType to the five supported entity types", () => {
    const expected = ["brief", "item", "milestone", "release", "decision"];
    for (const name of ["pm_get_entity", "pm_list_entities"]) {
      expect(propertiesOf(getTool(name))["entityType"]).toMatchObject({
        type: "string",
        enum: expected,
      });
    }
  });

  it("uses nullable schema types for optional nullable business fields", () => {
    for (const [toolName, field] of [
      ["pm_bootstrap_project", "objective"],
      ["pm_capture_brief", "summary"],
      ["pm_update_brief", "summary"],
      ["pm_link_brief", "milestoneId"],
      ["pm_create_item", "objective"],
      ["pm_create_item", "parentId"],
      ["pm_create_item", "originBriefId"],
      ["pm_create_item", "branch"],
      ["pm_update_item", "objective"],
      ["pm_update_item", "parentId"],
      ["pm_update_item", "branch"],
      ["pm_transition_item", "completion"],
      ["pm_block_item", "reason"],
      ["pm_create_milestone", "objective"],
      ["pm_create_milestone", "targetDate"],
      ["pm_update_milestone", "objective"],
      ["pm_update_milestone", "targetDate"],
      ["pm_prepare_release", "notes"],
    ] as const) {
      const schema = propertiesOf(getTool(toolName))[field];
      if (schema === undefined) {
        throw new Error(`Missing schema for ${toolName}.${field}`);
      }
      expect(hasNullableType(schema)).toBe(true);
    }
  });

  it("uses enum schemas for closed command vocabularies", () => {
    expect(propertiesOf(getTool("pm_transition_brief"))["to"]).toMatchObject({
      enum: ["captured", "discussing", "shaped", "adopted", "parked", "rejected"],
    });
    expect(propertiesOf(getTool("pm_transition_item"))["to"]).toMatchObject({
      enum: ["todo", "in_progress", "done", "cancelled"],
    });
    expect(propertiesOf(getTool("pm_create_item"))["kind"]).toMatchObject({
      enum: ["feature", "task", "bug", "chore", "epic"],
    });
    expect(propertiesOf(getTool("pm_create_item"))["priority"]).toMatchObject({
      enum: ["low", "medium", "high", "urgent"],
    });
    expect(propertiesOf(getTool("pm_record_decision"))["status"]).toMatchObject({
      enum: ["proposed", "accepted", "superseded"],
    });
    const completion = propertiesOf(getTool("pm_transition_item"))["completion"];
    expect(completion?.properties?.["resolution"]).toMatchObject({
      enum: ["completed", "not_required", "duplicate"],
    });
  });

  it("caps dependencies at 100 and uses the shared expectation/acceptance shapes", () => {
    const item = propertiesOf(getTool("pm_create_item"));
    expect(item["dependencies"]).toMatchObject({
      type: "array",
      maxItems: 100,
      items: { type: "string" },
    });
    expect(item["acceptance"]).toMatchObject({
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "description"],
      },
    });
    const expectations = propertiesOf(getTool("pm_capture_brief"))[
      "expectations"
    ];
    expect(expectations).toMatchObject({
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "description", "kind"],
      },
    });
    expect(expectations?.items?.properties?.["kind"]).toMatchObject({
      enum: ["outcome", "constraint", "non_goal"],
    });
  });

  it("keeps item update/create status fields out of the transport schema", () => {
    for (const name of ["pm_create_item", "pm_update_item"]) {
      const properties = propertiesOf(getTool(name));
      expect(properties).not.toHaveProperty("status");
      expect(properties).not.toHaveProperty("blocked");
      expect(properties).not.toHaveProperty("completion");
    }
  });

  it("declares release include/exclude transport shapes without Core partition rules", () => {
    const release = getTool("pm_prepare_release");
    expect(release.inputSchema.required).toEqual([
      "expectedRevision",
      "idempotencyKey",
      "id",
      "milestoneId",
      "version",
      "includedBriefIds",
      "excludedBriefs",
    ]);
    const properties = propertiesOf(release);
    expect(properties["includedBriefIds"]).toMatchObject({
      type: "array",
      items: { type: "string" },
    });
    expect(properties["excludedBriefs"]).toMatchObject({
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["briefId", "reason"],
      },
    });
    expect(
      properties["excludedBriefs"]?.items?.properties?.["reason"],
    ).toMatchObject({ type: "string" });
  });

  it("exposes the entity-version read set on every entity write and the item origin requirement", () => {
    const entityWriteNames = EXPECTED_TOOL_NAMES.filter(
      (name) =>
        name !== "pm_bootstrap_project" &&
        name !== "pm_update_project" &&
        !READ_TOOL_NAMES.has(name),
    );
    expect(entityWriteNames).toHaveLength(15);
    for (const name of entityWriteNames) {
      const schema = propertiesOf(getTool(name))["expectedVersions"];
      if (schema === undefined) {
        throw new Error(`Missing expectedVersions for ${name}`);
      }
      expect(schema).toMatchObject({
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["entityType", "entityId", "version"],
        },
      });
      expect(getTool(name).inputSchema.required).not.toContain(
        "expectedVersions",
      );
    }
    expect(propertiesOf(getTool("pm_update_project"))).not.toHaveProperty(
      "expectedVersions",
    );
    const origin = propertiesOf(getTool("pm_create_item"))["originBriefId"];
    if (origin === undefined) {
      throw new Error("Missing originBriefId schema.");
    }
    expect(hasNullableType(origin)).toBe(true);
    // B072: ownership is correctable after creation, so update accepts it too.
    const destination =
      propertiesOf(getTool("pm_update_item"))["originBriefId"];
    if (destination === undefined) {
      throw new Error("Missing update originBriefId schema.");
    }
    expect(hasNullableType(destination)).toBe(true);
  });

  it("binds the transport-facing registry to the same definitions", () => {
    const application = {} as unknown as McpApplication;
    const errorMapper: McpErrorMapper = () => {
      throw new Error("not used");
    };
    const registry = createPmToolRegistry(application, errorMapper);
    expect(registry.definitions).toBe(PM_MCP_TOOLS);
    expect(registry.definitions).toHaveLength(23);
    expect(typeof registry.call).toBe("function");
  });
});

describe("project context schema (project resolution)", () => {
  it("declares an optional working directory on every project-scoped tool", () => {
    const projectScoped = PM_MCP_TOOLS.filter((definition) =>
      Object.prototype.hasOwnProperty.call(
        definition.inputSchema.properties ?? {},
        "projectId",
      ),
    );
    expect(projectScoped).toHaveLength(22);
    for (const definition of projectScoped) {
      const properties = definition.inputSchema.properties ?? {};
      expect(properties["sourceDirectory"]).toBeDefined();
      expect(properties["sourceDirectory"]?.type).toBe("string");
      expect(definition.inputSchema.required ?? []).not.toContain("projectId");
    }
  });

  it("keeps the bootstrap tool free of project context", () => {
    const bootstrap = PM_MCP_TOOLS.find(
      (definition) => definition.name === "pm_bootstrap_project",
    );
    const properties = bootstrap?.inputSchema.properties ?? {};
    expect(properties).not.toHaveProperty("projectId");
    expect(properties).not.toHaveProperty("sourceDirectory");
  });
});
