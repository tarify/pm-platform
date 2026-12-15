import { describe, expect, it } from "vitest";
import { HttpApiError } from "./errors.js";
import {
  parseBlockItemBody,
  parseBootstrapProjectBody,
  parseCancelMilestoneBody,
  parseCaptureBriefBody,
  parseCreateItemBody,
  parseCreateMilestoneBody,
  parseJsonBodyText,
  parseLinkBriefBody,
  parsePrepareReleaseBody,
  parseRecordDecisionBody,
  parseReleaseStateBody,
  parseSupersedeDecisionBody,
  parseTransitionBriefBody,
  parseTransitionItemBody,
  parseUpdateBriefBody,
  parseUpdateItemBody,
  parseUpdateMilestoneBody,
  parseUpdateProjectBody,
  readEntityListFilter,
  readEntityListView,
  readEntityType,
  readListCursor,
  readListLimit,
  readQueryParameters,
  requireExpectedRevision,
  requireJsonObject,
} from "./validation.js";

function asObject(value: unknown): Record<string, unknown> {
  return requireJsonObject(value, "body");
}

function errorCode(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    if (error instanceof HttpApiError) {
      return error.code;
    }
    throw error;
  }
  throw new Error("Expected a validation error.");
}

describe("strict JSON body parser", () => {
  it("parses nested JSON objects and arrays", () => {
    const value = asObject(
      parseJsonBodyText('{"a":[1,true,null,{"b":"c"}],"d":-1.5e2}'),
    );
    expect(value["d"]).toBe(-150);
    expect(Array.isArray(value["a"])).toBe(true);
  });

  it("rejects duplicate object keys at any depth", () => {
    expect(errorCode(() => parseJsonBodyText('{"a":1,"a":2}'))).toBe(
      "INVALID_JSON",
    );
    expect(
      errorCode(() => parseJsonBodyText('{"outer":{"x":1,"x":1}}')),
    ).toBe("INVALID_JSON");
  });

  it("rejects dangerous prototype keys", () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      expect(errorCode(() => parseJsonBodyText(`{"${key}":{}}`))).toBe(
        "INVALID_JSON",
      );
    }
  });

  it("rejects malformed JSON, trailing content and non-finite numbers", () => {
    for (const text of [
      "{",
      '{"a":1,}',
      "[1,2",
      '{"a":1} trailing',
      '{"a":01}',
      '{"a":1e999}',
      '{"a":NaN}',
      "",
    ]) {
      expect(errorCode(() => parseJsonBodyText(text))).toBe("INVALID_JSON");
    }
  });

  it("rejects excessively nested JSON", () => {
    let text = "{}";
    for (let index = 0; index < 70; index += 1) {
      text = `{"a":${text}}`;
    }
    expect(errorCode(() => parseJsonBodyText(text))).toBe("INVALID_JSON");
  });

  it("rejects non-object top-level JSON as a body", () => {
    expect(errorCode(() => requireJsonObject([1, 2], "body"))).toBe(
      "INVALID_REQUEST",
    );
  });
});

