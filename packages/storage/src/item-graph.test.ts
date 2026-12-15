import { describe, expect, it } from "vitest";
import type { StorageError } from "./errors.js";
import { validateItemGraph } from "./item-graph.js";
import type { ItemGraphNode } from "./item-graph.js";

function node(
  id: string,
  parentId: string | null = null,
  dependencies: readonly string[] = [],
): ItemGraphNode {
  return { id, parentId, dependencies };
}

function expectInvalid(
  nodes: readonly ItemGraphNode[],
  field: string,
): void {
  try {
    validateItemGraph(nodes);
  } catch (error) {
    expect((error as StorageError).code).toBe("INVALID_WRITE");
    expect((error as StorageError).field).toBe(field);
    return;
  }
  throw new Error("Expected an item graph validation error.");
}

describe("validateItemGraph", () => {
  it("accepts a legal parent chain and dependency DAG", () => {
    expect(() =>
      validateItemGraph([
        node("a"),
        node("b", "a", ["a"]),
        node("c", "b", ["a", "b"]),
      ]),
    ).not.toThrow();
  });

  it("rejects self and missing parent/dependency targets", () => {
    expectInvalid([node("a", "a")], "item.parentId");
    expectInvalid([node("a", "missing")], "item.parentId");
    expectInvalid([node("a", null, ["a"])], "item.dependencies");
    expectInvalid([node("a", null, ["missing"])], "item.dependencies");
  });

  it("rejects duplicate dependencies", () => {
    expectInvalid([node("a"), node("b", null, ["a", "a"])], "item.dependencies");
  });

  it("rejects parent cycles", () => {
    expectInvalid([node("a", "b"), node("b", "a")], "item.parentId");
  });

  it("rejects dependency cycles", () => {
    expectInvalid([node("a", null, ["b"]), node("b", null, ["a"])], "item.dependencies");
    expectInvalid(
      [node("a", null, ["b"]), node("b", null, ["c"]), node("c", null, ["a"])],
      "item.dependencies",
    );
  });

  it("rejects duplicate ids in the snapshot", () => {
    expectInvalid([node("a"), node("a")], "item.id");
  });
});