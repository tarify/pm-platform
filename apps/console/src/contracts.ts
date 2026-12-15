import type {
  WorkspaceCatalogPort,
  WorkspaceNavigationPort,
} from "./application/workspace-ports.js";
import type {
  AgentAuthorizeContext,
  AgentAuthorizeGrant,
  AgentAuthorizeProject,
  AgentAuthorizeRequest,
} from "./app/agent-authorize.js";
export type {
  AgentAuthorizeCandidate,
  AgentAuthorizeContext,
  AgentAuthorizeGrant,
  AgentAuthorizeProject,
  AgentAuthorizeRequest,
} from "./app/agent-authorize.js";
export type {
  WorkspaceCatalogPort,
  WorkspaceCatalogSnapshot,
  WorkspaceEntry,
  WorkspaceKind,
  WorkspaceNavigationPort,
  WorkspacePortError,
  WorkspacePortErrorKind,
  WorkspacePreparation,
} from "./application/workspace-ports.js";

import type {
  ApiAgent,
  ApiAgentApplication,
  ApiAuditEventDetailsRecord,
  ApiAuditEventRecord,
  ApiBrief,
  ApiBriefEntry,
  ApiConsoleSessionProject,
  ApiEntityHistoryEntry,
  ApiDecision,
  ApiEntityRecord,
  ApiItem,
  ApiMembershipListItem,
  ApiMilestone,
  ApiPrincipal,
  ApiProjectCapabilities,
  ApiProjectSnapshot,
  ApiRelease,
  ApiUserCredential,
  AuditDetailQuery,
  MembershipRole,
  PmClient,
  PmClientOptions,
} from "@pm-platform/sdk";

export type ConsoleSection =
  | "welcome"
  | "overview"
  | "briefs"
  | "items"
  | "milestones"
  | "releases"
  | "activity"
  | "decisions"
  | "members"
  | "audit"
  | "agents"
  | "agent-authorize"
  | "admin";

export const ADMIN_SECTIONS = ["overview", "members", "sessions", "audit"] as const;
export type AdminSection = (typeof ADMIN_SECTIONS)[number];

/** Server evidence about tenant administration; the nav entry follows it. */
export type TenantAdminAccess = "unknown" | "granted" | "denied";

/** Closed set of items-view pre-filters a dashboard link may carry. */
export type ItemsRouteFilter =
  | "attention"
  | "active"
  | "todo"
  | "in_progress"
  | "done"
  | "cancelled";

export interface ConsoleRoute {
  readonly section: ConsoleSection;
  readonly projectId: string | null;
  readonly itemId: string | null;
  /** Items-only view hint from `?filter=`; never identity or audit context. */
  readonly filter?: ItemsRouteFilter | null;
  /** Present only on `#/admin/*` routes. */
  readonly adminSection?: AdminSection | null;
}

export interface Collection<RecordT> {
  readonly records: readonly RecordT[];
  /** False when a bounded loading guard stopped before nextCursor became null. */
  readonly complete: boolean;
}

export type EntityCollection<T> = Collection<ApiEntityRecord<T>>;
/** Audit events already are flat safe DTOs, not synthetic entity rows. */
export type AuditCollection = Collection<ApiAuditEventRecord>;
/** Memberships already are flat Core snapshots, not synthetic entity rows. */
export type MembershipCollection = Collection<ApiMembershipListItem>;

/**
 * Admin audit projection (membership). Loaded on demand through a `project.update`
 * re-authentication; `denied` means the server refused and the console must fall
 * back to the ordinary activity view instead of showing a degraded projection.
 */
export interface AuditDetailsState {
  readonly records: readonly ApiAuditEventDetailsRecord[];
  readonly complete: boolean;
  readonly nextCursor: string | null;
  readonly status: "idle" | "loading" | "ready" | "denied" | "failed";
}


/** User-owned agents (agent credentials) behind the 设置 → Agent 接入 page. */
export interface AgentsState {
  readonly records: readonly ApiAgent[];
  readonly status: "idle" | "loading" | "ready" | "forbidden" | "failed";
}

/** User-level remote credentials (agent credentials) shown on the same page. */
export interface UserCredentialsState {
  readonly records: readonly ApiUserCredential[];
  readonly status: "idle" | "loading" | "ready" | "forbidden" | "failed";
}

/** Tenant-level agent registration governance (agent credentials, admin only). */
export interface AgentGovernanceState {
  readonly policy: "auto" | "review" | null;
  readonly applications: readonly ApiAgentApplication[];
  readonly status: "idle" | "loading" | "ready" | "forbidden" | "failed";
}