describe("expectedRevision and list parameters", () => {
  it("requires a positive safe integer expectedRevision", () => {
    expect(requireExpectedRevision({ expectedRevision: 3 })).toBe(3);
    for (const value of [undefined, 0, -1, 1.5, "1", null, 2 ** 60]) {
      expect(
        errorCode(() => requireExpectedRevision({ expectedRevision: value })),
      ).toBe("INVALID_REQUEST");
    }
  });

  it("defaults limit to 50 and rejects out-of-range or non-numeric limits", () => {
    expect(readListLimit(undefined)).toBe(50);
    expect(readListLimit("1")).toBe(1);
    expect(readListLimit("100")).toBe(100);
    for (const value of ["0", "101", "-1", "1.5", "01", "abc", ""]) {
      expect(errorCode(() => readListLimit(value))).toBe("INVALID_REQUEST");
    }
  });

  it("passes opaque cursors through and rejects empty/oversized cursors", () => {
    expect(readListCursor("opaque-cursor")).toBe("opaque-cursor");
    expect(readListCursor(undefined)).toBeUndefined();
    expect(errorCode(() => readListCursor(""))).toBe("INVALID_REQUEST");
    expect(errorCode(() => readListCursor("x".repeat(1001)))).toBe(
      "INVALID_REQUEST",
    );
  });

  it("requires a known entity type", () => {
    expect(readEntityType("item")).toBe("item");
    for (const value of [undefined, "project", "ITEM", ""]) {
      expect(errorCode(() => readEntityType(value))).toBe("INVALID_REQUEST");
    }
  });

  it("accepts bounded entity list filters and rejects unsafe shapes", () => {
    expect(readEntityListFilter(undefined, "status")).toBeUndefined();
    expect(readEntityListFilter("adopted", "status")).toBe("adopted");
    expect(readEntityListFilter("M030", "milestoneId")).toBe("M030");
    expect(readEntityListFilter("B057", "originBriefId")).toBe("B057");
    for (const value of [
      "",
      "   ",
      " adopted",
      "adopted ",
      "a".repeat(201),
      "line\nbreak",
      "tab\tvalue",
    ]) {
      expect(errorCode(() => readEntityListFilter(value, "status"))).toBe(
        "INVALID_REQUEST",
      );
    }
  });

  it("restricts the entity list view to full or summary", () => {
    expect(readEntityListView(undefined)).toBeUndefined();
    expect(readEntityListView("full")).toBe("full");
    expect(readEntityListView("summary")).toBe("summary");
    for (const value of ["", "FULL", "compact"]) {
      expect(errorCode(() => readEntityListView(value))).toBe("INVALID_REQUEST");
    }
  });

  it("rejects unknown and repeated query parameters", () => {
    const url = new URL("http://x/v1/p/entities?type=item&limit=2");
    expect(readQueryParameters(url, ["type", "limit"])).toEqual({
      type: "item",
      limit: "2",
    });
    expect(
      errorCode(() =>
        readQueryParameters(
          new URL("http://x/?type=item&foo=1"),
          ["type"],
        ),
      ),
    ).toBe("INVALID_REQUEST");
    expect(
      errorCode(() =>
        readQueryParameters(
          new URL("http://x/?type=item&type=item"),
          ["type"],
        ),
      ),
    ).toBe("INVALID_REQUEST");
  });
});

const FORGED_IDENTITY_FIELDS: Readonly<Record<string, unknown>> = {
  actor: {
    id: "forged",
    kind: "user",
    tenantId: "tenant-forged",
    displayName: "Forged",
    authSubject: "forged",
    createdAt: "2026-12-02T00:00:00.000Z",
    updatedAt: "2026-12-02T00:00:00.000Z",
  },
  actorId: "forged",
  actorKind: "user",
  tenantId: "tenant-forged",
  authSubject: "forged",
  role: "owner",
  allowed: true,
  onBehalfOf: { id: "forged", kind: "user", tenantId: "tenant-forged" },
  requestHash: "deadbeef",
  requestId: "forged",
  correlationId: "forged",
  audit: { actorId: "forged" },
  createdAt: "2026-12-02T00:00:00.000Z",
  updatedAt: "2026-12-02T00:00:00.000Z",
};

interface ParserCase {
  readonly name: string;
  readonly parse: (body: Record<string, unknown>) => unknown;
  readonly body: Readonly<Record<string, unknown>>;
}

