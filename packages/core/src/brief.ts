import {
  diffFields,
  DomainError,
  requireId,
  requireOneOf,
  requireText,
  requireUtcTimestamp,
  requireVerbatimText,
  type EntityFieldChange,
  type EntityId,
  type IsoUtcTimestamp,
} from "./common.js";

const BRIEF_STATUSES = [
  "captured",
  "discussing",
  "shaped",
  "adopted",
  "parked",
  "rejected",
] as const;

const EXPECTATION_KINDS = ["outcome", "constraint", "non_goal"] as const;

export type BriefStatus = (typeof BRIEF_STATUSES)[number];
export type ExpectationKind = (typeof EXPECTATION_KINDS)[number];

export interface BriefExpectation {
  id: string;
  description: string;
  kind: ExpectationKind;
}

export interface Brief {
  id: string;
  title: string;
  statement: string;
  summary: string | null;
  status: BriefStatus;
  expectations: readonly BriefExpectation[];
  itemIds: readonly string[];
  decisionIds: readonly string[];
  milestoneId: string | null;
  createdAt: IsoUtcTimestamp;
  updatedAt: IsoUtcTimestamp;
}

export interface CaptureBriefInput {
  id: string;
  title: string;
  statement: string;
  createdAt: IsoUtcTimestamp;
  summary?: string | null;
  expectations?: readonly BriefExpectation[];
}

export interface UpdateBriefPatch {
  title?: string;
  summary?: string | null;
  expectations?: readonly BriefExpectation[];
  updatedAt: IsoUtcTimestamp;
}

export interface LinkBriefInput {
  decisionIds?: readonly string[];
  /** Decision links to drop; removal wins over an addition in the same call. */
  removeDecisionIds?: readonly string[];
  milestoneId?: string | null;
  updatedAt: IsoUtcTimestamp;
}

export interface TransitionBriefInput {
  updatedAt: IsoUtcTimestamp;
}

const BRIEF_TRANSITIONS: Readonly<
  Record<BriefStatus, readonly BriefStatus[]>
> = {
  captured: ["discussing", "shaped", "parked", "rejected"],
  discussing: ["captured", "shaped", "parked", "rejected"],
  shaped: ["discussing", "adopted", "parked", "rejected"],
  parked: ["discussing", "rejected"],
  // B072: adopting or rejecting a brief is a review outcome, not a tombstone.
  // History keeps every move, so a brief can be reopened for correction; only a
  // released milestone freezes content and ownership.
  adopted: ["discussing", "shaped", "parked"],
  rejected: ["discussing"],
};

function cloneExpectations(
  expectations: readonly BriefExpectation[],
): readonly BriefExpectation[] {
  return expectations.map((expectation) => ({
    id: expectation.id,
    description: expectation.description,
    kind: expectation.kind,
  }));
}

function cloneBrief(brief: Brief): Brief {
  return {
    id: brief.id,
    title: brief.title,
    statement: brief.statement,
    summary: brief.summary,
    status: brief.status,
    expectations: cloneExpectations(brief.expectations),
    itemIds: [...brief.itemIds],
    decisionIds: [...brief.decisionIds],
    milestoneId: brief.milestoneId,
    createdAt: brief.createdAt,
    updatedAt: brief.updatedAt,
  };
}

function normalizeExpectations(
  expectations: readonly BriefExpectation[] | undefined,
): readonly BriefExpectation[] {
  if (expectations === undefined) {
    return [];
  }
  if (!Array.isArray(expectations)) {
    throw new DomainError(
      "INVALID_EXPECTATIONS",
      "expectations must be an array.",
      "expectations",
    );
  }
  const normalized: BriefExpectation[] = [];
  const seen = new Set<string>();
  const list = expectations as readonly BriefExpectation[];
  for (const [index, expectation] of list.entries()) {
    const id = requireId(expectation.id, `expectations[${index}].id`);
    if (seen.has(id)) {
      throw new DomainError(
        "DUPLICATE_ID",
        "expectations must not contain duplicate IDs.",
        "expectations",
      );
    }
    seen.add(id);
    normalized.push({
      id,
      description: requireText(
        expectation.description,
        `expectations[${index}].description`,
      ),
      kind: requireOneOf(
        expectation.kind,
        EXPECTATION_KINDS,
        `expectations[${index}].kind`,
      ),
    });
  }
  return normalized;
}

