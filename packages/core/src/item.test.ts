import { describe, expect, expectTypeOf, it } from "vitest";
import { DomainError } from "./common.js";
import {
  type AcceptanceCriterion,
  type CreateItemInput,
  type Item,
  type ItemCompletion,
  type ItemDependencySnapshot,
  type ItemKind,
  type ItemPriority,
  type ItemStatus,
  type TransitionItemInput,
  type UpdateItemPatch,
  blockItem,
  createItem,
  transitionItem,
  updateItem,
} from "./item.js";

const CREATED_AT = "2026-12-02T10:00:00.000Z";
const UPDATED_AT = "2026-12-02T11:00:00.250Z";
const CLOSED_AT = "2026-12-02T11:30:00.500Z";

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

function makeCompletion(
  overrides: Partial<ItemCompletion> = {},
): ItemCompletion {
  const base: ItemCompletion = {
    resolution: "completed",
    evidenceRefs: ["evidence-1"],
    duplicateOf: null,
    closedAt: CLOSED_AT,
  };
  return Object.assign({}, base, overrides);
}

function makeItem(overrides: Partial<Item> = {}): Item {
  const base: Item = {
    id: "item-1",
    kind: "task",
    status: "todo",
    priority: "medium",
    title: "Implement the item",
    objective: null,
    parentId: null,
    originBriefId: null,
    dependencies: [],
    milestoneId: null,
    branch: null,
    acceptance: [],
    blocked: false,
    blockReason: null,
    completion: null,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
  };
  return Object.assign({}, base, overrides);
}

function makeDoneItem(overrides: Partial<Item> = {}): Item {
  return makeItem({
    status: "done",
    completion: makeCompletion(),
    ...overrides,
  });
}

