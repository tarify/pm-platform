import { describe, expect, expectTypeOf, it } from "vitest";
import { DomainError } from "./common.js";
import {
  type Brief,
  type BriefExpectation,
  type BriefStatus,
  type CaptureBriefInput,
  type UpdateBriefPatch,
  appendBriefItem,
  briefContentChanges,
  briefLinkChanges,
  captureBrief,
  linkBrief,
  transitionBrief,
  updateBrief,
} from "./brief.js";

const CREATED_AT = "2026-12-02T10:00:00.000Z";
const UPDATED_AT = "2026-12-02T11:00:00.250Z";

function expectDomainError(
  action: () => unknown,
  code: string,
  field?: string,
): void {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DomainError);
  if (!(caught instanceof DomainError)) {
    throw new Error(`Expected DomainError with code ${code}.`);
  }
  expect(caught.code).toBe(code);
  if (field !== undefined) {
    expect(caught.field).toBe(field);
  }
}

function makeCaptureInput(
  overrides: Partial<CaptureBriefInput> = {},
): CaptureBriefInput {
  const base: CaptureBriefInput = {
    id: "brief-1",
    title: "Capture the problem",
    statement: "  Preserve this statement verbatim.\n",
    createdAt: CREATED_AT,
  };
  return Object.assign({}, base, overrides);
}

function makeBrief(overrides: Partial<Brief> = {}): Brief {
  const base: Brief = {
    id: "brief-1",
    title: "Capture the problem",
    statement: "  Preserve this statement verbatim.\n",
    summary: null,
    status: "captured",
    expectations: [],
    itemIds: [],
    decisionIds: [],
    milestoneId: null,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
  };
  return Object.assign({}, base, overrides);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
    Object.freeze(value);
  }
  return value;
}

describe("captureBrief", () => {
  it("captures a minimal brief in the captured state", () => {
    const brief = captureBrief(makeCaptureInput());

    expect(brief).toEqual({
      id: "brief-1",
      title: "Capture the problem",
      statement: "  Preserve this statement verbatim.\n",
      summary: null,
      status: "captured",
      expectations: [],
      itemIds: [],
      decisionIds: [],
      milestoneId: null,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
    });
  });

  it("normalizes display text while preserving the statement verbatim", () => {
    const expectations: readonly BriefExpectation[] = [
      { id: "exp-1", description: "  Outcome text  ", kind: "outcome" },
      { id: "exp-2", description: " Constraint text ", kind: "constraint" },
      { id: "exp-3", description: "Non-goal text", kind: "non_goal" },
    ];
    const input = makeCaptureInput({
      title: "  Title  ",
      summary: "  Summary  ",
      expectations,
    });
    const brief = captureBrief(input);

    expect(brief.title).toBe("Title");
    expect(brief.summary).toBe("Summary");
    expect(brief.statement).toBe(input.statement);
    expect(brief.expectations).toEqual([
      { id: "exp-1", description: "Outcome text", kind: "outcome" },
      { id: "exp-2", description: "Constraint text", kind: "constraint" },
      { id: "exp-3", description: "Non-goal text", kind: "non_goal" },
    ]);
    expect(brief.expectations).not.toBe(expectations);
  });

  it("rejects invalid mandatory fields", () => {
    expectDomainError(
      () => captureBrief(makeCaptureInput({ id: " brief-1" })),
      "INVALID_ID",
      "id",
    );
    expectDomainError(
      () => captureBrief(makeCaptureInput({ title: "   " })),
      "INVALID_TEXT",
      "title",
    );
    expectDomainError(
      () => captureBrief(makeCaptureInput({ statement: " \n\t " })),
      "INVALID_TEXT",
      "statement",
    );
    expectDomainError(
      () => captureBrief(makeCaptureInput({ summary: "  " })),
      "INVALID_TEXT",
      "summary",
    );
    expectDomainError(
      () =>
        captureBrief(
          makeCaptureInput({ createdAt: "2026-12-02T10:00:00+08:00" }),
        ),
      "INVALID_UTC_TIMESTAMP",
      "createdAt",
    );
  });

  it("rejects duplicate and malformed expectations", () => {
    expectDomainError(
      () =>
        captureBrief(
          makeCaptureInput({
            expectations: [
              { id: "exp-1", description: "One", kind: "outcome" },
              { id: "exp-1", description: "Two", kind: "outcome" },
            ],
          }),
        ),
      "DUPLICATE_ID",
      "expectations",
    );
    expectDomainError(
      () =>
        captureBrief(
          makeCaptureInput({
            expectations: [{ id: "exp-1", description: "", kind: "outcome" }],
          }),
        ),
      "INVALID_TEXT",
      "expectations[0].description",
    );
    expectDomainError(
      () =>
        captureBrief(
          makeCaptureInput({
            expectations: [
              {
                id: "exp-1",
                description: "One",
                kind: "bogus" as BriefExpectation["kind"],
              },
            ],
          }),
        ),
      "INVALID_CHOICE",
      "expectations[0].kind",
    );
    expectDomainError(
      () =>
        captureBrief(
          makeCaptureInput({
            expectations: "none" as unknown as readonly BriefExpectation[],
          }),
        ),
      "INVALID_EXPECTATIONS",
      "expectations",
    );
  });

  it("does not mutate its input", () => {
    const expectations: readonly BriefExpectation[] = [
      { id: "exp-1", description: "One", kind: "outcome" },
    ];
    const input = deepFreeze(makeCaptureInput({ expectations }));
    const brief = captureBrief(input);

    expect(input.expectations).toEqual(expectations);
    expect(brief.expectations).not.toBe(expectations);
    expect(brief.expectations[0]).not.toBe(expectations[0]);
  });
});