/**
 * The single plaintext copy of an issued agent credential. It lives only in
 * controller memory, is never persisted, and is cleared when the page is left
 * or the dialog is dismissed; the server cannot return it again.
 */
export interface IssuedAgentCredential {
  readonly agentId: string;
  readonly agentName: string;
  readonly token: string;
  readonly expiresAt: string;
  readonly rotated: boolean;
}

/** The only plaintext copy of a user-level credential (agent credentials). */
export interface IssuedUserCredential {
  readonly credentialId: string;
  readonly label: string;
  readonly token: string;
  readonly expiresAt: string;
  readonly rotated: boolean;
}

/**
 * What the console actually knows about the caller's ability to manage members.
 *
 * The API never returns the caller's own Principal or role, so the console must
 * not guess one: `unknown` is the honest default and only server evidence moves
 * it. `denied` is a 403 the server returned for a membership read or write;
 * `granted` is a membership write the server accepted; `unavailable` means the
 * membership read failed for a reason that says nothing about permission.
 */
export type ManageAccess = "unknown" | "granted" | "denied" | "unavailable";

export interface BriefDraft {
  readonly id: string;
  readonly title: string;
  readonly statement: string;
  readonly summary: string;
}

export interface ItemDraft {
  readonly id: string;
  readonly title: string;
  /** entity-version ownership: one shaped/adopted Brief must be selected. */
  readonly originBriefId: string;
  readonly kind: "feature" | "task" | "bug" | "chore" | "epic";
  readonly priority: "low" | "medium" | "high" | "urgent";
  readonly objective: string;
  /** Optional coordinate only; never isolates data (entity-version). */
  readonly branch: string;
  /** One acceptance criterion per line; IDs are generated by the controller. */
  readonly acceptanceText: string;
}

export interface MilestoneDraft {
  readonly id: string;
  readonly name: string;
  readonly objective: string;
  /** HTML date input value (YYYY-MM-DD), converted to UTC by the controller. */
  readonly targetDate: string;
}

export interface ReleaseItemDecision {
  readonly disposition: "include" | "exclude";
  readonly reason: string;
}

export interface ReleaseDraft {
  readonly id: string;
  readonly milestoneId: string;
  readonly version: string;
  readonly tag: string;
  readonly notes: string;
  readonly briefDecisions: Readonly<Record<string, ReleaseItemDecision>>;
}

export interface CompletionDraft {
  readonly itemId: string;
  readonly resolution: "completed" | "not_required" | "duplicate";
  /** One evidence reference per line. */
  readonly evidenceText: string;
  readonly duplicateOf: string;
}

export interface BlockDraft {
  readonly itemId: string;
  readonly blocked: boolean;
  readonly reason: string;
}

/**
 * Record-decision form. `status` only offers the two states a fresh decision
 * can be recorded in; `superseded` is reached through the supersede command,
 * never by recording.
 */
export interface DecisionDraft {
  readonly id: string;
  readonly title: string;
  readonly rationale: string;
  /** HTML date input value (YYYY-MM-DD), converted to UTC by the controller. */
  readonly decidedAt: string;
  readonly status: "proposed" | "accepted";
}

/**
 * Owner publish confirmation. The version is retyped as a deliberate second
 * signal; it is never sent to the server, which only needs expectedRevision.
 */
export interface ReleasePublishDraft {
  readonly releaseId: string;
  readonly confirmation: string;
}

export interface ConsoleDrafts {
  readonly brief: BriefDraft;
  readonly item: ItemDraft;
  readonly milestone: MilestoneDraft;
  readonly release: ReleaseDraft;
  readonly releasePublish: ReleasePublishDraft;
  readonly completion: CompletionDraft;
  readonly block: BlockDraft;
}

export type ConsoleDialog =
  | { readonly type: "brief-create" }
  | { readonly type: "item-create" }
  | { readonly type: "milestone-create" }
  | { readonly type: "milestone-cancel"; readonly milestoneId: string }
  | { readonly type: "release-prepare"; readonly milestoneId?: string }
  | { readonly type: "release-publish"; readonly releaseId: string }
  | { readonly type: "release-discard"; readonly releaseId: string }
  | { readonly type: "item-complete"; readonly itemId: string }
  | { readonly type: "item-block"; readonly itemId: string; readonly blocked: boolean }
  | null;

export interface ConsoleIssue {
  readonly code: string;
  readonly message: string;
  readonly status: number | null;
  readonly requestId: string | null;
  readonly expectedRevision: number | null;
  readonly actualRevision: number | null;
  /** entity-version entity-level conflicts from a read-set write. */
  readonly conflicts?: readonly ConsoleEntityConflict[] | undefined;
}

