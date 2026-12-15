export { DomainError, diffFields, fieldText } from "./common.js";
export type {
  EntityFieldChange,
  EntityId,
  IsoUtcTimestamp,
} from "./common.js";

export {
  BRIEF_ENTRY_KINDS,
  BRIEF_ENTRY_MAX_LENGTH,
  briefContentChanges,
  briefLinkChanges,
  briefStatementEntry,
  captureBrief,
  linkBrief,
  normalizeBriefEntry,
  transitionBrief,
  updateBrief,
  appendBriefItem,
} from "./brief.js";
export type {
  Brief,
  BriefEntryDraft,
  BriefEntryKind,
  BriefExpectation,
  BriefStatus,
  CaptureBriefInput,
  ExpectationKind,
  LinkBriefInput,
  TransitionBriefInput,
  UpdateBriefPatch,
} from "./brief.js";

export {
  blockItem,
  createItem,
  itemBlockChanges,
  itemTransitionChanges,
  itemUpdateChanges,
  transitionItem,
  updateItem,
} from "./item.js";
export type {
  AcceptanceCriterion,
  BlockItemInput,
  CompletionResolution,
  CreateItemInput,
  Item,
  ItemCompletion,
  ItemDependencySnapshot,
  ItemKind,
  ItemPriority,
  ItemStatus,
  TransitionItemInput,
  UpdateItemPatch,
} from "./item.js";

export {
  cancelMilestone,
  createMilestone,
  releaseMilestone,
  updateMilestone,
  assertMilestoneAcceptsAssignment,
  assertMilestoneAllowsWork,
} from "./milestone.js";
export type {
  CancelMilestoneInput,
  CreateMilestoneInput,
  Milestone,
  MilestoneStatus,
  ReleaseMilestoneInput,
  UpdateMilestonePatch,
} from "./milestone.js";

export { discardRelease, prepareRelease, publishRelease } from "./release.js";
export type {
  DiscardReleaseInput,
  PrepareReleaseInput,
  PublishReleaseInput,
  PublishReleaseResult,
  Release,
  ReleaseBriefExclusion,
  ReleaseExclusion,
  ReleaseStatus,
} from "./release.js";


export { recordDecision, supersedeDecision } from "./decision.js";
export type {
  Decision,
  DecisionStatus,
  RecordDecisionInput,
  SupersedeDecisionInput,
} from "./decision.js";

export {
  AUTHORIZATION_DENY_REASONS,
  MEMBERSHIP_ROLES,
  MEMBERSHIP_STATUSES,
  PRINCIPAL_KINDS,
  PROJECT_ACTIONS,
  assertProjectAction,
  authorizeProjectAction,
  changeMembershipRole,
  changePrincipalFrozenState,
  createAuditContext,
  createPrincipal,
  createProject,
  grantMembership,
  revokeMembership,
  updatePrincipalDisplayName,
  updateProject,
} from "./identity.js";
export type {
  AuditContext,
  AuthorizationAllowed,
  AuthorizationDenied,
  AuthorizationDenyReason,
  AuthorizationInput,
  AuthorizationResult,
  ChangeMembershipRoleInput,
  ChangePrincipalFrozenStateInput,
  CreateAuditContextInput,
  CreatePrincipalInput,
  CreateProjectInput,
  GrantMembershipInput,
  Membership,
  MembershipRole,
  MembershipStatus,
  Principal,
  PrincipalKind,
  PrincipalReference,
  Project,
  ProjectAction,
  RevokeMembershipInput,
  UpdatePrincipalDisplayNameInput,
  UpdateProjectInput,
} from "./identity.js";