function mergeLinkIds(
  existing: readonly string[],
  additional: readonly string[] | undefined,
  existingField: string,
  additionalField: string,
): readonly string[] {
  const merged: string[] = [];
  const seen = new Set<string>();
  const add = (value: unknown, field: string): void => {
    const id = requireId(value, field);
    if (!seen.has(id)) {
      seen.add(id);
      merged.push(id);
    }
  };
  for (const [index, id] of existing.entries()) {
    add(id, `${existingField}[${index}]`);
  }
  if (additional !== undefined) {
    if (!Array.isArray(additional)) {
      throw new DomainError(
        "INVALID_ID_LIST",
        `${additionalField} must be an array.`,
        additionalField,
      );
    }
    for (const [index, id] of additional.entries()) {
      add(id, `${additionalField}[${index}]`);
    }
  }
  return merged;
}

export function captureBrief(input: CaptureBriefInput): Brief {
  const id: EntityId = requireId(input.id, "id");
  const title = requireText(input.title, "title");
  const statement = requireVerbatimText(input.statement, "statement");
  const summary =
    input.summary === undefined || input.summary === null
      ? null
      : requireText(input.summary, "summary");
  const expectations = normalizeExpectations(input.expectations);
  const createdAt = requireUtcTimestamp(input.createdAt, "createdAt");

  return {
    id,
    title,
    statement,
    summary,
    status: "captured",
    expectations,
    itemIds: [],
    decisionIds: [],
    milestoneId: null,
    createdAt,
    updatedAt: createdAt,
  };
}

/**
 * Corrects a brief without rewriting its statement. Adoption and rejection are
 * review outcomes, not freezes: B072 moved the content boundary to release, so
 * a released-milestone check lives with the milestone rules instead of here.
 * Every change is expected to be recorded as a field-level history row.
 */
export function updateBrief(brief: Brief, patch: UpdateBriefPatch): Brief {
  const updatedAt = requireUtcTimestamp(patch.updatedAt, "updatedAt");
  const title =
    patch.title === undefined ? brief.title : requireText(patch.title, "title");
  const summary =
    patch.summary === undefined
      ? brief.summary
      : patch.summary === null
        ? null
        : requireText(patch.summary, "summary");
  const expectations =
    patch.expectations === undefined
      ? cloneExpectations(brief.expectations)
      : normalizeExpectations(patch.expectations);

  return {
    ...cloneBrief(brief),
    title,
    summary,
    expectations,
    updatedAt,
  };
}

export function linkBrief(brief: Brief, links: LinkBriefInput): Brief {
  const merged = mergeLinkIds(
    brief.decisionIds,
    links.decisionIds,
    "brief.decisionIds",
    "links.decisionIds",
  );
  const removed = new Set<string>();
  if (links.removeDecisionIds !== undefined) {
    if (!Array.isArray(links.removeDecisionIds)) {
      throw new DomainError(
        "INVALID_ID_LIST",
        "links.removeDecisionIds must be an array.",
        "links.removeDecisionIds",
      );
    }
    for (const [index, value] of links.removeDecisionIds.entries()) {
      removed.add(requireId(value, `links.removeDecisionIds[${String(index)}]`));
    }
  }
  // B072: a wrong link must be removable with a normal command. Removing an
  // absent link is a no-op so retries stay idempotent.
  const decisionIds =
    removed.size === 0 ? merged : merged.filter((id) => !removed.has(id));
  const milestoneId =
    links.milestoneId === undefined
      ? brief.milestoneId
      : links.milestoneId === null
        ? null
        : requireId(links.milestoneId, "links.milestoneId");
  const updatedAt = requireUtcTimestamp(links.updatedAt, "updatedAt");

  return {
    ...cloneBrief(brief),
    decisionIds,
    milestoneId,
    updatedAt,
  };
}

