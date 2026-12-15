import {
  diffFields,
  DomainError,
  requireId,
  requireOneOf,
  requireText,
  requireUtcTimestamp,
  uniqueIds,
  type EntityFieldChange,
  type EntityId,
  type IsoUtcTimestamp,
} from "./common.js";

const ITEM_KINDS = ["feature", "task", "bug", "chore", "epic"] as const;
const ITEM_STATUSES = ["todo", "in_progress", "done", "cancelled"] as const;
const ITEM_PRIORITIES = ["low", "medium", "high", "urgent"] as const;
const COMPLETION_RESOLUTIONS = [
  "completed",
  "not_required",
  "duplicate",
] as const;

export type ItemKind = (typeof ITEM_KINDS)[number];
export type ItemStatus = (typeof ITEM_STATUSES)[number];
export type ItemPriority = (typeof ITEM_PRIORITIES)[number];
export type CompletionResolution = (typeof COMPLETION_RESOLUTIONS)[number];

export interface AcceptanceCriterion {
  id: string;
  description: string;
}

export interface ItemCompletion {
  resolution: CompletionResolution;
  evidenceRefs: readonly string[];
  duplicateOf: string | null;
  closedAt: IsoUtcTimestamp;
}

export interface Item {
  id: string;
  kind: ItemKind;
  status: ItemStatus;
  priority: ItemPriority;
  title: string;
  objective: string | null;
  parentId: string | null;
  dependencies: readonly string[];
  /** @deprecated Brief-based release partitions legacy read-only value; new items always store null. */
  milestoneId: string | null;
  originBriefId: string | null;
  branch: string | null;
  acceptance: readonly AcceptanceCriterion[];
  blocked: boolean;
  blockReason: string | null;
  completion: ItemCompletion | null;
  createdAt: IsoUtcTimestamp;
  updatedAt: IsoUtcTimestamp;
}

export interface CreateItemInput {
  id: string;
  title: string;
  createdAt: IsoUtcTimestamp;
  kind?: ItemKind;
  priority?: ItemPriority;
  objective?: string | null;
  parentId?: string | null;
  dependencies?: readonly string[];
  originBriefId?: string | null;
  branch?: string | null;
  acceptance?: readonly AcceptanceCriterion[];
}

export interface UpdateItemPatch {
  title?: string;
  objective?: string | null;
  kind?: ItemKind;
  priority?: ItemPriority;
  parentId?: string | null;
  dependencies?: readonly string[];
  branch?: string | null;
  acceptance?: readonly AcceptanceCriterion[];
  /**
   * Moves the work item to another brief (B072). `originBriefId` is
   * authoritative, so the adapter is expected to resync both Brief.itemIds
   * projections in the same transaction.
   */
  originBriefId?: string | null;
  updatedAt: IsoUtcTimestamp;
}

export interface ItemDependencySnapshot {
  id: string;
  status: ItemStatus;
}

export interface TransitionItemInput {
  updatedAt: IsoUtcTimestamp;
  completion?: ItemCompletion | null;
  dependencies?: readonly ItemDependencySnapshot[];
}

export interface BlockItemInput {
  reason?: string | null;
  updatedAt: IsoUtcTimestamp;
}

const ITEM_TRANSITIONS: Readonly<Record<ItemStatus, readonly ItemStatus[]>> = {
  todo: ["in_progress", "cancelled"],
  in_progress: ["todo", "done", "cancelled"],
  done: ["in_progress"],
  cancelled: ["todo"],
};

function nullableText(
  value: string | null | undefined,
  field: string,
): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  return requireText(value, field);
}

const BRANCH_SEGMENT_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/u;

function branchName(value: string | null | undefined): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  const branch = requireText(value, "branch");
  const segments = branch.split("/");
  const valid =
    branch.length <= 200 &&
    segments.every(
      (segment) =>
        BRANCH_SEGMENT_PATTERN.test(segment) && !segment.endsWith(".lock"),
    );
  if (!valid) {
    throw new DomainError(
      "INVALID_BRANCH",
      "branch must be a safe branch name: 1-200 characters, segments of A-Za-z0-9._- not starting with '.', without '..' or empty segments.",
      "branch",
    );
  }
  return branch;
}

function cloneAcceptance(
  acceptance: readonly AcceptanceCriterion[],
): readonly AcceptanceCriterion[] {
  return acceptance.map((criterion) => ({
    id: criterion.id,
    description: criterion.description,
  }));
}

function cloneCompletion(
  completion: ItemCompletion | null,
): ItemCompletion | null {
  if (completion === null) {
    return null;
  }
  return {
    resolution: completion.resolution,
    evidenceRefs: [...completion.evidenceRefs],
    duplicateOf: completion.duplicateOf,
    closedAt: completion.closedAt,
  };
}