describe("updateBrief", () => {
  it("updates title, summary and expectations while keeping the statement", () => {
    const original = makeBrief({
      summary: "Old summary",
      expectations: [{ id: "exp-1", description: "Old", kind: "outcome" }],
    });
    const updated = updateBrief(original, {
      title: "  New title  ",
      summary: " New summary ",
      expectations: [
        { id: "exp-2", description: " New expectation ", kind: "constraint" },
      ],
      updatedAt: UPDATED_AT,
    });

    expect(updated.title).toBe("New title");
    expect(updated.summary).toBe("New summary");
    expect(updated.statement).toBe(original.statement);
    expect(updated.expectations).toEqual([
      { id: "exp-2", description: "New expectation", kind: "constraint" },
    ]);
    expect(updated.updatedAt).toBe(UPDATED_AT);
    expect(updated.createdAt).toBe(CREATED_AT);
    expect(original.expectations[0]?.description).toBe("Old");
  });

  it("clears a nullable summary with null", () => {
    const updated = updateBrief(makeBrief({ summary: "Old" }), {
      summary: null,
      updatedAt: UPDATED_AT,
    });
    expect(updated.summary).toBeNull();
  });

  it("keeps unspecified fields untouched", () => {
    const original = makeBrief({
      title: "Old title",
      summary: "Old summary",
      expectations: [{ id: "exp-1", description: "Old", kind: "outcome" }],
    });
    const updated = updateBrief(original, { updatedAt: UPDATED_AT });

    expect(updated.title).toBe("Old title");
    expect(updated.summary).toBe("Old summary");
    expect(updated.expectations).toEqual(original.expectations);
    expect(updated.expectations).not.toBe(original.expectations);
  });

  it("corrects adopted and rejected briefs without rewriting the statement", () => {
    // B072: the freeze boundary moved to release, so a review outcome no longer
    // blocks correction. Every edit is described by field-level changes.
    for (const status of ["adopted", "rejected"] as const) {
      const original = makeBrief({ status, summary: "Old summary" });
      const updated = updateBrief(original, {
        title: "Changed",
        updatedAt: UPDATED_AT,
      });

      expect(updated.title).toBe("Changed");
      expect(updated.status).toBe(status);
      expect(updated.statement).toBe(original.statement);
      expect(briefContentChanges(original, updated)).toEqual([
        { field: "title", from: original.title, to: "Changed" },
      ]);
    }
  });

  it("reports link changes and keeps unlink idempotent", () => {
    const original = makeBrief({ decisionIds: ["decision-1"] });
    const linked = linkBrief(original, {
      decisionIds: ["decision-2"],
      updatedAt: UPDATED_AT,
    });
    expect(linked.decisionIds).toEqual(["decision-1", "decision-2"]);
    expect(briefLinkChanges(original, linked)).toEqual([
      {
        field: "decisionIds",
        from: JSON.stringify(["decision-1"]),
        to: JSON.stringify(["decision-1", "decision-2"]),
      },
    ]);

    const removed = linkBrief(linked, {
      removeDecisionIds: ["decision-1", "decision-2", "missing"],
      updatedAt: UPDATED_AT,
    });
    expect(removed.decisionIds).toEqual([]);

    const again = linkBrief(removed, {
      removeDecisionIds: ["missing"],
      updatedAt: UPDATED_AT,
    });
    expect(again.decisionIds).toEqual([]);
  });

  it("keeps the statement out of the update patch type", () => {
    expectTypeOf<UpdateBriefPatch>().not.toHaveProperty("statement");
  });

  it("cannot change the statement through an extra runtime property", () => {
    const original = makeBrief();
    const patch = {
      title: "New title",
      statement: "Replaced statement",
      updatedAt: UPDATED_AT,
    } as unknown as UpdateBriefPatch;
    const updated = updateBrief(original, patch);

    expect(updated.statement).toBe(original.statement);
  });

  it("rejects invalid mutable values", () => {
    expectDomainError(
      () =>
        updateBrief(makeBrief(), {
          title: "  ",
          updatedAt: UPDATED_AT,
        }),
      "INVALID_TEXT",
      "title",
    );
    expectDomainError(
      () =>
        updateBrief(makeBrief(), {
          expectations: [
            { id: "exp-1", description: "One", kind: "outcome" },
            { id: "exp-1", description: "Two", kind: "outcome" },
          ],
          updatedAt: UPDATED_AT,
        }),
      "DUPLICATE_ID",
      "expectations",
    );
    expectDomainError(
      () =>
        updateBrief(makeBrief(), {
          updatedAt: "2026-12-02T11:00:00",
        }),
      "INVALID_UTC_TIMESTAMP",
      "updatedAt",
    );
  });

  it("does not mutate a frozen input brief", () => {
    const original = deepFreeze(
      makeBrief({
        expectations: [{ id: "exp-1", description: "One", kind: "outcome" }],
      }),
    );
    const updated = updateBrief(original, {
      title: "New",
      updatedAt: UPDATED_AT,
    });

    expect(original.title).toBe("Capture the problem");
    expect(original.updatedAt).toBe(CREATED_AT);
    expect(updated.expectations[0]).not.toBe(original.expectations[0]);
  });
});

