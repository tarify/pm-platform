import { describe, expect, it } from "vitest";
import { DomainError } from "./common.js";
import * as milestoneModule from "./milestone.js";
import {
  type CreateMilestoneInput,
  type Milestone,
  cancelMilestone,
  createMilestone,
  releaseMilestone,
  updateMilestone,
} from "./milestone.js";

const CREATED_AT = "2026-12-02T10:00:00.000Z";
const UPDATED_AT = "2026-12-02T11:00:00.250Z";
const TARGET_DATE = "2027-01-15T00:00:00Z";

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

function makeMilestone(overrides: Partial<Milestone> = {}): Milestone {
  const base: Milestone = {
    id: "milestone-1",
    name: "M1",
    objective: null,
    targetDate: null,
    status: "open",
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
  };
  return Object.assign({}, base, overrides);
}

function makeCreateInput(
  overrides: Partial<CreateMilestoneInput> = {},
): CreateMilestoneInput {
  const base: CreateMilestoneInput = {
    id: "milestone-1",
    name: "M1",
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

describe("createMilestone", () => {
  it("creates an open milestone with optional fields empty", () => {
    const milestone = createMilestone(makeCreateInput());

    expect(milestone).toEqual({
      id: "milestone-1",
      name: "M1",
      objective: null,
      targetDate: null,
      status: "open",
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
    });
  });

  it("normalizes name/objective and validates the target date", () => {
    const milestone = createMilestone(
      makeCreateInput({
        name: "  M1  ",
        objective: "  Ship the core  ",
        targetDate: TARGET_DATE,
      }),
    );

    expect(milestone.name).toBe("M1");
    expect(milestone.objective).toBe("Ship the core");
    expect(milestone.targetDate).toBe(TARGET_DATE);
  });

  it("rejects invalid input", () => {
    expectDomainError(
      () => createMilestone(makeCreateInput({ id: " milestone-1" })),
      "INVALID_ID",
      "id",
    );
    expectDomainError(
      () => createMilestone(makeCreateInput({ name: "  " })),
      "INVALID_TEXT",
      "name",
    );
    expectDomainError(
      () => createMilestone(makeCreateInput({ objective: "" })),
      "INVALID_TEXT",
      "objective",
    );
    expectDomainError(
      () =>
        createMilestone(
          makeCreateInput({ targetDate: "2027-01-15T00:00:00+08:00" }),
        ),
      "INVALID_UTC_TIMESTAMP",
      "targetDate",
    );
    expectDomainError(
      () =>
        createMilestone(
          makeCreateInput({ createdAt: "2027-02-30T00:00:00Z" }),
        ),
      "INVALID_UTC_TIMESTAMP",
      "createdAt",
    );
  });
});

describe("updateMilestone", () => {
  it("updates open milestone fields and clears them with null", () => {
    const milestone = makeMilestone({
      objective: "Old",
      targetDate: TARGET_DATE,
    });
    const updated = updateMilestone(milestone, {
      name: " New name ",
      objective: null,
      targetDate: null,
      updatedAt: UPDATED_AT,
    });

    expect(updated.name).toBe("New name");
    expect(updated.objective).toBeNull();
    expect(updated.targetDate).toBeNull();
    expect(updated.status).toBe("open");
    expect(updated.updatedAt).toBe(UPDATED_AT);
    expect(updated.createdAt).toBe(CREATED_AT);
  });

  it("keeps unspecified fields untouched", () => {
    const milestone = makeMilestone({
      name: "Old",
      objective: "Old objective",
      targetDate: TARGET_DATE,
    });
    const updated = updateMilestone(milestone, { updatedAt: UPDATED_AT });

    expect(updated.name).toBe("Old");
    expect(updated.objective).toBe("Old objective");
    expect(updated.targetDate).toBe(TARGET_DATE);
  });

  it("rejects updates to released and cancelled milestones", () => {
    for (const status of ["released", "cancelled"] as const) {
      expectDomainError(
        () =>
          updateMilestone(makeMilestone({ status }), {
            name: "Changed",
            updatedAt: UPDATED_AT,
          }),
        "MILESTONE_FROZEN",
        "status",
      );
    }
  });

  it("rejects invalid patch values", () => {
    expectDomainError(
      () => updateMilestone(makeMilestone(), { name: " ", updatedAt: UPDATED_AT }),
      "INVALID_TEXT",
      "name",
    );
    expectDomainError(
      () =>
        updateMilestone(makeMilestone(), {
          objective: " ",
          updatedAt: UPDATED_AT,
        }),
      "INVALID_TEXT",
      "objective",
    );
    expectDomainError(
      () =>
        updateMilestone(makeMilestone(), {
          targetDate: "2027-01-15",
          updatedAt: UPDATED_AT,
        }),
      "INVALID_UTC_TIMESTAMP",
      "targetDate",
    );
    expectDomainError(
      () =>
        updateMilestone(makeMilestone(), {
          updatedAt: "not-a-date",
        }),
      "INVALID_UTC_TIMESTAMP",
      "updatedAt",
    );
  });

  it("does not mutate frozen input milestones", () => {
    const milestone = deepFreeze(makeMilestone());
    const updated = updateMilestone(milestone, {
      name: "Changed",
      updatedAt: UPDATED_AT,
    });

    expect(milestone.name).toBe("M1");
    expect(milestone.updatedAt).toBe(CREATED_AT);
    expect(updated).not.toBe(milestone);
  });
});

describe("cancelMilestone", () => {
  it("cancels an open milestone", () => {
    const cancelled = cancelMilestone(makeMilestone(), {
      updatedAt: UPDATED_AT,
    });

    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.updatedAt).toBe(UPDATED_AT);
    expect(cancelled.createdAt).toBe(CREATED_AT);
  });

  it("rejects cancelling already cancelled and released milestones", () => {
    expectDomainError(
      () =>
        cancelMilestone(makeMilestone({ status: "cancelled" }), {
          updatedAt: UPDATED_AT,
        }),
      "INVALID_MILESTONE_TRANSITION",
      "status",
    );
    expectDomainError(
      () =>
        cancelMilestone(makeMilestone({ status: "released" }), {
          updatedAt: UPDATED_AT,
        }),
      "MILESTONE_FROZEN",
      "status",
    );
  });

  it("rejects invalid timestamps", () => {
    expectDomainError(
      () =>
        cancelMilestone(makeMilestone(), {
          updatedAt: "2026-12-02T11:00:00",
        }),
      "INVALID_UTC_TIMESTAMP",
      "updatedAt",
    );
  });

  it("does not mutate frozen input milestones", () => {
    const milestone = deepFreeze(makeMilestone());
    const cancelled = cancelMilestone(milestone, {
      updatedAt: UPDATED_AT,
    });

    expect(milestone.status).toBe("open");
    expect(milestone.updatedAt).toBe(CREATED_AT);
    expect(cancelled).not.toBe(milestone);
  });

  it("exposes no publish or reopen shortcut", () => {
    expect(Object.keys(milestoneModule)).not.toContain("publishMilestone");
    expect(Object.keys(milestoneModule)).not.toContain("reopenMilestone");
  });
});

describe("releaseMilestone", () => {
  it("freezes an open milestone as released", () => {
    const milestone = releaseMilestone(makeMilestone(), {
      updatedAt: UPDATED_AT,
    });
    expect(milestone.status).toBe("released");
    expect(milestone.updatedAt).toBe(UPDATED_AT);
  });

  it("rejects releasing a frozen or cancelled milestone", () => {
    expectDomainError(
      () =>
        releaseMilestone(makeMilestone({ status: "released" }), {
          updatedAt: UPDATED_AT,
        }),
      "MILESTONE_FROZEN",
      "status",
    );
    expectDomainError(
      () =>
        releaseMilestone(makeMilestone({ status: "cancelled" }), {
          updatedAt: UPDATED_AT,
        }),
      "INVALID_MILESTONE_TRANSITION",
      "status",
    );
  });

  it("does not mutate the input milestone", () => {
    const milestone = deepFreeze(makeMilestone());
    const released = releaseMilestone(milestone, { updatedAt: UPDATED_AT });
    expect(milestone.status).toBe("open");
    expect(released).not.toBe(milestone);
  });
});