/**
 * Project Item graph validation.
 *
 * Storage validates the entire post-change Item snapshot for a project whenever
 * a write inserts/replaces/deletes an Item. This closes graph invariants that the
 * pure Core commands deliberately leave to the transactional storage layer:
 * same-project targets only, no self edges, no duplicate dependencies, no
 * parent/dependency cycles, and no deletion of an Item still referenced by
 * another Item.
 */
import { invalidWrite } from "./errors.js";

export interface ItemGraphNode {
  readonly id: string;
  readonly parentId: string | null;
  readonly dependencies: readonly string[];
}

function assertParentGraphAcyclic(
  nodes: readonly ItemGraphNode[],
  byId: ReadonlyMap<string, ItemGraphNode>,
): void {
  const state = new Map<string, "visiting" | "visited">();

  const visit = (id: string): void => {
    const current = state.get(id);
    if (current === "visited") {
      return;
    }
    if (current === "visiting") {
      throw invalidWrite(
        "Item parent references form a cycle.",
        "item.parentId",
      );
    }
    state.set(id, "visiting");
    const parentId = byId.get(id)?.parentId ?? null;
    if (parentId !== null) {
      visit(parentId);
    }
    state.set(id, "visited");
  };

  for (const node of nodes) {
    if (state.get(node.id) === undefined) {
      visit(node.id);
    }
  }
}

function assertDependencyGraphAcyclic(
  nodes: readonly ItemGraphNode[],
  byId: ReadonlyMap<string, ItemGraphNode>,
): void {
  const state = new Map<string, "visiting" | "visited">();

  const visit = (id: string): void => {
    const current = state.get(id);
    if (current === "visited") {
      return;
    }
    if (current === "visiting") {
      throw invalidWrite(
        "Item dependency references form a cycle.",
        "item.dependencies",
      );
    }
    state.set(id, "visiting");
    for (const dependencyId of byId.get(id)?.dependencies ?? []) {
      visit(dependencyId);
    }
    state.set(id, "visited");
  };

  for (const node of nodes) {
    if (state.get(node.id) === undefined) {
      visit(node.id);
    }
  }
}

/**
 * Validates the complete post-change Item snapshot. All target edges must point
 * to Items in the same project snapshot; cross-project IDs therefore fail as
 * dangling references without revealing anything about the other project.
 */
export function validateItemGraph(
  nodes: readonly ItemGraphNode[],
): void {
  const byId = new Map<string, ItemGraphNode>();
  for (const node of nodes) {
    if (byId.has(node.id)) {
      throw invalidWrite(
        "The project Item snapshot contains duplicate ids.",
        "item.id",
      );
    }
    byId.set(node.id, node);
  }

  for (const node of nodes) {
    if (node.parentId !== null) {
      if (node.parentId === node.id) {
        throw invalidWrite(
          "An Item cannot be its own parent.",
          "item.parentId",
        );
      }
      if (!byId.has(node.parentId)) {
        throw invalidWrite(
          "An Item parent must exist in the same project.",
          "item.parentId",
        );
      }
    }

    const seenDependencies = new Set<string>();
    for (const dependencyId of node.dependencies) {
      if (dependencyId === node.id) {
        throw invalidWrite(
          "An Item cannot depend on itself.",
          "item.dependencies",
        );
      }
      if (seenDependencies.has(dependencyId)) {
        throw invalidWrite(
          "An Item must not list the same dependency twice.",
          "item.dependencies",
        );
      }
      seenDependencies.add(dependencyId);
      if (!byId.has(dependencyId)) {
        throw invalidWrite(
          "An Item dependency must exist in the same project.",
          "item.dependencies",
        );
      }
    }
  }

  assertParentGraphAcyclic(nodes, byId);
  assertDependencyGraphAcyclic(nodes, byId);
}