const PARSER_CASES: readonly ParserCase[] = [
  {
    name: "bootstrapProject",
    parse: parseBootstrapProjectBody,
    body: { name: "Project" },
  },
  {
    name: "updateProject",
    parse: parseUpdateProjectBody,
    body: { expectedRevision: 1, name: "Renamed" },
  },
  {
    name: "captureBrief",
    parse: parseCaptureBriefBody,
    body: {
      expectedRevision: 1,
      id: "b1",
      title: "Brief",
      statement: "Statement",
    },
  },
  {
    name: "updateBrief",
    parse: parseUpdateBriefBody,
    body: { expectedRevision: 1, title: "Renamed" },
  },
  {
    name: "linkBrief",
    parse: parseLinkBriefBody,
    body: { expectedRevision: 1, itemIds: ["i1"] },
  },
  {
    name: "transitionBrief",
    parse: parseTransitionBriefBody,
    body: { expectedRevision: 1, to: "discussing" },
  },
  {
    name: "createItem",
    parse: parseCreateItemBody,
    body: { expectedRevision: 1, id: "i1", title: "Item" },
  },
  {
    name: "updateItem",
    parse: parseUpdateItemBody,
    body: { expectedRevision: 1, title: "Renamed" },
  },
  {
    name: "transitionItem",
    parse: parseTransitionItemBody,
    body: { expectedRevision: 1, to: "in_progress" },
  },
  {
    name: "blockItem",
    parse: parseBlockItemBody,
    body: { expectedRevision: 1, blocked: true, reason: "Waiting" },
  },
  {
    name: "createMilestone",
    parse: parseCreateMilestoneBody,
    body: { expectedRevision: 1, id: "m1", name: "Milestone" },
  },
  {
    name: "updateMilestone",
    parse: parseUpdateMilestoneBody,
    body: { expectedRevision: 1, name: "Renamed" },
  },
  {
    name: "cancelMilestone",
    parse: parseCancelMilestoneBody,
    body: { expectedRevision: 1 },
  },
  {
    name: "prepareRelease",
    parse: parsePrepareReleaseBody,
    body: {
      expectedRevision: 1,
      id: "r1",
      milestoneId: "m1",
      version: "1.0.0",
      includedItemIds: [],
      excludedItems: [],
    },
  },
  {
    name: "releaseState",
    parse: parseReleaseStateBody,
    body: { expectedRevision: 1 },
  },
  {
    name: "recordDecision",
    parse: parseRecordDecisionBody,
    body: {
      expectedRevision: 1,
      id: "d1",
      title: "Decision",
      rationale: "Because",
      decidedAt: "2026-12-02T00:00:00.000Z",
    },
  },
  {
    name: "supersedeDecision",
    parse: parseSupersedeDecisionBody,
    body: { expectedRevision: 1 },
  },
];

describe("endpoint schemas reject identity forgery and server-owned fields", () => {
  for (const parserCase of PARSER_CASES) {
    for (const [field, value] of Object.entries(FORGED_IDENTITY_FIELDS)) {
      it(`${parserCase.name} rejects ${field}`, () => {
        const body = { ...parserCase.body, [field]: value };
        expect(errorCode(() => parserCase.parse(body))).toBe("INVALID_REQUEST");
      });
    }
  }
});