describe("linkBrief", () => {
  it("adds decision and milestone links without owning item ids", () => {
    const original = makeBrief({
      itemIds: ["item-1"],
      decisionIds: ["decision-1"],
    });
    const linked = linkBrief(original, {
      decisionIds: ["decision-2", "decision-2"],
      milestoneId: "milestone-1",
      updatedAt: UPDATED_AT,
    });

    expect(linked.itemIds).toEqual(["item-1"]);
    expect(linked.decisionIds).toEqual(["decision-1", "decision-2"]);
    expect(linked.milestoneId).toBe("milestone-1");
    expect(linked.status).toBe("captured");
    expect(linked.statement).toBe(original.statement);
    expect(linked.updatedAt).toBe(UPDATED_AT);
  });

  it("appends the originBriefId projection additively", () => {
    const original = makeBrief({ itemIds: ["item-1"] });
    const appended = appendBriefItem(original, "item-2", UPDATED_AT);
    expect(appended.itemIds).toEqual(["item-1", "item-2"]);

    const duplicate = appendBriefItem(appended, "item-2", UPDATED_AT);
    expect(duplicate.itemIds).toEqual(["item-1", "item-2"]);
  });

  it("clears the milestone link with an explicit null", () => {
    const linked = linkBrief(makeBrief({ milestoneId: "milestone-1" }), {
      milestoneId: null,
      updatedAt: UPDATED_AT,
    });
    expect(linked.milestoneId).toBeNull();
  });

  it("rejects malformed links", () => {
    expectDomainError(
      () =>
        linkBrief(makeBrief(), {
          milestoneId: "",
          updatedAt: UPDATED_AT,
        }),
      "INVALID_ID",
      "links.milestoneId",
    );
    expectDomainError(
      () =>
        linkBrief(makeBrief(), {
          updatedAt: "2026-12-02T11:00:00Z ",
        }),
      "INVALID_UTC_TIMESTAMP",
      "updatedAt",
    );
  });

  it("does not mutate inputs or reuse output arrays", () => {
    const original = deepFreeze(makeBrief({ itemIds: ["item-1"] }));
    const linked = appendBriefItem(original, "item-2", UPDATED_AT);

    expect(original.itemIds).toEqual(["item-1"]);
    expect(linked.itemIds).not.toBe(original.itemIds);
    expect(linked.itemIds).toEqual(["item-1", "item-2"]);
  });
});