export interface ConsoleEntityConflict {
  readonly entityType: string;
  readonly entityId: string;
  readonly expectedVersion: number;
  readonly actualVersion: number | null;
}

/** Result of `POST /v1/agent-authorizations/context` (browser authorization). */
export type AgentAuthorizeContextResult =
  | { readonly kind: "context"; readonly context: AgentAuthorizeContext }
  | { readonly kind: "session-expired" }
  | { readonly kind: "error"; readonly message: string };

/** Result of `POST /v1/agent-authorizations` after the user pressed 允许. */
export type AgentAuthorizeGrantResult =
  | { readonly kind: "grant"; readonly grant: AgentAuthorizeGrant }
  | { readonly kind: "session-expired" }
  | { readonly kind: "error"; readonly message: string };

/**
 * How the authorization page reaches the server (local access).
 *
 * Both calls are same-origin Console writes, so the controller performs them
 * with the shared SDK client (same-origin cookie, `X-PM-Console: 1`) and this
 * interface is only the injection seam a test can replace.
 */
export interface AgentAuthorizePort {
  loadContext(request: AgentAuthorizeRequest): Promise<AgentAuthorizeContextResult>;
  authorize(input: {
    readonly request: AgentAuthorizeRequest;
    readonly projectId: string;
    readonly agentId: string;
  }): Promise<AgentAuthorizeGrantResult>;
  /**
   * Joins the caller's own agent to the selected project through the existing
   * `POST /v1/projects/:projectId/memberships` endpoint, only offered when the
   * server reported `canManageMemberships`.
   */
  joinProject(input: {
    readonly projectId: string;
    readonly agentId: string;
  }): Promise<{ readonly ok: true } | { readonly ok: false; readonly message: string }>;
}

/**
 * The authenticated connection surface. It deliberately carries no principal
 * id, tenant or auth subject: the UI only shows the display name, the session
 * shape and the projects the server declared visible.
 */
export interface ConsoleConnection {
  readonly kind: "console-session" | "token";
  readonly displayName: string;
  readonly sessionExpiresAt: string | null;
  readonly projects: readonly ApiConsoleSessionProject[];
}

export interface ConsoleNotice {
  readonly tone: "success" | "info";
  readonly message: string;
}

export interface ConsoleModel {
  readonly phase: "disconnected" | "connecting" | "loading" | "ready" | "error";
  readonly apiBaseUrl: string;
  readonly connected: boolean;
  /**
   * Deployment profile of the server that serves this Console. Absent means
   * the team profile, so a Console that cannot learn the profile keeps every
   * existing entry.
   */
  readonly deploymentProfile?: "team" | "solo";
  readonly connection: ConsoleConnection | null;
  readonly route: ConsoleRoute;
  readonly projectId: string | null;
  readonly snapshot: ApiProjectSnapshot | null;
  readonly briefs: EntityCollection<ApiBrief>;
  readonly items: EntityCollection<ApiItem>;
  readonly milestones: EntityCollection<ApiMilestone>;
  readonly releases: EntityCollection<ApiRelease>;
  readonly decisions: EntityCollection<ApiDecision>;
  readonly activity: AuditCollection;
  readonly memberships: MembershipCollection;
  readonly auditDetails: AuditDetailsState;
  readonly agents: AgentsState;
  /** One-time issued-credential dialog content; never persisted. */
  readonly issuedCredential: IssuedAgentCredential | null;
  readonly userCredentials: UserCredentialsState;
  /** One-time issued user-credential dialog content; never persisted. */
  readonly issuedUserCredential: IssuedUserCredential | null;
  readonly agentGovernance: AgentGovernanceState;
  /** Server evidence about the caller's ability to manage members; never guessed. */
  readonly manageAccess: ManageAccess;
  /** Server evidence about tenant administration; gates the #/admin entry. */
  readonly tenantAdmin: TenantAdminAccess;
  /** Tenant principal directory for the member selector; empty until granted. */
  readonly principalOptions: readonly ApiPrincipal[];
  /** The caller's own role/actions from GET /capabilities; null until read. */
  readonly capabilities: ApiProjectCapabilities | null;
  readonly recentProjectIds: readonly string[];
  readonly dialog: ConsoleDialog;
  readonly drafts: ConsoleDrafts;
  readonly busy: string | null;
  readonly issue: ConsoleIssue | null;
  readonly conflict: ConsoleIssue | null;
  readonly notice: ConsoleNotice | null;
  /** True only for an ambiguous transport failure where the original key is retained. */
  readonly retryAvailable: boolean;
}