function cloneItem(item: Item): Item {
  return {
    ...item,
    dependencies: [...item.dependencies],
    acceptance: cloneAcceptance(item.acceptance),
    completion: cloneCompletion(item.completion),
  };
}

function requireNonSelfId(
  value: unknown,
  itemId: string,
  field: string,
): EntityId {
  const id = requireId(value, field);
  if (id === itemId) {
    throw new DomainError(
      "ITEM_SELF_REFERENCE",
      `${field} must not reference the item itself.`,
      field,
    );
  }
  return id;
}

function normalizeDependencies(
  dependencies: readonly string[] | undefined,
  field: string,
  itemId: string,
): readonly string[] {
  const ids = uniqueIds(dependencies === undefined ? [] : dependencies, field);
  for (const id of ids) {
    if (id === itemId) {
      throw new DomainError(
        "ITEM_SELF_REFERENCE",
        `${field} must not reference the item itself.`,
        field,
      );
    }
  }
  return ids;
}

function normalizeAcceptance(
  acceptance: readonly AcceptanceCriterion[] | undefined,
  field: string,
): readonly AcceptanceCriterion[] {
  if (acceptance === undefined) {
    return [];
  }
  if (!Array.isArray(acceptance)) {
    throw new DomainError(
      "INVALID_ACCEPTANCE",
      `${field} must be an array.`,
      field,
    );
  }
  const normalized: AcceptanceCriterion[] = [];
  const seen = new Set<string>();
  const list = acceptance as readonly AcceptanceCriterion[];
  for (const [index, criterion] of list.entries()) {
    const id = requireId(criterion.id, `${field}[${index}].id`);
    if (seen.has(id)) {
      throw new DomainError(
        "DUPLICATE_ID",
        `${field} must not contain duplicate IDs.`,
        field,
      );
    }
    seen.add(id);
    normalized.push({
      id,
      description: requireText(
        criterion.description,
        `${field}[${index}].description`,
      ),
    });
  }
  return normalized;
}

function sameAcceptance(
  left: readonly AcceptanceCriterion[],
  right: readonly AcceptanceCriterion[],
): boolean {
  if (left.length !== right.length) {
    return false;
  }
  return left.every((criterion, index) => {
    const other = right[index];
    return (
      other !== undefined &&
      criterion.id === other.id &&
      criterion.description === other.description
    );
  });
}

function normalizeCompletion(
  completion: ItemCompletion,
  itemId: string,
): ItemCompletion {
  const resolution = requireOneOf(
    completion.resolution,
    COMPLETION_RESOLUTIONS,
    "completion.resolution",
  );
  if (!Array.isArray(completion.evidenceRefs)) {
    throw new DomainError(
      "INVALID_EVIDENCE_REFS",
      "completion.evidenceRefs must be an array.",
      "completion.evidenceRefs",
    );
  }
  const evidenceRefs = completion.evidenceRefs.map((reference, index) =>
    requireText(reference, `completion.evidenceRefs[${index}]`),
  );
  const closedAt = requireUtcTimestamp(
    completion.closedAt,
    "completion.closedAt",
  );

  let duplicateOf: string | null = null;
  if (completion.duplicateOf !== null && completion.duplicateOf !== undefined) {
    const candidate = requireId(
      completion.duplicateOf,
      "completion.duplicateOf",
    );
    if (resolution !== "duplicate") {
      throw new DomainError(
        "ITEM_COMPLETION_DUPLICATE_NOT_ALLOWED",
        "Only duplicate completion may declare duplicateOf.",
        "completion.duplicateOf",
      );
    }
    if (candidate === itemId) {
      throw new DomainError(
        "ITEM_COMPLETION_DUPLICATE_SELF",
        "completion.duplicateOf must not reference the item itself.",
        "completion.duplicateOf",
      );
    }
    duplicateOf = candidate;
  } else if (resolution === "duplicate") {
    throw new DomainError(
      "ITEM_COMPLETION_DUPLICATE_REQUIRED",
      "Duplicate completion requires completion.duplicateOf.",
      "completion.duplicateOf",
    );
  }

  if (resolution === "completed" && evidenceRefs.length === 0) {
    throw new DomainError(
      "ITEM_COMPLETION_EVIDENCE_REQUIRED",
      "Completed resolution requires at least one evidence reference.",
      "completion.evidenceRefs",
    );
  }

  return { resolution, evidenceRefs, duplicateOf, closedAt };
}

