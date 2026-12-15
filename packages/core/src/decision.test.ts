import { describe, expect, it } from "vitest";
import { DomainError } from "./common.js";
import {
  type Decision,
  type DecisionStatus,
  type RecordDecisionInput,
  recordDecision,
  supersedeDecision,
} from "./decision.js";

const CREATED_AT = "2026-12-02T10:00:00.000Z";
const DECIDED_AT = "2026-12-02T10:30:00.250Z";
const UPDATED_AT = "2026-12-02T11:00:00.500Z";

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

function makeDecision(overrides: Partial<Decision> = {}): Decision {
  const base: Decision = {
    id: "decision-1",
    title: "Use a modular monolith",
    rationale: "Keep one deployable while preserving module boundaries.",
    status: "accepted",
    decidedAt: DECIDED_AT,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
  };
  return Object.assign({}, base, overrides);
}

function makeRecordInput(
  overrides: Partial<RecordDecisionInput> = {},
): RecordDecisionInput {
  const base: RecordDecisionInput = {
    id: "decision-1",
    title: "Use a modular monolith",
    rationale: "Keep one deployable while preserving module boundaries.",
    decidedAt: DECIDED_AT,
    createdAt: CREATED_AT,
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

describe("recordDecision", () => {
  it("records an accepted decision by default with injected times", () => {
    const decision = recordDecision(makeRecordInput());

    expect(decision).toEqual({
      id: "decision-1",
      title: "Use a modular monolith",
      rationale: "Keep one deployable while preserving module boundaries.",
      status: "accepted",
      decidedAt: DECIDED_AT,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
    });
  });

  it("records explicit proposed and superseded statuses", () => {
    const proposed = recordDecision(
      makeRecordInput({ status: "proposed", decidedAt: DECIDED_AT }),
    );
    expect(proposed.status).toBe("proposed");

    const superseded = recordDecision(
      makeRecordInput({ status: "superseded" }),
    );
    expect(superseded.status).toBe("superseded");
  });

  it("trims title and rationale", () => {
    const decision = recordDecision(
      makeRecordInput({
        title: "  Title  ",
        rationale: "  Rationale  ",
      }),
    );
    expect(decision.title).toBe("Title");
    expect(decision.rationale).toBe("Rationale");
  });

  it("rejects invalid input", () => {
    expectDomainError(
      () => recordDecision(makeRecordInput({ id: " decision-1" })),
      "INVALID_ID",
      "id",
    );
    expectDomainError(
      () => recordDecision(makeRecordInput({ title: "  " })),
      "INVALID_TEXT",
      "title",
    );
    expectDomainError(
      () => recordDecision(makeRecordInput({ rationale: " \n " })),
      "INVALID_TEXT",
      "rationale",
    );
    expectDomainError(
      () =>
        recordDecision(
          makeRecordInput({
            status: "rejected" as unknown as DecisionStatus,
          }),
        ),
      "INVALID_CHOICE",
      "status",
    );
    expectDomainError(
      () =>
        recordDecision(
          makeRecordInput({ decidedAt: "2026-12-02T10:30:00+08:00" }),
        ),
      "INVALID_UTC_TIMESTAMP",
      "decidedAt",
    );
    expectDomainError(
      () =>
        recordDecision(
          makeRecordInput({ createdAt: "2026-02-30T10:00:00Z" }),
        ),
      "INVALID_UTC_TIMESTAMP",
      "createdAt",
    );
  });

  it("does not mutate its frozen input", () => {
    const input = deepFreeze(makeRecordInput());
    const decision = recordDecision(input);

    expect(input.status).toBeUndefined();
    expect(input.title).toBe("Use a modular monolith");
    expect(decision).not.toBe(input);
  });
});

describe("supersedeDecision", () => {
  it("supersedes proposed and accepted decisions without changing decidedAt", () => {
    for (const status of ["proposed", "accepted"] as const) {
      const decision = makeDecision({ status });
      const superseded = supersedeDecision(decision, {
        updatedAt: UPDATED_AT,
      });

      expect(superseded.status).toBe("superseded");
      expect(superseded.decidedAt).toBe(DECIDED_AT);
      expect(superseded.createdAt).toBe(CREATED_AT);
      expect(superseded.updatedAt).toBe(UPDATED_AT);
      expect(superseded).not.toBe(decision);
    }
  });

  it("rejects superseding an already superseded decision", () => {
    expectDomainError(
      () =>
        supersedeDecision(makeDecision({ status: "superseded" }), {
          updatedAt: UPDATED_AT,
        }),
      "INVALID_DECISION_TRANSITION",
      "status",
    );
  });

  it("rejects unknown current statuses and invalid timestamps", () => {
    expectDomainError(
      () =>
        supersedeDecision(
          makeDecision({
            status: "rejected" as unknown as DecisionStatus,
          }),
          { updatedAt: UPDATED_AT },
        ),
      "INVALID_CHOICE",
      "decision.status",
    );
    expectDomainError(
      () =>
        supersedeDecision(makeDecision(), {
          updatedAt: "2026-12-02T11:00:00",
        }),
      "INVALID_UTC_TIMESTAMP",
      "updatedAt",
    );
  });

  it("does not mutate a frozen input decision", () => {
    const decision = deepFreeze(makeDecision());
    const superseded = supersedeDecision(decision, {
      updatedAt: UPDATED_AT,
    });

    expect(decision.status).toBe("accepted");
    expect(decision.updatedAt).toBe(CREATED_AT);
    expect(superseded.status).toBe("superseded");
  });
});