/**
 * I011 built MCP package contracts.
 *
 * Runs against the built `@pm-platform/mcp` public root (dist), not source, so
 * it verifies the exact runtime surface and the 20 tool definitions that an
 * MCP host actually sees.
 */
import { describe, expect, it } from "vitest";
import * as mcp from "@pm-platform/mcp";
import type { McpJsonSchema, McpToolDefinition } from "@pm-platform/mcp";

const RUNTIME_EXPORTS = [
  "MCP_LATEST_PROTOCOL_VERSION",
  "MCP_SERVER_INFO",
  "PM_MCP_TOOLS",
  "SUPPORTED_MCP_PROTOCOL_VERSIONS",
  "createMcpHttpServer",
  "createMcpRequestHandler",
  "createMcpStdioServer",
  "createPmToolRegistry",
  "isSupportedMcpProtocolVersion",
  "resolveMcpProtocolVersion",
] as const;

const TOOL_NAMES = [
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

/**
 * Fields that must never be accepted through a tool input schema: identity,
 * authorization, audit, request/correlation and hash values are always derived
 * server-side (MCP).
 */
const FORBIDDEN_INPUT_PROPERTIES = new Set<string>([
  "actor",
  "actorId",
  "actorKind",
  "tenantId",
  "authSubject",
  "principal",
  "principalId",
  "role",
  "roles",
  "allowed",
  "onBehalfOf",
  "audit",
  "auditContext",
  "clientId",
  "requestId",
  "correlationId",
  "requestHash",
  "commandHash",
  "events",
  "details",
  "auditDetails",
  "rawQuery",
  "sql",
]);

const READ_ONLY_TOOLS = new Set<string>([
  "pm_get_project",
  "pm_get_entity",
  "pm_list_entities",
  "pm_list_audit_events",
  "pm_list_brief_entries",
  "pm_list_entity_history",
]);

/**
 * State-machine commands that remove or permanently close a value are marked
 * destructive; all other writes are reversible/ordinary.
 */
const DESTRUCTIVE_TOOLS = new Set<string>([
  // adopted/rejected are terminal Brief states and require host confirmation.
  "pm_transition_brief",
  "pm_cancel_milestone",
  "pm_supersede_decision",
]);

function collectPropertyNames(
  schema: McpJsonSchema,
  output: Set<string>,
): void {
  for (const [name, child] of Object.entries(schema.properties ?? {})) {
    output.add(name);
    collectPropertyNames(child, output);
  }
  if (schema.items !== undefined) {
    collectPropertyNames(schema.items, output);
  }
}

describe("I011 built MCP public root", () => {
  it("exposes exactly the protocol, transport and registry runtime surface", () => {
    expect(Object.keys(mcp).sort()).toEqual([...RUNTIME_EXPORTS].sort());
    expect(mcp.MCP_LATEST_PROTOCOL_VERSION).toBe("2025-06-18");
    expect(mcp.SUPPORTED_MCP_PROTOCOL_VERSIONS).toEqual([
      "2024-11-05",
      "2025-03-26",
      "2025-06-18",
    ]);
    for (const name of [
      "createPmToolRegistry",
      "createMcpRequestHandler",
      "createMcpHttpServer",
      "createMcpStdioServer",
    ] as const) {
      expect(typeof mcp[name]).toBe("function");
    }
    expect(Array.isArray(mcp.PM_MCP_TOOLS)).toBe(true);
    // No raw SQL, Storage or Server re-export may leak through this root.
    expect("rawQuery" in mcp).toBe(false);
    expect("PostgresStorage" in mcp).toBe(false);
    expect("PmApplication" in mcp).toBe(false);
  });

  it("publishes exactly the MCP tool definitions", () => {
    const tools: readonly McpToolDefinition[] = mcp.PM_MCP_TOOLS;
    expect(tools).toHaveLength(TOOL_NAMES.length);
    expect(tools.map((tool) => tool.name).sort()).toEqual([...TOOL_NAMES].sort());
    expect(new Set(tools.map((tool) => tool.name)).size).toBe(TOOL_NAMES.length);

    for (const tool of tools) {
      expect(tool.title.length).toBeGreaterThan(0);
      expect(tool.description.length).toBeGreaterThan(0);
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.inputSchema.properties).toBeTypeOf("object");
      // Unknown fields (including forged identity fields) must be rejected by
      // the transport schema rather than silently ignored.
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(tool.annotations.readOnlyHint).toBeTypeOf("boolean");
      expect(tool.annotations.destructiveHint).toBeTypeOf("boolean");
      expect(tool.annotations.idempotentHint).toBeTypeOf("boolean");
      expect(tool.annotations.openWorldHint).toBeTypeOf("boolean");
      // PM tools only touch the injected application; none is globally open.
      expect(tool.annotations.destructiveHint).toBe(
        DESTRUCTIVE_TOOLS.has(tool.name),
      );
      expect(tool.annotations.openWorldHint).toBe(false);
      expect(tool.annotations.readOnlyHint).toBe(READ_ONLY_TOOLS.has(tool.name));
    }
  });

  it("never exposes owner-only or unimplemented surfaces as tools", () => {
    const names = mcp.PM_MCP_TOOLS.map((tool) => tool.name);
    for (const name of names) {
      expect(name).toMatch(/^pm_[a-z_]+$/u);
      expect(name).not.toMatch(
        /publish|discard|policy|confirm|expectation|raw_query|rawquery|delete|membership|outbox/iu,
      );
    }
    for (const forbidden of [
      "pm_publish_release",
      "pm_discard_release",
      "pm_update_project_policy",
      "pm_confirm_brief_expectation",
      "pm_raw_query",
    ]) {
      expect(names).not.toContain(forbidden);
    }
  });

  it("never accepts identity, authorization, audit or hash fields in any schema", () => {
    for (const tool of mcp.PM_MCP_TOOLS) {
      const propertyNames = new Set<string>();
      collectPropertyNames(tool.inputSchema, propertyNames);
      for (const name of propertyNames) {
        expect(
          FORBIDDEN_INPUT_PROPERTIES.has(name),
          `${tool.name} must not accept identity/audit field ${name}`,
        ).toBe(false);
      }
      // Every declared property must be reachable from the root definition;
      // required entries must be declared properties.
      for (const required of tool.inputSchema.required ?? []) {
        expect(propertyNames.has(required)).toBe(true);
      }
    }
  });

  it("keeps every write tool schema free of server-derived fields", () => {
    // Spot-check the most security-sensitive write schemas directly.
    const byName = new Map(
      mcp.PM_MCP_TOOLS.map((tool) => [tool.name, tool] as const),
    );
    const capture = byName.get("pm_capture_brief");
    expect(capture?.inputSchema.required).toEqual(
      expect.arrayContaining(["expectedRevision", "idempotencyKey"]),
    );
    expect(capture?.inputSchema.properties).toHaveProperty("projectId");
    const release = byName.get("pm_prepare_release");
    expect(release?.inputSchema.required).toEqual(
      expect.arrayContaining([
        "expectedRevision",
        "idempotencyKey",
        "milestoneId",
        "includedBriefIds",
        "excludedBriefs",
      ]),
    );
    expect(release?.inputSchema.properties).toHaveProperty("projectId");
    const bootstrap = byName.get("pm_bootstrap_project");
    expect(bootstrap?.inputSchema.required).toEqual(
      expect.arrayContaining(["idempotencyKey"]),
    );
    // The client cannot choose a bootstrap project id; Server derives it.
    expect(bootstrap?.inputSchema.properties).not.toHaveProperty("projectId");
    expect(bootstrap?.inputSchema.properties).not.toHaveProperty("id");
  });
});