function normalizeDependencySnapshot(
  dependencies: readonly ItemDependencySnapshot[] | undefined,
): ReadonlyMap<string, ItemStatus> {
  const snapshot = new Map<string, ItemStatus>();
  if (dependencies === undefined) {
    return snapshot;
  }
  if (!Array.isArray(dependencies)) {
    throw new DomainError(
      "INVALID_DEPENDENCY_SNAPSHOT",
      "dependencies must be an array of dependency snapshots.",
      "dependencies",
    );
  }
  const list = dependencies as readonly ItemDependencySnapshot[];
  for (const [index, entry] of list.entries()) {
    const id = requireId(entry.id, `dependencies[${index}].id`);
    const status = requireOneOf(
      entry.status,
      ITEM_STATUSES,
      `dependencies[${index}].status`,
    );
    if (snapshot.has(id)) {
      throw new DomainError(
        "DUPLICATE_ID",
        "dependencies must not contain duplicate IDs.",
        "dependencies",
      );
    }
    snapshot.set(id, status);
  }
  return snapshot;
}

function assertDependenciesSatisfied(
  itemDependencies: readonly string[],
  dependencies: readonly ItemDependencySnapshot[] | undefined,
): void {
  const snapshot = normalizeDependencySnapshot(dependencies);
  for (const dependencyId of itemDependencies) {
    const status = snapshot.get(dependencyId);
    if (status === undefined) {
      throw new DomainError(
        "ITEM_DEPENDENCY_UNSATISFIED",
        `Dependency ${dependencyId} is missing from the dependency snapshot.`,
        "dependencies",
      );
    }
    if (status !== "done") {
      throw new DomainError(
        "ITEM_DEPENDENCY_UNSATISFIED",
        `Dependency ${dependencyId} is ${status}, not done.`,
        "dependencies",
      );
    }
  }
}

export function createItem(input: CreateItemInput): Item {
  const id = requireId(input.id, "id");
  const title = requireText(input.title, "title");
  const kind =
    input.kind === undefined
      ? "task"
      : requireOneOf(input.kind, ITEM_KINDS, "kind");
  const priority =
    input.priority === undefined
      ? "medium"
      : requireOneOf(input.priority, ITEM_PRIORITIES, "priority");
  const objective = nullableText(input.objective, "objective");
  const parentId =
    input.parentId === undefined || input.parentId === null
      ? null
      : requireNonSelfId(input.parentId, id, "parentId");
  const dependencies = normalizeDependencies(
    input.dependencies,
    "dependencies",
    id,
  );
  const originBriefId =
    input.originBriefId === undefined || input.originBriefId === null
      ? null
      : requireId(input.originBriefId, "originBriefId");
  const branch = branchName(input.branch);
  const acceptance = normalizeAcceptance(input.acceptance, "acceptance");
  const createdAt = requireUtcTimestamp(input.createdAt, "createdAt");

  return {
    id,
    kind,
    status: "todo",
    priority,
    title,
    objective,
    parentId,
    dependencies,
    milestoneId: null,
    originBriefId,
    branch,
    acceptance,
    blocked: false,
    blockReason: null,
    completion: null,
    createdAt,
    updatedAt: createdAt,
  };
}

const ITEM_UPDATE_FIELDS = [
  "title",
  "objective",
  "kind",
  "priority",
  "parentId",
  "dependencies",
  "originBriefId",
  "branch",
  "acceptance",
  "status",
] as const;
const ITEM_TRANSITION_FIELDS = ["status", "completion"] as const;
const ITEM_BLOCK_FIELDS = ["blocked", "blockReason"] as const;

/** Field-level differences for an item.update history row (B070/B072). */
export function itemUpdateChanges(
  before: Item,
  after: Item,
): readonly EntityFieldChange[] {
  return diffFields(before, after, ITEM_UPDATE_FIELDS);
}

/** Status/completion differences for an item.transition history row. */
export function itemTransitionChanges(
  before: Item,
  after: Item,
): readonly EntityFieldChange[] {
  return diffFields(before, after, ITEM_TRANSITION_FIELDS);
}

/** Blocked-marker differences for an item.block history row. */
export function itemBlockChanges(
  before: Item,
  after: Item,
): readonly EntityFieldChange[] {
  return diffFields(before, after, ITEM_BLOCK_FIELDS);
}