describe("transitionBrief", () => {
  const allowedTransitions: ReadonlyArray<readonly [BriefStatus, BriefStatus]> =
    [
      ["captured", "discussing"],
      ["captured", "shaped"],
      ["captured", "parked"],
      ["captured", "rejected"],
      ["discussing", "captured"],
      ["discussing", "shaped"],
      ["discussing", "parked"],
      ["discussing", "rejected"],
      ["shaped", "discussing"],
      ["shaped", "adopted"],
      ["shaped", "parked"],
      ["shaped", "rejected"],
      ["parked", "discussing"],
      ["parked", "rejected"],
      // B072: review outcomes can be reopened while history keeps the trail.
      ["adopted", "discussing"],
      ["adopted", "shaped"],
      ["adopted", "parked"],
      ["rejected", "discussing"],
    ];

  it("implements exactly the Brief transition table", () => {
    for (const [from, to] of allowedTransitions) {
      const brief = makeBrief({
        status: from,
        itemIds: from === "shaped" ? ["item-1"] : [],
      });
      const updated = transitionBrief(brief, to, { updatedAt: UPDATED_AT });

      expect(updated.status).toBe(to);
      expect(updated.updatedAt).toBe(UPDATED_AT);
      expect(updated.createdAt).toBe(CREATED_AT);
      expect(updated.statement).toBe(brief.statement);
    }
  });

  it("rejects every other transition, including same-state transitions", () => {
    const statuses: readonly BriefStatus[] = [
      "captured",
      "discussing",
      "shaped",
      "adopted",
      "parked",
      "rejected",
    ];
    const allowed = new Set(
      allowedTransitions.map(([from, to]) => `${from}->${to}`),
    );
    for (const from of statuses) {
      for (const to of statuses) {
        if (allowed.has(`${from}->${to}`)) {
          continue;
        }
        expectDomainError(
          () =>
            transitionBrief(
              makeBrief({
                status: from,
                itemIds: ["item-1"],
              }),
              to,
              { updatedAt: UPDATED_AT },
            ),
          "INVALID_BRIEF_TRANSITION",
          "status",
        );
      }
    }
  });

  it("only adopts a shaped brief that already has an item or decision link", () => {
    expectDomainError(
      () =>
        transitionBrief(makeBrief({ status: "shaped" }), "adopted", {
          updatedAt: UPDATED_AT,
        }),
      "BRIEF_ADOPTION_REQUIRES_LINK",
      "status",
    );

    const withItem = transitionBrief(
      makeBrief({ status: "shaped", itemIds: ["item-1"] }),
      "adopted",
      { updatedAt: UPDATED_AT },
    );
    expect(withItem.status).toBe("adopted");

    const withDecision = transitionBrief(
      makeBrief({ status: "shaped", decisionIds: ["decision-1"] }),
      "adopted",
      { updatedAt: UPDATED_AT },
    );
    expect(withDecision.status).toBe("adopted");
  });

  it("does not accept a link claim as part of the transition input", () => {
    const claim = {
      updatedAt: UPDATED_AT,
      itemIds: ["item-1"],
    } as unknown as Parameters<typeof transitionBrief>[2];

    expectDomainError(
      () => transitionBrief(makeBrief({ status: "shaped" }), "adopted", claim),
      "BRIEF_ADOPTION_REQUIRES_LINK",
      "status",
    );
  });

  it("rejects unknown target statuses and invalid timestamps", () => {
    expectDomainError(
      () =>
        transitionBrief(
          makeBrief(),
          "draft" as unknown as BriefStatus,
          { updatedAt: UPDATED_AT },
        ),
      "INVALID_CHOICE",
      "to",
    );
    expectDomainError(
      () =>
        transitionBrief(makeBrief(), "discussing", {
          updatedAt: "2026-12-02T11:00:00.1234Z",
        }),
      "INVALID_UTC_TIMESTAMP",
      "updatedAt",
    );
  });

  it("does not mutate frozen input briefs", () => {
    const original = deepFreeze(
      makeBrief({
        status: "discussing",
        expectations: [{ id: "exp-1", description: "One", kind: "outcome" }],
      }),
    );
    const updated = transitionBrief(original, "shaped", {
      updatedAt: UPDATED_AT,
    });

    expect(original.status).toBe("discussing");
    expect(original.updatedAt).toBe(CREATED_AT);
    expect(updated.expectations).not.toBe(original.expectations);
  });
});