/** Adds an item to the derived projection; `originBriefId` remains authoritative. */
export function appendBriefItem(
  brief: Brief,
  itemId: string,
  updatedAt: IsoUtcTimestamp,
): Brief {
  const id = requireId(itemId, "itemId");
  if (brief.itemIds.includes(id)) {
    return {
      ...cloneBrief(brief),
      updatedAt: requireUtcTimestamp(updatedAt, "updatedAt"),
    };
  }
  return {
    ...cloneBrief(brief),
    itemIds: [...brief.itemIds, id],
    updatedAt: requireUtcTimestamp(updatedAt, "updatedAt"),
  };
}

export const BRIEF_ENTRY_KINDS = ["statement", "discussion"] as const;
export type BriefEntryKind = (typeof BRIEF_ENTRY_KINDS)[number];
export const BRIEF_ENTRY_MAX_LENGTH = 8192;

export interface BriefEntryDraft {
  readonly entryKind: BriefEntryKind;
  readonly body: string;
}

/**
 * Validates one append-only Brief entry (B069). The body is preserved verbatim:
 * trimming or normalizing user wording would rewrite the record the entry
 * exists to protect.
 */
export function normalizeBriefEntry(input: {
  entryKind: unknown;
  body: unknown;
}): BriefEntryDraft {
  const entryKind = requireOneOf(
    input.entryKind,
    BRIEF_ENTRY_KINDS,
    "entryKind",
  );
  const body = requireVerbatimText(input.body, "body");
  if (body.length > BRIEF_ENTRY_MAX_LENGTH) {
    throw new DomainError(
      "INVALID_TEXT",
      `body exceeds the maximum length of ${String(BRIEF_ENTRY_MAX_LENGTH)}.`,
      "body",
    );
  }
  return { entryKind, body };
}

/** The immutable statement is always the first timeline entry. */
export function briefStatementEntry(brief: Brief): BriefEntryDraft {
  return normalizeBriefEntry({
    entryKind: "statement",
    body: brief.statement,
  });
}

const BRIEF_CONTENT_FIELDS = ["title", "summary", "expectations"] as const;
const BRIEF_LINK_FIELDS = ["decisionIds", "milestoneId"] as const;

/** Title/summary/expectation changes for a field-level history row. */
export function briefContentChanges(
  before: Brief,
  after: Brief,
): readonly EntityFieldChange[] {
  return diffFields(before, after, BRIEF_CONTENT_FIELDS);
}

/** Decision and milestone link changes for a link-level history row. */
export function briefLinkChanges(
  before: Brief,
  after: Brief,
): readonly EntityFieldChange[] {
  return diffFields(before, after, BRIEF_LINK_FIELDS);
}

export function transitionBrief(
  brief: Brief,
  to: BriefStatus,
  input: TransitionBriefInput,
): Brief {
  const target = requireOneOf(to, BRIEF_STATUSES, "to");
  const current = requireOneOf(brief.status, BRIEF_STATUSES, "brief.status");
  const allowed = BRIEF_TRANSITIONS[current];
  if (!allowed.includes(target)) {
    throw new DomainError(
      "INVALID_BRIEF_TRANSITION",
      `Brief status cannot transition from ${current} to ${target}.`,
      "status",
    );
  }
  if (
    target === "adopted" &&
    brief.itemIds.length === 0 &&
    brief.decisionIds.length === 0
  ) {
    throw new DomainError(
      "BRIEF_ADOPTION_REQUIRES_LINK",
      "A brief can only be adopted when it already has an item or decision link.",
      "status",
    );
  }
  const updatedAt = requireUtcTimestamp(input.updatedAt, "updatedAt");

  return {
    ...cloneBrief(brief),
    status: target,
    updatedAt,
  };
}