export interface ConnectInput {
  readonly apiBaseUrl: string;
  /**
   * Exactly one of `token`, `pairingCode`, `invitationCode`+`password` or
   * `loginName`+`password` is required.
   */
  readonly token?: string;
  readonly pairingCode?: string;
  readonly invitationCode?: string;
  readonly loginName?: string;
  readonly password?: string;
  /** Extends the cookie session to 30 days; never carries a duration. */
  readonly rememberDevice?: boolean;
}

export interface BootstrapDraft {
  readonly name: string;
  readonly objective: string;
}

export type DraftKind = keyof ConsoleDrafts;
export type DraftPatch<K extends DraftKind> = Partial<ConsoleDrafts[K]>;

export interface ConsoleActions {
  connect(input: ConnectInput): Promise<void>;
  /** Attempts a cookie-based session restore; silently stays disconnected. */
  restoreSession(): Promise<void>;
  /** Probes the deployment profile of the serving origin; never fails the UI. */
  probeDeploymentProfile(): Promise<void>;
  /** Probes GET /v1/principals; only server evidence moves tenantAdmin. */
  probeTenantAdmin(): Promise<void>;
  disconnect(): void;
  openProject(projectId: string): Promise<void>;
  bootstrapProject(draft: BootstrapDraft): Promise<void>;
  navigate(hash: string): void;
  refresh(): Promise<void>;
  refreshKeepDraft(): Promise<void>;
  openDialog(dialog: Exclude<ConsoleDialog, null>): void;
  /** Explicit cancellation: closes the dialog and discards only its draft. */
  closeDialog(): void;
  updateDraft<K extends DraftKind>(kind: K, patch: DraftPatch<K>): void;
  submitBrief(): Promise<void>;
  submitItem(): Promise<void>;
  submitMilestone(): Promise<void>;
  /** Cancels an open milestone; released milestones are frozen server-side. */
  cancelMilestone(milestoneId: string): Promise<void>;
  submitRelease(): Promise<void>;
  /** Owner-only publish of the prepared slice named by the draft. */
  submitPublish(): Promise<void>;
  /** Owner-only discard; frees the milestone for a new prepare. */
  discardRelease(releaseId: string): Promise<void>;
  submitCompletion(): Promise<void>;
  submitBlock(): Promise<void>;
  submitDecision(draft: DecisionDraft): Promise<void>;
  supersedeDecision(decisionId: string): Promise<void>;
  /**
   * Membership commands (I033). The controller owns `expectedRevision` and the
   * idempotency key; the view only supplies the principal, membership and role.
   */
  grantMembership(principalId: string, role: MembershipRole): Promise<void>;
  changeMembershipRole(membershipId: string, role: MembershipRole): Promise<void>;
  revokeMembership(membershipId: string): Promise<void>;
  /**
   * Admin audit read (I033). Every call re-authenticates through
   * `project.update`; `append` follows the opaque cursor, `replace` restarts
   * with the given bounded filters. A 403 lands as `denied`, never as data.
   */
  loadAuditDetails(query: AuditDetailQuery, mode: "replace" | "append"): Promise<void>;
  /**
   * Agent self-service (agent credentials). The caller can only act on agents they own;
   * none of these calls needs a project revision. `issueAgentCredential` sets
   * `issuedCredential` with the one-time plaintext.
   */
  loadAgents(): Promise<void>;
  createAgent(displayName: string): Promise<void>;
  issueAgentCredential(agentId: string): Promise<void>;
  revokeAgentCredential(agentId: string, credentialId: string): Promise<void>;
  dismissIssuedCredential(): void;
  /**
   * User-level auth (agent credentials). `issueUserCredential`/`rotateUserCredential`
   * set `issuedUserCredential` with the one-time plaintext; freeze and
   * governance calls re-authenticate server-side and never carry actor ids.
   */
  loadUserCredentials(): Promise<void>;
  issueUserCredential(label: string): Promise<void>;
  rotateUserCredential(credentialId: string, label?: string): Promise<void>;
  revokeUserCredential(credentialId: string): Promise<void>;
  dismissIssuedUserCredential(): void;
  setAgentFrozen(agentId: string, frozen: boolean): Promise<void>;
  loadAgentGovernance(): Promise<void>;
  updateAgentPolicy(policy: "auto" | "review"): Promise<void>;
  decideAgentApplication(applicationId: string, decision: "approve" | "reject"): Promise<void>;
  transitionBrief(briefId: string, to: "captured" | "discussing" | "shaped" | "adopted" | "parked" | "rejected"): Promise<void>;
  /** Reads the append-only timeline; the statement is the first entry. */
  loadBriefEntries(briefId: string): Promise<readonly ApiBriefEntry[]>;
  /** Appends one discussion entry (the statement is immutable). */
  appendBriefEntry(
    briefId: string,
    input: { entryKind: "statement" | "discussion"; body: string },
  ): Promise<void>;
  /** Member-visible status/field history of one entity. */
  loadEntityHistory(
    entityType: "brief" | "item" | "decision",
    entityId: string,
  ): Promise<readonly ApiEntityHistoryEntry[]>;
  transitionItem(itemId: string, to: "todo" | "in_progress" | "cancelled"): Promise<void>;
  retryMutation(): Promise<void>;
  dismissFeedback(): void;
  /**
   * `#/agent-authorize` (local access). The controller owns the transport so
   * the page never talks to the network itself; it reuses the origin-derived
   * Console client, which is exactly the same-origin cookie session the login
   * gate establishes.
   */
  loadAgentAuthorizeContext(
    request: AgentAuthorizeRequest,
  ): Promise<AgentAuthorizeContextResult>;
  /** Mints the one-time authorization code after the user pressed 允许. */
  authorizeAgent(input: {
    readonly request: AgentAuthorizeRequest;
    readonly projectId: string;
    readonly agentId: string;
  }): Promise<AgentAuthorizeGrantResult>;
  /** Adds the caller's own agent to the project via the public agent API. */
  joinProjectWithAgent(input: {
    readonly projectId: string;
    readonly agentId: string;
  }): Promise<{ readonly ok: true } | { readonly ok: false; readonly message: string }>;
}