export function updateItem(item: Item, patch: UpdateItemPatch): Item {
  const updatedAt = requireUtcTimestamp(patch.updatedAt, "updatedAt");
  const currentStatus = requireOneOf(item.status, ITEM_STATUSES, "item.status");

  const title =
    patch.title === undefined ? item.title : requireText(patch.title, "title");
  const objective =
    patch.objective === undefined
      ? item.objective
      : nullableText(patch.objective, "objective");
  const kind =
    patch.kind === undefined
      ? item.kind
      : requireOneOf(patch.kind, ITEM_KINDS, "kind");
  const priority =
    patch.priority === undefined
      ? item.priority
      : requireOneOf(patch.priority, ITEM_PRIORITIES, "priority");
  const parentId =
    patch.parentId === undefined
      ? item.parentId
      : patch.parentId === null
        ? null
        : requireNonSelfId(patch.parentId, item.id, "parentId");
  const dependencies =
    patch.dependencies === undefined
      ? [...item.dependencies]
      : normalizeDependencies(patch.dependencies, "dependencies", item.id);
  const branch =
    patch.branch === undefined ? item.branch : branchName(patch.branch);
  const acceptance =
    patch.acceptance === undefined
      ? cloneAcceptance(item.acceptance)
      : normalizeAcceptance(patch.acceptance, "acceptance");
  const originBriefId =
    patch.originBriefId === undefined
      ? (item.originBriefId ?? null)
      : patch.originBriefId === null
        ? null
        : requireId(patch.originBriefId, "originBriefId");
  const acceptanceChanged =
    patch.acceptance !== undefined &&
    !sameAcceptance(item.acceptance, acceptance);

  let status: ItemStatus = currentStatus;
  let completion = cloneCompletion(item.completion);
  let blocked = item.blocked;
  let blockReason = item.blockReason;
  if (currentStatus === "done" && acceptanceChanged) {
    status = "todo";
    completion = null;
    blocked = false;
    blockReason = null;
  }

  return {
    id: item.id,
    kind,
    status,
    priority,
    title,
    objective,
    parentId,
    dependencies,
    milestoneId: item.milestoneId ?? null,
    originBriefId,
    branch,
    acceptance,
    blocked,
    blockReason,
    completion,
    createdAt: item.createdAt,
    updatedAt,
  };
}

export function transitionItem(
  item: Item,
  to: ItemStatus,
  input: TransitionItemInput,
): Item {
  const target = requireOneOf(to, ITEM_STATUSES, "to");
  const current = requireOneOf(item.status, ITEM_STATUSES, "item.status");
  const allowed = ITEM_TRANSITIONS[current];
  if (!allowed.includes(target)) {
    throw new DomainError(
      "INVALID_ITEM_TRANSITION",
      `Item status cannot transition from ${current} to ${target}.`,
      "status",
    );
  }
  const updatedAt = requireUtcTimestamp(input.updatedAt, "updatedAt");

  if (target === "in_progress" || target === "done") {
    if (item.blocked) {
      throw new DomainError(
        "ITEM_BLOCKED",
        "A manually blocked item cannot enter in_progress or done.",
        "blocked",
      );
    }
    assertDependenciesSatisfied(item.dependencies, input.dependencies);
  }

  let completion: ItemCompletion | null = null;
  if (target === "done") {
    if (input.completion === undefined || input.completion === null) {
      throw new DomainError(
        "ITEM_COMPLETION_REQUIRED",
        "A done item must carry an explicit completion.",
        "completion",
      );
    }
    completion = normalizeCompletion(input.completion, item.id);
  } else if (input.completion !== undefined && input.completion !== null) {
    throw new DomainError(
      "ITEM_COMPLETION_NOT_ALLOWED",
      "Only a transition to done may carry a completion.",
      "completion",
    );
  }

  const clearsBlock =
    target === "done" || target === "cancelled";

  return {
    ...cloneItem(item),
    status: target,
    blocked: clearsBlock ? false : item.blocked,
    blockReason: clearsBlock ? null : item.blockReason,
    completion,
    updatedAt,
  };
}

export function blockItem(
  item: Item,
  blocked: boolean,
  input: BlockItemInput,
): Item {
  const updatedAt = requireUtcTimestamp(input.updatedAt, "updatedAt");

  let blockReason: string | null = null;
  if (blocked) {
    const status = requireOneOf(item.status, ITEM_STATUSES, "item.status");
    if (status !== "todo" && status !== "in_progress") {
      throw new DomainError(
        "ITEM_BLOCK_NOT_ALLOWED",
        `A ${status} item cannot be manually blocked.`,
        "status",
      );
    }
    if (
      typeof input.reason !== "string" ||
      input.reason.trim().length === 0
    ) {
      throw new DomainError(
        "ITEM_BLOCK_REASON_REQUIRED",
        "A non-empty block reason is required.",
        "reason",
      );
    }
    blockReason = input.reason.trim();
  }

  return {
    ...cloneItem(item),
    blocked,
    blockReason,
    updatedAt,
  };
}