/**
 * Strict argument validation tests (MCP).
 *
 * These tests exercise the schema validator directly: unknown and identity
 * fields, prototype-key safety, finite numbers, integer bounds, enums,
 * nullable values, array bounds, string safety and the idempotency-key rule.
 */
import { describe, expect, it } from "vitest";
import { PM_MCP_TOOLS } from "./tools.js";
import {
  assertEntityListFilterValue,
  McpRequestValidationError,
  invalidRequest,
  validateToolArguments,
} from "./validation.js";
import type { McpJsonObject, McpJsonSchema } from "./types.js";

function schemaOf(name: string): McpJsonSchema {
  const tool = PM_MCP_TOOLS.find((definition) => definition.name === name);
  if (tool === undefined) {
    throw new Error(`Missing tool definition: ${name}`);
  }
  return tool.inputSchema;
}

function expectInvalid(run: () => unknown): McpRequestValidationError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(McpRequestValidationError);
    const validationError = error as McpRequestValidationError;
    expect(validationError.code).toBe("INVALID_REQUEST");
    return validationError;
  }
  throw new Error("Expected the arguments to be rejected.");
}

function hasOwn(object: McpJsonObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

const validUpdateProject: McpJsonObject = {
  projectId: "prj_1",
  expectedRevision: 3,
  idempotencyKey: "key-1",
  name: "Updated",
};

const validCaptureBrief: McpJsonObject = {
  projectId: "prj_1",
  expectedRevision: 2,
  idempotencyKey: "key-2",
  id: "brief-1",
  title: "Title",
  statement: "Statement",
  expectations: [
    { id: "exp-1", description: "Outcome", kind: "outcome" },
  ],
};

describe("validateToolArguments", () => {
  it("returns a fresh normalized object for valid arguments", () => {
    const validated = validateToolArguments(
      schemaOf("pm_capture_brief"),
      validCaptureBrief,
    );
    expect(validated).toEqual(validCaptureBrief);
    expect(validated).not.toBe(validCaptureBrief);
    expect(validated["expectations"]).not.toBe(validCaptureBrief["expectations"]);
  });

  it("preserves nullable null values and omitted optional fields", () => {
    const withNull = validateToolArguments(schemaOf("pm_update_brief"), {
      projectId: "prj_1",
      briefId: "brief-1",
      expectedRevision: 1,
      idempotencyKey: "key",
      summary: null,
    });
    expect(hasOwn(withNull, "summary")).toBe(true);
    expect(withNull["summary"]).toBeNull();
    expect(hasOwn(withNull, "title")).toBe(false);

    const omitted = validateToolArguments(schemaOf("pm_update_brief"), {
      projectId: "prj_1",
      briefId: "brief-1",
      expectedRevision: 1,
      idempotencyKey: "key",
    });
    expect(hasOwn(omitted, "summary")).toBe(false);
  });

  it("treats an explicitly undefined optional value as omitted", () => {
    const validated = validateToolArguments(schemaOf("pm_update_brief"), {
      projectId: "prj_1",
      briefId: "brief-1",
      expectedRevision: 1,
      idempotencyKey: "key",
      summary: undefined,
    });
    expect(hasOwn(validated, "summary")).toBe(false);
  });

  it("rejects unknown top-level fields and reports the field", () => {
    const error = expectInvalid(() =>
      validateToolArguments(schemaOf("pm_update_project"), {
        ...validUpdateProject,
        surprise: true,
      }),
    );
    expect(error.field).toBe("surprise");
    expect(error.message).toContain("unsupported field");
  });

  it("does not echo unsafe key text in error metadata", () => {
    const spaced = expectInvalid(() =>
      validateToolArguments(schemaOf("pm_get_project"), {
        projectId: "prj_1",
        "bad key": true,
      }),
    );
    expect(spaced.field).toBeUndefined();
    expect(spaced.message).not.toContain("bad key");

    const nulKey = JSON.parse(
      '{"projectId":"prj_1","bad\\u0000key":true}',
    ) as McpJsonObject;
    const nul = expectInvalid(() =>
      validateToolArguments(schemaOf("pm_get_project"), nulKey),
    );
    expect(nul.field).toBeUndefined();
    expect(nul.message).not.toContain("bad");
  });

  it("rejects caller-supplied identity and audit fields", () => {
    for (const field of [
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
    ]) {
      const error = expectInvalid(() =>
        validateToolArguments(schemaOf("pm_update_project"), {
          ...validUpdateProject,
          [field]: "forged",
        }),
      );
      expect(error.field).toBe(field);
      expect(error.message).toContain("identity");
    }
  });

  it("rejects identity fields nested inside array item objects", () => {
    const error = expectInvalid(() =>
      validateToolArguments(schemaOf("pm_capture_brief"), {
        ...validCaptureBrief,
        expectations: [
          {
            id: "exp-1",
            description: "Outcome",
            kind: "outcome",
            role: "owner",
          },
        ],
      }),
    );
    expect(error.field).toBe("expectations[0].role");
  });

  it("rejects unknown fields inside nested objects", () => {
    const error = expectInvalid(() =>
      validateToolArguments(schemaOf("pm_create_item"), {
        projectId: "prj_1",
        expectedRevision: 1,
        idempotencyKey: "key",
        id: "item-1",
        title: "Item",
        acceptance: [{ id: "a1", description: "Works", status: "done" }],
      }),
    );
    expect(error.field).toBe("acceptance[0].status");
  });

  it("rejects dangerous prototype keys without polluting Object.prototype", () => {
    const parsed = JSON.parse(
      '{"projectId":"prj_1","entityType":"brief","entityId":"brief-1","__proto__":{"polluted":true}}',
    ) as McpJsonObject;
    const error = expectInvalid(() =>
      validateToolArguments(schemaOf("pm_get_entity"), parsed),
    );
    expect(error.code).toBe("INVALID_REQUEST");
    expect(
      ({} as Record<string, unknown>)["polluted"],
    ).toBeUndefined();

    const constructorKey = expectInvalid(() =>
      validateToolArguments(schemaOf("pm_get_entity"), {
        projectId: "prj_1",
        entityType: "brief",
        entityId: "brief-1",
        constructor: { prototype: { polluted: true } },
      }),
    );
    expect(constructorKey.code).toBe("INVALID_REQUEST");
  });

  it("rejects objects that are not plain JSON objects", () => {
    class FakeArguments {
      readonly projectId = "prj_1";
      readonly entityType = "brief";
      readonly entityId = "brief-1";
    }
    const classError = expectInvalid(() =>
      validateToolArguments(schemaOf("pm_get_entity"), new FakeArguments()),
    );
    expect(classError.field).toBe("arguments");

    const inherited = Object.assign(Object.create({ inherited: true }), {
      projectId: "prj_1",
      entityType: "brief",
      entityId: "brief-1",
    }) as McpJsonObject;
    expectInvalid(() =>
      validateToolArguments(schemaOf("pm_get_entity"), inherited),
    );
  });

  it("rejects symbol keys", () => {
    const symbol = Symbol("hidden");
    const args = {
      ...validUpdateProject,
      [symbol]: "hidden",
    } as McpJsonObject;
    expectInvalid(() =>
      validateToolArguments(schemaOf("pm_update_project"), args),
    );
  });

  it("rejects NaN, Infinity, fractions and out-of-range revisions", () => {
    for (const expectedRevision of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      1.5,
      0,
      -1,
      "1",
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      const error = expectInvalid(() =>
        validateToolArguments(schemaOf("pm_update_project"), {
          ...validUpdateProject,
          expectedRevision,
        }),
      );
      expect(error.field).toBe("expectedRevision");
    }
  });

  it("enforces bounded integer list limits", () => {
    for (const limit of [0, 101, 1.5, -1, "10", Number.NaN]) {
      const error = expectInvalid(() =>
        validateToolArguments(schemaOf("pm_list_entities"), {
          projectId: "prj_1",
          entityType: "brief",
          limit,
        }),
      );
      expect(error.field).toBe("limit");
    }
    const accepted = validateToolArguments(schemaOf("pm_list_entities"), {
      projectId: "prj_1",
      entityType: "brief",
      limit: 100,
    });
    expect(accepted["limit"]).toBe(100);
  });

  it("enforces the entity list filter string shape", () => {
    expect(assertEntityListFilterValue("adopted", "status")).toBe("adopted");
    expect(assertEntityListFilterValue("M030", "milestoneId")).toBe("M030");
    for (const value of [
      "",
      " adopted",
      "adopted ",
      "a".repeat(201),
      "line\nbreak",
      "tab\tvalue",
    ]) {
      const error = expectInvalid(() =>
        assertEntityListFilterValue(value, "status"),
      );
      expect(error.field).toBe("status");
    }
  });

  it("accepts only full or summary for the entity list view", () => {
    expect(
      validateToolArguments(schemaOf("pm_list_entities"), {
        projectId: "prj_1",
        entityType: "brief",
        view: "summary",
      })["view"],
    ).toBe("summary");
    for (const view of ["compact", "FULL", "", 1, null]) {
      const error = expectInvalid(() =>
        validateToolArguments(schemaOf("pm_list_entities"), {
          projectId: "prj_1",
          entityType: "brief",
          view,
        }),
      );
      expect(error.field).toBe("view");
    }
  });

  it("enforces the 1-200 character idempotency key with no surrounding whitespace", () => {
    for (const idempotencyKey of [
      "",
      " key",
      "key ",
      "key\n",
      "  ",
      "k".repeat(201),
    ]) {
      const error = expectInvalid(() =>
        validateToolArguments(schemaOf("pm_update_project"), {
          ...validUpdateProject,
          idempotencyKey,
        }),
      );
      expect(error.field).toBe("idempotencyKey");
    }

    const accepted = validateToolArguments(schemaOf("pm_update_project"), {
      ...validUpdateProject,
      idempotencyKey: `k${"x".repeat(198)}`,
    });
    expect((accepted["idempotencyKey"] as string).length).toBe(199);
    const withInnerSpace = validateToolArguments(
      schemaOf("pm_update_project"),
      { ...validUpdateProject, idempotencyKey: "a b" },
    );
    expect(withInnerSpace["idempotencyKey"]).toBe("a b");
  });

  it("enforces opaque cursor bounds", () => {
    for (const cursor of ["", "c".repeat(1001)]) {
      const error = expectInvalid(() =>
        validateToolArguments(schemaOf("pm_list_audit_events"), {
          projectId: "prj_1",
          cursor,
        }),
      );
      expect(error.field).toBe("cursor");
    }
    const accepted = validateToolArguments(schemaOf("pm_list_audit_events"), {
      projectId: "prj_1",
      cursor: "c".repeat(1000),
    });
    expect((accepted["cursor"] as string).length).toBe(1000);
  });

  it("enforces non-empty required strings", () => {
    const projectError = expectInvalid(() =>
      validateToolArguments(schemaOf("pm_get_project"), { projectId: "" }),
    );
    expect(projectError.field).toBe("projectId");

    const titleError = expectInvalid(() =>
      validateToolArguments(schemaOf("pm_capture_brief"), {
        ...validCaptureBrief,
        title: "",
      }),
    );
    expect(titleError.field).toBe("title");
  });

  it("enforces closed enum vocabularies", () => {
    const cases: readonly [string, McpJsonObject, string][] = [
      [
        "pm_get_entity",
        { projectId: "prj_1", entityType: "project", entityId: "x" },
        "entityType",
      ],
      [
        "pm_transition_brief",
        {
          projectId: "prj_1",
          briefId: "b1",
          expectedRevision: 1,
          idempotencyKey: "k",
          to: "published",
        },
        "to",
      ],
      [
        "pm_create_item",
        {
          projectId: "prj_1",
          expectedRevision: 1,
          idempotencyKey: "k",
          id: "i1",
          title: "Item",
          kind: "story",
        },
        "kind",
      ],
      [
        "pm_transition_item",
        {
          projectId: "prj_1",
          itemId: "i1",
          expectedRevision: 1,
          idempotencyKey: "k",
          to: "done",
          completion: { resolution: "skipped", evidenceRefs: [] },
        },
        "completion.resolution",
      ],
      [
        "pm_record_decision",
        {
          projectId: "prj_1",
          expectedRevision: 1,
          idempotencyKey: "k",
          id: "d1",
          title: "Decision",
          rationale: "Because",
          decidedAt: "2026-01-01T00:00:00.000Z",
          status: "done",
        },
        "status",
      ],
    ];
    for (const [toolName, args, field] of cases) {
      const error = expectInvalid(() =>
        validateToolArguments(schemaOf(toolName), args),
      );
      expect(error.field).toBe(field);
    }
  });

  it("enforces array item shapes and the dependencies cap", () => {
    const tooMany = Array.from({ length: 101 }, (_, index) => `item-${String(index)}`);
    const capError = expectInvalid(() =>
      validateToolArguments(schemaOf("pm_create_item"), {
        projectId: "prj_1",
        expectedRevision: 1,
        idempotencyKey: "k",
        id: "item-1",
        title: "Item",
        dependencies: tooMany,
      }),
    );
    expect(capError.field).toBe("dependencies");

    const accepted = validateToolArguments(schemaOf("pm_create_item"), {
      projectId: "prj_1",
      expectedRevision: 1,
      idempotencyKey: "k",
      id: "item-1",
      title: "Item",
      dependencies: tooMany.slice(0, 100),
    });
    expect(accepted["dependencies"]).toHaveLength(100);

    const itemError = expectInvalid(() =>
      validateToolArguments(schemaOf("pm_create_item"), {
        projectId: "prj_1",
        expectedRevision: 1,
        idempotencyKey: "k",
        id: "item-1",
        title: "Item",
        dependencies: ["ok", 42],
      }),
    );
    expect(itemError.field).toBe("dependencies[1]");
  });

  it("enforces nullable field types", () => {
    const summaryError = expectInvalid(() =>
      validateToolArguments(schemaOf("pm_update_brief"), {
        projectId: "prj_1",
        briefId: "b1",
        expectedRevision: 1,
        idempotencyKey: "k",
        summary: 42,
      }),
    );
    expect(summaryError.field).toBe("summary");

    const completionError = expectInvalid(() =>
      validateToolArguments(schemaOf("pm_transition_item"), {
        projectId: "prj_1",
        itemId: "i1",
        expectedRevision: 1,
        idempotencyKey: "k",
        to: "done",
        completion: { resolution: "completed" },
      }),
    );
    expect(completionError.field).toBe("completion.evidenceRefs");

    const completionAccepted = validateToolArguments(
      schemaOf("pm_transition_item"),
      {
        projectId: "prj_1",
        itemId: "i1",
        expectedRevision: 1,
        idempotencyKey: "k",
        to: "done",
        completion: null,
      },
    );
    expect(completionAccepted["completion"]).toBeNull();
  });

  it("rejects NUL characters and isolated UTF-16 surrogates", () => {
    for (const title of ["bad\u0000title", "\ud800", "\udc00", "a\ud800b"]) {
      const error = expectInvalid(() =>
        validateToolArguments(schemaOf("pm_capture_brief"), {
          ...validCaptureBrief,
          title,
        }),
      );
      expect(error.field).toBe("title");
    }
    const accepted = validateToolArguments(schemaOf("pm_capture_brief"), {
      ...validCaptureBrief,
      title: "emoji \ud83d\ude00",
    });
    expect(accepted["title"]).toBe("emoji \ud83d\ude00");
  });

  it("rejects non-object argument roots", () => {
    for (const args of [null, [], "arguments", 42]) {
      const error = expectInvalid(() =>
        validateToolArguments(schemaOf("pm_get_project"), args),
      );
      expect(error.field).toBe("arguments");
    }
  });

  it("rejects non-JSON values instead of silently coercing them", () => {
    const error = expectInvalid(() =>
      validateToolArguments(schemaOf("pm_update_project"), {
        ...validUpdateProject,
        name: () => "not json",
      }),
    );
    expect(error.field).toBe("name");
  });

  it("does not mutate the supplied arguments", () => {
    const args: McpJsonObject = {
      projectId: "prj_1",
      expectedRevision: 1,
      idempotencyKey: "key",
      id: "item-1",
      title: "Item",
      acceptance: [{ id: "a1", description: "Works" }],
    };
    const snapshot = JSON.stringify(args);
    validateToolArguments(schemaOf("pm_create_item"), args);
    expect(JSON.stringify(args)).toBe(snapshot);
  });

  it("exposes the validation error shape used by the executor", () => {
    const error = invalidRequest("bad field", "field-a");
    expect(error).toBeInstanceOf(McpRequestValidationError);
    expect(error.code).toBe("INVALID_REQUEST");
    expect(error.message).toBe("bad field");
    expect(error.field).toBe("field-a");
  });
});