export interface ConsoleController {
  getModel(): Readonly<ConsoleModel>;
  /** Internal handle for the admin chunk; null while disconnected. */
  getClient(): PmClient | null;
  readonly actions: ConsoleActions;
  subscribe(listener: (model: Readonly<ConsoleModel>) => void): () => void;
  destroy(): void;
}

export interface ConsoleControllerOptions {
  readonly apiBaseUrl?: string;
  readonly fetchImpl?: PmClientOptions["fetchImpl"];
  readonly clientFactory?: (options: PmClientOptions) => PmClient;
  readonly storage?: Storage;
  readonly now?: () => Date;
  readonly idGenerator?: () => string;
  /**
   * Injected workspace catalog (local service). Absent means the Web localStorage
   * adapter is created from the same `storage` the controller already uses.
   */
  readonly workspaceCatalogPort?: WorkspaceCatalogPort;
  /**
   * Injected navigation adapter (local service). Absent means the Web adapter,
   * whose only switch is a disconnect plus the connect form.
   */
  readonly workspaceNavigationPort?: WorkspaceNavigationPort;
  /**
   * Injected authorization transport for `#/agent-authorize` (browser authorization).
   * Absent means the controller builds the real same-origin client.
   */
  readonly agentAuthorizePort?: AgentAuthorizePort;
  /** Project name lookup for a deep-linked `project_id` (best effort). */
  readonly agentAuthorizeProjects?: (
    request: AgentAuthorizeRequest,
  ) => Promise<readonly AgentAuthorizeProject[]>;
}

export interface ConsoleMountOptions extends ConsoleControllerOptions {
  readonly root: HTMLElement;
}

export interface ConsoleHandle {
  readonly actions: ConsoleActions;
  getModel(): Readonly<ConsoleModel>;
  destroy(): void;
}

export const EMPTY_COLLECTION: Collection<never> = {
  records: [],
  complete: true,
};

export function emptyDrafts(id: () => string): ConsoleDrafts {
  return {
    brief: { id: `brief_${id()}`, title: "", statement: "", summary: "" },
    item: {
      id: `item_${id()}`,
      title: "",
      originBriefId: "",
      kind: "feature",
      priority: "medium",
      objective: "",
      branch: "",
      acceptanceText: "",
    },
    milestone: { id: `milestone_${id()}`, name: "", objective: "", targetDate: "" },
    release: {
      id: `release_${id()}`,
      milestoneId: "",
      version: "0.1.0",
      tag: "",
      notes: "",
      briefDecisions: {},
    },
    releasePublish: { releaseId: "", confirmation: "" },
    completion: {
      itemId: "",
      resolution: "completed",
      evidenceText: "",
      duplicateOf: "",
    },
    block: { itemId: "", blocked: true, reason: "" },
  };
}