function makeCreateInput(
  overrides: Partial<CreateItemInput> = {},
): CreateItemInput {
  const base: CreateItemInput = {
    id: "item-1",
    title: "Implement the item",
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

describe("createItem", () => {
  it("creates a todo item with task/medium defaults", () => {
    const item = createItem(makeCreateInput());

    expect(item).toEqual({
      id: "item-1",
      kind: "task",
      status: "todo",
      priority: "medium",
      title: "Implement the item",
      objective: null,
      parentId: null,
      dependencies: [],
      milestoneId: null,
      originBriefId: null,
      branch: null,
      acceptance: [],
      blocked: false,
      blockReason: null,
      completion: null,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
    });
  });

  it("normalizes explicit fields and copies nested collections", () => {
    const acceptance: readonly AcceptanceCriterion[] = [
      { id: "ac-1", description: "  Criterion one  " },
    ];
    const dependencies: readonly string[] = ["dep-1", "dep-2"];
    const input = makeCreateInput({
      kind: "feature",
      priority: "urgent",
      title: "  Feature title  ",
      objective: "  Objective text  ",
      parentId: "epic-1",
      dependencies,
      branch: " feat/item-1 ",
      acceptance,
    });
    const item = createItem(input);

    expect(item.kind).toBe("feature");
    expect(item.priority).toBe("urgent");
    expect(item.title).toBe("Feature title");
    expect(item.objective).toBe("Objective text");
    expect(item.parentId).toBe("epic-1");
    expect(item.dependencies).toEqual(["dep-1", "dep-2"]);
    expect(item.milestoneId).toBeNull();
    expect(item.branch).toBe("feat/item-1");
    expect(item.acceptance).toEqual([
      { id: "ac-1", description: "Criterion one" },
    ]);
    expect(item.dependencies).not.toBe(dependencies);
    expect(item.acceptance).not.toBe(acceptance);
    expect(item.acceptance[0]).not.toBe(acceptance[0]);
  });

  it("rejects self parent and self dependency references", () => {
    expectDomainError(
      () => createItem(makeCreateInput({ parentId: "item-1" })),
      "ITEM_SELF_REFERENCE",
      "parentId",
    );
    expectDomainError(
      () => createItem(makeCreateInput({ dependencies: ["dep-1", "item-1"] })),
      "ITEM_SELF_REFERENCE",
      "dependencies",
    );
  });

  it("rejects duplicate dependency and acceptance IDs", () => {
    expectDomainError(
      () => createItem(makeCreateInput({ dependencies: ["dep-1", "dep-1"] })),
      "DUPLICATE_ID",
      "dependencies",
    );
    expectDomainError(
      () =>
        createItem(
          makeCreateInput({
            acceptance: [
              { id: "ac-1", description: "One" },
              { id: "ac-1", description: "Two" },
            ],
          }),
        ),
      "DUPLICATE_ID",
      "acceptance",
    );
  });

  it("rejects malformed field values", () => {
    expectDomainError(
      () => createItem(makeCreateInput({ id: " item-1" })),
      "INVALID_ID",
      "id",
    );
    expectDomainError(
      () => createItem(makeCreateInput({ title: "   " })),
      "INVALID_TEXT",
      "title",
    );
    expectDomainError(
      () =>
        createItem(
          makeCreateInput({ kind: "saga" as unknown as ItemKind }),
        ),
      "INVALID_CHOICE",
      "kind",
    );
    expectDomainError(
      () =>
        createItem(
          makeCreateInput({
            priority: "critical" as unknown as ItemPriority,
          }),
        ),
      "INVALID_CHOICE",
      "priority",
    );
    expectDomainError(
      () => createItem(makeCreateInput({ objective: "" })),
      "INVALID_TEXT",
      "objective",
    );
    expectDomainError(
      () => createItem(makeCreateInput({ branch: "  " })),
      "INVALID_TEXT",
      "branch",
    );
    expectDomainError(
      () => createItem(makeCreateInput({ dependencies: ["dep-1 "] })),
      "INVALID_ID",
      "dependencies[0]",
    );
    expectDomainError(
      () =>
        createItem(
          makeCreateInput({
            acceptance: [{ id: "ac-1", description: " " }],
          }),
        ),
      "INVALID_TEXT",
      "acceptance[0].description",
    );
    expectDomainError(
      () =>
        createItem(
          makeCreateInput({ createdAt: "2026-12-02T10:00:00+08:00" }),
        ),
      "INVALID_UTC_TIMESTAMP",
      "createdAt",
    );
  });

  it("does not mutate frozen input collections", () => {
    const acceptance: readonly AcceptanceCriterion[] = [
      { id: "ac-1", description: "One" },
    ];
    const dependencies: readonly string[] = ["dep-1"];
    const input = deepFreeze(makeCreateInput({ acceptance, dependencies }));
    const item = createItem(input);

    expect(input.dependencies).toEqual(["dep-1"]);
    expect(input.acceptance).toEqual([{ id: "ac-1", description: "One" }]);
    expect(item.dependencies).not.toBe(dependencies);
    expect(item.acceptance).not.toBe(acceptance);
  });
});

describe("updateItem", () => {
  it("updates supported fields and clears nullable fields with null", () => {
    const item = makeItem({
      objective: "Old",
      parentId: "parent-1",
      dependencies: ["dep-1"],
      milestoneId: "milestone-1",
      branch: "feat/old",
      acceptance: [{ id: "ac-1", description: "Old" }],
    });
    const updated = updateItem(item, {
      title: " New title ",
      objective: null,
      kind: "bug",
      priority: "high",
      parentId: null,
      dependencies: ["dep-2"],
      branch: null,
      acceptance: [{ id: "ac-2", description: " New criterion " }],
      updatedAt: UPDATED_AT,
    });

    expect(updated.title).toBe("New title");
    expect(updated.objective).toBeNull();
    expect(updated.kind).toBe("bug");
    expect(updated.priority).toBe("high");
    expect(updated.parentId).toBeNull();
    expect(updated.dependencies).toEqual(["dep-2"]);
    // Legacy value survives read-only; new membership comes from originBriefId.
    expect(updated.milestoneId).toBe("milestone-1");
    expect(updated.branch).toBeNull();
    expect(updated.acceptance).toEqual([
      { id: "ac-2", description: "New criterion" },
    ]);
    expect(updated.updatedAt).toBe(UPDATED_AT);
    expect(updated.createdAt).toBe(CREATED_AT);
    expect(updated.status).toBe("todo");
  });

  it("keeps unspecified fields untouched", () => {
    const item = makeItem({
      title: "Old title",
      objective: "Old objective",
      kind: "feature",
      priority: "low",
      parentId: "parent-1",
      dependencies: ["dep-1"],
      milestoneId: "milestone-1",
      branch: "feat/old",
      acceptance: [{ id: "ac-1", description: "Old" }],
    });
    const updated = updateItem(item, { updatedAt: UPDATED_AT });

    expect(updated.title).toBe(item.title);
    expect(updated.objective).toBe(item.objective);
    expect(updated.kind).toBe(item.kind);
    expect(updated.priority).toBe(item.priority);
    expect(updated.parentId).toBe(item.parentId);
    expect(updated.dependencies).toEqual(item.dependencies);
    expect(updated.milestoneId).toBe(item.milestoneId);
    expect(updated.branch).toBe(item.branch);
    expect(updated.acceptance).toEqual(item.acceptance);
    expect(updated.dependencies).not.toBe(item.dependencies);
    expect(updated.acceptance).not.toBe(item.acceptance);
  });

  it("rejects invalid patch values", () => {
    expectDomainError(
      () => updateItem(makeItem(), { title: "  ", updatedAt: UPDATED_AT }),
      "INVALID_TEXT",
      "title",
    );
    expectDomainError(
      () => updateItem(makeItem(), { objective: "", updatedAt: UPDATED_AT }),
      "INVALID_TEXT",
      "objective",
    );
    expectDomainError(
      () =>
        updateItem(makeItem(), {
          kind: "saga" as unknown as ItemKind,
          updatedAt: UPDATED_AT,
        }),
      "INVALID_CHOICE",
      "kind",
    );
    expectDomainError(
      () =>
        updateItem(makeItem(), {
          priority: "critical" as unknown as ItemPriority,
          updatedAt: UPDATED_AT,
        }),
      "INVALID_CHOICE",
      "priority",
    );
    expectDomainError(
      () => updateItem(makeItem(), { parentId: "item-1", updatedAt: UPDATED_AT }),
      "ITEM_SELF_REFERENCE",
      "parentId",
    );
    expectDomainError(
      () =>
        updateItem(makeItem(), {
          dependencies: ["item-1"],
          updatedAt: UPDATED_AT,
        }),
      "ITEM_SELF_REFERENCE",
      "dependencies",
    );
    expectDomainError(
      () =>
        updateItem(makeItem(), {
          dependencies: ["dep-1", "dep-1"],
          updatedAt: UPDATED_AT,
        }),
      "DUPLICATE_ID",
      "dependencies",
    );
    expectDomainError(
      () => updateItem(makeItem(), { branch: " ", updatedAt: UPDATED_AT }),
      "INVALID_TEXT",
      "branch",
    );
    expectDomainError(
      () =>
        updateItem(makeItem(), {
          acceptance: [
            { id: "ac-1", description: "One" },
            { id: "ac-1", description: "Two" },
          ],
          updatedAt: UPDATED_AT,
        }),
      "DUPLICATE_ID",
      "acceptance",
    );
    expectDomainError(
      () =>
        updateItem(makeItem(), {
          acceptance: [{ id: "ac-1", description: "" }],
          updatedAt: UPDATED_AT,
        }),
      "INVALID_TEXT",
      "acceptance[0].description",
    );
    expectDomainError(
      () =>
        updateItem(makeItem(), {
          updatedAt: "2026-12-02T11:00:00",
        }),
      "INVALID_UTC_TIMESTAMP",
      "updatedAt",
    );
  });

  it("keeps status, blocked and completion out of the update patch type", () => {
    expectTypeOf<UpdateItemPatch>().not.toHaveProperty("status");
    expectTypeOf<UpdateItemPatch>().not.toHaveProperty("blocked");
    expectTypeOf<UpdateItemPatch>().not.toHaveProperty("completion");
  });

  it("ignores forbidden state fields supplied through a runtime cast", () => {
    const patch = {
      title: "Changed",
      status: "done",
      blocked: true,
      completion: makeCompletion(),
      updatedAt: UPDATED_AT,
    } as unknown as UpdateItemPatch;
    const updated = updateItem(makeItem(), patch);

    expect(updated.status).toBe("todo");
    expect(updated.blocked).toBe(false);
    expect(updated.completion).toBeNull();
  });

  it("only reopens a done item when acceptance actually changes", () => {
    const acceptance: readonly AcceptanceCriterion[] = [
      { id: "ac-1", description: "One" },
    ];
    const done = makeDoneItem({ acceptance });

    const titleOnly = updateItem(done, {
      title: "Renamed while done",
      updatedAt: UPDATED_AT,
    });
    expect(titleOnly.status).toBe("done");
    expect(titleOnly.completion).toEqual(done.completion);

    const sameAcceptance = updateItem(done, {
      acceptance: [
        { id: "ac-1", description: "One" },
      ],
      updatedAt: UPDATED_AT,
    });
    expect(sameAcceptance.status).toBe("done");
    expect(sameAcceptance.completion).toEqual(done.completion);

    const changedDescription = updateItem(done, {
      acceptance: [{ id: "ac-1", description: "Two" }],
      updatedAt: UPDATED_AT,
    });
    expect(changedDescription.status).toBe("todo");
    expect(changedDescription.completion).toBeNull();
    expect(changedDescription.blocked).toBe(false);
    expect(changedDescription.blockReason).toBeNull();

    const reordered = updateItem(
      makeDoneItem({
        acceptance: [
          { id: "ac-1", description: "One" },
          { id: "ac-2", description: "Two" },
        ],
      }),
      {
        acceptance: [
          { id: "ac-2", description: "Two" },
          { id: "ac-1", description: "One" },
        ],
        updatedAt: UPDATED_AT,
      },
    );
    expect(reordered.status).toBe("todo");
  });

  it("does not change non-done status when acceptance changes", () => {
    const inProgress = makeItem({
      status: "in_progress",
      acceptance: [{ id: "ac-1", description: "One" }],
    });
    const updated = updateItem(inProgress, {
      acceptance: [{ id: "ac-2", description: "Two" }],
      updatedAt: UPDATED_AT,
    });
    expect(updated.status).toBe("in_progress");
  });

  it("does not mutate frozen inputs", () => {
    const item = deepFreeze(
      makeItem({
        completion: null,
        acceptance: [{ id: "ac-1", description: "One" }],
        dependencies: ["dep-1"],
      }),
    );
    const updated = updateItem(item, {
      title: "Changed",
      updatedAt: UPDATED_AT,
    });

    expect(item.title).toBe("Implement the item");
    expect(item.updatedAt).toBe(CREATED_AT);
    expect(updated.acceptance).not.toBe(item.acceptance);
    expect(updated.acceptance[0]).not.toBe(item.acceptance[0]);
  });
});

describe("transitionItem", () => {
  const allowedTransitions: ReadonlyArray<readonly [ItemStatus, ItemStatus]> = [
    ["todo", "in_progress"],
    ["todo", "cancelled"],
    ["in_progress", "todo"],
    ["in_progress", "done"],
    ["in_progress", "cancelled"],
    ["done", "in_progress"],
    ["cancelled", "todo"],
  ];

  function itemInStatus(status: ItemStatus): Item {
    if (status === "done") {
      return makeDoneItem();
    }
    return makeItem({ status });
  }

  function transitionInput(to: ItemStatus): TransitionItemInput {
    return to === "done"
      ? { updatedAt: UPDATED_AT, completion: makeCompletion() }
      : { updatedAt: UPDATED_AT };
  }

  it("implements exactly the Item transition table", () => {
    for (const [from, to] of allowedTransitions) {
      const source = itemInStatus(from);
      const updated = transitionItem(source, to, transitionInput(to));

      expect(updated.status).toBe(to);
      expect(updated.updatedAt).toBe(UPDATED_AT);
      expect(updated.createdAt).toBe(CREATED_AT);
      if (to === "done") {
        expect(updated.completion).not.toBeNull();
      } else {
        expect(updated.completion).toBeNull();
      }
      if (from === "done" && to === "in_progress") {
        expect(updated.completion).toBeNull();
      }
    }
  });

  it("rejects every other transition, including same-state transitions", () => {
    const statuses: readonly ItemStatus[] = [
      "todo",
      "in_progress",
      "done",
      "cancelled",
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
          () => transitionItem(itemInStatus(from), to, transitionInput(to)),
          "INVALID_ITEM_TRANSITION",
          "status",
        );
      }
    }
  });

  it("requires every declared dependency to be present and done", () => {
    const ready = makeItem({ dependencies: ["dep-1", "dep-2"] });
    const snapshots: readonly ItemDependencySnapshot[] = [
      { id: "dep-1", status: "done" },
      { id: "dep-2", status: "done" },
    ];
    const started = transitionItem(ready, "in_progress", {
      updatedAt: UPDATED_AT,
      dependencies: snapshots,
    });
    expect(started.status).toBe("in_progress");

    expectDomainError(
      () =>
        transitionItem(ready, "in_progress", {
          updatedAt: UPDATED_AT,
          dependencies: [{ id: "dep-1", status: "done" }],
        }),
      "ITEM_DEPENDENCY_UNSATISFIED",
      "dependencies",
    );
    expectDomainError(
      () =>
        transitionItem(ready, "in_progress", {
          updatedAt: UPDATED_AT,
          dependencies: [
            { id: "dep-1", status: "done" },
            { id: "dep-2", status: "in_progress" },
          ],
        }),
      "ITEM_DEPENDENCY_UNSATISFIED",
      "dependencies",
    );
    expectDomainError(
      () =>
        transitionItem(ready, "in_progress", {
          updatedAt: UPDATED_AT,
        }),
      "ITEM_DEPENDENCY_UNSATISFIED",
      "dependencies",
    );
    expectDomainError(
      () =>
        transitionItem(makeItem({ dependencies: ["dep-1"] }), "in_progress", {
          updatedAt: UPDATED_AT,
          dependencies: [{ id: "dep-1", status: "todo" }],
        }),
      "ITEM_DEPENDENCY_UNSATISFIED",
      "dependencies",
    );
  });

  it("checks dependencies on in_progress -> done and done -> in_progress", () => {
    const inProgress = makeItem({
      status: "in_progress",
      dependencies: ["dep-1"],
    });
    expectDomainError(
      () =>
        transitionItem(inProgress, "done", {
          updatedAt: UPDATED_AT,
          completion: makeCompletion(),
          dependencies: [{ id: "dep-1", status: "todo" }],
        }),
      "ITEM_DEPENDENCY_UNSATISFIED",
      "dependencies",
    );

    const done = makeDoneItem({ dependencies: ["dep-1"] });
    expectDomainError(
      () =>
        transitionItem(done, "in_progress", {
          updatedAt: UPDATED_AT,
          dependencies: [],
        }),
      "ITEM_DEPENDENCY_UNSATISFIED",
      "dependencies",
    );
  });

  it("rejects malformed dependency snapshots", () => {
    const ready = makeItem({ dependencies: ["dep-1"] });
    expectDomainError(
      () =>
        transitionItem(ready, "in_progress", {
          updatedAt: UPDATED_AT,
          dependencies: [
            { id: "dep-1", status: "done" },
            { id: "dep-1", status: "done" },
          ],
        }),
      "DUPLICATE_ID",
      "dependencies",
    );
    expectDomainError(
      () =>
        transitionItem(ready, "in_progress", {
          updatedAt: UPDATED_AT,
          dependencies: [
            {
              id: "dep-1",
              status: "started" as unknown as ItemStatus,
            },
          ],
        }),
      "INVALID_CHOICE",
      "dependencies[0].status",
    );
  });

  it("rejects entering in_progress or done while manually blocked", () => {
    expectDomainError(
      () =>
        transitionItem(
          makeItem({ blocked: true, blockReason: "Waiting" }),
          "in_progress",
          { updatedAt: UPDATED_AT },
        ),
      "ITEM_BLOCKED",
      "blocked",
    );
    expectDomainError(
      () =>
        transitionItem(
          makeItem({
            status: "in_progress",
            blocked: true,
            blockReason: "Waiting",
          }),
          "done",
          {
            updatedAt: UPDATED_AT,
            completion: makeCompletion(),
          },
        ),
      "ITEM_BLOCKED",
      "blocked",
    );
  });

  it("clears manual blocking when a blocked item is cancelled", () => {
    const updated = transitionItem(
      makeItem({
        status: "in_progress",
        blocked: true,
        blockReason: "Waiting",
      }),
      "cancelled",
      { updatedAt: UPDATED_AT },
    );
    expect(updated.status).toBe("cancelled");
    expect(updated.blocked).toBe(false);
    expect(updated.blockReason).toBeNull();
  });

  it("requires a valid completion for done", () => {
    expectDomainError(
      () =>
        transitionItem(makeItem({ status: "in_progress" }), "done", {
          updatedAt: UPDATED_AT,
        }),
      "ITEM_COMPLETION_REQUIRED",
      "completion",
    );
    expectDomainError(
      () =>
        transitionItem(makeItem({ status: "in_progress" }), "done", {
          updatedAt: UPDATED_AT,
          completion: null,
        }),
      "ITEM_COMPLETION_REQUIRED",
      "completion",
    );
  });

  it("enforces completion resolution evidence and duplicate rules", () => {
    const inProgress = makeItem({ status: "in_progress" });
    expectDomainError(
      () =>
        transitionItem(inProgress, "done", {
          updatedAt: UPDATED_AT,
          completion: makeCompletion({ evidenceRefs: [] }),
        }),
      "ITEM_COMPLETION_EVIDENCE_REQUIRED",
      "completion.evidenceRefs",
    );
    expectDomainError(
      () =>
        transitionItem(inProgress, "done", {
          updatedAt: UPDATED_AT,
          completion: makeCompletion({ evidenceRefs: ["  "] }),
        }),
      "INVALID_TEXT",
      "completion.evidenceRefs[0]",
    );
    expectDomainError(
      () =>
        transitionItem(inProgress, "done", {
          updatedAt: UPDATED_AT,
          completion: makeCompletion({
            resolution: "completed",
            duplicateOf: "item-2",
          }),
        }),
      "ITEM_COMPLETION_DUPLICATE_NOT_ALLOWED",
      "completion.duplicateOf",
    );
    expectDomainError(
      () =>
        transitionItem(inProgress, "done", {
          updatedAt: UPDATED_AT,
          completion: makeCompletion({
            resolution: "not_required",
            evidenceRefs: [],
            duplicateOf: "item-2",
          }),
        }),
      "ITEM_COMPLETION_DUPLICATE_NOT_ALLOWED",
      "completion.duplicateOf",
    );
    expectDomainError(
      () =>
        transitionItem(inProgress, "done", {
          updatedAt: UPDATED_AT,
          completion: makeCompletion({
            resolution: "duplicate",
            evidenceRefs: [],
            duplicateOf: null,
          }),
        }),
      "ITEM_COMPLETION_DUPLICATE_REQUIRED",
      "completion.duplicateOf",
    );
    expectDomainError(
      () =>
        transitionItem(inProgress, "done", {
          updatedAt: UPDATED_AT,
          completion: makeCompletion({
            resolution: "duplicate",
            evidenceRefs: [],
            duplicateOf: "item-1",
          }),
        }),
      "ITEM_COMPLETION_DUPLICATE_SELF",
      "completion.duplicateOf",
    );
    expectDomainError(
      () =>
        transitionItem(inProgress, "done", {
          updatedAt: UPDATED_AT,
          completion: makeCompletion({
            closedAt: "2026-02-30T11:30:00Z",
          }),
        }),
      "INVALID_UTC_TIMESTAMP",
      "completion.closedAt",
    );
  });

  it("accepts not_required and duplicate completions without evidence", () => {
    const notRequired = transitionItem(
      makeItem({ status: "in_progress" }),
      "done",
      {
        updatedAt: UPDATED_AT,
        completion: makeCompletion({
          resolution: "not_required",
          evidenceRefs: [],
        }),
      },
    );
    expect(notRequired.completion).toEqual(
      makeCompletion({ resolution: "not_required", evidenceRefs: [] }),
    );

    const duplicate = transitionItem(
      makeItem({ status: "in_progress" }),
      "done",
      {
        updatedAt: UPDATED_AT,
        completion: makeCompletion({
          resolution: "duplicate",
          evidenceRefs: [],
          duplicateOf: "item-2",
        }),
      },
    );
    expect(duplicate.completion?.resolution).toBe("duplicate");
    expect(duplicate.completion?.duplicateOf).toBe("item-2");
  });

  it("rejects a completion on transitions other than done", () => {
    expectDomainError(
      () =>
        transitionItem(makeItem(), "in_progress", {
          updatedAt: UPDATED_AT,
          completion: makeCompletion(),
        }),
      "ITEM_COMPLETION_NOT_ALLOWED",
      "completion",
    );
  });

  it("reopens done -> in_progress by clearing completion", () => {
    const reopened = transitionItem(makeDoneItem(), "in_progress", {
      updatedAt: UPDATED_AT,
    });
    expect(reopened.status).toBe("in_progress");
    expect(reopened.completion).toBeNull();
  });

  it("completes without PR or merge state and preserves the branch", () => {
    const item = makeItem({ status: "in_progress", branch: "feat/item-1" });
    const done = transitionItem(item, "done", {
      updatedAt: UPDATED_AT,
      completion: makeCompletion({ evidenceRefs: [" test:unit "] }),
    });

    expect(done.branch).toBe("feat/item-1");
    expect(done.completion?.evidenceRefs).toEqual(["test:unit"]);
    expect(Object.prototype.hasOwnProperty.call(done, "prMerged")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(done, "mergedAt")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(done, "pullRequest")).toBe(false);
  });

  it("rejects unknown targets and invalid timestamps", () => {
    expectDomainError(
      () =>
        transitionItem(
          makeItem(),
          "archived" as unknown as ItemStatus,
          { updatedAt: UPDATED_AT },
        ),
      "INVALID_CHOICE",
      "to",
    );
    expectDomainError(
      () =>
        transitionItem(makeItem(), "in_progress", {
          updatedAt: "2026-12-02T11:00:00.1+08:00",
        }),
      "INVALID_UTC_TIMESTAMP",
      "updatedAt",
    );
  });

  it("does not mutate frozen inputs and returns fresh nested state", () => {
    const item = deepFreeze(
      makeItem({
        status: "in_progress",
        dependencies: ["dep-1"],
        acceptance: [{ id: "ac-1", description: "One" }],
      }),
    );
    const done = transitionItem(item, "done", {
      updatedAt: UPDATED_AT,
      completion: makeCompletion(),
      dependencies: [{ id: "dep-1", status: "done" }],
    });

    expect(item.status).toBe("in_progress");
    expect(item.completion).toBeNull();
    expect(done.acceptance).not.toBe(item.acceptance);
    expect(done.acceptance[0]).not.toBe(item.acceptance[0]);
    expect(done.dependencies).not.toBe(item.dependencies);
  });
});

