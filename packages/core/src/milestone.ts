import {
  DomainError,
  requireId,
  requireOneOf,
  requireText,
  requireUtcTimestamp,
  type IsoUtcTimestamp,
} from "./common.js";

const MILESTONE_STATUSES = ["open", "released", "cancelled"] as const;

export type MilestoneStatus = (typeof MILESTONE_STATUSES)[number];

export interface Milestone {
  id: string;
  name: string;
  objective: string | null;
  targetDate: IsoUtcTimestamp | null;
  status: MilestoneStatus;
  createdAt: IsoUtcTimestamp;
  updatedAt: IsoUtcTimestamp;
}

export interface CreateMilestoneInput {
  id: string;
  name: string;
  createdAt: IsoUtcTimestamp;
  objective?: string | null;
  targetDate?: IsoUtcTimestamp | null;
}

export interface UpdateMilestonePatch {
  name?: string;
  objective?: string | null;
  targetDate?: IsoUtcTimestamp | null;
  updatedAt: IsoUtcTimestamp;
}

export interface CancelMilestoneInput {
  updatedAt: IsoUtcTimestamp;
}

export interface ReleaseMilestoneInput {
  updatedAt: IsoUtcTimestamp;
}

function cloneMilestone(milestone: Milestone): Milestone {
  return { ...milestone };
}

function nullableText(
  value: string | null | undefined,
  field: string,
): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  return requireText(value, field);
}

function nullableTimestamp(
  value: IsoUtcTimestamp | null | undefined,
): IsoUtcTimestamp | null {
  if (value === undefined || value === null) {
    return null;
  }
  return requireUtcTimestamp(value, "targetDate");
}

function assertNotFrozen(milestone: Milestone): void {
  if (milestone.status === "released" || milestone.status === "cancelled") {
    throw new DomainError(
      "MILESTONE_FROZEN",
      `A ${milestone.status} milestone is frozen.`,
      "status",
    );
  }
}

/** Released milestones freeze every Brief and existing Item beneath them. */
export function assertMilestoneAllowsWork(
  milestone: Milestone | null,
): void {
  if (milestone !== null && milestone.status === "released") {
    throw new DomainError(
      "MILESTONE_FROZEN",
      `Milestone ${milestone.id} is released; its briefs and items are frozen.`,
      "milestone.status",
    );
  }
}

/** A Brief may only be assigned to an open milestone. */
export function assertMilestoneAcceptsAssignment(
  milestone: Milestone,
): void {
  if (milestone.status !== "open") {
    throw new DomainError(
      "MILESTONE_FROZEN",
      `A brief cannot be assigned to a ${milestone.status} milestone.`,
      "milestone.status",
    );
  }
}

export function createMilestone(input: CreateMilestoneInput): Milestone {
  const id = requireId(input.id, "id");
  const name = requireText(input.name, "name");
  const objective = nullableText(input.objective, "objective");
  const targetDate = nullableTimestamp(input.targetDate);
  const createdAt = requireUtcTimestamp(input.createdAt, "createdAt");

  return {
    id,
    name,
    objective,
    targetDate,
    status: "open",
    createdAt,
    updatedAt: createdAt,
  };
}

export function updateMilestone(
  milestone: Milestone,
  patch: UpdateMilestonePatch,
): Milestone {
  assertNotFrozen(milestone);
  const updatedAt = requireUtcTimestamp(patch.updatedAt, "updatedAt");
  const name =
    patch.name === undefined
      ? milestone.name
      : requireText(patch.name, "name");
  const objective =
    patch.objective === undefined
      ? milestone.objective
      : nullableText(patch.objective, "objective");
  const targetDate =
    patch.targetDate === undefined
      ? milestone.targetDate
      : patch.targetDate === null
        ? null
        : requireUtcTimestamp(patch.targetDate, "targetDate");

  return {
    ...cloneMilestone(milestone),
    name,
    objective,
    targetDate,
    updatedAt,
  };
}

/**
 * Freezes an open milestone as released. This is the milestone half of the
 * owner-only publish command: it is deliberately its own function so every
 * milestone transition, including "open -> released", stays in this module.
 */
export function releaseMilestone(
  milestone: Milestone,
  input: ReleaseMilestoneInput,
): Milestone {
  const current = requireOneOf(
    milestone.status,
    MILESTONE_STATUSES,
    "milestone.status",
  );
  if (current === "released") {
    throw new DomainError(
      "MILESTONE_FROZEN",
      "A released milestone is frozen.",
      "status",
    );
  }
  if (current !== "open") {
    throw new DomainError(
      "INVALID_MILESTONE_TRANSITION",
      `Only an open milestone can be released, not ${current}.`,
      "status",
    );
  }
  const updatedAt = requireUtcTimestamp(input.updatedAt, "updatedAt");

  return {
    ...cloneMilestone(milestone),
    status: "released",
    updatedAt,
  };
}

export function cancelMilestone(
  milestone: Milestone,
  input: CancelMilestoneInput,
): Milestone {
  const current = requireOneOf(
    milestone.status,
    MILESTONE_STATUSES,
    "milestone.status",
  );
  if (current === "cancelled") {
    throw new DomainError(
      "INVALID_MILESTONE_TRANSITION",
      "A cancelled milestone cannot be cancelled again.",
      "status",
    );
  }
  if (current === "released") {
    throw new DomainError(
      "MILESTONE_FROZEN",
      "A released milestone is frozen.",
      "status",
    );
  }
  const updatedAt = requireUtcTimestamp(input.updatedAt, "updatedAt");

  return {
    ...cloneMilestone(milestone),
    status: "cancelled",
    updatedAt,
  };
}