describe("entity body details", () => {
  it("rejects server-generated completion.closedAt and DB-owned transition dependencies", () => {
    expect(
      errorCode(() =>
        parseTransitionItemBody({
          expectedRevision: 1,
          to: "done",
          completion: {
            resolution: "completed",
            evidenceRefs: ["proof"],
            closedAt: "2026-12-02T00:00:00.000Z",
          },
        }),
      ),
    ).toBe("INVALID_REQUEST");
    expect(
      errorCode(() =>
        parseTransitionItemBody({
          expectedRevision: 1,
          to: "done",
          dependencies: [{ id: "i2", status: "done" }],
        }),
      ),
    ).toBe("INVALID_REQUEST");
  });

  it("rejects create/update item status, blocked and completion fields", () => {
    for (const field of ["status", "blocked", "completion"]) {
      expect(
        errorCode(() =>
          parseCreateItemBody({
            expectedRevision: 1,
            id: "i1",
            title: "Item",
            [field]: field === "blocked" ? true : "todo",
          }),
        ),
      ).toBe("INVALID_REQUEST");
      expect(
        errorCode(() =>
          parseUpdateItemBody({
            expectedRevision: 1,
            [field]: field === "blocked" ? true : "todo",
          }),
        ),
      ).toBe("INVALID_REQUEST");
    }
  });

  it("rejects server-owned brief fields and budget/timestamp fields", () => {
    for (const field of ["status", "createdAt", "updatedAt", "itemIds"]) {
      expect(
        errorCode(() =>
          parseCaptureBriefBody({
            expectedRevision: 1,
            id: "b1",
            title: "Brief",
            statement: "Statement",
            [field]: field === "itemIds" ? [] : "captured",
          }),
        ),
      ).toBe("INVALID_REQUEST");
    }
  });

  it("rejects a release body without the exact partition arrays", () => {
    expect(
      errorCode(() =>
        parsePrepareReleaseBody({
          expectedRevision: 1,
          id: "r1",
          milestoneId: "m1",
          version: "1.0.0",
          excludedItems: [],
        }),
      ),
    ).toBe("INVALID_REQUEST");
    expect(
      errorCode(() =>
        parsePrepareReleaseBody({
          expectedRevision: 1,
          id: "r1",
          milestoneId: "m1",
          version: "1.0.0",
          includedItemIds: [],
        }),
      ),
    ).toBe("INVALID_REQUEST");
  });

  it("preserves absent/null semantics for nullable patch fields", () => {
    const absent = parseUpdateItemBody({ expectedRevision: 1 });
    expect("objective" in absent).toBe(false);
    const cleared = parseUpdateItemBody({
      expectedRevision: 1,
      objective: null,
    });
    expect(cleared.objective).toBeNull();
  });

  it("accepts a bootstrap objective of null or a string and rejects a client project id", () => {
    expect(parseBootstrapProjectBody({ name: "P", objective: null })).toEqual({
      name: "P",
      objective: null,
    });
    expect(
      parseBootstrapProjectBody({ name: "P", objective: "Go" }).objective,
    ).toBe("Go");
    expect(
      errorCode(() =>
        parseBootstrapProjectBody({ id: "client-id", name: "P" }),
      ),
    ).toBe("INVALID_REQUEST");
  });

  it("rejects NUL and isolated surrogates in JSON strings but accepts a valid pair", () => {
    expect(errorCode(() => parseJsonBodyText('{"a":"x\\u0000y"}'))).toBe(
      "INVALID_JSON",
    );
    expect(errorCode(() => parseJsonBodyText('{"a":"\\ud800"}'))).toBe(
      "INVALID_JSON",
    );
    expect(errorCode(() => parseJsonBodyText('{"a":"\\udc00"}'))).toBe(
      "INVALID_JSON",
    );
    expect(errorCode(() => parseJsonBodyText('{"a":"\\ud800x"}'))).toBe(
      "INVALID_JSON",
    );
    const pair = asObject(parseJsonBodyText('{"a":"\\ud83d\\ude00"}'));
    expect(pair["a"]).toBe("\u{1F600}");
    const rawPair = asObject(parseJsonBodyText('{"a":"\u{1F600}"}'));
    expect(rawPair["a"]).toBe("\u{1F600}");
  });

  it("caps Item dependencies at 100", () => {
    const dependencies = Array.from(
      { length: 100 },
      (_, index) => `item-${String(index)}`,
    );
    expect(
      parseCreateItemBody({
        expectedRevision: 1,
        id: "item-x",
        title: "Item",
        dependencies,
      }).dependencies,
    ).toHaveLength(100);
    for (const parse of [parseCreateItemBody, parseUpdateItemBody]) {
      expect(
        errorCode(() =>
          parse({
            expectedRevision: 1,
            ...(parse === parseCreateItemBody
              ? { id: "item-x", title: "Item" }
              : {}),
            dependencies: [...dependencies, "item-100"],
          }),
        ),
      ).toBe("INVALID_REQUEST");
    }
  });
});
describe("entity-version expectedVersions parsing", () => {
  it("maps entity version entries and originBriefId on entity writes", () => {
    const expectedVersions = [
      { entityType: "brief", entityId: "b1", version: 2 },
      { entityType: "item", entityId: "i1", version: 5 },
    ];
    const parsed = parseCreateItemBody({
      expectedRevision: 1,
      id: "i2",
      title: "Item",
      originBriefId: "b1",
      expectedVersions,
    });
    expect(parsed.expectedVersions).toEqual(expectedVersions);
    expect(parsed.originBriefId).toBe("b1");
    expect(
      parseReleaseStateBody({ expectedRevision: 1, expectedVersions })
        .expectedVersions,
    ).toEqual(expectedVersions);
  });

  it("rejects malformed read sets", () => {
    const base = { expectedRevision: 1, id: "i2", title: "Item" };
    for (const value of [
      null,
      "x",
      {},
      [null],
      [{ entityType: "unknown", entityId: "x", version: 1 }],
      [{ entityType: "item", entityId: "x", version: 0 }],
      [{ entityType: "item", entityId: "x", version: 1.5 }],
      [{ entityType: "item", entityId: "x", version: 1, extra: true }],
      [{ entityType: "item", entityId: "", version: 1 }],
    ]) {
      expect(
        errorCode(() =>
          parseCreateItemBody({ ...base, expectedVersions: value }),
        ),
      ).toBe("INVALID_REQUEST");
    }
  });
});