describe("blockItem", () => {
  it("blocks todo and in_progress items with a trimmed reason without changing status", () => {
    const todo = blockItem(makeItem(), true, {
      reason: "  Waiting for design  ",
      updatedAt: UPDATED_AT,
    });
    expect(todo.status).toBe("todo");
    expect(todo.blocked).toBe(true);
    expect(todo.blockReason).toBe("Waiting for design");
    expect(todo.updatedAt).toBe(UPDATED_AT);

    const inProgress = blockItem(
      makeItem({ status: "in_progress" }),
      true,
      { reason: "Waiting for API", updatedAt: UPDATED_AT },
    );
    expect(inProgress.status).toBe("in_progress");
    expect(inProgress.blocked).toBe(true);
  });

  it("only blocks todo and in_progress items", () => {
    for (const status of ["done", "cancelled"] as const) {
      const item =
        status === "done" ? makeDoneItem() : makeItem({ status: "cancelled" });
      expectDomainError(
        () => blockItem(item, true, { reason: "No", updatedAt: UPDATED_AT }),
        "ITEM_BLOCK_NOT_ALLOWED",
        "status",
      );
    }
  });

  it("requires a non-empty block reason", () => {
    expectDomainError(
      () => blockItem(makeItem(), true, { updatedAt: UPDATED_AT }),
      "ITEM_BLOCK_REASON_REQUIRED",
      "reason",
    );
    expectDomainError(
      () => blockItem(makeItem(), true, { reason: null, updatedAt: UPDATED_AT }),
      "ITEM_BLOCK_REASON_REQUIRED",
      "reason",
    );
    expectDomainError(
      () => blockItem(makeItem(), true, { reason: "   ", updatedAt: UPDATED_AT }),
      "ITEM_BLOCK_REASON_REQUIRED",
      "reason",
    );
  });

  it("unblocks without changing status and clears the reason", () => {
    const blocked = makeItem({
      status: "in_progress",
      blocked: true,
      blockReason: "Waiting",
    });
    const unblocked = blockItem(blocked, false, { updatedAt: UPDATED_AT });

    expect(unblocked.status).toBe("in_progress");
    expect(unblocked.blocked).toBe(false);
    expect(unblocked.blockReason).toBeNull();
    expect(unblocked.completion).toBeNull();
  });

  it("does not mutate frozen input items", () => {
    const item = deepFreeze(makeItem());
    const blocked = blockItem(item, true, {
      reason: "Waiting",
      updatedAt: UPDATED_AT,
    });

    expect(item.blocked).toBe(false);
    expect(item.blockReason).toBeNull();
    expect(blocked).not.toBe(item);
  });

  it("rejects invalid timestamps", () => {
    expectDomainError(
      () =>
        blockItem(makeItem(), true, {
          reason: "Waiting",
          updatedAt: "2026-12-02T11:00:00",
        }),
      "INVALID_UTC_TIMESTAMP",
      "updatedAt",
    );
  });
});

describe("entity-version ownership and branch validation", () => {
  it("stores an origin brief and a safe branch name", () => {
    const item = createItem(
      makeCreateInput({
        originBriefId: "brief-1",
        branch: "feature/entity-version",
      }),
    );

    expect(item.originBriefId).toBe("brief-1");
    expect(item.branch).toBe("feature/entity-version");
  });

  it("defaults the origin brief to null", () => {
    const item = createItem(makeCreateInput());

    expect(item.originBriefId).toBeNull();
  });

  it("rejects unsafe branch names", () => {
    for (const branch of [
      "has space",
      "../escape",
      "/leading",
      "trailing/",
      ".hidden",
      "a//b",
      "a.lock",
    ]) {
      expectDomainError(
        () => createItem(makeCreateInput({ branch })),
        "INVALID_BRANCH",
        "branch",
      );
    }
  });

  it("keeps the origin brief immutable through updateItem", () => {
    const item = createItem(makeCreateInput({ originBriefId: "brief-1" }));
    const updated = updateItem(item, { title: "Renamed", updatedAt: UPDATED_AT });

    expect(updated.originBriefId).toBe("brief-1");
  });
});