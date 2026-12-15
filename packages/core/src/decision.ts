import {
  DomainError,
  requireId,
  requireOneOf,
  requireText,
  requireUtcTimestamp,
  type IsoUtcTimestamp,
} from "./common.js";

const DECISION_STATUSES = ["proposed", "accepted", "superseded"] as const;

export type DecisionStatus = (typeof DECISION_STATUSES)[number];

export interface Decision {
  id: string;
  title: string;
  rationale: string;
  status: DecisionStatus;
  decidedAt: IsoUtcTimestamp;
  createdAt: IsoUtcTimestamp;
  updatedAt: IsoUtcTimestamp;
}

export interface RecordDecisionInput {
  id: string;
  title: string;
  rationale: string;
  decidedAt: IsoUtcTimestamp;
  createdAt: IsoUtcTimestamp;
  status?: DecisionStatus;
}

export interface SupersedeDecisionInput {
  updatedAt: IsoUtcTimestamp;
}

function cloneDecision(decision: Decision): Decision {
  return { ...decision };
}

export function recordDecision(input: RecordDecisionInput): Decision {
  const id = requireId(input.id, "id");
  const title = requireText(input.title, "title");
  const rationale = requireText(input.rationale, "rationale");
  const status =
    input.status === undefined
      ? "accepted"
      : requireOneOf(input.status, DECISION_STATUSES, "status");
  const decidedAt = requireUtcTimestamp(input.decidedAt, "decidedAt");
  const createdAt = requireUtcTimestamp(input.createdAt, "createdAt");

  return {
    id,
    title,
    rationale,
    status,
    decidedAt,
    createdAt,
    updatedAt: createdAt,
  };
}

export function supersedeDecision(
  decision: Decision,
  input: SupersedeDecisionInput,
): Decision {
  const current = requireOneOf(
    decision.status,
    DECISION_STATUSES,
    "decision.status",
  );
  if (current === "superseded") {
    throw new DomainError(
      "INVALID_DECISION_TRANSITION",
      "A superseded decision cannot be superseded again.",
      "status",
    );
  }
  const updatedAt = requireUtcTimestamp(input.updatedAt, "updatedAt");

  return {
    ...cloneDecision(decision),
    status: "superseded",
    updatedAt,
  };
}